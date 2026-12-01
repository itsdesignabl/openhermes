import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import os from "node:os";
import { MAX_OUTPUT, type RunResult } from "./types.js";
import { countChars, cutAfter, cutBefore, HEAD_SHARE, leftOutLine } from "../util/text.js";

/**
 * Stops a program and anything it started. A signal to the shell alone leaves its children running,
 * so a command the time limit "stopped" would keep deleting, downloading or looping.
 */
function stopTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return;
  }
  try {
    // Spawned as its own process group, so this reaches the program and the children it started.
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** How to stop each program exec() started that has not exited yet. */
const running = new Set<() => void>();
let exitHooked = false;

/**
 * Stops every program exec() started that is still running, with anything those programs started.
 * Each one returns as stopped. OpenHermes calls this when it shuts down, and again as the process
 * exits, so a command does not outlive the agent that started it. Synchronous, so it works in an
 * 'exit' handler. A child that a program left running on purpose, after the program itself ended, is not touched.
 * Returns how many programs were stopped.
 */
export function stopRunningCommands(): number {
  const stops = [...running];
  for (const stop of stops) stop();
  return stops.length;
}

/**
 * Makes these signals stop the running commands and then end the process, as they would have by default.
 * A signal that something else already handles (the gateway's own clean stop) is left to that handler.
 */
export function stopCommandsOnSignals(signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"]): void {
  for (const signal of signals) {
    try {
      process.on(signal, () => {
        if (process.listenerCount(signal) > 1) return;
        stopRunningCommands();
        process.exit(128 + (os.constants.signals[signal] ?? 0));
      });
    } catch {
      // not a signal this system knows
    }
  }
}

/**
 * Runs a program, collects its output, and stops it after the time limit. Never rejects.
 * Returns as soon as the program has exited, even if a child it left behind still holds the output pipes.
 * The time limit stops that child too. A child left running on purpose, after the program itself has exited, is left running.
 */
export function exec(file: string, args: string[], options: SpawnOptions & { timeoutS?: number; input?: string } = {}): Promise<RunResult> {
  const { timeoutS, input, ...spawnOptions } = options;
  return new Promise<RunResult>((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        windowsHide: true,
        ...spawnOptions,
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group, so the time limit can stop this program and anything it started
        // without signalling the agent itself. Windows stops the tree with taskkill instead.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      return resolve({ code: null, output: `Could not start ${file}: ${(err as Error).message}` });
    }
    let out = "";
    // Past MAX_OUTPUT the end is kept as well, since it usually holds the error or the summary. out keeps the
    // first three quarters of the limit and tail the last quarter; what falls between is counted and left out.
    let headSize = Math.floor(MAX_OUTPUT * HEAD_SHARE);
    const tailSize = MAX_OUTPUT - headSize;
    let tail = "";
    let leftOut = 0;
    /** Why the program was stopped: the time limit, or OpenHermes shutting down. */
    let stopReason: string | null = null;
    // Set once the program has exited, so a time limit that lands while its last output is still arriving
    // does not relabel a finished command as stopped, or kill a child it left behind on purpose.
    let exited = false;
    const add = (d: Buffer) => {
      if (out.length < MAX_OUTPUT) out += d.toString();
      // out only ever holds the start, so the line above always appends: what goes past headSize moves on to
      // tail. headSize moves back by one if the cut would split a character, and then stays, keeping the order.
      if (out.length > headSize) {
        headSize = cutBefore(out, headSize);
        tail += out.slice(headSize);
        out = out.slice(0, headSize);
      }
      if (tail.length > tailSize) {
        const start = cutAfter(tail, tail.length - tailSize);
        leftOut += countChars(tail, 0, start);
        tail = tail.slice(start);
      }
    };
    child.stdout!.on("data", add);
    child.stderr!.on("data", add);
    child.stdin!.on("error", () => {});
    child.stdin!.end(input ?? "");
    const timer = timeoutS
      ? setTimeout(() => {
          if (exited) return;
          stopReason = `exceeded ${timeoutS}s`;
          stopTree(child);
        }, timeoutS * 1000)
      : undefined;
    const stopForShutdown = () => {
      if (exited) return;
      stopReason ??= "OpenHermes is shutting down";
      stopTree(child);
    };
    running.add(stopForShutdown);
    if (!exitHooked) {
      exitHooked = true;
      // a crash or process.exit() skips the clean stop: the commands are stopped on the way out instead
      process.once("exit", stopRunningCommands);
    }
    child.on("error", (err) => {
      running.delete(stopForShutdown);
      clearTimeout(timer);
      resolve({ code: null, output: `Could not start ${file}: ${err.message}` });
    });
    // Finish when the program itself ends. Waiting for its output pipes to close would hang whenever
    // it left a child behind that still holds them (a background job, or a child that outlived a kill).
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // the model is told that output is missing, and how much
      out += (leftOut ? leftOutLine(leftOut) : "") + tail;
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ code: stopReason ? null : code, output: out.trim() + (stopReason ? `\n[stopped: ${stopReason}]` : "") });
    };
    child.on("close", (code) => finish(code));
    // give output that is already in the pipe a moment to arrive
    child.on("exit", (code) => {
      exited = true;
      running.delete(stopForShutdown);
      setTimeout(() => finish(code), 200);
    });
  });
}
