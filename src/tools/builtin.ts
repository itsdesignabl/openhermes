import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { PolicyAction } from "../kernel/config.js";
import { mentionsControlFiles } from "../kernel/guard.js";
import { ContainmentError } from "../kernel/home.js";
import { hasExecutableSteps } from "../learning/proposals.js";
import { effectiveTrust, keepSkillTrust, skillProps } from "../learning/scanner.js";
import { formatNote } from "../vault/frontmatter.js";
import { defineTool, type Tool, type ToolContext } from "./types.js";

const MAX_READ = 60_000;

/** Atomic write: a reader (Obsidian, sync) never sees a half-written file. */
export function writeAtomic(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

/** Home-relative path of where `abs` really is, after symlinks and junctions, in lower case. */
function realHomePath(ctx: ToolContext, abs: string): string {
  return path.relative(ctx.home.realpath(ctx.home.root), ctx.home.realpath(abs)).split(path.sep).join("/").toLowerCase();
}

/** Stored keys and the gateway token. The check uses the path after links are followed, with case folded. */
function isSecrets(rel: string): boolean {
  return rel === "secrets" || rel.startsWith("secrets/");
}

function assertNotSecret(ctx: ToolContext, abs: string): void {
  if (isSecrets(realHomePath(ctx, abs))) throw new Error("Secrets cannot be read.");
}

/**
 * Which policy governs a write to this path. The directory that is really written decides, not the name the caller used.
 * `texts` are the file's text before the write (when it exists) and after it.
 */
function writeAction(ctx: ToolContext, abs: string, texts: (string | undefined)[]): PolicyAction | null {
  const rel = path.relative(ctx.home.realpath(ctx.home.vault), ctx.home.realpath(abs)).split(path.sep).join("/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null; // workspace/ and other home areas: no approval needed
  // Folder names are compared without case: on Windows and macOS "skills/" is the same folder as "Skills/",
  // and when it does not exist yet the real path keeps the spelling the caller used.
  const lower = rel.toLowerCase();
  if (lower.startsWith("memory/")) return "memory.edit";
  if (lower.startsWith("skills/")) {
    const skillDir = path.join(ctx.home.vault, "Skills", rel.split("/")[1] ?? "");
    const isScript = !lower.endsWith(".md");
    // A SKILL.md with a code block to run is as executable as a script beside it. As in the review of a
    // proposed skill, both the text it replaces and the new text count: removing or rewriting approved
    // commands needs the same approval as adding them.
    const runsCommands = texts.some((t) => t !== undefined && hasExecutableSteps(t));
    return isScript || hasScripts(skillDir) || runsCommands ? "skill.edit_executable" : "skill.edit";
  }
  return "vault.write";
}

/** True for the SKILL.md of a skill, by where the file really is. Its trust is the user's to raise, not the agent's. */
function isSkillFile(ctx: ToolContext, abs: string): boolean {
  const rel = path.relative(ctx.home.realpath(ctx.home.vault), ctx.home.realpath(abs)).split(path.sep).join("/");
  return /^skills\/[^/]+\/skill\.md$/i.test(rel);
}

/** Refuses a SKILL.md whose properties cannot be read, before anyone is asked to approve the write. */
function checkSkillProps(ctx: ToolContext, abs: string, content: string): void {
  if (isSkillFile(ctx, abs)) skillProps(content);
}

/**
 * What to write: for a SKILL.md, the content with its trust and provenance taken from the file as it was,
 * and a sentence telling the agent when what it wrote there was not used, so it does not believe it approved the skill.
 */
function guardSkillTrust(ctx: ToolContext, abs: string, before: () => string | undefined, content: string): { text: string; note: string } {
  if (!isSkillFile(ctx, abs)) return { text: content, note: "" };
  const kept = keepSkillTrust(before(), content);
  const name = path.basename(path.dirname(abs));
  const note =
    kept.changed === "review"
      ? ` The skill is imported, so this change puts it back under review until the user approves it with: openhermes skills trust ${name}`
      : kept.changed === "kept"
        ? ` The skill's trust and provenance were kept as they were: only the user can approve a skill (openhermes skills trust ${name}).`
        : "";
  return { text: kept.text, note };
}

function hasScripts(dir: string): boolean {
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir, { recursive: true }).some((f) => !String(f).toLowerCase().endsWith(".md") && fs.statSync(path.join(dir, String(f))).isFile());
}

/**
 * The agent may write only to the vault and the workspace, and never to the files that control it:
 * settings and policies (System/), per-agent settings (agent.md), the Inbox, or the vault history.
 */
function protectSystem(ctx: ToolContext, abs: string): void {
  const shown = path.relative(ctx.home.root, abs).split(path.sep).join("/");
  // Decide from the path after links are followed. A link inside the workspace can point at
  // secrets or at a file the agent is not allowed to change, and the name it was given would not say so.
  const lower = realHomePath(ctx, abs);
  const given = path.relative(ctx.home.root, abs).split(path.sep).join("/").toLowerCase();
  // `.git` holds programs Git runs by itself (`core.fsmonitor`, hooks). `git status` is allowed without
  // asking, so a config written here would run on the next status, with no approval.
  const git = [lower, given].some((rel) => rel.split("/").includes(".git"));
  const writable = lower.startsWith("vault/") || lower.startsWith("workspace/");
  const controlled =
    lower.startsWith("vault/system/") || lower.startsWith("vault/inbox/") || lower.startsWith("vault/.git/") || lower.startsWith("vault/.obsidian/") ||
    /^vault\/agents\/[^/]+\/agent\.md$/.test(lower);
  if (!writable || controlled || git) {
    throw new Error(`The agent may not change ${shown}. Ask the user to edit it.`);
  }
}

const readFile = defineTool({
  name: "read_file",
  description:
    "Read a text file inside the home folder. Paths are relative to the vault (e.g. 'Memory/MEMORY.md') or start with 'workspace/'. Files outside the home folder must be imported first with import_file.",
  schema: z.object({ path: z.string() }),
  async run({ path: p }, ctx) {
    const abs = resolveUserPath(ctx, p);
    assertNotSecret(ctx, abs);
    if (!fs.existsSync(abs)) throw new Error(`No such file: ${p}`);
    if (fs.statSync(abs).isDirectory()) throw new Error(`${p} is a folder. Use list_files.`);
    const text = fs.readFileSync(abs, "utf8");
    ctx.read?.(abs);
    return text.length > MAX_READ ? text.slice(0, MAX_READ) + `\n\n[truncated: file is ${text.length} characters]` : text;
  },
});

const listFiles = defineTool({
  name: "list_files",
  description: "List files and folders inside the home folder. Path is relative to the vault; use '.' for the vault root or 'workspace/' for the scratch area.",
  schema: z.object({ path: z.string().default(".") }),
  async run({ path: p }, ctx) {
    const abs = resolveUserPath(ctx, p);
    assertNotSecret(ctx, abs);
    if (!fs.existsSync(abs)) throw new Error(`No such folder: ${p}`);
    const entries = fs
      .readdirSync(abs, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .map((e) => (e.isDirectory() ? e.name + "/" : e.name))
      .sort();
    return entries.length ? entries.join("\n") : "(empty)";
  },
});

const writeFile = defineTool({
  name: "write_file",
  description: "Create or overwrite a file inside the home folder. Paths are relative to the vault, or start with 'workspace/'. Parent folders are created.",
  schema: z.object({ path: z.string(), content: z.string() }),
  async run({ path: p, content }, ctx) {
    const abs = resolveUserPath(ctx, p);
    protectSystem(ctx, abs);
    checkSkillProps(ctx, abs, content);
    const action = writeAction(ctx, abs, [fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : undefined, content]);
    if (action) await ctx.policy.check(action, `write ${ctx.home.display(abs)}`);
    // the file as it is now, after any approval: the user may have approved or blocked the skill meanwhile
    const before = () => (fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : undefined);
    const created = !fs.existsSync(abs);
    const { text, note } = guardSkillTrust(ctx, abs, before, content);
    writeAtomic(abs, text);
    ctx.wrote(abs, created);
    return `Wrote ${ctx.home.display(abs)} (${text.length} characters).${note}`;
  },
});

const editFile = defineTool({
  name: "edit_file",
  description: "Replace one exact piece of text in a file inside the home folder. old_text must appear exactly once.",
  schema: z.object({ path: z.string(), old_text: z.string().min(1), new_text: z.string() }),
  async run({ path: p, old_text, new_text }, ctx) {
    const abs = resolveUserPath(ctx, p);
    protectSystem(ctx, abs);
    if (!fs.existsSync(abs)) throw new Error(`No such file: ${p}`);
    const find = () => {
      const text = fs.readFileSync(abs, "utf8");
      const count = text.split(old_text).length - 1;
      if (count === 0) throw new Error("old_text was not found in the file. Read the file again and copy the text exactly.");
      if (count > 1) throw new Error(`old_text appears ${count} times. Include more surrounding text so it is unique.`);
      return text;
    };
    // Fail early, before asking anyone for approval. The policy is chosen from the text before and after the edit.
    const current = find();
    checkSkillProps(ctx, abs, current.replace(old_text, () => new_text));
    const action = writeAction(ctx, abs, [current, current.replace(old_text, () => new_text)]);
    if (action) await ctx.policy.check(action, `edit ${ctx.home.display(abs)}`);
    // Read again at the moment of writing: while approval was pending, the user or another
    // conversation may have changed the file, and that change must not be overwritten.
    const latest = find();
    // What is really written must not need more than what was approved: two edits that are plain on
    // their own can together open a code block to run.
    if (latest !== current) {
      const now = writeAction(ctx, abs, [latest, latest.replace(old_text, () => new_text)]);
      if (now && now !== action) await ctx.policy.check(now, `edit ${ctx.home.display(abs)}`);
    }
    const { text, note } = guardSkillTrust(ctx, abs, () => latest, latest.replace(old_text, () => new_text));
    writeAtomic(abs, text);
    ctx.wrote(abs, false);
    return `Edited ${ctx.home.display(abs)}.${note}`;
  },
});

const memorySearch = defineTool({
  name: "memory_search",
  description: "Search all notes, memory and past sessions in the vault. Returns the best matching sections with their file paths.",
  schema: z.object({ query: z.string().min(1) }),
  async run({ query }, ctx) {
    const hits = ctx.memory.search(query, ctx.config().memory.search_results);
    if (!hits.length) return "No matches.";
    return hits.map((h) => `${h.path}${h.heading ? ` › ${h.heading}` : ""}\n  ${h.snippet}`).join("\n");
  },
});

const memoryAdd = defineTool({
  name: "memory_add",
  description:
    "Save a short durable fact. target 'memory' is for facts about the world, projects and how to do things; 'user' is for facts about the user; 'daily' appends to today's log (unlimited).",
  schema: z.object({ target: z.enum(["memory", "user", "daily"]), text: z.string().min(1).max(600) }),
  async run({ target, text }, ctx) {
    await ctx.policy.check("memory.edit", `remember (${target}): ${text}`);
    const cfg = ctx.config().memory;
    const today = new Date().toISOString().slice(0, 10);
    const file =
      target === "memory"
        ? path.join(ctx.home.vault, "Memory", "MEMORY.md")
        : target === "user"
          ? path.join(ctx.home.vault, "Memory", "USER.md")
          : path.join(ctx.home.vault, "Memory", "Daily", `${today}.md`);
    const existed = fs.existsSync(file);
    const current = existed ? fs.readFileSync(file, "utf8") : target === "daily" ? `# ${today}\n` : "";
    const entry = target === "daily" ? `- ${new Date().toTimeString().slice(0, 5)} ${text.trim()}` : `- ${text.trim()}`;
    const next = current.replace(/\s*$/, "\n") + entry + "\n";
    const limit = target === "memory" ? cfg.memory_max_chars : target === "user" ? cfg.user_max_chars : Infinity;
    if (next.length > limit) {
      throw new Error(
        `${ctx.home.display(file)} would exceed its limit of ${limit} characters. Merge or remove older entries with edit_file first, then try again.`,
      );
    }
    writeAtomic(file, next);
    ctx.wrote(file, !existed);
    return `Saved to ${ctx.home.display(file)}.`;
  },
});

const importFile = defineTool({
  name: "import_file",
  description:
    "Copy a file or folder from anywhere on the machine into the vault's Imports folder so it can be read. The original is never changed. Returns the new path.",
  schema: z.object({ source: z.string().describe("Absolute path outside the home folder") }),
  async run({ source }, ctx) {
    const src = path.resolve(source);
    if (ctx.home.isInside(src)) return `${ctx.home.display(src)} is already inside the home folder. Read it directly.`;
    if (!fs.existsSync(src)) throw new Error(`No such file or folder: ${source}`);
    const named = ctx.userText.toLowerCase().includes(source.toLowerCase()) || ctx.userText.toLowerCase().includes(src.toLowerCase());
    await ctx.policy.check(named ? "import.user" : "import.agent", `copy ${src} into the vault`);

    const { bytes, files } = measure(src);
    if (bytes > 200 * 1024 * 1024 || files > 5000) {
      throw new Error(`Too large to import (${files} files, ${Math.round(bytes / 1e6)} MB). Import a smaller folder or single files.`);
    }
    const importsDir = path.join(ctx.home.vault, "Imports");
    let dest = path.join(importsDir, path.basename(src));
    for (let i = 2; fs.existsSync(dest); i++) {
      const ext = path.extname(src);
      dest = path.join(importsDir, `${path.basename(src, ext)}-${i}${ext}`);
    }
    ctx.home.resolveInside(dest);
    fs.mkdirSync(importsDir, { recursive: true });
    fs.cpSync(src, dest, { recursive: true, dereference: false, verbatimSymlinks: true, filter: (s) => !fs.lstatSync(s).isSymbolicLink() });
    const note = `${dest}.source.md`;
    writeAtomic(
      note,
      formatNote(
        { imported_from: src, imported_at: new Date().toISOString(), files, bytes },
        `Copy of \`${src}\`. The original was not changed and later changes to it are not reflected here.\n`,
      ),
    );
    ctx.wrote(dest, true);
    ctx.wrote(note, true);
    return `Imported to ${ctx.home.display(dest)} (${files} file${files === 1 ? "" : "s"}). Read it with read_file or list_files using the path '${path.relative(ctx.home.vault, dest).split(path.sep).join("/")}'.`;
  },
});

function measure(p: string): { bytes: number; files: number } {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return { bytes: 0, files: 0 };
  if (st.isFile()) return { bytes: st.size, files: 1 };
  let bytes = 0;
  let files = 0;
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(p)) {
      const m = measure(path.join(p, e));
      bytes += m.bytes;
      files += m.files;
      if (files > 5000) break;
    }
  }
  return { bytes, files };
}

