import fs from "node:fs";
import path from "node:path";
import type { Config } from "../kernel/config.js";
import type { Home } from "../kernel/home.js";
import type { Provider } from "../provider/openai.js";
import { writeAtomic } from "../tools/builtin.js";
import { looksLikeSecret, memoryLimit } from "./proposals.js";
import { readSkillNote, skillProblem } from "./scanner.js";

export interface CuratorReport {
  actions: string[];
  changed: string[];
}

interface Usage {
  [skill: string]: { uses: number; last_used: string };
}

export function usageFile(home: Home): string {
  return path.join(home.data, "learning", "skill-usage.json");
}

export function readUsage(home: Home): Usage {
  try {
    return JSON.parse(fs.readFileSync(usageFile(home), "utf8")) as Usage;
  } catch {
    return {};
  }
}

export function recordSkillUse(home: Home, skill: string): void {
  const usage = readUsage(home);
  usage[skill] = { uses: (usage[skill]?.uses ?? 0) + 1, last_used: new Date().toISOString() };
  fs.mkdirSync(path.dirname(usageFile(home)), { recursive: true });
  fs.writeFileSync(usageFile(home), JSON.stringify(usage, null, 2));
}

/** Removes list items that repeat an earlier item word for word (ignoring case and punctuation). */
export function dropDuplicateLines(text: string): { text: string; removed: number } {
  const seen = new Set<string>();
  let removed = 0;
  const lines = text.split("\n").filter((line) => {
    const m = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (!m) return true;
    const key = m[1]!.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (!key) return true;
    if (seen.has(key)) {
      removed++;
      return false;
    }
    seen.add(key);
    return true;
  });
  return { text: lines.join("\n"), removed };
}

const CONSOLIDATE = `You tidy a personal assistant's memory file. Rewrite the list below so that it is shorter and loses no fact:
- merge entries that say the same thing
- when two entries conflict, keep the later one (later entries are lower in the list)
- keep every name, number and date exactly
- one short sentence per entry, each starting with "- "
Reply with the list only.`;

/** A memory file above this share of its limit is nearly full: the cleanup merges it, and a merge stops once it is below. */
const NEARLY_FULL = 0.8;
/** At most this many requests to the model for one merge. */
const MAX_MERGE_CALLS = 8;

/**
 * Asks the model to merge a memory file that is close to its size limit.
 * Each run of list items is merged on its own and put back where it was, so headings, paragraphs and blank lines
 * the user wrote stay in place and entries stay under their heading. A run is replaced only by a clean, shorter
 * list; the file is changed only if the result is shorter and fits.
 * Merging stops once the file, with `room` more characters, is no longer nearly full.
 */
