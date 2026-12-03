import fs from "node:fs";
import path from "node:path";
import type { Home } from "../kernel/home.js";
import { writeAtomic } from "../tools/builtin.js";
import { formatNote, parseNote } from "../vault/frontmatter.js";
import { skillSlug } from "./proposals.js";
import { effectiveTrust, scanSkillDir, skillTreeHash, type Finding, type Trust } from "./scanner.js";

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
        if (bytes > MAX_IMPORT_BYTES) {
          throw new Error(`${path.basename(folder)} is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB and was not imported.`);
        }
      }
    }
  };
  walk(folder);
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
  const results: ImportResult[] = [];
  for (const folder of folders) {
    const original = parseNote<Record<string, any>>(fs.readFileSync(path.join(folder, "SKILL.md"), "utf8"));
    const base = skillSlug(String(original.data.name ?? path.basename(folder))) || "imported-skill";
    let name = base;
    for (let i = 2; fs.existsSync(path.join(skillsDir(home), name)); i++) name = `${base}-${i}`;
    const dest = home.resolveInside(path.join("Skills", name));
    // Measured first, then copied under a name the agent does not list. The folder is moved into Skills
    // only after trust has been rewritten. A copy that stops halfway used to leave SKILL.md where it was
    // written, still saying whatever trust the skill claimed, and that claim was believed.
    assertImportSize(folder);
    const staging = home.resolveInside(path.join("Skills", `.${name}.importing`));
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      fs.cpSync(folder, staging, {
        recursive: true,
        filter: (s) => !fs.lstatSync(s).isSymbolicLink(), // links could point outside the home folder
      });
      if (mask) maskTextFiles(staging, folder, mask);
      const findings = scanSkillDir(staging);
      const trust: Trust = findings.some((f) => f.severity === "block") ? "blocked" : "review";
      setSkillProps(path.join(staging, "SKILL.md"), (data) => {
        data.name = name;
        data.description = String(data.description ?? "").replace(/\s+/g, " ").trim();
        data.trust = trust;
        data.provenance = { source: "import", imported_from: folder, imported_at: new Date().toISOString(), scan: scanSummary(findings) };
      });
      fs.renameSync(staging, dest);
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
