import crypto from "node:crypto";
import type { Config } from "../kernel/config.js";
import { exec } from "./exec.js";
import { posixGitSafetyPrefix } from "./git-safety.js";
import { POSIX_GIT_CLEANUP, posixGitCommandPrefix } from "./git-shim.js";
import { hitTimeLimit, type Backend, type RunResult } from "./types.js";

/** Quote a string for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Printed by the remote shell after the command, with its exit status. ssh itself exits 255 when it
 * cannot connect, but so does a command that ran and exited 255 (`exit(-1)`, a failing `xargs`), so
 * the marker is what shows that the command ran and how it ended. It is different on every run, so
 * text the command prints cannot pass for it.
 */
const EXIT_MARKER = "__OH_EXIT_";

/**
 * Runs commands on another machine over SSH. Files there are separate from the home folder:
 * the vault is not visible to commands, and what commands create stays on that machine.
 */
export class SshBackend implements Backend {
  readonly name = "ssh";
  readonly sandboxed = false;
  readonly vaultWritable = false; // another machine: it cannot see the vault at all
  constructor(private config: () => Config) {}

  private get cfg() {
    return this.config().backend.ssh;
  }

  describe(): string {
    return `Shell commands run on a separate machine (${this.cfg.host}) over SSH, starting in ${this.cfg.workdir}. That machine cannot see the vault or the workspace folder, and files created there stay there.`;
  }

  /** Arguments for the ssh program, without the remote command. */
  baseArgs(): string[] {
    const c = this.cfg;
    const args = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=15", "-p", String(c.port)];
    if (c.identity_file) args.push("-i", c.identity_file);
    args.push(...c.extra_args, c.user ? `${c.user}@${c.host}` : c.host);
    return args;
  }

  async run(command: string, timeoutS: number): Promise<RunResult> {
    if (!this.cfg.host) return { code: null, output: "backend.ssh.host is not set in System/config.md." };
    const marker = `${EXIT_MARKER}${crypto.randomBytes(6).toString("hex")}_`;
    // Run by sh whatever the login shell on that machine is (fish and csh do not understand `$?`), and
    // exit with the command's own status too, so the code is right even if the marker is cut from long output.
    // The time limit stops the command's whole process group, so what it started in the background stops too.
    // Where `setsid` exists the command runs in a group of its own and a timer kills that group. Not every
    // `timeout` kills the group (the Rust coreutils on Ubuntu 26.04 stops only the command), so it is used only
    // where `setsid` is missing, and job control (`set -m`, which macOS's sh has) only where both are. The timer
    // is in a group of its own too, so stopping it stops its `sleep`; until `setsid` has made a group, the
    // process itself is stopped instead. The ssh process is still stopped after timeoutS + 20 if this shell is stuck.
    const cmd = shellQuote(command);
    const grouped = [
      `$g sh -c ${cmd} & pid=$!`,
      `$g sh -c "sleep ${timeoutS}; kill -KILL -$pid 2>/dev/null || kill -KILL $pid" >/dev/null 2>&1 & waiter=$!`,
      `set +m`,
      `wait $pid; st=$?`,
      `kill -TERM -$waiter 2>/dev/null || kill -TERM $waiter 2>/dev/null; wait $waiter 2>/dev/null`,
    ].join("; ");
    const script = `${posixGitSafetyPrefix()}${posixGitCommandPrefix()}mkdir -p ${shellQuote(this.cfg.workdir)} && cd ${shellQuote(this.cfg.workdir)}; st=$?; if [ "$st" -ne 0 ]; then :; elif command -v setsid >/dev/null 2>&1; then g=setsid; ${grouped}; elif command -v timeout >/dev/null 2>&1; then timeout -s KILL ${timeoutS} sh -c ${cmd}; st=$?; else g=; set -m; ${grouped}; fi; ${POSIX_GIT_CLEANUP}; printf '\\n${marker}%s\\n' "$st" >&2; exit "$st"`;
    const remote = `sh -c ${shellQuote(script)}`;
    const started = Date.now();
    const raw = await exec(this.cfg.binary, [...this.baseArgs(), remote], { timeoutS: timeoutS + 20 });
    const marks = [...raw.output.matchAll(new RegExp(`\\n?${marker}(\\d+)\\n?`, "g"))];
    const mark = marks.at(-1);
    const output = mark ? `${raw.output.slice(0, mark.index)}\n${raw.output.slice(mark.index + mark[0].length)}`.trim() : raw.output;
    // A stopped ssh (code null) keeps that, since the command's status never arrived.
    const result = { code: raw.code === null || !mark ? raw.code : Number(mark[1]), output };
    if (hitTimeLimit(result.code, started, timeoutS)) return { code: null, output: `${result.output}\n[stopped: exceeded ${timeoutS}s]`.trim() };
    // Without the marker the remote shell never finished, so a 255 here is ssh's own failure.
    if (!mark && result.code === 255) return { code: null, output: `Could not reach ${this.cfg.host} over SSH: ${result.output.split("\n").at(-1)}` };
    return result;
  }

  async check(): Promise<string | null> {
    if (!this.cfg.host) return "backend.ssh.host is not set in System/config.md.";
    const result = await exec(this.cfg.binary, [...this.baseArgs(), "echo ok"], { timeoutS: 25 });
    return result.code === 0 ? null : `Cannot run commands on ${this.cfg.host} over SSH: ${result.output.split("\n").at(-1) || "no answer"}. Key-based login without a passphrase prompt is required.`;
  }

  async stop(): Promise<void> {}
}
