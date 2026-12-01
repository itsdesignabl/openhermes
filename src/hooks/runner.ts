import { exec } from "../backend/exec.js";
import type { Config } from "../kernel/config.js";
import type { Home } from "../kernel/home.js";

export type HookEvent = "turn.before" | "turn.after" | "tool.before" | "tool.after";

/** What a hook may answer. Everything is optional; an empty answer means "carry on". */
export interface HookResult {
  /** "deny" stops the turn or tool call (before-events only). */
  decision?: "deny" | "allow";
  reason?: string;
  /** tool.before: replacement arguments. */
  args?: unknown;
  /** turn.before: replacement for the user's text. */
  text?: string;
  /** tool.after: replacement for the tool's output. */
  output?: string;
}

export type HookFn = (event: HookEvent, payload: Record<string, unknown>) => Promise<HookResult | void>;

interface Registered {
  event: HookEvent;
  match?: string;
  fn: HookFn;
  label: string;
}

export class HookDenied extends Error {
  constructor(reason: string) {
    super(`Blocked by a hook: ${reason}`);
    this.name = "HookDenied";
  }
}

/**
 * Runs hooks in order: first those added by plugins, then the programs listed under `hooks` in the settings.
 * A before-hook that fails or cannot be understood blocks the action, so a broken guard never lets things through.
 */
export class HookRunner {
  private registered: Registered[] = [];

  constructor(
    private home: Home,
    private config: () => Config,
    private log: (level: "info" | "warn" | "error", message: string) => void,
  ) {}

  add(event: HookEvent, fn: HookFn, label: string, match?: string): void {
    this.registered.push({ event, fn, label, match });
  }

  private scriptHooks(): Registered[] {
    return this.config().hooks.map((h) => ({
      event: h.event,
      match: h.match,
      label: h.command.join(" "),
      fn: async (event, payload) => {
        const label = h.command.join(" ");
        const result = await exec(h.command[0]!, h.command.slice(1), {
          cwd: this.home.runtime,
          timeoutS: h.timeout_s,
          input: JSON.stringify({ event, ...payload }),
          env: { ...process.env, OPENHERMES_HOME: this.home.root },
          separate: true,
        });
        // stdout carries the answer; stderr is for people, so it never spoils the JSON
        const out = (result.stdout ?? "").trim();
        const err = (result.stderr ?? "").trim();
        // stderr usually says why it failed, so it goes into the failure message, which is logged, and not in the log twice
        if (result.code !== null && result.code !== 0) throw new Error(`it exited with code ${result.code}` + (err ? `: ${err.slice(-300)}` : out ? `; stdout: ${out.slice(-300)}` : ""));
        // Hooks used to have stdout and stderr read together, so a guard may still give its answer on stderr.
        // A before-hook's answer found there is obeyed, with a warning, so that guard keeps blocking.
        if (!out && result.code === 0 && event.endsWith(".before")) {
          const answer = parseObject(err);
          if (answer && "decision" in answer) {
            this.log("warn", `hook '${label}' answered on stderr; it was obeyed, but a hook must answer on stdout`);
            return answer as HookResult;
          }
        }
        const { lines, cut } = forLog(err);
        if (cut) this.log("info", `hook '${label}': only the last ${lines.length} lines of what it wrote to stderr are logged`);
        for (const line of lines) this.log("info", `hook '${label}': ${line}`);
        if (result.code !== 0) throw new Error(result.output.split("\n").at(-1) || "it did not finish");
        if (!out) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(out);
        } catch {
          throw new Error("its output was not JSON");
        }
        return parsed && typeof parsed === "object" ? (parsed as HookResult) : undefined;
      },
    }));
  }

  /** Returns the combined result. Throws HookDenied when a before-hook says no or fails. */
  async run(event: HookEvent, payload: Record<string, unknown>): Promise<HookResult> {
    const merged: HookResult = {};
    const before = event.endsWith(".before");
    const tool = typeof payload.tool === "string" ? payload.tool : undefined;
    for (const hook of [...this.registered, ...this.scriptHooks()]) {
      if (hook.event !== event || (hook.match && hook.match !== tool)) continue;
      let result: HookResult | void;
      try {
        result = await hook.fn(event, { ...payload, ...definedOnly(merged) });
      } catch (err) {
        const message = `hook '${hook.label}' failed: ${(err as Error).message}`;
        this.log("error", message);
        if (before) throw new HookDenied(message);
        continue;
      }
      if (!result) continue;
      if (result.decision === "deny") {
        if (before) throw new HookDenied(result.reason || `hook '${hook.label}' said no`);
        continue;
      }
      if (before && event === "tool.before" && result.args !== undefined) merged.args = result.args;
      if (before && event === "turn.before" && typeof result.text === "string") merged.text = result.text;
      if (event === "tool.after" && typeof result.output === "string") merged.output = result.output;
    }
    return merged;
  }
}

/** The JSON object in text, or null when text is not one. */
function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * What of a hook's stderr is logged: its last 20 lines, and at most 2,000 characters of them. A hook runs on
 * every call and its stderr may echo tool output or secrets, so the log does not get all of it each time.
 */
function forLog(stderr: string): { lines: string[]; cut: boolean } {
  const all = stderr.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  const lines: string[] = [];
  let room = 2000;
  for (const line of all.slice(-20).reverse()) {
    if (line.length > room) {
      if (room > 0) lines.unshift(line.slice(-room));
      break;
    }
    lines.unshift(line);
    room -= line.length;
  }
  return { lines, cut: lines.length < all.length || lines[0] !== all[all.length - lines.length] };
}

function definedOnly(o: HookResult): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