/**
 * A skill that has not been approved may be read, but nothing from its folder may be run.
 *
 * This is a check of the command's text, so it catches the plain ways of naming a skill's folder, not every
 * way: a shell can build a path from variables, change folder first, or be handed a script that names it.
 * Only the sandbox backend actually keeps a command away from those files.
 */
function unapprovedSkillIn(ctx: ToolContext, command: string): { name: string; pattern: string | null } | null {
  const dir = path.join(ctx.home.vault, "Skills");
  if (!fs.existsSync(dir)) return null;
  const folders = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const trust = new Map<string, boolean>();
  const unapproved = (name: string) => {
    if (!trust.has(name)) trust.set(name, effectiveTrust(path.join(dir, name, "SKILL.md")) !== "trusted");
    return trust.get(name)!;
  };
  for (const text of commandReadings(command)) {
    for (const name of folders) if (text.includes(`skills/${name.toLowerCase()}`) && unapproved(name)) return { name, pattern: null };
    // A pattern the shell expands ("Skill?/x", "Skills/*/run.js", "Skills/MAKE-R~1/run.js") names a folder the
    // text never spells out. It is refused where it could stand for "skills/" followed by a skill waiting
    // for approval.
    for (const token of text.split(SEPARATORS)) {
      const segments = token.split("/").map((seg) => ({ seg, glob: globRegex(seg) }));
      const could = (i: number, name: string) => segments[i]!.seg === name || !!segments[i]!.glob?.test(name);
      for (let i = 1; i < segments.length; i++) {
        if (!segments[i - 1]!.glob && !segments[i]!.glob) continue;
        if (!could(i - 1, "skills")) continue;
        const name = folders.find((n) => could(i, n.toLowerCase()) && unapproved(n));
        if (name) return { name, pattern: token };
      }
    }
  }
  return null;
}

