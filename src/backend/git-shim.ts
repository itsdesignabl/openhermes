import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Home } from "../kernel/home.js";

/**
 * Commands that turn a diff driver from the repository into a program (`diff.<name>.textconv`,
 * `diff.external`). `git log` and `git diff` are on the starter allowlist, so that program would
 * run with no approval. `--no-textconv` and `--no-ext-diff` keep Git's own diff.
 */
const DIFF_COMMANDS = new Set(["diff", "log", "show", "format-patch", "range-diff"]);

/** Global options that take the next argument. */
const TAKES_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);

/** Global options with no separate argument. An option not listed is left untouched. */
const STANDALONE = new Set([
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "-p",
  "-P",
  "--no-optional-locks",
]);

/**
 * The same argument list, with `--no-textconv` and `--no-ext-diff` inserted after a diff command.
 * Anything this does not recognise (an unknown global option, any other subcommand) is returned unchanged,
 * so a flag added by a newer Git is not misread and the command still runs.
 */
export function rewriteGitArgs(args: readonly string[]): string[] {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (TAKES_VALUE.has(a)) {
      if (i + 1 >= args.length) return [...args];
      i += 1;
      continue;
    }
    if (
      (a.startsWith("-C") && a.length > 2) ||
      a.startsWith("--git-dir=") ||
      a.startsWith("--work-tree=") ||
      a.startsWith("--namespace=") ||
      a.startsWith("--config-env=") ||
      a.startsWith("--exec-path=")
    ) {
      continue;
    }
    if (STANDALONE.has(a)) continue;
    if (!DIFF_COMMANDS.has(a)) return [...args];
    return [...args.slice(0, i + 1), "--no-textconv", "--no-ext-diff", ...args.slice(i + 1)];
  }
  return [...args];
}

/**
 * POSIX `git` that applies {@link rewriteGitArgs}. Used on this computer and, copied into the command,
 * inside the Docker sandbox and on the SSH machine (those do not have this process's Node). `$0` is the
 * path the shell found on `PATH`. A candidate that is this same file is skipped, so the wrapper cannot
 * run itself.
 */
export const GIT_WRAPPER_SH = Buffer.from(
  "IyEvYmluL3NoCiMgU2tpcCByZXBvc2l0b3J5IGRpZmYgcHJvZ3JhbXMgKHRleHRjb252LCBleHRlcm5hbCBkaWZmKSBmb3IgZGlmZiwgbG9nLCBzaG93LCBmb3JtYXQtcGF0Y2ggYW5kIHJhbmdlLWRpZmYuCiMgTm8gZGlybmFtZSBvciBzZWQ6IGEgY29tbWFuZCdzIFBBVEggbWF5IG5vdCBpbmNsdWRlIHRoZW0gKHRoZSBzaGVsbCBidWlsdGlucyBhcmUgZW5vdWdoKS4KaGVyZT0kezAlLyp9CnJlYWw9CklGUz06CmZvciBwIGluICRQQVRIOyBkbwogIFsgIiRwIiA9ICIkaGVyZSIgXSAmJiBjb250aW51ZQogIFsgLW4gIiRwIiBdIHx8IHA9LgogIGNhbmQ9JHAvZ2l0CiAgaWYgWyAteCAiJGNhbmQiIF0gJiYgWyAhIC1kICIkY2FuZCIgXSAmJiBbICEgIiRjYW5kIiAtZWYgIiQwIiBdOyB0aGVuCiAgICByZWFsPSRjYW5kCiAgICBicmVhawogIGZpCmRvbmUKdW5zZXQgSUZTCmlmIFsgLXogIiRyZWFsIiBdOyB0aGVuCiAgZWNobyAiZ2l0OiBjb21tYW5kIG5vdCBmb3VuZCIgPiYyCiAgZXhpdCAxMjcKZmkKCiMgU2luZ2xlLXF1b3RlIGEgd29yZCwgaW5jbHVkaW5nIG9uZSB0aGF0IGl0c2VsZiBjb250YWlucyBhIHNpbmdsZSBxdW90ZS4KcXVvdGUoKSB7CiAgcHJpbnRmICInIgogIHJlc3Q9JDEKICB3aGlsZSA6OyBkbwogICAgY2FzZSAkcmVzdCBpbgogICAgICAqXCcqKQogICAgICAgIHByaW50ZiAnJXMnICIke3Jlc3QlJVwnKn0nXFwnJyIKICAgICAgICByZXN0PSR7cmVzdCMqXCd9CiAgICAgICAgOzsKICAgICAgKikKICAgICAgICBwcmludGYgJyVzJyAiJHJlc3QiCiAgICAgICAgYnJlYWsKICAgICAgICA7OwogICAgZXNhYwogIGRvbmUKICBwcmludGYgIiciCn0KCm9yaWc9CmZvciBhIGluICIkQCI7IGRvCiAgb3JpZz0iJG9yaWcgJChxdW90ZSAiJGEiKSIKZG9uZQoKYmVmb3JlPQp3aGlsZSBbICQjIC1ndCAwIF07IGRvCiAgYT0kMQogIHNoaWZ0CiAgY2FzZSAkYSBpbgogICAgLUN8LWN8LS1naXQtZGlyfC0td29yay10cmVlfC0tbmFtZXNwYWNlfC0tY29uZmlnLWVudikKICAgICAgaWYgWyAkIyAtZXEgMCBdOyB0aGVuCiAgICAgICAgZXZhbCAiZXhlYyBcIlwkcmVhbFwiICRvcmlnIgogICAgICBmaQogICAgICBiZWZvcmU9IiRiZWZvcmUgJChxdW90ZSAiJGEiKSAkKHF1b3RlICIkMSIpIgogICAgICBzaGlmdAogICAgICA7OwogICAgLUMqfC0tZ2l0LWRpcj0qfC0td29yay10cmVlPSp8LS1uYW1lc3BhY2U9KnwtLWNvbmZpZy1lbnY9KnwtLWV4ZWMtcGF0aD0qKQogICAgICBiZWZvcmU9IiRiZWZvcmUgJChxdW90ZSAiJGEiKSIKICAgICAgOzsKICAgIC0tcGFnaW5hdGV8LS1uby1wYWdlcnwtLWJhcmV8LS1uby1yZXBsYWNlLW9iamVjdHN8LS1saXRlcmFsLXBhdGhzcGVjc3wtLWdsb2ItcGF0aHNwZWNzfC0tbm9nbG9iLXBhdGhzcGVjc3wtLWljYXNlLXBhdGhzcGVjc3wtcHwtUHwtLW5vLW9wdGlvbmFsLWxvY2tzKQogICAgICBiZWZvcmU9IiRiZWZvcmUgJChxdW90ZSAiJGEiKSIKICAgICAgOzsKICAgIGRpZmZ8bG9nfHNob3d8Zm9ybWF0LXBhdGNofHJhbmdlLWRpZmYpCiAgICAgIHJlc3Q9CiAgICAgIGZvciB4IGluICIkQCI7IGRvCiAgICAgICAgcmVzdD0iJHJlc3QgJChxdW90ZSAiJHgiKSIKICAgICAgZG9uZQogICAgICBldmFsICJleGVjIFwiXCRyZWFsXCIgJGJlZm9yZSAkKHF1b3RlICIkYSIpIC0tbm8tdGV4dGNvbnYgLS1uby1leHQtZGlmZiAkcmVzdCIKICAgICAgOzsKICAgICopCiAgICAgIGV2YWwgImV4ZWMgXCJcJHJlYWxcIiAkb3JpZyIKICAgICAgOzsKICBlc2FjCmRvbmUKZXZhbCAiZXhlYyBcIlwkcmVhbFwiICRvcmlnIgo=",
  "base64",
).toString("utf8");

