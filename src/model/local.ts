import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Config } from "../kernel/config.js";
import type { Home } from "../kernel/home.js";

const SERVER_NAME = process.platform === "win32" ? "llama-server.exe" : "llama-server";

export function findServerBinary(home: Home): string | null {
  const dir = path.join(home.runtime, "llama");
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    if (path.basename(String(f)) === SERVER_NAME) return path.join(dir, String(f));
  }
  return null;
}

export function findModelFile(home: Home, config: Config): string | null {
  if (config.local_model.file) {
    const file = home.resolveInside(config.local_model.file, home.models);
    return fs.existsSync(file) ? file : null;
  }
  if (!fs.existsSync(home.models)) return null;
  const ggufs = fs.readdirSync(home.models).filter((f) => f.toLowerCase().endsWith(".gguf"));
  return ggufs.length === 1 ? path.join(home.models, ggufs[0]!) : null;
}

async function healthy(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Whether the server on this port lists the model file among its models (by file name, with or without .gguf). */
async function servesModel(port: number, modelFile: string): Promise<boolean> {
  const bare = (name: string) => name.split(/[\\/]/).at(-1)!.replace(/\.gguf$/i, "");
  const want = bare(modelFile);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const body = (await res.json()) as { data?: { id?: unknown }[] };
    return (body.data ?? []).some((m) => typeof m?.id === "string" && bare(m.id) === want);
  } catch {
    return false;
  }
}

/** A server this process started, with what it was started with. */
interface Launched {
  proc: ChildProcess;
  /** The program and arguments, to notice when the settings ask for a different server. */
  key: string;
  /** Set when the program could not be started at all (missing, or not allowed to run). */
  failed?: Error;
}

const running = (c: Launched) => !c.failed && c.proc.exitCode === null && c.proc.signalCode === null;

/** Runs the bundled llama.cpp server from runtime/llama with a model from models/. Loopback only. */
export class LocalModel {
  private child?: Launched;
  /** The start in progress, which concurrent callers share, and everyone who wants to hear about it. */
  private starting?: { promise: Promise<string>; listeners: Set<(msg: string) => void> };
  /** Counts calls to `stop`, so a start that was waiting when the gateway stopped gives up. */
  private stops = 0;
  /** How long a started server may take to answer before it is given up on. */
  readyTimeoutMs = 300_000;
  constructor(private home: Home, private config: () => Config) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this.config().local_model.port}/v1`;
  }

  ensureRunning(onStatus: (msg: string) => void = () => {}): Promise<string> {
    // Two first messages can arrive together (two chats, or a chat and a heartbeat). A second
    // server could not take the port, so its turn would fail, and it would replace `child`.
    if (this.starting) {
      this.starting.listeners.add(onStatus);
      return this.starting.promise;
    }
    const listeners = new Set([onStatus]);
    const promise: Promise<string> = this.start((msg) => {
      for (const l of listeners) l(msg);
    }).finally(() => {
      if (this.starting?.promise === promise) this.starting = undefined;
    });
    this.starting = { promise, listeners };
    return promise;
  }

  private async start(onStatus: (msg: string) => void): Promise<string> {
    const cfg = this.config().local_model;
    const stops = this.stops;
    const stopped = () => new Error("The local model was stopped.");
    const bin = findServerBinary(this.home);
    const model = findModelFile(this.home, this.config());
    const args = ["-m", model ?? "", "--host", "127.0.0.1", "--port", String(cfg.port), "-c", String(cfg.context_tokens), "--jinja", ...cfg.extra_args];
    const key = JSON.stringify([bin, args]);
    // A server started for other settings (another port or model file) would be waited for
    // in vain, or answer with the wrong model: it makes way for one started as they now say.
    if (this.child && this.child.key !== key) await this.retire(this.child);
    if (stops !== this.stops) throw stopped();
    if (await healthy(cfg.port)) {
      // After a restart this process has no child. A server it started earlier for these same settings
      // is recorded beside the log and can be used. A server the person runs themselves (or one an earlier
      // version started, without a marker) is used when it lists the configured model file. Anything else on
      // the port is not the configured model.
      const ours = (this.child?.key === key && running(this.child)) || this.markerMatches(key) || (model !== null && (await servesModel(cfg.port, model)));
      if (ours) return this.baseUrl;
      throw new Error(
        `Port ${cfg.port} is already in use by a program that is not the configured model. Stop it, or set local_model.port to a free port. To use a model server that is already running, set provider.base_url to it (for example http://127.0.0.1:${cfg.port}/v1).`,
      );
    }
    if (stops !== this.stops) throw stopped();
    const logDir = path.join(this.home.data, "logs");
    let child = this.child;
    // A server started earlier that is still running (busy, or still loading) is waited for.
    // Only one that has exited is replaced, so `stop` always reaches the server that runs.
    if (!child || !running(child)) {
      if (!bin) throw new Error("The local model server is not installed. Run: openhermes model install --server");
      if (!model) {
        throw new Error(
          "No model file found. Put one .gguf file in the models folder (openhermes model install --url <link>), or set local_model.file in System/config.md.",
        );
      }
      fs.mkdirSync(logDir, { recursive: true });
      const log = fs.openSync(path.join(logDir, "llama-server.log"), "a");
      onStatus(`Starting local model ${path.basename(model)} …`);
      let proc: ChildProcess;
      try {
        proc = spawn(bin, args, { cwd: path.dirname(bin), stdio: ["ignore", log, log], windowsHide: true });
      } finally {
        fs.closeSync(log); // the server has its own copy
      }
      const launched: Launched = { proc, key };
      // Without a listener a program that cannot be started would take the whole process down.
      proc.on("error", (err) => (launched.failed = err));
      child = this.child = launched;
    }
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (stops !== this.stops) throw stopped();
      if (child.failed) throw new Error(`The model server could not be started: ${child.failed.message}`);
      if (!running(child)) {
        throw new Error(`The model server stopped (exit code ${child.proc.exitCode ?? child.proc.signalCode}). See ${this.home.display(path.join(logDir, "llama-server.log"))}`);
      }
      if (await healthy(cfg.port)) {
        if (stops !== this.stops) throw stopped();
        this.writeMarker(key);
        return this.baseUrl;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // A server that runs but never answers would otherwise be waited for again by every later turn.
    await this.retire(child);
    const minutes = this.readyTimeoutMs / 60_000;
    throw new Error(`The model server did not become ready within ${minutes >= 1 ? `${Math.round(minutes)} minutes` : `${Math.round(this.readyTimeoutMs / 1000)} seconds`}.`);
  }

  /** Stops a server this process started and waits until it is gone, so its port and memory are free. */
  private async retire(child: Launched): Promise<void> {
    if (this.child === child) this.child = undefined;
    this.removeMarker();
    if (!running(child)) return;
    const gone = new Promise((r) => child.proc.once("exit", r));
    child.proc.kill();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 10_000).unref())]);
    if (running(child)) child.proc.kill("SIGKILL");
  }

  stop(): void {
    this.stops++;
    if (this.child) {
      this.child.proc.kill();
      // Another program later started on this port must not pass for the server this process ran.
      this.removeMarker();
    }
    this.child = undefined;
    this.starting = undefined;
  }

  /** Which settings the server on this port was started for, so a restart does not adopt a different model. */
  private markerFile(): string {
    return path.join(this.home.data, "logs", "llama-server.key");
  }

  private markerMatches(key: string): boolean {
    try {
      return fs.readFileSync(this.markerFile(), "utf8") === key;
    } catch {
      return false;
    }
  }

  private removeMarker(): void {
    fs.rmSync(this.markerFile(), { force: true });
  }

  private writeMarker(key: string): void {
    fs.mkdirSync(path.dirname(this.markerFile()), { recursive: true });
    fs.writeFileSync(this.markerFile(), key);
  }
}