/** What separates one path from the next in a command: spaces, and the characters of options, pipes and lists. */
const SEPARATORS = /[\s=:;|&<>(),]+/;

/** A path segment holding shell wildcards or a Windows short name ("MAKE-R~1"), as a pattern; null for a plain name. */
function globRegex(segment: string): RegExp | null {
  if (!/[*?[]|~\d/.test(segment)) return null;
  let re = "";
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    const set = c === "[" ? /^\[([!^]?)(\]?[^\]]*)\]/.exec(segment.slice(i)) : null;
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else if (set) {
      re += `[${set[1] ? "^" : ""}${set[2]!.replace(/[\\\]^]/g, "\\$&")}]`;
      i += set[0].length - 1;
    } else if (c === "~" && /\d/.test(segment[i + 1] ?? "")) {
      re += ".*";
      while (/\d/.test(segment[i + 1] ?? "")) i++;
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * The ways the command's text can be read as paths. A backslash is a folder separator on Windows but escapes
 * the next character in a POSIX shell, so both readings are checked. In each, brace lists are expanded and
 * paths are written the way the file system reads them: no quotes, no repeated slashes or "./" segments, and
 * "x/../" resolved, so "Skills/./x", "Skills//x" and "Skills{/x,}" all read as "Skills/x".
 */
function commandReadings(command: string): string[] {
  const text = command.replace(/["']/g, "").toLowerCase();
  const out: string[] = [];
  for (const reading of [text.replace(/\\/g, "/"), text.replace(/\\/g, "")]) {
    // a range such as {1..3} could be any name, so it reads as a wildcard
    for (const expanded of expandBraces(reading.replace(/\{[^{}]*\.\.[^{}]*\}/g, "*"))) out.push(normalisePaths(expanded));
  }
  return out;
}

/** "a{b,c}d" as "abd" and "acd", up to a limit. */
function expandBraces(text: string, limit = 64): string[] {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(text);
  if (!m) return [text];
  const out: string[] = [];
  for (const alt of m[1]!.split(",")) {
    for (const t of expandBraces(text.slice(0, m.index) + alt + text.slice(m.index + m[0].length), limit)) {
      if (out.length >= limit) return out;
      out.push(t);
    }
  }
  return out;
}

function normalisePaths(text: string): string {
  const end = String.raw`(?=[\s/=:;|&<>(),]|$)`;
  const dotdot = new RegExp(String.raw`(^|[\s/=:;|&<>(),])(?!\.\.${end})[^\s/=:;|&<>(),]+\/\.\.${end}\/?`, "g");
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(/\/+/g, "/").replace(new RegExp(String.raw`\/\.${end}`, "g"), "").replace(dotdot, "$1");
  }
  return text;
}

const runCommand = defineTool({
  name: "run_command",
  description:
    "Run a shell command. It starts in the workspace folder. Use it for scripts and programs; use the file tools for reading and writing files.",
  schema: z.object({ command: z.string().min(1), timeout_s: z.number().min(1).max(600).default(60) }),
  async run({ command, timeout_s }, ctx) {
    const blocked = unapprovedSkillIn(ctx, command);
    if (blocked?.pattern) throw new Error(`The command uses a pattern near Skills/ ('${blocked.pattern}'), which is not allowed while the skill '${blocked.name}' is waiting for the user's approval. Name the files without wildcards, or tell the user; they can approve it with: openhermes skills trust ${blocked.name}`);
    if (blocked) throw new Error(`The skill '${blocked.name}' has not been approved by the user, so nothing from its folder may be run. Tell the user; they can approve it with: openhermes skills trust ${blocked.name}`);
    const action: PolicyAction = ctx.policy.isAllowlisted(command) ? "command.allowlisted" : ctx.backend.sandboxed ? "command.sandboxed" : "command.other";
    const label = `run${ctx.backend.name === "local" ? "" : ` (${ctx.backend.name})`}: ${command}`;
    // A command that names the agent's own settings, approvals, keys, or a Git folder is shown first,
    // whatever the policy or allowlist says. Docker mounts the vault read-only and SSH cannot see it,
    // but both still run in a workspace whose `.git` Git will read on the next allowlisted status or diff.
    if (mentionsControlFiles(ctx.home, command)) await ctx.policy.ask(action, `${label}\n(This command refers to the agent's own settings, approvals or keys.)`);
    else await ctx.policy.check(action, label, command);
    if (!ctx.backend.vaultWritable) {
      const result = await ctx.backend.run(command, timeout_s);
      return `exit code ${result.code ?? "none"}\n${result.output || "(no output)"}`;
    }
    // Whatever it names, its effect on those files is undone.
    const { result, restored } = await ctx.guard.run(() => ctx.backend.run(command, timeout_s));
    const note = restored.length
      ? `\n\nThe command changed files that control the agent (${restored.join(", ")}). Those changes were undone: only the user can change them.`
      : "";
    return `exit code ${result.code ?? "none"}\n${result.output || "(no output)"}${note}`;
  },
});

/** Model-facing paths: relative to the vault, or prefixed with workspace/. Absolute paths must still be inside the home. */
function resolveUserPath(ctx: ToolContext, p: string): string {
  const norm = p.replace(/\\/g, "/");
  try {
    if (norm === "workspace" || norm.startsWith("workspace/")) return ctx.home.resolveInside(norm, ctx.home.root);
    if (norm === "vault" || norm.startsWith("vault/")) return ctx.home.resolveInside(norm, ctx.home.root);
    return ctx.home.resolveInside(p, ctx.home.vault);
  } catch (err) {
    if (err instanceof ContainmentError) {
      throw new Error(`${p} is outside the home folder. Use import_file to copy it in, then work on the copy.`);
    }
    throw err;
  }
}

export const builtinTools: Tool<any>[] = [readFile, listFiles, writeFile, editFile, memorySearch, memoryAdd, importFile, runCommand];
