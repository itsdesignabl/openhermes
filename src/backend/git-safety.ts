/**
 * Git reads programs out of a repository's own config (`core.fsmonitor`, `diff.external`, hooks) and runs
 * them during ordinary commands such as `git status`. Those commands are on the starter allowlist, so a
 * config planted in the workspace would run with no approval. These overrides are empty, which turns the
 * programs off for commands this process runs. A person's own terminal is unchanged.
 */
export const GIT_SAFETY_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "",
  GIT_CONFIG_KEY_1: "diff.external",
  GIT_CONFIG_VALUE_1: "",
  GIT_CONFIG_KEY_2: "core.hooksPath",
  GIT_CONFIG_VALUE_2: "",
};

/** `-e` pairs for `docker exec`, so the same overrides apply inside the sandbox. */
export function gitSafetyDockerArgs(): string[] {
  return Object.entries(GIT_SAFETY_ENV).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
}
