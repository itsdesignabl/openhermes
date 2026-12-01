import fs from "node:fs";
import path from "node:path";
import type { Home } from "./home.js";

/**
 * The files that decide what the agent may do: settings and policies, per-agent settings,
 * and the notes in the Inbox through which the user approves things. The agent's file tools
 * refuse to write them. A shell command that runs directly on the computer is not bound by
 * that, so these files are watched around every such command and put back if they changed.
 *
 * Every entry is listed, not only regular files: a link here is read through by the program,
 * so a command could otherwise put one in place and then change the settings by writing the
 * file it points to.
 */
export function controlFiles(home: Home): string[] {
  const out: string[] = [];
  const list = (dir: string, keep: (name: string) => boolean) => {
    if (!isDir(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (!e.isDirectory() && keep(e.name)) out.push(path.join(dir, e.name));
  };
  list(path.join(home.vault, "System"), () => true);
  list(path.join(home.vault, "Inbox"), (n) => n.toLowerCase().endsWith(".md"));
  for (const dir of agentDirs(home)) {
    const f = path.join(dir, "agent.md");
    if (form(f)) out.push(f);
  }
  return out;
}

/** The agents' folders, including one that is a link to a folder. */
function agentDirs(home: Home): string[] {
  const agents = path.join(home.vault, "Agents");
  if (!isDir(agents)) return [];
  return fs.readdirSync(agents).map((n) => path.join(agents, n)).filter(isDir);
}

/** The folders that hold control files, as they are now. */
function controlDirs(home: Home): string[] {
  const v = home.vault;
  return [path.join(v, "System"), path.join(v, "Inbox"), path.join(v, "Agents"), ...agentDirs(home)].map((d) => path.resolve(d));
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * What an entry is, looked at itself and never through a link: "file", "dir", the target of a
 * link (a Windows junction counts as one), or the identity of a file with more than one name.
 * A hard link is a second name for the same file, so writing the other name changes this one.
 * null when nothing is there.
 */
function form(p: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      return `link:${fs.readlinkSync(p)}`;
    } catch {
      return "link";
    }
  }
  if (st.isDirectory()) return "dir";
  if (st.isFile() && st.nlink <= 1) return "file";
  return `other:${st.dev}:${st.ino}:${st.nlink}`;
}

/** Removes what is at a path. A link is removed itself: what it points to is never touched. */
function removeEntry(p: string): void {
  const f = form(p);
  if (f === "dir") fs.rmSync(p, { recursive: true, force: true }); // does not follow links inside
  else if (f) fs.unlinkSync(p); // also removes a link to a folder, or a junction on Windows
}

/** Whether a command's text refers to the agent's own settings, approvals, keys or program. */
export function mentionsControlFiles(home: Home, command: string): boolean {
  const text = command.replace(/\\/g, "/").toLowerCase();
  if (/(^|[\s"'`=(/])(system\/|inbox\/|secrets\/|runtime\/|\.git\/)/.test(text)) return true;
  if (/policies\.md|config\.md|agent\.md|keys(\.enc)?\.json|gateway-token|command_allowlist|mcp_allowlist/.test(text)) return true;
  const root = home.root.replace(/\\/g, "/").toLowerCase();
  return ["secrets", "runtime", "vault/system", "vault/inbox"].some((d) => text.includes(`${root}/${d}`));
}

export interface GuardResult<T> {
  result: T;
  /** Files (relative to the home folder) that were changed, created or deleted, and have been put back. */
  restored: string[];
}

/**
 * Wraps work that could touch the control files. While any such work is running, one snapshot
 * taken at the start is the reference; everything that differs from it afterwards is undone.
 * Overlapping runs share that snapshot, so one run cannot "restore" another's tampering.
 * A file this process recorded with note() is left as that write left it, unless the command changed it again.
 */
export class SettingsGuard {
  private depth = 0;
  private baseline = new Map<string, Buffer>();
  /**
   * What each control file and control folder was at the start (see form()). Content alone is
   * not enough: a link to a copy with the same content would pass, and the copy can be written.
   */
  private forms = new Map<string, string>();
  private dirForms = new Map<string, string>();
  /**
   * Control files this process wrote while a command was running, and what they held afterwards.
   * null means the write removed the file. A shell command is not recorded here, so its changes
   * are still undone. Several conversations run at once, and a review or an "always" approval
   * can write one of these files during someone else's command.
   */
  private agentWrites = new Map<string, Buffer | null>();

  constructor(
    private home: Home,
    private onSettled: () => void = () => {},
    private onRestored: (files: string[]) => void = () => {},
  ) {}

  /** True while guarded work is running: file-change events for control files should be ignored until it ends. */
  get active(): boolean {
    return this.depth > 0;
  }

  covers(abs: string): boolean {
    const rel = path.relative(this.home.vault, abs).split(path.sep).join("/").toLowerCase();
    return rel.startsWith("system/") || (rel.startsWith("inbox/") && !rel.slice(6).includes("/")) || /^agents\/[^/]+\/agent\.md$/.test(rel);
  }

  private snapshot(): void {
    this.baseline = new Map();
    this.forms = new Map();
    this.dirForms = new Map();
    for (const f of controlFiles(this.home)) {
      const file = path.resolve(f);
      try {
        this.baseline.set(file, fs.readFileSync(file));
        this.forms.set(file, form(file)!);
      } catch {
        // unreadable right now: not part of the reference
      }
    }
    for (const dir of controlDirs(this.home)) {
      const f = form(dir);
      if (f) this.dirForms.set(dir, f);
    }
  }

  /**
   * Call after this process writes a file. While a command is running, that write is kept:
   * putting the file back would throw away an approval, an allowlist entry, or an Inbox
   * proposal that landed during the command. A later change by the command does not match
   * what was recorded, so it is still undone.
   */
  note(abs: string): void {
    if (this.depth === 0 || !this.covers(abs)) return;
    const file = path.resolve(abs);
    try {
      this.agentWrites.set(file, fs.readFileSync(file));
    } catch {
      this.agentWrites.set(file, null);
    }
  }

  /**
   * What this process should start from when it changes a control file in place, such as adding
   * an allowlist entry. While a command runs, that is the copy from before the command, with this
   * process's own writes since, not the file as it is now. The command may have changed the file,
   * and a write built on that change would be kept as this process's own, change included.
   * A file that only the command created does not exist as far as this is concerned.
   */
  readControl(abs: string): string {
    const file = path.resolve(abs);
    if (this.depth > 0 && this.covers(file)) {
      const own = this.agentWrites.has(file) ? this.agentWrites.get(file) : this.baseline.get(file);
      if (!own) throw new Error(`${this.home.display(file)} did not exist before the running command.`);
      return own.toString("utf8");
    }
    return fs.readFileSync(file, "utf8");
  }

  /** True when the file still holds exactly what this process wrote, including having been removed. */
  private keptByAgent(file: string, current: Buffer | null): boolean {
    if (!this.agentWrites.has(file)) return false;
    const noted = this.agentWrites.get(file) ?? null;
    if (noted === null) return current === null;
    return current !== null && current.equals(noted);
  }

  private read(file: string): Buffer | null {
    try {
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  }

  /** Puts every control file back to the reference. Returns what had to be put back. */
  private restore(): string[] {
    const restored: string[] = [];
    // Folders first: a control folder replaced by a link (or anything else) is removed, without
    // following it, and made again, so that nothing below it is read or written through the link.
    for (const [dir, was] of this.dirForms) {
      const is = form(dir);
      if (is === was) continue;
      if (is) {
        removeEntry(dir);
        restored.push(dir);
      }
      fs.mkdirSync(dir, { recursive: true });
    }
    for (const dir of controlDirs(this.home)) {
      const is = form(dir);
      if (this.dirForms.has(dir) || !is || is === "dir") continue;
      removeEntry(dir); // a new link to a folder, such as an agent's folder pointing into the workspace
      restored.push(dir);
    }
    for (const [file, content] of this.baseline) {
      const is = form(file);
      const was = this.forms.get(file);
      const current = is && is !== "dir" ? this.read(file) : null;
      if (is === was && current && current.equals(content)) continue;
      // This process writes regular files; a link or the like in their place is never its own.
      if ((is === was || is === "file" || is === null) && this.keptByAgent(file, current)) continue;
      // Whatever is there and is not a regular file, a link with the same content included, is
      // removed itself, and the saved copy goes back as a regular file. Nothing is written through a link.
      if (is !== "file") removeEntry(file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      restored.push(file);
    }
    for (const file of controlFiles(this.home).map((f) => path.resolve(f))) {
      if (this.baseline.has(file)) continue;
      if (form(file) === "file" && this.keptByAgent(file, this.read(file))) continue;
      removeEntry(file); // a control file that did not exist before, such as a ready-approved Inbox note or a link
      restored.push(file);
    }
    const names = restored.map((f) => this.home.display(f));
    if (names.length) this.onRestored(names);
    return names;
  }

  async run<T>(fn: () => Promise<T>): Promise<GuardResult<T>> {
    if (this.depth === 0) this.snapshot();
    this.depth++;
    let restored: string[] = [];
    try {
      const result = await fn();
      restored = this.restore();
      return { result, restored };
    } catch (err) {
      restored = this.restore();
      throw err;
    } finally {
      this.depth--;
      if (this.depth === 0) {
        this.baseline = new Map();
        this.forms = new Map();
        this.dirForms = new Map();
        this.agentWrites = new Map();
        // events for these files were ignored meanwhile: let the owner look at the settled state once
        this.onSettled();
      }
    }
  }
}
