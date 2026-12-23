import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { gitSafetyDockerArgs, withGitSafety } from "../src/backend/git-safety.js";
import { LocalBackend } from "../src/backend/local.js";
import { SshBackend } from "../src/backend/ssh.js";
import { ConfigSchema } from "../src/kernel/config.js";
import { tempHome } from "./helpers.js";

const hasGit = spawnSync("git", ["--version"]).status === 0;

/** Sets environment variables for the length of `fn`, then puts back what was there. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("the Git overrides are added after the GIT_CONFIG_* entries the environment already has", () => {
  const env = withGitSafety({ PATH: "/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: "x" }, "linux");
  assert.deepEqual(env, {
    PATH: "/bin",
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "http.proxy",
    GIT_CONFIG_VALUE_0: "x",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "",
    GIT_CONFIG_KEY_2: "diff.external",
    GIT_CONFIG_VALUE_2: "",
    GIT_CONFIG_KEY_3: "core.hooksPath",
    GIT_CONFIG_VALUE_3: "/dev/null",
  });
  // no count, or one that is not a number, starts at 0
  for (const count of [undefined, "", "lots"]) {
    const e = withGitSafety(count === undefined ? {} : { GIT_CONFIG_COUNT: count }, "linux");
    assert.equal(e.GIT_CONFIG_COUNT, "3");
    assert.equal(e.GIT_CONFIG_KEY_0, "core.fsmonitor");
  }
  assert.equal(withGitSafety({}, "win32").GIT_CONFIG_VALUE_2, "NUL", "hooks point at a path with no hooks in it");
  // the container does not inherit this environment, so its list starts at 0 and uses a Linux path
  assert.deepEqual(gitSafetyDockerArgs(), ["-e", "GIT_CONFIG_KEY_0=core.fsmonitor", "-e", "GIT_CONFIG_VALUE_0=", "-e", "GIT_CONFIG_KEY_1=diff.external", "-e", "GIT_CONFIG_VALUE_1=", "-e", "GIT_CONFIG_KEY_2=core.hooksPath", "-e", "GIT_CONFIG_VALUE_2=/dev/null", "-e", "GIT_CONFIG_COUNT=3"]);
});

test("a local command keeps the environment's own Git settings and gets the overrides", { skip: hasGit ? false : "git is not installed" }, async () => {
  const { home, cleanup } = tempHome();
  try {
    const result = await withEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: "http://proxy.example:3128" }, () =>
      new LocalBackend(home).run("git config --get http.proxy && git config --get core.fsmonitor && echo end", 30),
    );
    assert.deepEqual(result, { code: 0, output: "http://proxy.example:3128\n\nend" });
  } finally {
    cleanup();
  }
});

test("a hook planted in the repository does not run for a local command", { skip: !hasGit ? "git is not installed" : process.platform === "win32" ? "the hook is a POSIX shell script" : false }, async () => {
  const { home, cleanup } = tempHome();
  try {
    const repo = home.workspace;
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo }).status, 0, args.join(" "));
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "start");
    const proof = path.join(home.root, "hook-ran");
    fs.writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${proof}'\n`, { mode: 0o755 });
    // the hook does run for a plain git, so its absence below is the override's doing
    git("checkout", "-q", "-b", "plain");
    assert.ok(fs.existsSync(proof), "the planted hook runs without the overrides");
    fs.rmSync(proof);
    const result = await new LocalBackend(home).run("git checkout -q -b other", 30);
    assert.equal(result.code, 0, result.output);
    assert.equal(fs.existsSync(proof), false, "the planted post-checkout hook ran");
  } finally {
    cleanup();
  }
});

test("an SSH command keeps the remote Git settings and does not run a planted fsmonitor", { skip: !hasGit ? "git is not installed" : process.platform === "win32" ? "the stand-in for ssh is a POSIX shell script" : false }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oh-ssh-git-safety-"));
  try {
    const workdir = path.join(dir, "work");
    fs.mkdirSync(workdir);
    const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: workdir }).status, 0, args.join(" "));
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "start");
    const proof = path.join(dir, "fsmonitor-ran");
    git("config", "core.fsmonitor", `touch '${proof}'`);
    git("status");
    assert.ok(fs.existsSync(proof), "the planted fsmonitor runs without the overrides");
    fs.rmSync(proof);

    const fake = path.join(dir, "fake-ssh.sh");
    fs.writeFileSync(fake, `#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n`, { mode: 0o755 });
    const ssh = new SshBackend(() => ConfigSchema.parse({ backend: { type: "ssh", ssh: { binary: fake, host: "build.example", workdir } } }));

    const status = await ssh.run("git status", 30);
    assert.equal(status.code, 0, status.output);
    assert.equal(fs.existsSync(proof), false, "git status on the SSH machine ran the planted fsmonitor");

    const kept = await withEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.proxy", GIT_CONFIG_VALUE_0: "http://proxy.example:3128" }, () =>
      ssh.run("git config --get http.proxy && git config --get core.fsmonitor && echo end", 30),
    );
    assert.deepEqual(kept, { code: 0, output: "http://proxy.example:3128\n\nend" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
