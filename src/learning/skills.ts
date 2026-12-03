import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Home } from "../kernel/home.js";
import { writeAtomic } from "../tools/builtin.js";
import { formatNote, parseNote } from "../vault/frontmatter.js";
import { skillSlug } from "./proposals.js";
import { effectiveTrust, isStagingFolder, scanSkillDir, skillTreeHash, type Finding, type Trust } from "./scanner.js";

export interface ImportResult {
  name: string;
  trust: Trust;
  findings: Finding[];
}

const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

/**
 * The files a copy would take, links aside. Throws before anything is written once they pass the limit,
 * so a folder that is too big never becomes a half-imported skill.
 */
function assertImportSize(folder: string): void {
  let bytes = 0;
  const walk = (dir: string): void => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) continue; // the copy skips links, so they do not count towards the limit
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        bytes += st.size;
        if (bytes > MAX_IMPORT_BYTES) throw tooLarge(folder);
      }
    }
  };
  walk(folder);
}

const tooLarge = (folder: string) => new Error(`${path.basename(folder)} is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB and was not imported.`);

/** Blocks the thread for a moment; the import is synchronous throughout. Tests may shorten the waits. */
export const importTiming = { pauseMs: (attempt: number) => Math.min(100 * attempt, 800) };
function pause(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Moves the finished copy into place. On Windows, antivirus and the search indexer often hold files
 * that were just written for a moment, and the rename is refused while they do; it is tried again
 * for a few seconds before the import gives up.
 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 8 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) throw err;
      pause(importTiming.pauseMs(attempt));
    }
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

/**
 * Removes copies left in Skills by imports that never finished, for example after a crash. A copy is
 * left alone while the process that made it is still running and it is less than an hour old, so an
 * import running in another process at the same moment is not disturbed; one whose name carries no
 * process (an older version's) is judged by its age alone. A copy that cannot be removed now (a file
 * still held open on Windows) is skipped and tried again next time: it is blocked meanwhile, and the
 * cleanup must never stop the app from starting or an import from running.
 */
export function removeStaleImports(home: Home): string[] {
  const dir = skillsDir(home);
  if (!fs.existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!isStagingFolder(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const pid = Number(/\.(\d+)-[0-9a-f]+\.importing$/.exec(entry.name)?.[1]);
    let age = Infinity;
    try {
      age = Date.now() - fs.lstatSync(full).mtimeMs;
    } catch {
      continue;
    }
    const young = age < 60 * 60 * 1000;
    if (young && (!pid || processAlive(pid))) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // still in use: left for the next cleanup
    }
  }
  return removed;
}

export function formatFinding(f: Finding): string {
  return `${f.severity === "block" ? "BLOCK" : "warn "}  ${f.rule}  (${f.file}${f.line ? `:${f.line}` : ""})${f.excerpt ? `\n         ${f.excerpt}` : ""}`;
}

function skillsDir(home: Home): string {
  return path.join(home.vault, "Skills");
}

function setSkillProps(file: string, change: (data: Record<string, any>) => void): void {
  const note = parseNote<Record<string, any>>(fs.readFileSync(file, "utf8"));
  change(note.data);
  writeAtomic(file, formatNote(note.data, note.body));
}

function scanSummary(findings: Finding[]) {
  return {
    scanned: new Date().toISOString(),
    verdict: findings.some((f) => f.severity === "block") ? "blocked" : findings.length ? "warnings" : "clean",
    findings: findings.map((f) => `${f.severity}: ${f.rule} (${f.file}${f.line ? `:${f.line}` : ""})`),
  };
}

/** Folders under `source` that are skills: `source` itself, or its direct children. */
function findSkillFolders(source: string): string[] {
  if (fs.existsSync(path.join(source, "SKILL.md"))) return [source];
  return fs
    .readdirSync(source, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(source, e.name, "SKILL.md")))
    .map((e) => path.join(source, e.name));
}

/**
 * Copies skills from anywhere on the computer into the vault. Every imported skill is checked by the
 * scanner and starts as "review" (readable, not runnable) or "blocked". Nothing from it is executed.
 */
