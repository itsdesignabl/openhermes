import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { GIT_WRAPPER_SH, posixGitCommandPrefix, rewriteGitArgs } from "../src/backend/git-shim.js";
import { LocalBackend } from "../src/backend/local.js";
import { tempHome } from "./helpers.js";

const posix = process.platform !== "win32";

/** What the POSIX wrapper executes, one argument per line, using a stand-in for git. */
function wrappedArgs(args: string[]): string[] {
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
  ];
  for (const args of cases) {
    assert.deepEqual(wrappedArgs(args), rewriteGitArgs(args), args.join(" "));
  }
  assert.deepEqual(rewriteGitArgs(["log", "-p"]), ["log", "--no-textconv", "--no-ext-diff", "-p"]);
  assert.deepEqual(rewriteGitArgs(["status"]), ["status"]);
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
  } finally {
    cleanup();
  }
});
