import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { autostartStatus, describeVersion, setAutostart, update, versionInfo } from "../src/install.js";
import { Home } from "../src/kernel/home.js";
import { main } from "../src/main.js";
import { PACKAGE_FILES, PACKAGE_FOLDERS } from "../src/package-files.js";
import { extractZip, filesUnder, readZip, writeZip } from "../src/util/zip.js";
import { launcherPath, STARTER_NOTES, writeLauncher } from "../src/vault/layout.js";
import { tempHome } from "./helpers.js";

test("zip: what is written can be read back, and an entry outside the folder is refused", () => {
  const { outside, cleanup } = tempHome();
  try {
    const big = Buffer.alloc(50_000, "abc");
    const zip = writeZip([
      { name: "a.txt", data: Buffer.from("hello") },
      { name: "deep/er/ü.bin", data: big },
      { name: "empty", data: Buffer.alloc(0) },
    ]);
    assert.ok(zip.length < big.length, "repetitive data is compressed");
    assert.deepEqual(readZip(zip).map((e) => e.name), ["a.txt", "deep/er/ü.bin", "empty"]);
    const dest = path.join(outside, "out");
    assert.equal(extractZip(zip, dest), 3);
    assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "hello");
    assert.ok(fs.readFileSync(path.join(dest, "deep", "er", "ü.bin")).equals(big));
    assert.deepEqual([...filesUnder(dest)].map((e) => e.name), ["a.txt", "deep/er/ü.bin", "empty"]);

    const evil = writeZip([{ name: "../escaped.txt", data: Buffer.from("x") }]);
    assert.throws(() => extractZip(evil, path.join(outside, "jail")), /outside its folder/);
    assert.ok(!fs.existsSync(path.join(outside, "escaped.txt")));
    assert.throws(() => readZip(Buffer.from("not a zip at all, just some text")), /Not a zip/);
    const damaged = Buffer.from(zip);
    damaged[36] = damaged[36]! ^ 0xff;
    assert.throws(() => readZip(damaged));
  } finally {
    cleanup();
  }
});

test("launcher: prefers the Node.js in the home folder and is rewritten when out of date", () => {
  const { home, cleanup } = tempHome();
  try {
    const file = launcherPath(home);
    const body = fs.readFileSync(file, "utf8");
    assert.match(body, process.platform === "win32" ? /node\\node\.exe/ : /node\/bin\/node/);
    assert.match(body, /cli\.js/);
    fs.writeFileSync(file, "an old launcher");
    writeLauncher(home);
    assert.equal(fs.readFileSync(file, "utf8"), body);
  } finally {
    cleanup();
  }
});

test("package: the program folder has every doc the starter notes and the packaged text files point to", () => {
  // tests run from dist/test, two folders below the source tree
  const root = path.resolve(import.meta.dirname, "..", "..");
  for (const name of PACKAGE_FILES) assert.ok(fs.existsSync(path.join(root, name)), `${name} is in the source tree`);
  // Up to and including the extension, so a full stop after the name is not taken along; with / or \;
  // and not inside a web address, where docs/ is some other site's folder.
  const docs = (text: string) => (text.match(/(?<![\w/.:-])docs[/\\][\w-]+(?:[/\\][\w-]+)*\.\w+/g) ?? []).map((d) => d.replace(/\\/g, "/"));
  assert.deepEqual(docs("See docs/PLUGINS.md. Or docs\\INSTALL-WINDOWS.md, not https://example.com/docs/x.md"), ["docs/PLUGINS.md", "docs/INSTALL-WINDOWS.md"]);
  const markdown = PACKAGE_FILES.filter((f) => f.endsWith(".md"));
  const texts = [...Object.values(STARTER_NOTES), ...markdown.map((f) => fs.readFileSync(path.join(root, f), "utf8"))];
  const mentioned = new Set(texts.flatMap(docs));
  assert.ok(mentioned.has("docs/PLUGINS.md") && mentioned.has("docs/INSTALL-WINDOWS.md"));
  for (const doc of mentioned) assert.ok(PACKAGE_FILES.includes(doc), `${doc} is packaged`);

  // relative links inside the packaged Markdown files lead to something in the package
  const packaged = (rel: string) =>
    PACKAGE_FILES.includes(rel) || PACKAGE_FOLDERS.some((d) => rel.startsWith(`${d}/`) && fs.existsSync(path.join(root, rel)));
  let links = 0;
  for (const f of markdown) {
    for (const [, target] of fs.readFileSync(path.join(root, f), "utf8").matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target!)) continue;
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(f), target!));
      assert.ok(packaged(rel), `${f} links to ${target}, which is not in the package`);
      links++;
    }
  }
  assert.ok(links >= 4, "the README's and the plugin guide's links were found");
});