export function importSkills(home: Home, source: string, mask?: (text: string, sourceFile: string) => string): ImportResult[] {
  const src = path.resolve(source);
  if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) throw new Error(`${source} is not a folder.`);
  const folders = findSkillFolders(src);
  if (!folders.length) throw new Error(`No SKILL.md found in ${source} or its subfolders.`);
  removeStaleImports(home);
  const results: ImportResult[] = [];
  for (const folder of folders) {
    const original = parseNote<Record<string, any>>(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"));
    const base = skillSlug(String(original.data.name ?? path.basename(folder))) || "imported-skill";
    const freeName = () => {
      let n = base;
      for (let i = 2; fs.existsSync(path.join(skillsDir(home), n)); i++) n = `${base}-${i}`;
      return n;
    };
    let name = freeName();
    // Measured first, then copied under a name the agent does not list. The folder is moved into Skills
    // only after trust has been rewritten. A copy that stops halfway used to leave SKILL.md where it was
    // written, still saying whatever trust the skill claimed, and that claim was believed.
    assertImportSize(folder);
    // Each import copies into a folder of its own, so two imports of the same skill at once cannot meet.
    const staging = home.resolveInside(path.join("Skills", `.${name}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.importing`));
    try {
      // The size is counted again while copying: the source may have grown since it was measured.
      let bytes = 0;
      fs.cpSync(folder, staging, {
        recursive: true,
        filter: (s) => {
          const st = fs.lstatSync(s);
          if (st.isSymbolicLink()) return false; // links could point outside the home folder
          if (st.isFile() && (bytes += st.size) > MAX_IMPORT_BYTES) throw tooLarge(folder);
          return true;
        },
      });
      if (mask) maskTextFiles(staging, folder, mask);
      const findings = scanSkillDir(staging);
      const trust: Trust = findings.some((f) => f.severity === "block") ? "blocked" : "review";
      const stamp = (n: string) =>
        setSkillProps(path.join(staging, "SKILL.md"), (data) => {
          data.name = n;
          data.description = String(data.description ?? "").replace(/\s+/g, " ").trim();
          data.trust = trust;
          data.provenance = { source: "import", imported_from: folder, imported_at: new Date().toISOString(), scan: scanSummary(findings) };
        });
      stamp(name);
      // The name is checked again just before the move, in case another import took it meanwhile. A gap
      // remains between this check and the move; if another import fills it, the move fails and this
      // import is reported as failed with nothing left behind.
      if (fs.existsSync(path.join(skillsDir(home), name))) stamp((name = freeName()));
      renameWithRetry(staging, home.resolveInside(path.join("Skills", name)));
      results.push({ name, trust, findings });
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }
  return results;
}

/**
 * Passes each text file of a copied skill through `mask`, before the scan, so the scan and a later approval
 * see the files as they are kept. A text file is one under 1 MB that reads as UTF-8 with no NUL bytes.
 */
function maskTextFiles(dest: string, source: string, mask: (text: string, sourceFile: string) => string): void {
  for (const rel of fs.readdirSync(dest, { recursive: true }).map(String)) {
    const file = path.join(dest, rel);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) continue;
    const bytes = fs.readFileSync(file);
    if (bytes.includes(0)) continue;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      continue;
    }
    const masked = mask(text, path.join(source, rel));
    if (masked !== text) writeAtomic(file, masked);
  }
}

function requireSkill(home: Home, name: string): string {
  const file = path.join(skillsDir(home), skillSlug(name), "SKILL.md");
  if (!fs.existsSync(file)) throw new Error(`There is no skill named '${name}'. See: openhermes skills`);
  return file;
}

export function rescanSkill(home: Home, name: string): Finding[] {
  const file = requireSkill(home, name);
  const findings = scanSkillDir(path.dirname(file));
  setSkillProps(file, (data) => {
    data.provenance = { source: "user", ...(data.provenance ?? {}), scan: scanSummary(findings) };
    if (findings.some((f) => f.severity === "block")) data.trust = "blocked";
  });
  return findings;
}

/** The user approves a skill as it is now. A skill the scanner blocks needs `force`. */
export function trustSkill(home: Home, name: string, force = false): Finding[] {
  const file = requireSkill(home, name);
  const dir = path.dirname(file);
  const findings = scanSkillDir(dir);
  const blocking = findings.filter((f) => f.severity === "block");
  if (blocking.length && !force) {
    throw new Error(
      `The scanner blocks '${name}':\n${blocking.map(formatFinding).join("\n")}\n\nIf you have read the skill and are sure, approve it anyway with: openhermes skills trust ${name} --force`,
    );
  }
  setSkillProps(file, (data) => {
    data.trust = "trusted";
    data.provenance = { source: "user", ...(data.provenance ?? {}), approved_by: "user", approved_at: new Date().toISOString(), approved_hash: skillTreeHash(dir), scan: scanSummary(findings) };
  });
  return findings;
}

export function blockSkill(home: Home, name: string): void {
  setSkillProps(requireSkill(home, name), (data) => {
    data.trust = "blocked";
  });
}

export function skillTrust(home: Home, name: string): Trust {
  return effectiveTrust(requireSkill(home, name));
}
