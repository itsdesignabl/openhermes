import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GIT_WRAPPER_SH, diffOutsideArg, posixGitCommandPrefix, posixWithGitWrapper, refusedGitArg, repoEscapesStart, rewriteGitArgs, withPathFirst } from "../src/backend/git-shim.js";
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

test("git diff of a file outside the repository is refused, and a diff inside it still runs", { skip: posix ? false : "uses a POSIX shell" }, async () => {
  const { home, outside, cleanup } = tempHome();
  const secret = path.join(outside, "secret.txt");
  fs.writeFileSync(secret, "SECRET_OUTSIDE\n");
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  try {
    // Git 2.43 compares the two paths on disk without --no-index, in or out of a work tree.
    const plain = spawnSync("git", ["diff", secret, "/dev/null"], { cwd: home.workspace, encoding: "utf8" });
    assert.match(plain.stdout, /SECRET_OUTSIDE/);

    const backend = new LocalBackend(home);
    for (const command of [
      `git diff ${q(secret)} /dev/null`,
      `git diff --stat ${q(secret)} /dev/null`,
      `git diff --no-index ${q(secret)} /dev/null`,
    ]) {
      const refused = await backend.run(command, 30);
      assert.equal(refused.code, 2, `${command}: ${refused.output}`);
      assert.doesNotMatch(refused.output, /SECRET_OUTSIDE/, command);
    }

    // After --end-of-options Git reads -S as a file name, and outside a work tree it
    // prints the next word's file; that word is a path to check, not -S's value.
    fs.writeFileSync(path.join(home.workspace, "-S"), "");
    const ended = await backend.run(`git diff --end-of-options -S ${q(secret)}`, 30);
    assert.equal(ended.code, 2, ended.output);
    assert.doesNotMatch(ended.output, /SECRET_OUTSIDE/);
    fs.rmSync(path.join(home.workspace, "-S"));

    const repo = home.workspace;
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    };
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
    git("add", "file.txt");
    git("commit", "-q", "-m", "add");
    fs.appendFileSync(path.join(repo, "file.txt"), "dirty\n");

    const inside = await backend.run("git diff -- file.txt", 30);
    assert.equal(inside.code, 0, inside.output);
    assert.match(inside.output, /\+dirty/);
    assert.doesNotMatch(inside.output, /SECRET_OUTSIDE/);

    // A search string or prefix that happens to name an outside file is the option's value, not a path.
    for (const command of [`git diff -S ${q(secret)} -- file.txt`, `git diff -G ${q(outside)} -- file.txt`, `git diff --src-prefix ${q(outside + "/")} -- file.txt`]) {
      const searched = await backend.run(command, 30);
      assert.notEqual(searched.code, 2, `${command}: ${searched.output}`);
      assert.doesNotMatch(searched.output, /SECRET_OUTSIDE|is outside this repository/, command);
    }
    // ...but an option whose value is optional does not hide the next word.
    const optional = await backend.run(`git diff -U ${q(secret)} /dev/null`, 30);
    assert.equal(optional.code, 2, optional.output);
    assert.doesNotMatch(optional.output, /SECRET_OUTSIDE/);

    // Each relative -C is taken from the directory the previous one moved to.
    // Taking only the last one would check ../file.txt, which is outside the repository.
    fs.mkdirSync(path.join(repo, "sub"));
    fs.writeFileSync(path.join(path.dirname(repo), "file.txt"), "not the repository's\n");
    const moved = await backend.run("git -C sub -C .. diff -- file.txt", 30);
    assert.equal(moved.code, 0, moved.output);
    assert.match(moved.output, /\+dirty/);

    const relative = path.relative(repo, secret);
    const again = await backend.run(`git diff ${q(relative)} /dev/null`, 30);
    assert.equal(again.code, 2, again.output);
    assert.doesNotMatch(again.output, /SECRET_OUTSIDE/);
  } finally {
    cleanup();
  }
});

