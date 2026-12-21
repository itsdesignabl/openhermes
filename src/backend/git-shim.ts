import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Home } from "../kernel/home.js";

/**
 * Commands that turn a diff driver from the repository into a program (`diff.<name>.textconv`,
 * `diff.external`). `git log` and `git diff` are on the starter allowlist, so that program would
 * run with no approval. `--no-textconv` and `--no-ext-diff` keep Git's own diff.
 * `--output` is refused on these commands too: it writes a file, and `git log --output=.git/config`
 * can plant a `filter.<name>.clean` that the next allowlisted `git diff` then runs.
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

/** The index of the diff command in `args`, or -1 when the arguments are passed through unchanged. */
function diffCommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (TAKES_VALUE.has(a)) {
      if (i + 1 >= args.length) return -1;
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
    return DIFF_COMMANDS.has(a) ? i : -1;
  }
  return -1;
}

/**
 * Options that turn the programs back on. Whichever of `--textconv` and `--no-textconv` comes last wins,
 * so these are refused rather than overridden. The longer abbreviations are listed too, in case a newer
 * Git accepts them (2.43 does not). `--text` and `--extended-regexp` are other options and stay allowed.
 */
const REFUSED = new Set(["--textc", "--textco", "--textcon", "--textconv", "--ext-d", "--ext-di", "--ext-dif", "--ext-diff"]);

/** `--output` writes a file. Git 2.43 does not accept a shorter abbreviation of it. */
function refusedOutput(arg: string): boolean {
  return arg === "--output" || arg.startsWith("--output=");
}

/**
 * The option that makes the wrapper refuse a command, or null. Only options count: after `--` the same
 * words are path names. `--end-of-options` is not that boundary. The previous option can take it as a
 * value (`git log -p --src-prefix --end-of-options --textconv`), and Git still reads the following word
 * as an option. Those commands match the `git log` / `git diff` allowlist, so the flag would run a
 * program from the repository with no approval. A path that is literally one of these words is written
 * after `--`.
 */
export function refusedGitArg(args: readonly string[]): string | null {
  const i = diffCommandIndex(args);
  if (i < 0) return null;
  for (const a of args.slice(i + 1)) {
    if (a === "--") return null;
    if (REFUSED.has(a) || refusedOutput(a)) return a;
  }
  return null;
}

/**
 * The same argument list, with `--no-textconv` and `--no-ext-diff` inserted after a diff command (where no
 * option before them can take them as its value). Anything this does not recognise (an unknown global
 * option, any other subcommand) is returned unchanged, so a flag added by a newer Git is not misread and
 * the command still runs. A command {@link refusedGitArg} names is not run at all.
 */
export function rewriteGitArgs(args: readonly string[]): string[] {
  const i = diffCommandIndex(args);
  if (i < 0) return [...args];
  return [...args.slice(0, i + 1), "--no-textconv", "--no-ext-diff", ...args.slice(i + 1)];
}

/**
 * POSIX `git` that applies {@link rewriteGitArgs} and {@link refusedGitArg} (exit 2). Used on this computer and, copied into the command,
 * inside the Docker sandbox and on the SSH machine (those do not have this process's Node). `$0` is the
 * path the shell found on `PATH`. A candidate that is this same file is skipped, so the wrapper cannot
 * run itself.
 */
export const GIT_WRAPPER_SH = `#!/bin/sh
# Skip repository diff programs (textconv, external diff) for diff, log, show, format-patch and range-diff.
# No dirname or sed: a command's PATH may not include them (the shell builtins are enough).
here=\${0%/*}
real=
IFS=:
for p in $PATH; do
  [ "$p" = "$here" ] && continue
  [ -n "$p" ] || p=.
  cand=$p/git
  if [ -x "$cand" ] && [ ! -d "$cand" ] && [ ! "$cand" -ef "$0" ]; then
    real=$cand
    break
  fi
done
unset IFS
if [ -z "$real" ]; then
  echo "git: command not found" >&2
  exit 127
fi

# Single-quote a word, including one that itself contains a single quote.
quote() {
  printf "'"
  rest=$1
  while :; do
    case $rest in
      *\\'*)
        printf '%s' "\${rest%%\\'*}'\\\\''"
        rest=\${rest#*\\'}
        ;;
      *)
        printf '%s' "$rest"
        break
        ;;
    esac
  done
  printf "'"
}

orig=
for a in "$@"; do
  orig="$orig $(quote "$a")"
done

before=
while [ $# -gt 0 ]; do
  a=$1
  shift
  case $a in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env)
      if [ $# -eq 0 ]; then
        eval "exec \\"\\$real\\" $orig"
      fi
      before="$before $(quote "$a") $(quote "$1")"
      shift
      ;;
    -C*|--git-dir=*|--work-tree=*|--namespace=*|--config-env=*|--exec-path=*)
      before="$before $(quote "$a")"
      ;;
    --paginate|--no-pager|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|-p|-P|--no-optional-locks)
      before="$before $(quote "$a")"
      ;;
    diff|log|show|format-patch|range-diff)
      # A later --textconv or --ext-diff would undo the flags added here, so those are refused
      # (with the longer abbreviations a newer Git might accept). --output writes a file, including
      # into .git, so it is refused too. Only a lone -- ends options: --end-of-options can be the
      # previous option's value, and the next word is still an option.
      rest=
      options=1
      for x in "$@"; do
        if [ -n "$options" ]; then
          case $x in
            --)
              options=
              ;;
            --textc|--textco|--textcon|--textconv|--ext-d|--ext-di|--ext-dif|--ext-diff)
              echo "git: $x is not allowed here, since it runs a program named in the repository's config" >&2
              exit 2
              ;;
            --output|--output=*)
              echo "git: $x is not allowed here, since it writes a file" >&2
              exit 2
              ;;
          esac
        fi
        rest="$rest $(quote "$x")"
      done
      eval "exec \\"\\$real\\" $before $(quote "$a") --no-textconv --no-ext-diff $rest"
      ;;
    *)
      eval "exec \\"\\$real\\" $orig"
      ;;
  esac
done
eval "exec \\"\\$real\\" $orig"
`;

