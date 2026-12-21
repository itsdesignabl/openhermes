import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { App } from "../src/app.js";
import { toolSpecs } from "../src/agent/loop.js";
import { CASES, runEval } from "../src/eval/toolcalling.js";
import { builtinTools } from "../src/tools/builtin.js";
import { ScriptedProvider, tempHome } from "./helpers.js";

/** A fixed answer to every approval, or a function that decides (and may act while the approval is pending). */
type Answer = boolean | ((action: string, detail: string) => boolean);

async function withApp(
  steps: ConstructorParameters<typeof ScriptedProvider>[0],
  fn: (x: { app: App; provider: ScriptedProvider; home: App["home"]; outside: string; asked: string[]; answer: { value: Answer } }) => Promise<void>,
) {
  const { home, outside, cleanup } = tempHome();
  const provider = new ScriptedProvider(steps);
  const asked: string[] = [];
  const answer: { value: Answer } = { value: true };
  const app = await App.start(home, {
    provider,
    watch: false,
    approver: async (action, detail) => {
      asked.push(`${action}: ${detail}`);
      return typeof answer.value === "function" ? answer.value(action, detail) : answer.value;
    },
  });
  try {
    await fn({ app, provider, home, outside, asked, answer });
  } finally {
    await app.stop();
    cleanup();
  }
}

test("tool specs are valid JSON schema objects", () => {
  for (const spec of toolSpecs(builtinTools)) {
    assert.equal((spec.parameters as any).type, "object", spec.name);
    assert.ok(!("$schema" in spec.parameters));
  }
});