const WRAPPER_END = "OH_GIT_WRAPPER_END";

/**
 * Shell that installs the wrapper on `PATH` for the rest of this script. `mktemp` is used where it exists;
 * a private directory under `/tmp` is the fallback (the SSH stand-in used in tests has no `mktemp`). The file
 * is written with `printf`, which is a shell builtin, so `cat` is not required. `chmod` is best-effort for the
 * same reason: when it is missing the file is not executable and the real `git` is used.
 */
export function posixGitCommandPrefix(): string {
  return [
    "d=$(mktemp -d 2>/dev/null) || d=/tmp/oh-git-$$",
    'mkdir -p "$d" || exit 126',
    "while IFS= read -r line || [ -n \"$line\" ]; do",
    "  printf '%s\\n' \"$line\"",
    `done << '${WRAPPER_END}' > "$d/git"`,
    GIT_WRAPPER_SH.trimEnd(),
    WRAPPER_END,
    'chmod +x "$d/git" 2>/dev/null || true',
    'PATH="$d:$PATH"',
    "export PATH",
    "",
  ].join("\n");
}

function writeExecutable(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o755 });
  fs.renameSync(tmp, file);
}

function prependPath(env: NodeJS.ProcessEnv, dir: string): string {
  const prev = env.PATH ?? "";
  const first = prev.split(path.delimiter)[0];
  if (first !== undefined && first !== "" && path.resolve(first) === path.resolve(dir)) return prev;
  return prev === "" ? dir : `${dir}${path.delimiter}${prev}`;
}

/**
 * Environment for a local command: `git` on `PATH` is the wrapper. On Windows the wrapper is `git.cmd`,
 * which runs this module; everywhere else it is the POSIX script (no extra Node process per command).
 */
export function withLocalGit(env: NodeJS.ProcessEnv, home: Home): NodeJS.ProcessEnv {
  const dir = path.join(home.data, "bin");
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === "win32") {
    writeExecutable(path.join(dir, "git.cmd"), `@echo off\r\n"%OPENHERMES_NODE%" "%OPENHERMES_GIT_SHIM_JS%" %*\r\n`);
    return {
      ...env,
      PATH: prependPath(env, dir),
      OPENHERMES_NODE: process.execPath,
      OPENHERMES_GIT_SHIM_JS: fileURLToPath(import.meta.url),
      OPENHERMES_GIT_SHIM_DIR: dir,
    };
  }
  writeExecutable(path.join(dir, "git"), GIT_WRAPPER_SH);
  return { ...env, PATH: prependPath(env, dir) };
}

function findRealGit(): string | null {
  const here = process.env.OPENHERMES_GIT_SHIM_DIR ? path.resolve(process.env.OPENHERMES_GIT_SHIM_DIR) : "";
  const names = process.platform === "win32" ? ["git.exe", "git.cmd", "git"] : ["git"];
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = entry === "" ? "." : entry;
    if (path.resolve(dir) === here) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** Entry point for the Windows `git.cmd` wrapper. */
export function runGitShim(argv: readonly string[] = process.argv.slice(2)): void {
  const real = findRealGit();
  if (!real) {
    process.stderr.write("git: command not found\n");
    process.exit(127);
  }
  const result = spawnSync(real, rewriteGitArgs(argv), { stdio: "inherit", windowsHide: true });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    process.exit(127);
  }
  process.exit(result.status === null ? 128 : result.status);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(path.resolve(entry)).href === import.meta.url;
}

if (isDirectRun()) runGitShim();