test("git status, git log and git diff do not follow a work tree or git dir outside the workspace", { skip: posix ? false : "uses a POSIX shell" }, async () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  };

  // core.worktree points at a folder outside the home, so git diff would print that folder's files.
  {
    const { home, outside, cleanup } = tempHome();
    try {
      fs.writeFileSync(path.join(outside, "notes.txt"), "CORE_WORKTREE_SECRET\n");
      const repo = home.workspace;
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "t@example.com");
      git(repo, "config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "notes.txt"), "placeholder\n");
      git(repo, "add", "notes.txt");
      git(repo, "commit", "-q", "-m", "notes");
      git(repo, "config", "core.worktree", outside);

      const plain = spawnSync("git", ["diff"], { cwd: repo, encoding: "utf8" });
      assert.match(plain.stdout, /CORE_WORKTREE_SECRET/);

      const backend = new LocalBackend(home);
      for (const command of ["git diff", "git status", "git log -p -1"]) {
        const refused = await backend.run(command, 30);
        assert.equal(refused.code, 2, `${command}: ${refused.output}`);
        assert.match(refused.output, /outside the current folder/);
        assert.doesNotMatch(refused.output, /CORE_WORKTREE_SECRET/, command);
      }
    } finally {
      cleanup();
    }
  }

  // A .git file can point at a repository whose commits are outside the home folder.
  {
    const { home, outside, cleanup } = tempHome();
    try {
      const secretRepo = path.join(outside, "secret-repo");
      fs.mkdirSync(secretRepo);
      git(secretRepo, "init", "-q");
      git(secretRepo, "config", "user.email", "t@example.com");
      git(secretRepo, "config", "user.name", "t");
      fs.writeFileSync(path.join(secretRepo, "creds.txt"), "GITDIR_FILE_SECRET\n");
      git(secretRepo, "add", "creds.txt");
      git(secretRepo, "commit", "-q", "-m", "creds");
      fs.writeFileSync(path.join(home.workspace, ".git"), `gitdir: ${path.join(secretRepo, ".git")}\n`);

      const plain = spawnSync("git", ["log", "-p", "-1"], { cwd: home.workspace, encoding: "utf8" });
      assert.match(plain.stdout, /GITDIR_FILE_SECRET/);

      const backend = new LocalBackend(home);
      for (const command of ["git log -p -1", "git status", "git diff"]) {
        const refused = await backend.run(command, 30);
        assert.equal(refused.code, 2, `${command}: ${refused.output}`);
        assert.match(refused.output, /outside the current folder/);
        assert.doesNotMatch(refused.output, /GITDIR_FILE_SECRET/, command);
      }
    } finally {
      cleanup();
    }
  }

  // A repository whose work tree and git dir are the workspace still runs.
  {
    const { home, cleanup } = tempHome();
    try {
      const repo = home.workspace;
      git(repo, "init", "-q");
      git(repo, "config", "user.email", "t@example.com");
      git(repo, "config", "user.name", "t");
      fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
      git(repo, "add", "file.txt");
      git(repo, "commit", "-q", "-m", "add");
      fs.appendFileSync(path.join(repo, "file.txt"), "dirty\n");
      const backend = new LocalBackend(home);
      const diff = await backend.run("git diff -- file.txt", 30);
      assert.equal(diff.code, 0, diff.output);
      assert.match(diff.output, /\+dirty/);
      const log = await backend.run("git log -p -1", 30);
      assert.equal(log.code, 0, log.output);
      assert.match(log.output, /hello/);
      const status = await backend.run("git status --short", 30);
      assert.equal(status.code, 0, status.output);
      assert.match(status.output, /file\.txt/);
    } finally {
      cleanup();
    }
  }
});

test("repoEscapesStart names a work tree or git dir outside the starting folder", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-repo-escape-"));
  const workspace = path.join(dir, "workspace");
  const outside = path.join(dir, "outside");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
  };
  try {
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    fs.writeFileSync(path.join(workspace, "file.txt"), "hello\n");
    git("add", "file.txt");
    git("commit", "-q", "-m", "add");
    assert.equal(repoEscapesStart(["diff"], workspace), null);
    assert.equal(repoEscapesStart(["status"], workspace), null);
    assert.equal(repoEscapesStart(["log", "-p"], workspace), null);
    assert.equal(repoEscapesStart(["--version"], workspace), null);

    git("config", "core.worktree", outside);
    const escaped = repoEscapesStart(["diff"], workspace);
    assert.ok(escaped);
    assert.equal(fs.realpathSync(escaped), fs.realpathSync(outside));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("diffOutsideArg names a path outside the work tree and leaves a path inside it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-diff-outside-"));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "file.txt"), "in\n");
  const secret = path.join(dir, "secret.txt");
  fs.writeFileSync(secret, "SECRET_OUTSIDE\n");
  try {
    assert.equal(diffOutsideArg(["diff", secret, "/dev/null"], repo), secret);
    assert.equal(diffOutsideArg(["diff", "--stat", secret, "/dev/null"], repo), secret);
    assert.equal(diffOutsideArg(["diff", "--", "file.txt"], repo), null);
    assert.equal(diffOutsideArg(["diff", "--no-index", "file.txt", "file.txt"], repo), "--no-index");
    assert.equal(diffOutsideArg(["log", "-1", secret], repo), null);
    // An option's value is not a path, but a word after an option whose value is optional is.
    assert.equal(diffOutsideArg(["diff", "-S", secret, "--", "file.txt"], repo), null);
    assert.equal(diffOutsideArg(["diff", "--src-prefix", secret, "--", "file.txt"], repo), null);
    assert.equal(diffOutsideArg(["diff", "-S", "x", secret, "/dev/null"], repo), secret);
    assert.equal(diffOutsideArg(["diff", "-U", secret, "/dev/null"], repo), secret);
    assert.equal(diffOutsideArg(["diff", "--relative", secret, "/dev/null"], repo), secret);
    // After `--end-of-options` a word spelled like an option is a path, so it does not hide the next one.
    assert.equal(diffOutsideArg(["diff", "--end-of-options", "-S", secret], dir), secret);
    assert.equal(diffOutsideArg(["diff", "--end-of-options", "-S", secret], repo), secret);
    assert.equal(diffOutsideArg(["diff", "--src-prefix", "--end-of-options", "--no-index", "file.txt", "file.txt"], repo), "--no-index");
    assert.equal(diffOutsideArg(["diff"], dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