export async function download(url: string, dest: string, onProgress?: (done: number, total: number) => void): Promise<void> {
  const res = await fetch(url, { redirect: "follow", headers: { "user-agent": "openhermes" } });
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) for ${url}`);
  const total = Number(res.headers.get("content-length") ?? 0);
  let done = 0;
  const tmp = dest + ".part";
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const source = Readable.fromWeb(res.body as any);
  source.on("data", (chunk: Buffer) => {
    done += chunk.length;
    onProgress?.(done, total);
  });
  await pipeline(source, fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
}

function serverAssetPattern(): RegExp {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (process.platform === "win32") return new RegExp(`bin-win-cpu-${arch}\\.zip$`);
  if (process.platform === "darwin") return new RegExp(`bin-macos-${arch}\\.(zip|tar\\.gz)$`);
  return new RegExp(`bin-ubuntu-${arch}\\.(zip|tar\\.gz)$`);
}

/** Download the llama.cpp server for this platform into runtime/llama. */
export async function installServer(home: Home, directUrl: string | undefined, log: (msg: string) => void): Promise<string> {
  let url = directUrl;
  if (!url) {
    const res = await fetch("https://api.github.com/repos/ggml-org/llama.cpp/releases/latest", {
      headers: { "user-agent": "openhermes", accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`Could not read the llama.cpp release list (${res.status}). Pass --server-url <link to a release archive> instead.`);
    const release = (await res.json()) as { tag_name: string; assets: { name: string; browser_download_url: string }[] };
    const pattern = serverAssetPattern();
    const asset = release.assets.find((a) => pattern.test(a.name));
    if (!asset) throw new Error(`No llama.cpp build for this platform in release ${release.tag_name}. Pass --server-url <link> instead.`);
    url = asset.browser_download_url;
    log(`Found ${asset.name} (${release.tag_name})`);
  }
  const dir = path.join(home.runtime, "llama");
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, path.basename(new URL(url).pathname));
  await download(url, archive, progressLogger(log));
  let r = spawnSync("tar", ["-xf", archive, "-C", dir], { stdio: "pipe" });
  if (r.status !== 0 && archive.endsWith(".zip")) r = spawnSync("unzip", ["-o", "-q", archive, "-d", dir], { stdio: "pipe" });
  if (r.status !== 0) throw new Error(`Could not unpack ${archive}: ${r.stderr?.toString().trim() || r.error?.message}`);
  fs.rmSync(archive);
  const bin = findServerBinary(home);
  if (!bin) throw new Error("The archive was unpacked but it does not contain llama-server.");
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  return bin;
}

export async function installModel(home: Home, url: string, log: (msg: string) => void): Promise<string> {
  const name = path.basename(new URL(url).pathname);
  if (!name.toLowerCase().endsWith(".gguf")) throw new Error("The link must point to a .gguf file.");
  const dest = home.resolveInside(name, home.models);
  await download(url, dest, progressLogger(log));
  return dest;
}

function progressLogger(log: (msg: string) => void) {
  let last = 0;
  return (done: number, total: number) => {
    const now = Date.now();
    if (now - last < 2000 && done !== total) return;
    last = now;
    const mb = (n: number) => (n / 1e6).toFixed(0);
    log(total ? `  ${mb(done)} / ${mb(total)} MB (${Math.round((done / total) * 100)}%)` : `  ${mb(done)} MB`);
  };
}