/** A stand-in release package whose program records how it was called. */
function fakePackage(version: string, cliBody?: string): Buffer {
  const cli = cliBody ?? `import fs from "node:fs";\nfs.appendFileSync(new URL("../../calls.txt", import.meta.url), process.argv.slice(2).join(" ") + "\\n");\n`;
  return writeZip([
    { name: "package.json", data: Buffer.from(JSON.stringify({ type: "module", version })) },
    { name: "release.json", data: Buffer.from(JSON.stringify({ version, commit: "abcdef1234" })) },
    { name: "dist/src/cli.js", data: Buffer.from(cli) },
    { name: "node_modules/lib/index.js", data: Buffer.from("export {};") },
    { name: "docs/PLUGINS.md", data: Buffer.from("# Plugins") },
  ]);
}

test("update: a package replaces the program, keeps what the user added, and leaves the vault alone", async () => {
  const { home, outside, cleanup } = tempHome();
  try {
    fs.writeFileSync(path.join(home.runtime, "package.json"), JSON.stringify({ version: "0.0.1" }));
    fs.mkdirSync(path.join(home.runtime, "dist"), { recursive: true });
    fs.writeFileSync(path.join(home.runtime, "dist", "old.js"), "old");
    fs.mkdirSync(path.join(home.runtime, "llama"));
    fs.writeFileSync(path.join(home.runtime, "llama", "server.bin"), "model server");
    fs.mkdirSync(path.join(home.runtime, "src"));
    fs.mkdirSync(path.join(home.runtime, "docs"));
    fs.writeFileSync(path.join(home.runtime, "docs", "PROPOSAL.md"), "only in a source tree");
    const soul = path.join(home.vault, "Agents", "main", "SOUL.md");
    fs.writeFileSync(soul, "my own personality");
    fs.writeFileSync(launcherPath(home), "stale");
    const zip = path.join(outside, "pkg.zip");
    fs.writeFileSync(zip, fakePackage("9.9.9"));

    const lines: string[] = [];
    const cwd = process.cwd();
    await update(home, { from: zip, log: (l) => lines.push(l) });
    assert.equal(process.cwd(), cwd, "the working folder is left alone when it is not inside the program folder");

    assert.equal(versionInfo(home.runtime).version, "9.9.9");
    assert.equal(describeVersion(versionInfo(home.runtime)), "OpenHermes 9.9.9 (release package, commit abcdef1)");
    assert.ok(!fs.existsSync(path.join(home.runtime, "dist", "old.js")), "old program files are gone");
    assert.equal(fs.readFileSync(path.join(home.runtime, "llama", "server.bin"), "utf8"), "model server");
    assert.ok(!fs.existsSync(path.join(home.runtime, "src")), "source folders are not carried into a package install");
    assert.deepEqual(fs.readdirSync(path.join(home.runtime, "docs")), ["PLUGINS.md"], "the docs come from the package");
    assert.ok(!fs.existsSync(`${home.runtime}.old`) && !fs.existsSync(`${home.runtime}.new`));
    assert.equal(fs.readFileSync(soul, "utf8"), "my own personality");
    // the new program was tried before the swap, then asked to finish the update
    const calls = fs.readFileSync(path.join(home.runtime, "calls.txt"), "utf8");
    assert.match(calls, /^version --home /m);
    assert.match(calls, /^post-update --home /m);
    assert.match(lines.join("\n"), /Now running OpenHermes 9\.9\.9/);
  } finally {
    cleanup();
  }
});

test("update: a package that does not start changes nothing", async () => {
  const { home, outside, cleanup } = tempHome();
  try {
    fs.writeFileSync(path.join(home.runtime, "package.json"), JSON.stringify({ version: "0.0.1" }));
    const broken = path.join(outside, "broken.zip");
    fs.writeFileSync(broken, fakePackage("9.9.9", "process.exit(3);\n"));
    await assert.rejects(update(home, { from: broken, log: () => {} }), /not a working OpenHermes release.*Nothing was changed/s);
    const empty = path.join(outside, "empty.zip");
    fs.writeFileSync(empty, writeZip([{ name: "readme.txt", data: Buffer.from("hi") }]));
    await assert.rejects(update(home, { from: empty, log: () => {} }), /Nothing was changed/);
    assert.equal(versionInfo(home.runtime).version, "0.0.1");
    assert.ok(!fs.existsSync(`${home.runtime}.new`));
  } finally {
    cleanup();
  }
});

