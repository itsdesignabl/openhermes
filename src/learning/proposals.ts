import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Config, PolicyAction } from "../kernel/config.js";
import type { Home } from "../kernel/home.js";
import { writeAtomic } from "../tools/builtin.js";
import { formatNote, parseNote } from "../vault/frontmatter.js";

const Target = z.enum(["memory", "user"]);

export const ProposalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("memory.add"), target: Target, text: z.string().min(3).max(600) }),
  z.object({ kind: z.literal("memory.replace"), target: Target, old_text: z.string().min(3), new_text: z.string().max(600) }),
  z.object({ kind: z.literal("entity.note"), name: z.string().min(1).max(80), text: z.string().min(3).max(600) }),
  z.object({
    kind: z.literal("skill.create"),
    name: z.string().min(2).max(64),
    description: z.string().min(5).max(300),
    body: z.string().min(20).max(20_000),
  }),
  z.object({ kind: z.literal("skill.patch"), name: z.string().min(2).max(64), old_text: z.string().min(3), new_text: z.string().max(20_000) }),
]);
export type Proposal = z.infer<typeof ProposalSchema>;

export interface ProposalOrigin {
  agent: string;
  /** Vault-relative path of the session note the proposal came from. */
  session: string;
  /** Key of the conversation it came from, such as "main:telegram:42". Used to tell the right chat. */
  conversation?: string;
}

export function skillSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * A fence language the agent may be told to run. A version on the name still counts (`python3`,
 * `node18`, `py3`): the block is the same language. The whole group is optional, so a fence that
 * names no language still counts, since an unlabelled block may be run. A name that merely starts
 * like one of these (`json`, `markdown`) does not.
 */
const EXEC_LANGS = /^(?:sh|bash|zsh|ksh|fish|shell|console|powershell|pwsh|ps1|cmd|bat|batch|python|py|javascript|jsx|js|typescript|tsx|ts|nodejs|node|ruby|rb|perl|pl|php|golang|go|rust|rs|lua|awk)?\d*$/i;

/** A skill "has executable steps" when it carries code blocks to run or tells the agent to run commands. */
export function hasExecutableSteps(body: string): boolean {
  if (/\brun_command\b/.test(body)) return true;
  // This decides whether a skill can be saved without asking, so it errs towards "yes": a false positive
  // costs one approval, a false negative skips it. It does not follow CommonMark's nesting, which an
  // author can steer with indents, containers or HTML comments. Any line that looks like a fence opener,
  // with any indent and any mix of quote and list markers in front, counts if it names a runnable language.
  // The one structural rule is that a bare fence line directly after a non-runnable opener of the same
  // character and quote depth closes that block; any other bare fence opens a block with no language,
  // which may be run.
  let pending: { prefix: string; char: string; length: number } | null = null;
  for (const line of body.split("\n")) {
    const m = /^([ \t]*(?:(?:>|[-*+]|\d{1,9}[.)])[ \t]*)*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) continue;
    // Only the quote markers are compared: "1. ```text" is closed by "   ```", and "> ```text" by "> ```".
    const prefix = m[1]!.replace(/[-*+]|\d{1,9}[.)]/g, (x) => " ".repeat(x.length)).replace(/[ \t]+$/, "");
    const marks = m[2]!;
    const info = m[3]!.trim();
    // The language is the start of the info string: "bash", "{.bash}", "bash:install.sh", "js{2}", "sh,ignore".
    const lang = /^[\w+-]*/.exec(info.replace(/^\{?\.?/, ""))![0];
    const after = info.replace(/^\{?\.?/, "").slice(lang.length);
    // "```bash``` inline" is inline code: a backtick fence cannot have a backtick after its language.
    if (marks[0] === "`" && after.includes("`")) continue;
    if (!info && pending && pending.prefix === prefix && pending.char === marks[0] && marks.length >= pending.length) {
      pending = null;
      continue;
    }
    if (EXEC_LANGS.test(lang)) return true;
    pending = { prefix, char: marks[0]!, length: marks.length };
  }
  return false;
}

