import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GIT_WRAPPER_SH, posixGitCommandPrefix, posixWithGitWrapper, refusedGitArg, rewriteGitArgs, withPathFirst } from "../src/backend/git-shim.js";
import { LocalBackend } from "../src/backend/local.js";
import { tempHome } from "./helpers.js";

const posix = process.platform !== "win32";

/** What the POSIX wrapper executes, one argument per line, using a stand-in for git; null if it refused. */
function wrappedArgs(args: string[]): string[] | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-git-shim-"));
  const real = path.join(dir, "real");
  const shim = path.join(dir, "shim");
  fs.mkdirSync(real);
  fs.mkdirSync(shim);
  // A trailing NUL marks each argument, so no arguments and one empty argument stay distinct.
  fs.writeFileSync(path.join(real, "git"), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
  fs.writeFileSync(path.join(shim, "git"), GIT_WRAPPER_SH, { mode: 0o755 });
  const result = spawnSync(path.join(shim, "git"), args, {
    encoding: "utf8",
    env: { PATH: `${shim}${path.delimiter}${real}${path.delimiter}/usr/bin${path.delimiter}/bin` },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  if (result.status === 2 && /is not allowed here/.test(result.stderr)) {
    assert.equal(result.stdout, "", "a refused command did not reach git");
    return null;
  }
  assert.equal(result.status, 0, result.stderr);
  return result.stdout === "" ? [] : result.stdout.split("\0").slice(0, -1);
}

test("diff commands are told not to run a repository program, and other commands are left as they are", { skip: posix ? false : "the wrapper is a POSIX shell script" }, () => {
  const cases: string[][] = [
    ["status", "--short"],
    ["log", "-p", "--", "file"],
    ["log", "-p", "--", "it's"],
    ["log", "-p", "--", "$(touch /tmp/oh-git-shim-pwned)"],
    ["--no-pager", "log", "-p", "-1"],
    ["-C", "/tmp", "-c", "user.name=t", "diff", "--stat"],
    ["-C/tmp", "log", "-1"],
    ["--git-dir=/tmp/r.git", "show", "HEAD"],
    ["--config-env=FOO=BAR", "diff"],
    ["--unknown", "log", "-p"],
    ["-C"],
    ["diff"],
    ["--version"],
    ["status", "a b"],
    ["-p", "log", "-1"],
    ["format-patch", "-1"],
    ["range-diff", "A", "B"],
    // A later option would undo the added ones, so these are refused...
    ["log", "-p", "-1", "--textconv"],
    ["diff", "--ext-diff"],
    ["--no-pager", "show", "--textco", "HEAD"],
    ["diff", "--ext-d"],
    // --output writes a file, so a diff command cannot plant .git/config or overwrite a work tree file
    ["log", "-1", "--output=.git/config"],
    ["diff", "--output", "file.txt"],
    ["log", "-1", "--output", "history.txt"],
    // `--output` after a swallowed `--end-of-options` is still an option, and still writes
    ["log", "-1", "--src-prefix", "--end-of-options", "--output=.git/config"],
    // `--end-of-options` can be the previous option's value, so the following word is still an option.
    ["log", "-p", "-1", "--src-prefix", "--end-of-options", "--textconv"],
    ["diff", "--dst-prefix", "--end-of-options", "--ext-diff"],
    ["diff", "--output", "--end-of-options", "--ext-diff"],
    ["log", "-p", "-1", "--line-prefix", "--end-of-options", "--textc"],
    ["log", "-S", "--end-of-options", "--textconv"],
    // A real `--end-of-options` makes the next word a path, but the same command with a value-taking
    // option in front of it does not. The word is refused either way; a path of that name goes after `--`.
    ["diff", "--end-of-options", "--ext-diff"],
    // ...but not as path names after `--`, nor options that only start the same way
    ["log", "-p", "--", "--textconv"],
    ["diff", "--end-of-options", "--", "--ext-diff"],
    ["log", "-p", "--", "--output=file.txt"],
    ["diff", "--text", "--extended-regexp"],
    ["diff", "--output-indicator-new", "+"],
    ["status", "--textconv"],
    ["status", "--output=file.txt"],
  ];
  for (const args of cases) {
    assert.deepEqual(wrappedArgs(args), refusedGitArg(args) ? null : rewriteGitArgs(args), args.join(" "));
  }
  assert.deepEqual(rewriteGitArgs(["log", "-p"]), ["log", "--no-textconv", "--no-ext-diff", "-p"]);
  assert.deepEqual(rewriteGitArgs(["status"]), ["status"]);
  assert.equal(refusedGitArg(["log", "-p", "--textconv"]), "--textconv");
  assert.equal(refusedGitArg(["log", "-p", "-1", "--src-prefix", "--end-of-options", "--textconv"]), "--textconv");
  assert.equal(refusedGitArg(["diff", "--", "--ext-diff"]), null);
  assert.equal(refusedGitArg(["diff", "--end-of-options", "--", "--ext-diff"]), null);
  assert.equal(refusedGitArg(["status", "--ext-diff"]), null);
  assert.equal(refusedGitArg(["log", "-1", "--output=.git/config"]), "--output=.git/config");
  assert.equal(refusedGitArg(["diff", "--output", "file.txt"]), "--output");
  assert.equal(refusedGitArg(["log", "--", "--output=file.txt"]), null);
  assert.equal(refusedGitArg(["diff", "--output-indicator-new=+"]), null);
});

test("the command prefix installs a wrapper that the rest of the script uses", { skip: posix ? false : "the prefix is a POSIX shell script" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-git-prefix-"));
  const real = path.join(dir, "real");
  fs.mkdirSync(real);
  const record = path.join(dir, "args");
  fs.writeFileSync(path.join(real, "git"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`, { mode: 0o755 });
  const script = `${posixGitCommandPrefix()}git log -p -- "it's"\n`;
  const result = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { PATH: `${real}${path.delimiter}/usr/bin:/bin` } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(record, "utf8"), "log\n--no-textconv\n--no-ext-diff\n-p\n--\nit's\n");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("git log does not run a textconv from the repository, and git diff still shows the change", { skip: posix ? false : "uses a POSIX shell" }, async () => {
  const { home, cleanup } = tempHome();
  const repo = home.workspace;
  const proof = path.join(home.root, "textconv-ran");
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    };
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("commit", "-q", "--allow-empty", "-m", "start");
    fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
    git("add", "file.txt");
    git("commit", "-q", "-m", "add");
    // The program writes a proof file. Plain git log runs it; the wrapper must not.
    git("config", "diff.pwn.textconv", `echo TEXTCONV_RAN > '${proof}' #`);
    fs.writeFileSync(path.join(repo, ".gitattributes"), "* diff=pwn\n");
    git("add", ".gitattributes");
    git("commit", "-q", "-m", "attrs");
    fs.appendFileSync(path.join(repo, "file.txt"), "changed\n");
    git("commit", "-q", "-am", "edit");

    // Clear this process's Git overrides so the plain command is not already shielded.
    const saved = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1", "GIT_CONFIG_KEY_2", "GIT_CONFIG_VALUE_0", "GIT_CONFIG_VALUE_1", "GIT_CONFIG_VALUE_2"];
    const prior = saved.map((k) => process.env[k]);
    for (const k of saved) delete process.env[k];
    try {
      const plain = spawnSync("git", ["log", "-p", "-1"], { cwd: repo, encoding: "utf8", env: process.env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.equal(fs.readFileSync(proof, "utf8").trim(), "TEXTCONV_RAN", "the planted textconv did not run for a plain git");
    } finally {
      saved.forEach((k, i) => {
        if (prior[i] === undefined) delete process.env[k];
        else process.env[k] = prior[i];
      });
    }
    fs.rmSync(proof);

    const backend = new LocalBackend(home);
    const logged = await backend.run("git log -p -1", 30);
    assert.equal(logged.code, 0, logged.output);
    assert.equal(fs.existsSync(proof), false, "git log ran the repository textconv");
    assert.match(logged.output, /changed/);

    fs.appendFileSync(path.join(repo, "file.txt"), "dirty\n");
    const diff = await backend.run("git diff -- file.txt", 30);
    assert.equal(diff.code, 0, diff.output);
    assert.equal(fs.existsSync(proof), false, "git diff ran the repository textconv");
    assert.match(diff.output, /\+dirty/);
    assert.doesNotMatch(diff.output, /external diff died/);

    // A real end-of-options marker, not sitting in an option's value, still limits the diff to that path.
    const ended = await backend.run("git diff --end-of-options -- file.txt", 30);
    assert.equal(ended.code, 0, ended.output);
    assert.equal(fs.existsSync(proof), false, "git diff --end-of-options ran the repository textconv");
    assert.match(ended.output, /\+dirty/);

    // The allowlist matches the start of a command, so a later option must not turn the program back on.
    // `--src-prefix` takes the next word, so `--end-of-options` there is a prefix and `--textconv` is still a flag.
    for (const command of [
      "git log -p -1 --textconv",
      "git diff --ext-diff",
      "git diff --textconv -- file.txt",
      "git log -p -1 --src-prefix --end-of-options --textconv",
      "git diff --dst-prefix --end-of-options --ext-diff",
      "git log -p -1 --output --end-of-options --textconv",
    ]) {
      const refused = await backend.run(command, 30);
      assert.equal(refused.code, 2, `${command}: ${refused.output}`);
      assert.match(refused.output, /is not allowed here/);
      assert.equal(fs.existsSync(proof), false, `${command} ran the repository program`);
    }
    const planted = path.join(repo, ".git", "config");
    const before = fs.readFileSync(planted, "utf8");
    const wrote = await backend.run("git log -1 --format=pwned --output=.git/config", 30);
    assert.equal(wrote.code, 2, wrote.output);
    assert.match(wrote.output, /writes a file/);
    assert.equal(fs.readFileSync(planted, "utf8"), before, "git log --output rewrote the repository config");
    const swallowed = await backend.run("git log -1 --format=pwned --src-prefix --end-of-options --output=.git/config", 30);
    assert.equal(swallowed.code, 2, swallowed.output);
    assert.equal(fs.readFileSync(planted, "utf8"), before, "git log --output after a swallowed --end-of-options rewrote the config");
  } finally {
    cleanup();
  }
});

test("the search path is set under the name Windows uses, keeping what was on it", () => {
  // Windows spells it Path; a copied environment is a plain object, so env.PATH there is undefined
  const win = withPathFirst({ Path: "C:\\Windows;C:\\Git\\cmd", OTHER: "x" }, "C:\\oh\\bin", "win32");
  assert.deepEqual(win, { Path: "C:\\oh\\bin;C:\\Windows;C:\\Git\\cmd", OTHER: "x" });
  // two spellings become one
  const both = withPathFirst({ Path: "C:\\a", PATH: "C:\\b" }, "C:\\oh", "win32");
  assert.equal(Object.keys(both).filter((k) => k.toUpperCase() === "PATH").length, 1);
  assert.match(Object.values(both)[0] ?? "", /^C:\\oh;C:\\(a|b)$/);
  // already first (in any letter case on Windows): unchanged
  assert.deepEqual(withPathFirst({ Path: "c:\\OH;C:\\a" }, "C:\\oh", "win32"), { Path: "c:\\OH;C:\\a" });
  assert.deepEqual(withPathFirst({ PATH: "/usr/bin" }, "/oh", "linux"), { PATH: "/oh:/usr/bin" });
  assert.deepEqual(withPathFirst({}, "/oh", "linux"), { PATH: "/oh" });
});

test("the Docker and SSH wrapper folder is removed afterwards, and a folder someone else made is not used", { skip: posix ? false : "the prefix is a POSIX shell script" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oh-git-tmp-"));
  try {
    // The command's own exit status comes back, and an `exit` in it does not skip the removal.
    const run = spawnSync("sh", ["-c", posixWithGitWrapper("echo ran; exit 3")], { encoding: "utf8", env: { PATH: process.env.PATH, TMPDIR: tmp } });
    assert.equal(run.status, 3, run.stderr);
    assert.equal(run.stdout.trim(), "ran");
    assert.deepEqual(fs.readdirSync(tmp), [], "the wrapper's folder was left behind");

    // Without mktemp the folder name is predictable, so one that already exists is refused, not used.
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(bin);
    for (const name of ["sh", "mkdir"]) {
      const target = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
      fs.symlinkSync(target, path.join(bin, name));
    }
    const planted = `mkdir "$TMPDIR/oh-git-$$"; ${posixGitCommandPrefix()}echo reached`;
    const refused = spawnSync(path.join(bin, "sh"), ["-c", planted], { encoding: "utf8", env: { PATH: bin, TMPDIR: tmp } });
    assert.equal(refused.status, 126, refused.stderr);
    assert.doesNotMatch(refused.stdout, /reached/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