test("autostart: can be switched on, reports which home it is for, and off again", { skip: !["win32", "linux"].includes(process.platform) }, () => {
  const { home, outside, cleanup } = tempHome();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(outside, "config");
  const o = { name: `OpenHermesTest${process.pid}` };
  try {
    assert.equal(autostartStatus(home, o).enabled, false);
    const on = setAutostart(home, true, o);
    assert.equal(on.enabled, true);
    assert.equal(on.forThisHome, true);
    assert.match(on.command, /gateway start --home/);
    assert.ok(on.command.includes(home.root));
    const other = tempHome();
    try {
      assert.equal(autostartStatus(other.home, o).forThisHome, false);
      // switching off another installation leaves this one's entry in place
      const left = setAutostart(other.home, false, o);
      assert.equal(left.enabled, true);
      assert.equal(left.forThisHome, false);
      assert.equal(autostartStatus(home, o).forThisHome, true);
    } finally {
      other.cleanup();
    }
    assert.equal(setAutostart(home, false, o).enabled, false);
    assert.equal(setAutostart(home, false, o).enabled, false, "switching it off twice is fine");
  } finally {
    try {
      setAutostart(home, false, o);
    } catch {}
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    cleanup();
  }
});

test("autostart on Linux: a home path with $, `, \\, a quote, a newline or % is escaped in the desktop file and still recognised", { skip: process.platform !== "linux" }, () => {
  const { outside, cleanup } = tempHome();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(outside, "config");
  const o = { name: `OpenHermesTest${process.pid}`, node: "/usr/bin/node", cli: "/opt/cli.js" };
  try {
    for (const name of ["$HOME", "back\\slash", "100%", "tick`s", 'say "hi"', "new\nline\tand tab", "all $HOME \\ % ` %f"]) {
      const home = new Home(path.join(outside, name, "oh"));
      const on = setAutostart(home, true, o);
      assert.equal(on.forThisHome, true, name);
      assert.equal(on.command, `"/usr/bin/node" "/opt/cli.js" gateway start --home "${home.root}"`);
      assert.equal(autostartStatus(new Home(path.join(outside, "oh")), o).forThisHome, false);
    }
    // an entry written by the old code, for a path with %% in it, is still recognised
    const legacy = new Home(path.join(outside, "50%%", "$x"));
    const file = path.join(outside, "config", "autostart", `${o.name.toLowerCase()}.desktop`);
    fs.writeFileSync(file, `[Desktop Entry]\nExec="/usr/bin/node" "/opt/cli.js" gateway start --home "${legacy.root.replace(/[\\$`]/g, "\\$&")}"\n`);
    assert.equal(autostartStatus(legacy, o).forThisHome, true);
    assert.equal(autostartStatus(legacy, o).command, `"/usr/bin/node" "/opt/cli.js" gateway start --home "${legacy.root}"`);
    setAutostart(new Home(path.join(outside, "all $HOME \\ % ` %f", "oh")), true, o);

    // the last entry, as the desktop-entry spec wants it: \\ for a backslash at the string level,
    // a backslash before $, ` and \ inside quotes, and %% for a literal %
    const exec = /^Exec=(.*)$/m.exec(fs.readFileSync(path.join(outside, "config", "autostart", `${o.name.toLowerCase()}.desktop`), "utf8"))![1];
    assert.equal(exec, `"/usr/bin/node" "/opt/cli.js" gateway start --home "${outside}/all \\\\$HOME \\\\\\\\ %% \\\\\` %%f/oh"`);
    setAutostart(new Home(path.join(outside, 'q"\n', "oh")), true, o);
    const quoted = /^Exec=(.*)$/m.exec(fs.readFileSync(file, "utf8"))![1];
    assert.equal(quoted, `"/usr/bin/node" "/opt/cli.js" gateway start --home "${outside}/q\\\\"\\n/oh"`);
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    cleanup();
  }
});

test("autostart off from another installation leaves the entry and says so", { skip: process.platform !== "linux" }, async () => {
  const a = tempHome();
  const b = tempHome();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(a.outside, "config");
  const lines: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => void lines.push(x.join(" "));
  try {
    await main(["autostart", "on", "--home", a.home.root]);
    assert.equal(await main(["autostart", "off", "--home", b.home.root]), 0);
    assert.equal(lines.at(-1), `The startup entry belongs to a different home folder (${a.home.root}); left as it is. To remove it, run \`openhermes autostart off --home '${a.home.root}'\`.`);
    await main(["autostart", "status", "--home", a.home.root]);
    assert.match(lines.at(-1)!, /^The gateway starts when you log in\./);
    await main(["autostart", "off", "--home", a.home.root]);
    assert.equal(lines.at(-1), "The gateway does not start when you log in.");
  } finally {
    console.log = log;
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    a.cleanup();
    b.cleanup();
  }
});