export async function consolidateMemory(provider: Provider, file: string, limit: number, room = 0): Promise<string | null> {
  const original = fs.readFileSync(file, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);
  const indent = (l: string) => /^[ \t]*/.exec(l)![0].replace(/\t/g, "    ").length;
  const isItem = (l: string) => /^[ \t]*[-*+]\s+/.test(l);
  const fence = (l: string) => /^[ \t]*(```|~~~)/.test(l);

  // The file as pieces: lines kept as they are, and runs of list items that may be merged.
  const pieces: { text: string; run?: boolean }[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (fence(line)) inFence = !inFence;
    if (inFence || fence(line) || !isItem(line)) {
      // list lines inside a code block are left alone
      pieces.push({ text: line });
      i++;
      continue;
    }
    // The run goes on through items at its own indent, the deeper lines under them, and blank lines between items.
    const own = indent(line);
    let nested = false;
    let j = i + 1;
    for (;;) {
      let k = j;
      while (k < lines.length && !lines[k]!.trim()) k++;
      const next = lines[k];
      if (next === undefined || fence(next)) break;
      const deeper = indent(next) > own && (k === j || isItem(next));
      if (!deeper && !(isItem(next) && indent(next) === own)) break;
      nested ||= deeper;
      j = k + 1;
    }
    const run = lines.slice(i, j);
    // A run with sub-items or continued items would come back flattened, so it is left as it is;
    // so is a single entry, which has nothing to merge with.
    pieces.push({ text: run.join(eol), run: !nested && run.filter(isItem).length >= 2 });
    i = j;
  }

  const size = () => pieces.map((p) => p.text).join(eol).length;
  let merged = 0;
  let calls = 0;
  let failure: Error | undefined;
  for (const piece of pieces) {
    // stop once the file is no longer nearly full, and never ask the model too often
    if (size() + room <= limit * NEARLY_FULL || calls >= MAX_MERGE_CALLS) break;
    if (!piece.run) continue;
    calls++;
    let reply: string;
    try {
      reply = (await provider.chat([{ role: "system", content: CONSOLIDATE }, { role: "user", content: piece.text.replace(/\r\n/g, "\n") }], [])).content;
    } catch (err) {
      // the merges made so far are kept
      failure = err as Error;
      break;
    }
    const items = reply
      .split("\n")
      .map((l) => /^\s*[-*+]\s+(.+)$/.exec(l)?.[1]?.trim())
      .filter((l): l is string => !!l && !looksLikeSecret(l));
    const text = items.map((item) => `- ${item}`).join(eol);
    // must be a real reduction and must not have thrown most of the run away; otherwise the run is kept as it was
    if (items.length === 0 || text.length >= piece.text.length || text.length < piece.text.length * 0.25) continue;
    piece.text = text;
    merged++;
  }
  const next = pieces.map((p) => p.text).join(eol);
  if (!merged || next.length >= original.length || next.length > limit) {
    if (failure) throw failure;
    return null;
  }
  writeAtomic(file, next);
  return `merged ${path.basename(file)} from ${original.length} to ${next.length} characters` + (failure ? ` (part of it could not be merged: ${failure.message})` : "");
}

/** Housekeeping for memory and skills. Deterministic steps always run; the model is used only to merge a nearly full memory file. */
export async function curate(home: Home, config: Config, getProvider: () => Promise<Provider>, now = new Date()): Promise<CuratorReport> {
  const report: CuratorReport = { actions: [], changed: [] };

  for (const target of ["memory", "user"] as const) {
    const file = path.join(home.vault, "Memory", target === "memory" ? "MEMORY.md" : "USER.md");
    if (!fs.existsSync(file)) continue;
    const deduped = dropDuplicateLines(fs.readFileSync(file, "utf8"));
    if (deduped.removed) {
      writeAtomic(file, deduped.text);
      report.actions.push(`removed ${deduped.removed} repeated entr${deduped.removed === 1 ? "y" : "ies"} from ${path.basename(file)}`);
      report.changed.push(file);
    }
    const limit = memoryLimit(config, target);
    if (fs.statSync(file).size > limit * NEARLY_FULL) {
      try {
        const action = await consolidateMemory(await getProvider(), file, limit);
        if (action) {
          report.actions.push(action);
          report.changed.push(file);
        } else report.actions.push(`${path.basename(file)} is nearly full and could not be merged automatically; edit it by hand`);
      } catch (err) {
        report.actions.push(`could not merge ${path.basename(file)}: ${(err as Error).message}`);
      }
    }
  }

  const days = config.learning.archive_unused_days;
  const skillsDir = path.join(home.vault, "Skills");
  if (days > 0 && fs.existsSync(skillsDir)) {
    const usage = readUsage(home);
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      const file = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      const note = readSkillNote(file);
      // one damaged skill must not stop the cleanup of the others; it is left alone and reported
      if (!note.ok) {
        report.actions.push(`left Skills/${entry.name} alone: ${skillProblem(note)}`);
        continue;
      }
      const { data } = note;
      // only skills the agent wrote itself are ever archived; yours are left alone
      if (data.provenance?.source !== "self") continue;
      const lastTouched = Math.max(
        Date.parse(usage[entry.name]?.last_used ?? "") || 0,
        Date.parse(String(data.provenance?.updated ?? "")) || 0,
        Date.parse(String(data.provenance?.created ?? "")) || 0,
      );
      if (!lastTouched || now.getTime() - lastTouched < days * 86_400_000) continue;
      const archive = path.join(skillsDir, "_archive");
      fs.mkdirSync(archive, { recursive: true });
      let dest = path.join(archive, entry.name);
      for (let i = 2; fs.existsSync(dest); i++) dest = path.join(archive, `${entry.name}-${i}`);
      fs.renameSync(path.join(skillsDir, entry.name), dest);
      report.actions.push(`archived the unused skill '${entry.name}'`);
      report.changed.push(file, path.join(dest, "SKILL.md"));
    }
  }
  return report;
}