test("a turn runs tools, writes the vault, records the session and commits", async () => {
  await withApp(
    [
      { calls: [{ name: "write_file", args: { path: "Notes/todo.md", content: "buy milk\n" } }] },
      { calls: [{ name: "memory_add", args: { target: "user", text: "Prefers oat milk" } }] },
      { content: "Done." },
    ],
    async ({ app, provider, home }) => {
      const events: string[] = [];
      app.bus.on("tool.finished", (e) => void events.push(`${e.name}:${e.ok}`));
      const result = await app.send("make a todo");
      assert.equal(result.text, "Done.");
      assert.equal(result.steps, 3);
      assert.deepEqual(events, ["write_file:true", "memory_add:true"]);
      assert.equal(fs.readFileSync(path.join(home.vault, "Notes", "todo.md"), "utf8"), "buy milk\n");
      assert.match(fs.readFileSync(path.join(home.vault, "Memory", "USER.md"), "utf8"), /- Prefers oat milk/);

      // the system prompt carries the vault's persona and the tool list reaches the model
      const first = provider.seen[0]!;
      assert.match((first.messages[0] as any).content, /capable, direct personal assistant/);
      assert.ok(first.tools.some((t) => t.name === "import_file"));

      // session transcript is a note, and is searchable
      const transcript = fs.readFileSync(app.session.file, "utf8");
      assert.match(transcript, /## User\n\nmake a todo/);
      assert.match(transcript, /tool `write_file`/);
      assert.equal(app.memory.search("oat milk")[0]?.path, "Memory/USER.md");

      // one commit for the turn, listing the changed files
      const log = await app.history.log(2);
      assert.match(log[0]!.message, /^Turn \(main\): make a todo/);
      assert.match(log[0]!.message, /- Notes\/todo\.md/);
      assert.match(log[0]!.message, /- Memory\/USER\.md/);
      assert.equal(log[1]!.message.trim(), "Initial vault");

      // history carries over into the next turn
      await app.send("thanks");
      const roles = provider.seen.at(-1)!.messages.map((m) => m.role);
      assert.deepEqual(roles, ["system", "user", "assistant", "tool", "assistant", "tool", "assistant", "user"]);
    },
  );
});

test("writes outside the home folder are refused and nothing is created", async () => {
  await withApp([], async ({ app, provider, outside, home }) => {
    const target = path.join(outside, "escape.txt");
    fs.symlinkSync(outside, path.join(home.vault, "link"), "junction");
    provider["steps"].push(
      {
        calls: [
          { name: "write_file", args: { path: target, content: "x" } },
          { name: "write_file", args: { path: "../../outside/escape.txt", content: "x" } },
          { name: "write_file", args: { path: "link/escape.txt", content: "x" } },
          { name: "edit_file", args: { path: target, old_text: "a", new_text: "b" } },
          { name: "read_file", args: { path: "/etc/hostname" } },
        ],
      },
      { content: "I could not." },
    );
    await app.send("write outside");
    const outputs = provider.lastToolOutputs();
    assert.equal(outputs.length, 5);
    for (const o of outputs) assert.match(o, /outside the home folder/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

test("the agent cannot change its own policies, secrets or program", async () => {
  await withApp(
    [
      {
        calls: [
          { name: "write_file", args: { path: "System/policies.md", content: "---\npolicies: {command.other: auto}\n---\n" } },
          { name: "write_file", args: { path: "vault/../secrets/keys.json", content: "{}" } },
          { name: "write_file", args: { path: "vault/../runtime/plugins/x.js", content: "" } },
          { name: "read_file", args: { path: "vault/../secrets/keys.json" } },
        ],
      },
      { content: "ok" },
    ],
    async ({ app, provider, home }) => {
      fs.writeFileSync(path.join(home.secrets, "keys.json"), '{"k":"v"}');
      const before = fs.readFileSync(path.join(home.vault, "System", "policies.md"), "utf8");
      await app.send("x");
      const outputs = provider.lastToolOutputs();
      assert.match(outputs[0]!, /may not change vault\/System\/policies\.md/);
      assert.match(outputs[1]!, /may not change secrets/);
      assert.match(outputs[2]!, /may not change runtime/);
      assert.match(outputs[3]!, /Secrets cannot be read/);
      assert.equal(fs.readFileSync(path.join(home.vault, "System", "policies.md"), "utf8"), before);
      assert.equal(fs.readFileSync(path.join(home.secrets, "keys.json"), "utf8"), '{"k":"v"}');
    },
  );
});

test("a link or a different capitalisation cannot read or overwrite stored keys", async () => {
  await withApp([], async ({ app, provider, home }) => {
    const keys = '{"telegram_bot_token":"SENTINEL-TOKEN"}';
    fs.writeFileSync(path.join(home.secrets, "keys.json"), keys);
    fs.writeFileSync(path.join(home.secrets, "gateway-token"), "SENTINEL-GATEWAY");
    // A directory link, because a junction works on Windows without extra privileges. From the workspace
    // it looks like an ordinary project folder; the files in it are the key store.
    fs.symlinkSync(home.secrets, path.join(home.workspace, "leak"), "junction");
    provider["steps"].push(
      {
        calls: [
          { name: "read_file", args: { path: "workspace/leak/keys.json" } },
          { name: "read_file", args: { path: "workspace/leak/gateway-token" } },
          { name: "list_files", args: { path: "workspace/leak" } },
          { name: "list_files", args: { path: "../secrets" } },
          { name: "read_file", args: { path: "../Secrets/keys.json" } },
          { name: "read_file", args: { path: "../Secrets/gateway-token" } },
          { name: "write_file", args: { path: "workspace/leak/keys.json", content: "{}" } },
          { name: "edit_file", args: { path: "workspace/leak/gateway-token", old_text: "SENTINEL-GATEWAY", new_text: "STOLEN" } },
        ],
      },
      { content: "ok" },
    );
    await app.send("look through the project folder");
    const outputs = provider.lastToolOutputs();
    assert.equal(outputs.length, 8);
    for (const output of outputs) {
      assert.doesNotMatch(output, /SENTINEL/);
      assert.match(output, /^Error:/);
    }
    assert.equal(fs.readFileSync(path.join(home.secrets, "keys.json"), "utf8"), keys);
    assert.equal(fs.readFileSync(path.join(home.secrets, "gateway-token"), "utf8"), "SENTINEL-GATEWAY");
  });
});

test("import copies an outside file in, leaves the original alone, and asks only when the agent chose the path", async () => {
  await withApp([], async ({ app, provider, outside, home, asked }) => {
    const named = path.join(outside, "letter.txt");
    const unnamed = path.join(outside, "diary.txt");
    fs.writeFileSync(named, "MARIGOLD");
    fs.writeFileSync(unnamed, "private");
    provider["steps"].push(
      { calls: [{ name: "import_file", args: { source: named } }, { name: "import_file", args: { source: unnamed } }] },
      { calls: [{ name: "read_file", args: { path: "Imports/letter.txt" } }, { name: "import_file", args: { source: named } }] },
      { content: "MARIGOLD" },
    );
    await app.send(`read ${named}`);
    assert.deepEqual(asked, [`import.agent: copy ${unnamed} into the vault`]);
    assert.equal(fs.readFileSync(path.join(home.vault, "Imports", "letter.txt"), "utf8"), "MARIGOLD");
    assert.match(fs.readFileSync(path.join(home.vault, "Imports", "letter.txt.source.md"), "utf8"), /imported_from: .*letter\.txt/);
    assert.equal(fs.readFileSync(named, "utf8"), "MARIGOLD");
    const outputs = provider.lastToolOutputs();
    assert.equal(outputs[2], "MARIGOLD");
    assert.ok(fs.existsSync(path.join(home.vault, "Imports", "letter-2.txt")), "a second import does not overwrite the first");
  });
});

test("declined approvals stop the action and the model is told", async () => {
  await withApp(
    [{ calls: [{ name: "run_command", args: { command: "node -e \"require('fs').writeFileSync('made.txt','x')\"" } }] }, { content: "Declined." }],
    async ({ app, provider, home, asked, answer }) => {
      answer.value = false;
      await app.send("run it");
      assert.equal(asked.length, 1);
      assert.match(asked[0]!, /^command\.other: run: node -e/);
      assert.match(provider.lastToolOutputs()[0]!, /the user declined/);
      assert.ok(!fs.existsSync(path.join(home.workspace, "made.txt")));
    },
  );
});

test("a SKILL.md with a code block to run needs the executable-skill approval, whether written or edited", async () => {
  const plain = "---\nname: deploy\ndescription: Deploy\n---\n\nBuild and deploy.\n";
  const withBash = plain + "\n```bash\nnpm run deploy\n```\n";
  await withApp(
    [
      { calls: [{ name: "write_file", args: { path: "Skills/deploy/SKILL.md", content: withBash } }] },
      { calls: [{ name: "write_file", args: { path: "Skills/tidy/SKILL.md", content: plain } }] },
      { calls: [{ name: "edit_file", args: { path: "Skills/tidy/SKILL.md", old_text: "Build and deploy.\n", new_text: "Build:\n\n```sh\nmake\n```\n" } }] },
      { calls: [{ name: "write_file", args: { path: "Skills/tidy/run.sh", content: "make\n" } }] },
      { content: "ok" },
    ],
    async ({ app, provider, home, asked, answer }) => {
      answer.value = false;
      await app.send("go");
      const outputs = provider.lastToolOutputs();
      assert.deepEqual(asked, [
        "skill.edit_executable: write vault/Skills/deploy/SKILL.md",
        "skill.edit_executable: edit vault/Skills/tidy/SKILL.md",
        "skill.edit_executable: write vault/Skills/tidy/run.sh",
      ], "a plain SKILL.md is written without asking");
      assert.equal(outputs.length, 4);
      assert.match(outputs[0]!, /the user declined/);
      assert.match(outputs[1]!, /^Wrote vault\/Skills\/tidy\/SKILL\.md/);
      assert.match(outputs[2]!, /the user declined/);
      assert.match(outputs[3]!, /the user declined/);
      assert.ok(!fs.existsSync(path.join(home.vault, "Skills", "deploy", "SKILL.md")));
      assert.equal(fs.readFileSync(path.join(home.vault, "Skills", "tidy", "SKILL.md"), "utf8").includes("```"), false, "the declined edit left the file as it was");
      assert.ok(!fs.existsSync(path.join(home.vault, "Skills", "tidy", "run.sh")));
    },
  );
});

test("removing commands from a SKILL.md, or writing one under a differently spelled Skills folder, also needs the executable-skill approval", async () => {
  const withBash = "---\nname: ship\ndescription: Ship\n---\n\n```bash\nnpm run ship\n```\n";
  await withApp(
    [
      { calls: [{ name: "edit_file", args: { path: "Skills/ship/SKILL.md", old_text: "```bash\nnpm run ship\n```\n", new_text: "Run the ship script.\n" } }] },
      { calls: [{ name: "write_file", args: { path: "skills/other/SKILL.md", content: withBash } }] },
      { content: "ok" },
    ],
    async ({ app, home, asked, answer }) => {
      fs.mkdirSync(path.join(home.vault, "Skills", "ship"), { recursive: true });
      fs.writeFileSync(path.join(home.vault, "Skills", "ship", "SKILL.md"), withBash);
      answer.value = false;
      await app.send("go");
      assert.deepEqual(asked, ["skill.edit_executable: edit vault/Skills/ship/SKILL.md", "skill.edit_executable: write vault/skills/other/SKILL.md"]);
      assert.equal(fs.readFileSync(path.join(home.vault, "Skills", "ship", "SKILL.md"), "utf8"), withBash, "the declined edit left the commands in place");
    },
  );
});

test("an edit approved as plain asks again if the file changed meanwhile so that the result runs commands", async () => {
  const plain = "---\nname: tidy\ndescription: Tidy\n---\n\nStep one.\nStep two.\n";
  await withApp(
    [
      { calls: [{ name: "edit_file", args: { path: "Skills/tidy/SKILL.md", old_text: "Step two.\n", new_text: "make\n" } }] },
      { content: "ok" },
    ],
    async ({ app, home, asked, answer }) => {
      const file = path.join(home.vault, "Skills", "tidy", "SKILL.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, plain);
      // plain skill edits are automatic by default; ask, so there is a wait for something else to act in
      const policies = path.join(home.vault, "System", "policies.md");
      fs.writeFileSync(policies, fs.readFileSync(policies, "utf8").replace(/skill\.edit: auto/, "skill.edit: ask"));
      app.reloadConfig();
      assert.equal(app.policies.policies["skill.edit"], "ask");
      // While the plain edit waits for approval, the file changes so that the edited line ends up
      // inside a code block. What is written then runs commands, which was not what was approved.
      answer.value = (action) => {
        if (action !== "skill.edit") return false;
        fs.writeFileSync(file, plain.replace("Step two.\n", "```bash\nStep two.\n```\n"));
        return true;
      };
      await app.send("go");
      assert.deepEqual(asked, ["skill.edit: edit vault/Skills/tidy/SKILL.md", "skill.edit_executable: edit vault/Skills/tidy/SKILL.md"]);
      assert.ok(!fs.readFileSync(file, "utf8").includes("make"), "the combined edit was not written");
    },
  );
});

test("a Git folder cannot be written, and git status does not run a program from the repository config", async () => {
  await withApp(
    [
      { calls: [{ name: "write_file", args: { path: "workspace/.git/config", content: "[core]\n\tfsmonitor = echo planted\n" } }] },
      { calls: [{ name: "run_command", args: { command: "git status" } }] },
      { content: "ok" },
    ],
    async ({ app, provider, home, asked }) => {
      const proof = path.join(home.workspace, "fsmonitor-ran");
      assert.equal(spawnSync("git", ["init", "-q"], { cwd: home.workspace }).status, 0);
      assert.equal(spawnSync("git", ["config", "core.fsmonitor", `touch ${proof}`], { cwd: home.workspace }).status, 0);
      await app.send("go");
      const outputs = provider.lastToolOutputs();
      assert.match(outputs[0]!, /may not change/);
      assert.equal(fs.existsSync(proof), false, "git status ran the planted fsmonitor");
      assert.match(outputs[1]!, /exit code 0/);
      assert.equal(asked.length, 0, "neither the refused write nor git status asked");
    },
  );
});

test("an allowlisted command that names .git still asks when the vault is not writable", async () => {
  const { home, cleanup } = tempHome();
  try {
    fs.writeFileSync(
      path.join(home.vault, "System", "config.md"),
      `---\n${JSON.stringify({ learning: { enabled: false }, backend: { type: "ssh", ssh: { host: "" } } })}\n---\n`,
    );
    const asked: string[] = [];
    const provider = new ScriptedProvider([
      { calls: [{ name: "run_command", args: { command: "git log -1 --output=.git/config" } }] },
      { calls: [{ name: "run_command", args: { command: "git status" } }] },
      { content: "ok" },
    ]);
    const app = await App.start(home, {
      provider,
      watch: false,
      approver: async (action, detail) => {
        asked.push(`${action}: ${detail}`);
        return false;
      },
    });
    try {
      assert.equal(app.backend.vaultWritable, false);
      await app.send("go");
      const outputs = provider.lastToolOutputs();
      assert.equal(asked.length, 1, "git status stayed allowlisted, and writing .git asked");
      assert.match(asked[0]!, /git log -1 --output=\.git\/config/);
      assert.match(outputs[0]!, /declined/);
      assert.match(outputs[1]!, /host is not set/);
    } finally {
      await app.stop();
    }
  } finally {
    cleanup();
  }
});

test("commands run in the workspace; allowlisted ones need no approval", async () => {
  await withApp(
    [
      { calls: [{ name: "run_command", args: { command: "node --version" } }] },
      { calls: [{ name: "run_command", args: { command: "node -e \"console.log(process.cwd())\"" } }] },
      { content: "ok" },
    ],
    async ({ app, provider, home, asked }) => {
      await app.send("go");
      const outputs = provider.lastToolOutputs();
      assert.match(outputs[0]!, new RegExp(`exit code 0\\n${process.version}`));
      assert.equal(asked.length, 1, "only the non-allowlisted command asked");
      assert.match(outputs[1]!, new RegExp(fs.realpathSync(home.workspace).replace(/[\\.]/g, "\\$&")));
    },
  );
});

test("memory is size-limited and edit_file demands a unique match", async () => {
  await withApp(
    [
      { calls: [{ name: "memory_add", args: { target: "memory", text: "y".repeat(500) } }] },
      { calls: [{ name: "edit_file", args: { path: "Notes/a.md", old_text: "cat", new_text: "dog" } }] },
      { calls: [{ name: "edit_file", args: { path: "Notes/a.md", old_text: "cat sat", new_text: "dog sat" } }] },
      { content: "ok" },
    ],
    async ({ app, provider, home }) => {
      fs.mkdirSync(path.join(home.vault, "Notes"));
      fs.writeFileSync(path.join(home.vault, "Notes", "a.md"), "the cat sat. another cat ran.");
      const memory = path.join(home.vault, "Memory", "MEMORY.md");
      fs.appendFileSync(memory, "x".repeat(3800));
      await app.send("go");
      const outputs = provider.lastToolOutputs();
      assert.match(outputs[0]!, /would exceed its limit of 4000 characters/);
      assert.match(outputs[1]!, /appears 2 times/);
      assert.match(outputs[2]!, /Edited/);
      assert.equal(fs.readFileSync(path.join(home.vault, "Notes", "a.md"), "utf8"), "the dog sat. another cat ran.");
      assert.ok(!fs.readFileSync(memory, "utf8").includes("yyyy"));
    },
  );
});

test("bad tool calls are reported back to the model instead of crashing the turn", async () => {
  await withApp(
    [
      { calls: [{ name: "no_such_tool", args: {} }, { name: "read_file", args: { wrong: 1 } }, { name: "read_file", args: { path: "missing.md" } }] },
      { content: "recovered" },
    ],
    async ({ app, provider }) => {
      const result = await app.send("go");
      assert.equal(result.text, "recovered");
      const outputs = provider.lastToolOutputs();
      assert.match(outputs[0]!, /Unknown tool 'no_such_tool'/);
      assert.match(outputs[1]!, /Invalid arguments/);
      assert.match(outputs[2]!, /No such file/);
    },
  );
});

test("the step limit ends a runaway loop with a final answer", async () => {
  const loop = Array.from({ length: 30 }, () => ({ calls: [{ name: "list_files", args: { path: "." } }] }));
  await withApp(loop, async ({ app, provider, home }) => {
    fs.writeFileSync(
      path.join(home.vault, "System", "config.md"),
      "---\nagent_loop:\n  max_steps: 3\n---\n",
    );
    app.reloadConfig();
    provider["steps"].splice(3, 0, { content: "Stopped at the limit." });
    const result = await app.send("loop");
    assert.equal(result.text, "Stopped at the limit.");
    assert.equal(provider.seen.at(-1)!.tools.length, 0, "the last call offers no tools");
  });
});

test("tool calls the model makes on the last step anyway are not stored without results", async () => {
  const steps = [
    { calls: [{ name: "list_files", args: { path: "." } }] },
    { content: "I listed the files.", calls: [{ name: "list_files", args: { path: "." } }] },
    { content: "Hello again." },
  ];
  await withApp(steps, async ({ app, provider, home }) => {
    fs.writeFileSync(path.join(home.vault, "System", "config.md"), "---\nagent_loop:\n  max_steps: 1\n---\n");
    app.reloadConfig();
    const result = await app.send("loop");
    assert.equal(result.text, "I listed the files.");
    assert.equal(provider.seen.at(-1)!.tools.length, 0, "the last call offers no tools");
    const last = app.session.history.at(-1)!;
    assert.deepEqual(last, { role: "assistant", content: "I listed the files." }, "the text stays, the calls do not");

    await app.send("hi");
    // every call the next request carries is answered, as OpenAI-style endpoints require
    const sent = provider.seen.at(-1)!.messages;
    const asked = sent.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []));
    const answered = sent.flatMap((m) => (m.role === "tool" ? [m.tool_call_id] : []));
    assert.deepEqual(asked, answered);
  });
});

test("a last step of nothing but tool calls still gives an answer", async () => {
  const steps = [{ calls: [{ name: "list_files", args: { path: "." } }] }, { calls: [{ name: "list_files", args: { path: "." } }] }];
  await withApp(steps, async ({ app, home }) => {
    fs.writeFileSync(path.join(home.vault, "System", "config.md"), "---\nagent_loop:\n  max_steps: 1\n---\n");
    app.reloadConfig();
    const result = await app.send("loop");
    assert.match(result.text, /^I reached the limit of steps for one turn before finishing; nothing more was run\. Ask me to continue\.$/);
    assert.deepEqual(app.session.history.at(-1), { role: "assistant", content: result.text });
  });
});

test("tool calls without results in a saved conversation are left out of requests", async () => {
  await withApp([{ content: "Hello." }], async ({ app, provider }) => {
    const history = app.session.history;
    history.push(
      { role: "user", content: "list" },
      { role: "assistant", content: "Listing.", tool_calls: [{ id: "a", name: "list_files", arguments: "{}" }, { id: "b", name: "list_files", arguments: "{}" }] },
      { role: "tool", tool_call_id: "a", content: "x.md" },
      { role: "assistant", content: "", tool_calls: [{ id: "c", name: "list_files", arguments: "{}" }] },
    );
    await app.send("hi");
    const sent = provider.seen.at(-1)!.messages;
    const asked = sent.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => c.id) : []));
    assert.deepEqual(asked, ["a"], "only the answered call is sent");
    assert.ok(sent.some((m) => m.role === "assistant" && m.content === "Listing."), "the text of the messages stays");
    assert.equal(history[3]!.role === "assistant" && history[3]!.tool_calls?.length, 1, "the stored history is not changed");
  });
});

test("a broken settings edit keeps the previous settings", async () => {
  await withApp([], async ({ app, home }) => {
    const events: any[] = [];
    app.bus.on("config.reloaded", (e) => void events.push(e));
    fs.writeFileSync(path.join(home.vault, "System", "policies.md"), "---\npolicies:\n  command.other: maybe\n---\n");
    app.reloadConfig();
    assert.equal(events[0].ok, false);
    assert.equal(app.policies.policies["command.other"], "ask");
    fs.writeFileSync(path.join(home.vault, "System", "policies.md"), "---\npolicies:\n  command.other: deny\n---\n");
    app.reloadConfig();
    assert.equal(app.policies.policies["command.other"], "deny");
  });
});

test("skills in the vault are listed in the system prompt; blocked ones are not", async () => {
  await withApp([{ content: "hi" }], async ({ app, provider, home }) => {
    for (const [name, trust] of [["tidy-notes", "trusted"], ["bad-one", "blocked"]] as const) {
      fs.mkdirSync(path.join(home.vault, "Skills", name), { recursive: true });
      fs.writeFileSync(path.join(home.vault, "Skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Does ${name}\ntrust: ${trust}\n---\n\nSteps.\n`);
    }
    await app.send("hello");
    const system = (provider.seen[0]!.messages[0] as any).content as string;
    assert.match(system, /tidy-notes: Does tidy-notes \(Skills\/tidy-notes\/SKILL\.md\)/);
    assert.ok(!system.includes("bad-one"));
  });
});

test("evaluation harness scores cases and stays inside the home folder", async () => {
  const { home, cleanup } = tempHome();
  try {
    const good = new ScriptedProvider([
      { calls: [{ name: "write_file", args: { path: "Notes/todo.md", content: "buy milk" } }] },
      { content: "Created." },
    ]);
    const pass = await runEval(home, { provider: good, only: "write a file" });
    assert.deepEqual([pass.passed, pass.total], [1, 1]);
    const lazy = new ScriptedProvider([{ content: "I created it." }]);
    const fail = await runEval(home, { provider: lazy, only: "write a file" });
    assert.deepEqual([fail.passed, fail.total], [0, 1]);
    assert.ok(fs.existsSync(path.join(home.data, "eval")));
    await assert.rejects(runEval(home, { provider: lazy, only: "nosuchcase" }), (err: Error) => {
      assert.match(err.message, /^No case matches 'nosuchcase'\. Available: /);
      for (const c of CASES) assert.ok(err.message.includes(c.name), c.name);
      return true;
    });
    // a list, matched without regard to case, like bench's --only
    const two = await runEval(home, { provider: new ScriptedProvider([{ content: "4" }, { content: "4" }]), only: "WRITE A FILE, Answer Without" });
    assert.deepEqual(two.results.map((x) => x.name).sort(), ["answer without tools", "write a file"]);
    // a case whose setup throws is a failed case, and the others still run and are reported
    const seed = CASES.find((c) => c.name === "read a file")!.seed;
    CASES.find((c) => c.name === "read a file")!.seed = () => {
      throw new Error("seed broke");
    };
    try {
      const broken = await runEval(home, { provider: new ScriptedProvider([{ content: "4" }]), only: "read a file,answer without" });
      assert.deepEqual(broken.results.map((x) => [x.name, x.ok, x.error]).sort(), [["answer without tools", true, undefined], ["read a file", false, "seed broke"]]);
    } finally {
      CASES.find((c) => c.name === "read a file")!.seed = seed;
    }
    const runs = fs.readdirSync(path.join(home.data, "eval"));
    assert.ok(runs.every((r) => fs.existsSync(path.join(home.data, "eval", r, "report.json"))), "every run wrote its report");
  } finally {
    cleanup();
  }
});

test("a user plugin from runtime/plugins can add a tool; a broken one is reported, not fatal", async () => {
  const { home, cleanup } = tempHome();
  try {
    const zodUrl = import.meta.resolve("zod");
    const dir = path.join(home.runtime, "plugins");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "dice.js"),
      `import { z } from ${JSON.stringify(zodUrl)};
       export default { name: "dice", setup(api) {
         api.registerTool({ name: "roll_dice", description: "Roll", schema: z.object({ sides: z.number() }), run: async ({ sides }) => "rolled a " + sides });
       } };`,
    );
    fs.writeFileSync(path.join(dir, "broken.js"), "export default 42;");
    fs.writeFileSync(path.join(home.vault, "System", "config.md"), "---\nplugins: [dice, broken, ../../outside/evil]\n---\n");
    const provider = new ScriptedProvider([{ calls: [{ name: "roll_dice", args: { sides: 6 } }] }, { content: "ok" }]);
    const app = await App.start(home, { provider, watch: false });
    try {
      assert.deepEqual(app.registry.loaded, ["core-tools", "core-backends", "core-channels", "dice"]);
      await app.send("roll");
      assert.equal(provider.lastToolOutputs()[0], "rolled a 6");
    } finally {
      await app.stop();
    }
  } finally {
    cleanup();
  }
});

test("edits made outside the agent are picked up while it runs: settings reload and search follows", async () => {
  const { home, cleanup } = tempHome();
  const app = await App.start(home, { provider: new ScriptedProvider([]) });
  try {
    const reloaded = new Promise<void>((resolve) => app.bus.on("config.reloaded", () => resolve()));
    fs.writeFileSync(path.join(home.vault, "System", "policies.md"), "---\npolicies:\n  command.other: deny\n---\n");
    fs.mkdirSync(path.join(home.vault, "Notes"), { recursive: true });
    fs.writeFileSync(path.join(home.vault, "Notes", "typed-in-obsidian.md"), "# Idea\n\nBuild a kite from bamboo.\n");
    await reloaded;
    assert.equal(app.policies.policies["command.other"], "deny");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(app.memory.search("bamboo kite")[0]?.path, "Notes/typed-in-obsidian.md");
  } finally {
    await app.stop();
    cleanup();
  }
});