/** Text that looks like a credential is never written to memory. */
export function looksLikeSecret(text: string): boolean {
  return (
    /\b(pass(word|phrase)?|api[ _-]?key|secret|token|pin)\b\s*(is|=|:)\s*\S+/i.test(text) ||
    // A name such as AWS_SECRET_ACCESS_KEY, AUTH_TOKEN or SECRET_KEY has no word boundary around the word.
    // The sensitive word ends the name, or is followed by a piece of a credential name (`_key`, `_base`,
    // `_prod`, `_production`, `_live`). max_tokens, password_policy and secret_santa stay ordinary notes.
    // The value must look like a credential: 8 or more characters with no space, a known key prefix, or a
    // YAML block (`KEY: |`) whose value is on the next lines.
    /(?:^|[\s"'`])[A-Za-z0-9_.-]*(?:secret|password|passphrase|token|api[_-]?key|access[_-]?key|private[_-]?key)s?(?:[_-](?:key|base|prod|production|live))*["'`]?\s*[:=]\s*["'`]?(?:[^\s"'`]{8,}|(?:sk|pk|ghp|gho|github_pat|xox[abp])[-_]\S|[|>][+-]?\s*$)/im.test(text) ||
    /\b(sk|pk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{16,}/.test(text) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/.test(text)
  );
}

export function bodyHash(body: string): string {
  return crypto.createHash("sha256").update(body.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16);
}

export function describe(p: Proposal): string {
  switch (p.kind) {
    case "memory.add":
      return `Remember (${p.target}): ${p.text}`;
    case "memory.replace":
      return p.new_text ? `Update memory (${p.target}): "${short(p.old_text)}" → "${short(p.new_text)}"` : `Forget (${p.target}): "${short(p.old_text)}"`;
    case "entity.note":
      return `Note about ${p.name}: ${p.text}`;
    case "skill.create":
      return `New skill '${skillSlug(p.name)}': ${p.description}`;
    case "skill.patch":
      return `Improve skill '${skillSlug(p.name)}'`;
  }
}

const short = (s: string) => (s.length > 70 ? s.slice(0, 70) + "…" : s);

/** Which approval rule governs this proposal. */
export function policyActionFor(home: Home, p: Proposal): PolicyAction {
  if (p.kind === "skill.create") return hasExecutableSteps(p.body) ? "skill.edit_executable" : "skill.edit";
  if (p.kind === "skill.patch") {
    const file = skillFile(home, p.name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    return hasExecutableSteps(p.new_text) || hasExecutableSteps(current) ? "skill.edit_executable" : "skill.edit";
  }
  return "memory.edit";
}

export function skillFile(home: Home, name: string): string {
  return path.join(home.vault, "Skills", skillSlug(name), "SKILL.md");
}

function memoryFile(home: Home, target: "memory" | "user"): string {
  return path.join(home.vault, "Memory", target === "memory" ? "MEMORY.md" : "USER.md");
}

export function memoryLimit(config: Config, target: "memory" | "user"): number {
  return target === "memory" ? config.memory.memory_max_chars : config.memory.user_max_chars;
}

export class ProposalError extends Error {}

/**
 * Carries out a proposal. Returns the files it changed.
 * Throws ProposalError with a plain reason when it cannot be applied (duplicate, text not found, over the limit).
 */
export function applyProposal(home: Home, config: Config, p: Proposal, origin: ProposalOrigin, approvedBy: "policy" | "user"): string[] {
  switch (p.kind) {
    case "memory.add": {
      if (looksLikeSecret(p.text)) throw new ProposalError("it looks like a password or key, which is never stored in memory");
      const file = memoryFile(home, p.target);
      const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const entry = p.text.replace(/\s+/g, " ").trim();
      if (normalized(current).includes(normalized(entry))) throw new ProposalError("already in memory");
      const next = current.replace(/\s*$/, "\n") + `- ${entry}\n`;
      if (next.length > memoryLimit(config, p.target)) throw new ProposalError("memory is full");
      writeAtomic(file, next);
      return [file];
    }
    case "memory.replace": {
      if (looksLikeSecret(p.new_text)) throw new ProposalError("it looks like a password or key, which is never stored in memory");
      const file = memoryFile(home, p.target);
      const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (current.split(p.old_text).length !== 2) throw new ProposalError("the text to change was not found exactly once");
      // A change to text that is only whitespace is not a removal; a removal has empty new text.
      if (p.new_text && !p.new_text.trim()) throw new ProposalError("the new text is blank");
      let next: string;
      if (p.new_text.trim()) next = current.replace(p.old_text, () => p.new_text.replace(/\s+/g, " ").trim());
      else {
        // removing: drop the whole list item when the text is all there is on its line, with or without its bullet.
        // The line is taken out of the list of lines, so the last line goes too when the file has no final line break.
        // Sub-items indented under a removed item stay where they are; they are not removed with it.
        // A bullet is a marker followed by a space, so text that starts with "*", "-" or "+" ("**Name**", "+47") keeps it.
        const bullet = /^\s*(?:[-*+]|\d+[.)])\s+/;
        const lines = current.split("\n");
        const line = lines.findIndex((l) => l.includes(p.old_text));
        if (line !== -1) {
          const entry = lines[line]!.replace(bullet, "").trim();
          if (entry === p.old_text.trim() || entry === p.old_text.replace(bullet, "").trim()) {
            lines.splice(line, 1);
            next = lines.join("\n");
          } else if (bullet.test(p.old_text)) {
            // Text given with its bullet is meant as a whole entry; removing it from part of one would leave the rest
            // of that entry without its bullet.
            throw new ProposalError("the text to forget starts with a bullet but is only part of an entry; forget the whole entry or only the words");
          } else next = current.replace(p.old_text, "");
        } else {
          // The text spans lines (for example two list items), so no single line holds it. It is removed where it is,
          // and what is left of the first and last line it touches becomes one line.
          const at = current.indexOf(p.old_text);
          const start = at === 0 ? 0 : current.lastIndexOf("\n", at - 1) + 1;
          // when the text ends with a line break, the line it ends on is the last one it touches
          const end = p.old_text.endsWith("\n") ? at + p.old_text.length - 1 : current.indexOf("\n", at + p.old_text.length);
          const before = current.slice(start, at);
          const after = current.slice(at + p.old_text.length, end === -1 ? undefined : end);
          // Text left on both sides belongs to two different entries; joining them would make up a new one.
          if (!/^\s*([-*+]\s*)?$/.test(before) && after.trim()) {
            throw new ProposalError("the text to forget starts and ends in the middle of entries; forget whole entries instead");
          }
          const left = (before + (after.trim() ? after.trimStart() : "")).trimEnd();
          // the line goes when nothing but a list marker is left on it
          next = /^\s*([-*+]\s*)?$/.test(left)
            ? current.slice(0, start) + (end === -1 ? "" : current.slice(end + 1))
            : current.slice(0, start) + left + (end === -1 ? "" : current.slice(end));
        }
      }
      if (next.length > memoryLimit(config, p.target)) throw new ProposalError("memory is full");
      writeAtomic(file, next);
      return [file];
    }
    case "entity.note": {
      if (looksLikeSecret(p.text)) throw new ProposalError("it looks like a password or key, which is never stored in memory");
      const name = safeFileName(p.name);
      if (!name) throw new ProposalError("the name is not usable as a file name");
      const file = home.resolveInside(path.join("Memory", "Entities", `${name}.md`));
      const entry = p.text.replace(/\s+/g, " ").trim();
      if (!fs.existsSync(file)) {
        writeAtomic(file, `# ${name}\n\n- ${entry}\n`);
        return [file];
      }
      const current = fs.readFileSync(file, "utf8");
      if (normalized(current).includes(normalized(entry))) throw new ProposalError("already noted");
      writeAtomic(file, current.replace(/\s*$/, "\n") + `- ${entry}\n`);
      return [file];
    }
    case "skill.create": {
      const slug = skillSlug(p.name);
      if (!slug || slug.startsWith("_")) throw new ProposalError("the skill name is not usable");
      const file = skillFile(home, slug);
      home.resolveInside(file);
      if (fs.existsSync(file)) throw new ProposalError(`a skill named '${slug}' already exists`);
      const body = p.body.trim() + "\n";
      const now = new Date().toISOString();
      writeAtomic(
        file,
        formatNote(
          {
            name: slug,
            description: p.description.replace(/\s+/g, " ").trim(),
            trust: "trusted",
            provenance: { source: "self", agent: origin.agent, session: origin.session, approved_by: approvedBy, created: now, updated: now, hash: bodyHash(body) },
          },
          body,
        ),
      );
      return [file];
    }
    case "skill.patch": {
      const file = skillFile(home, p.name);
      if (!fs.existsSync(file)) throw new ProposalError(`there is no skill named '${skillSlug(p.name)}'`);
      const note = parseNote<Record<string, any>>(fs.readFileSync(file, "utf8"));
      if (note.body.split(p.old_text).length !== 2) throw new ProposalError("the text to change was not found exactly once in the skill");
      const body = note.body.replace(p.old_text, () => p.new_text);
      const provenance = { source: "user", ...(note.data.provenance ?? {}) };
      provenance.updated = new Date().toISOString();
      provenance.updated_by = origin.agent;
      provenance.hash = bodyHash(body);
      writeAtomic(file, formatNote({ ...note.data, provenance }, body));
      return [file];
    }
  }
}

function normalized(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/**
 * SKILL.md files the agent created but could not stamp, because their properties could not be read at the time.
 * Kept outside the vault so a later edit still counts such a skill as the agent's own and not as one the user wrote.
 */
function unstampedFile(home: Home): string {
  return path.join(home.data, "learning", "unstamped-skills.json");
}

/** Whether `rel` (a vault-relative SKILL.md path) is a skill the agent created but could not stamp; `mark` adds or removes it. */
export function unstampedSkill(home: Home, rel: string, mark?: boolean): boolean {
  const key = rel.toLowerCase();
  let list: string[] = [];
  try {
    list = JSON.parse(fs.readFileSync(unstampedFile(home), "utf8")) as string[];
  } catch {
    // no record yet
  }
  const has = list.includes(key);
  if (mark === undefined || mark === has) return has;
  list = mark ? [...list, key] : list.filter((k) => k !== key);
  fs.mkdirSync(path.dirname(unstampedFile(home)), { recursive: true });
  fs.writeFileSync(unstampedFile(home), JSON.stringify(list, null, 2));
  return has;
}

/**
 * Called when the agent writes a SKILL.md itself during a conversation: records where it came from.
 * `created` is true when that write made the file. A skill the user wrote by hand keeps, or gets, `source: user`.
 */
export function stampSkill(file: string, origin: ProposalOrigin, created: boolean): void {
  const text = fs.readFileSync(file, "utf8");
  const note = parseNote<Record<string, any>>(text);
  const now = new Date().toISOString();
  const prev = note.data.provenance as Record<string, unknown> | undefined;
  // an imported skill is never re-blessed by the agent: an edit puts it back under review until the user approves it again
  if (prev?.source === "import") return;
  const hash = bodyHash(note.body);
  if (prev?.hash === hash) return;
  // A file that was there before the agent's write but has no provenance was written by hand, usually in Obsidian.
  // It is recorded as the user's, as skill.patch does, so the cleanup never archives it as the agent's own.
  const provenance = prev
    ? { ...prev, updated: now, updated_by: origin.agent, hash }
    : created
      ? { source: "self", agent: origin.agent, session: origin.session, approved_by: "policy", created: now, updated: now, hash }
      : { source: "user", updated: now, updated_by: origin.agent, hash };
  const data = { name: path.basename(path.dirname(file)), description: "", trust: "trusted", ...note.data, provenance };
  fs.writeFileSync(file, formatNote(data, note.body));
}