test("autostart off: an entry is this home's however the path is spelled, and a deleted home's entry is removed", { skip: process.platform !== "linux" }, async () => {
  const { outside, cleanup } = tempHome();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(outside, "config");
  const o = { name: `OpenHermesTest${process.pid}` };
  const lines: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => void lines.push(x.join(" "));
  try {
    // a $ in the path is escaped in the desktop file; off must still see the entry as its own
    const dollar = new Home(path.join(outside, "a$HOME", "oh"));
    fs.mkdirSync(dollar.runtime, { recursive: true });
    const on = setAutostart(dollar, true, o);
    assert.equal(on.forThisHome, true);
    assert.equal(on.home, dollar.root);
    assert.equal(setAutostart(dollar, false, o).enabled, false);

    // the same folder reached through a symbolic link
    fs.symlinkSync(path.join(outside, "a$HOME"), path.join(outside, "link"));
    setAutostart(dollar, true, o);
    assert.equal(setAutostart(new Home(path.join(outside, "link", "oh")), false, o).enabled, false);

    // a home whose program folder is away for a moment (during an update) keeps its entry
    const updating = new Home(path.join(outside, "updating"));
    fs.mkdirSync(updating.vault, { recursive: true });
    setAutostart(updating, true, o);
    const kept = setAutostart(new Home(path.join(outside, "other")), false, o);
    assert.equal(kept.enabled, true);
    assert.equal(kept.removedStale, undefined);
    assert.equal(autostartStatus(updating, o).forThisHome, true);

    // an entry for a home folder that was deleted is removed, and the user is told
    const gone = new Home(path.join(outside, "gone", "oh"));
    setAutostart(gone, true, o);
    const other = new Home(path.join(outside, "other"));
    const st = setAutostart(other, false, o);
    assert.equal(st.enabled, false);
    assert.equal(st.removedStale, gone.root);

    setAutostart(gone, true); // the name main uses, in the temporary config folder
    await main(["autostart", "off", "--home", other.root]);
    assert.equal(lines.at(-1), `Removed the startup entry for ${gone.root}, which no longer holds an OpenHermes installation.`);
  } finally {
    console.log = log;
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    cleanup();
  }
});

test("autostart off: another home's old-format entry is read the way that finds its folder, and kept when unsure", { skip: process.platform !== "linux" }, async () => {
  const { outside, cleanup } = tempHome();
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(outside, "config");
  const o = { name: `OpenHermesTest${process.pid}` };
  const file = path.join(outside, "config", "autostart", `${o.name.toLowerCase()}.desktop`);
  // what the code before the escaping fix wrote: a backslash before $, ` and \, and % as it is
  const oldEntry = (root: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Desktop Entry]\nExec="/usr/bin/node" "/opt/cli.js" gateway start --home "${root.replace(/[\\$`]/g, "\\$&")}"\n`);
  };
  const lines: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => void lines.push(x.join(" "));
  try {
    const other = new Home(path.join(outside, "me"));
    // the installation exists: the old reading finds it, so its entry stays
    const live = new Home(path.join(outside, "50%%", "oh"));
    fs.mkdirSync(live.vault, { recursive: true });
    oldEntry(live.root);
    const kept = setAutostart(other, false, o);
    assert.equal(kept.enabled, true);
    assert.equal(kept.home, live.root);
    assert.equal(kept.removedStale, undefined);

    // neither reading exists: unsure, so it is left
    oldEntry(path.join(outside, "gone 7%%", "oh"));
    const unsure = setAutostart(other, false, o);
    assert.equal(unsure.enabled, true);
    assert.equal(unsure.unsure, true);

    // both readings agree and the folder is gone: removed as before
    oldEntry(path.join(outside, "gone $x", "oh"));
    assert.equal(setAutostart(other, false, o).removedStale, path.join(outside, "gone $x", "oh"));

    // the command to remove it is quoted for the shell
    setAutostart(new Home(path.join(outside, "it's $HOME")), true);
    fs.mkdirSync(path.join(outside, "it's $HOME", "vault"), { recursive: true });
    await main(["autostart", "off", "--home", other.root]);
    assert.ok(lines.at(-1)!.endsWith(`run \`openhermes autostart off --home '${outside}/it'\\''s $HOME'\`.`), lines.at(-1));
  } finally {
    console.log = log;
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    cleanup();
  }
});