const WRAPPER_END = "OH_GIT_WRAPPER_END";

/** Quote a string for a POSIX shell. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell that installs the wrapper on `PATH` for the rest of this script, in a new folder in `$oh_git_dir`.
 * `mktemp` makes the folder where it exists (the SSH stand-in used in tests has none). Otherwise a folder is
 * made under `$TMPDIR` or `/tmp` with plain `mkdir`, which fails if the name is already taken: on a shared
 * machine another user could have made it first, and their `git` would run. The file is written with
 * `printf`, a shell builtin, so `cat` is not required. `chmod` is best-effort for the same reason: when it
 * is missing the file is not executable and the real `git` is used. Remove the folder afterwards with
 * {@link POSIX_GIT_CLEANUP}.
 */
export function posixGitCommandPrefix(): string {
  return [
    'oh_git_dir=$(mktemp -d 2>/dev/null) || { oh_git_dir="${TMPDIR:-/tmp}/oh-git-$$"; mkdir -m 700 "$oh_git_dir" || exit 126; }',
    "while IFS= read -r line || [ -n \"$line\" ]; do",
    "  printf '%s\\n' \"$line\"",
    `done << '${WRAPPER_END}' > "$oh_git_dir/git"`,
    GIT_WRAPPER_SH.trimEnd(),
    WRAPPER_END,
    'chmod +x "$oh_git_dir/git" 2>/dev/null || true',
    'PATH="$oh_git_dir:$PATH"',
    "export PATH",
    "",
  ].join("\n");
}

/** Removes the folder {@link posixGitCommandPrefix} made. */
export const POSIX_GIT_CLEANUP = 'rm -rf "$oh_git_dir" 2>/dev/null';

/**
 * A shell script that runs `command` with the wrapper on `PATH`, then removes the wrapper's folder and exits
 * with the command's status. The command runs in a shell of its own, so an `exit` in it does not skip the
 * removal. Only a kill of this whole script (the Docker time limit) leaves the folder behind.
 */
export function posixWithGitWrapper(command: string): string {
  return `${posixGitCommandPrefix()}sh -c ${shQuote(command)}; oh_git_status=$?; ${POSIX_GIT_CLEANUP}; exit $oh_git_status`;
}

function writeExecutable(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o755 });
  fs.renameSync(tmp, file);
}

/**
 * `env` with `dir` first on the search path. On Windows the variable is usually spelled `Path`, and a copied
 * environment is an ordinary object, so `env.PATH` there is undefined: setting `PATH` beside `Path` would give
 * the command a search path holding only `dir` (or two variables, one of them chosen at random). Every
 * spelling is read and one is written back.
 */
export function withPathFirst(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const win = platform === "win32";
  const delimiter = win ? path.win32.delimiter : path.posix.delimiter;
  const keys = win ? Object.keys(env).filter((k) => k.toUpperCase() === "PATH") : ["PATH"];
  const key = keys[0] ?? (win ? "Path" : "PATH");
  const prev = env[key] ?? "";
  const out: NodeJS.ProcessEnv = { ...env };
  for (const k of keys) delete out[k];
  const resolve = win ? path.win32.resolve : path.posix.resolve;
  const same = (a: string) => (win ? resolve(a).toLowerCase() === resolve(dir).toLowerCase() : resolve(a) === resolve(dir));
  const first = prev.split(delimiter)[0];
  out[key] = first !== undefined && first !== "" && same(first) ? prev : prev === "" ? dir : `${dir}${delimiter}${prev}`;
  return out;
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
      ...withPathFirst(env, dir),
      OPENHERMES_NODE: process.execPath,
      OPENHERMES_GIT_SHIM_JS: fileURLToPath(import.meta.url),
      OPENHERMES_GIT_SHIM_DIR: dir,
    };
  }
  writeExecutable(path.join(dir, "git"), GIT_WRAPPER_SH);
  return withPathFirst(env, dir);
}

function findRealGit(): string | null {
  const win = process.platform === "win32";
  const norm = (p: string) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
  const here = process.env.OPENHERMES_GIT_SHIM_DIR ? norm(process.env.OPENHERMES_GIT_SHIM_DIR) : "";
  const names = win ? ["git.exe", "git.cmd", "git"] : ["git"];
  // process.env reads Path and PATH alike on Windows
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = entry === "" ? "." : entry;
    if (norm(dir) === here) continue;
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
  const refused = refusedGitArg(argv);
  if (refused) {
    const why = refused === "--output" || refused.startsWith("--output=")
      ? "it writes a file"
      : "it runs a program named in the repository's config";
    process.stderr.write(`git: ${refused} is not allowed here, since ${why}\n`);
    process.exit(2);
  }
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
