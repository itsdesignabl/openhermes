/**
 * Git reads programs out of a repository's own config and runs them during ordinary commands such as
 * `git status`, which is on the starter allowlist. These overrides turn some of them off for commands this
 * process runs, and for commands the SSH backend runs on the other machine: `core.fsmonitor`,
 * `diff.external` and hooks (pointed at a path with no hooks in it).
 * The wrapper in git-shim.ts adds `--no-textconv` and `--no-ext-diff` to diff commands, which turns off
 * `diff.<driver>.textconv` and `diff.<driver>.command`. That still leaves filters: `filter.<driver>.clean`
 * runs during `git status` and `git diff` too, and cannot be turned off without breaking Git LFS and
 * similar filters a person sets up in their own config. What stops a planted repository config is that
 * file tools may not write into `.git`, the wrapper refuses `--output` on those commands, and a
 * command that names `.git` is shown for approval even when it is otherwise allowlisted.
 * A person's own terminal is unchanged.
 */
export function gitSafetyOverrides(platform: NodeJS.Platform = process.platform): [key: string, value: string][] {
  return [
    ["core.fsmonitor", ""],
    ["diff.external", ""],
    // An empty path is not read the same way by every Git version; a path with no hooks in it is.
    ["core.hooksPath", platform === "win32" ? "NUL" : "/dev/null"],
  ];
}

/**
 * The environment with the overrides added after the `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` it already has
 * (devcontainers and CI pass proxy and CA settings this way), which are kept. A count that is not a number
 * is treated as 0.
 */
export function withGitSafety(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const raw = env.GIT_CONFIG_COUNT?.trim() ?? "";
  const count = /^\d+$/.test(raw) ? Number(raw) : 0;
  const out: NodeJS.ProcessEnv = { ...env };
  const overrides = gitSafetyOverrides(platform);
  overrides.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${count + i}`] = key;
    out[`GIT_CONFIG_VALUE_${count + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(count + overrides.length);
  return out;
}

/**
 * `-e` pairs for `docker exec`, so the same overrides apply inside the sandbox. The container does not
 * inherit this process's environment, so they start at index 0, and its paths are Linux ones.
 */
export function gitSafetyDockerArgs(): string[] {
  return Object.entries(withGitSafety({}, "linux")).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}

/** Quote a string for a POSIX shell. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Shell that applies {@link gitSafetyOverrides} on a POSIX remote, after any `GIT_CONFIG_*` that
 * machine's environment already has. The SSH backend uses this: the remote does not inherit this
 * process's environment, and there is no `docker exec -e` to pass the overrides in.
 */
export function posixGitSafetyPrefix(): string {
  const lines = [
    "oh_git_cfg=${GIT_CONFIG_COUNT:-0}",
    "case $oh_git_cfg in ''|*[!0-9]*) oh_git_cfg=0 ;; esac",
  ];
  for (const [key, value] of gitSafetyOverrides("linux")) {
    lines.push(`eval "export GIT_CONFIG_KEY_\${oh_git_cfg}=${shQuote(key)}"`);
    lines.push(`eval "export GIT_CONFIG_VALUE_\${oh_git_cfg}=${shQuote(value)}"`);
    lines.push("oh_git_cfg=$((oh_git_cfg+1))");
  }
  lines.push("export GIT_CONFIG_COUNT=$oh_git_cfg");
  return `${lines.join("\n")}\n`;
}
