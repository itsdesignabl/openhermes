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
  return controlEntries(home).files;
}

/**
 * The control files, and the folders they are found through, parents before what is in them.
 * The vault, System, Inbox, Agents and an agent's folder are followed when the user made them
 * links. Below System a link to a folder is an entry like a file, and real subfolders are walked.
 * In Agents, anything that is not a regular file is an agent's folder, even a link to nothing:
 * once its target appears, the program would read an agent.md through it.
 */
function controlEntries(home: Home): { dirs: string[]; files: string[] } {
  const v = path.resolve(home.vault);
  const dirs = [v];
  const files: string[] = [];
  if (!isDir(v)) return { dirs, files };
  const system = path.join(v, "System");
  const inbox = path.join(v, "Inbox");
  const agents = path.join(v, "Agents");
  dirs.push(system, inbox, agents);
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir)) {
      const p = path.join(dir, e);
      if (form(p) === "dir") {
        dirs.push(p);
        walk(p);
      } else files.push(p);
    }
  };
  if (isDir(system)) walk(system);
  if (isDir(inbox)) for (const e of fs.readdirSync(inbox)) if (e.toLowerCase().endsWith(".md") && form(path.join(inbox, e)) !== "dir") files.push(path.join(inbox, e));
  if (isDir(agents)) {
    for (const e of fs.readdirSync(agents)) {
      const dir = path.join(agents, e);
      const f = form(dir);
      if (!f || f === "file" || f.startsWith("other:")) continue;
      dirs.push(dir);
      const md = path.join(dir, "agent.md");
      if (isDir(dir) && form(md)) files.push(md);
    }
  }
  return { dirs, files };
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * What an entry is, looked at itself and never through a link: "file", "dir", "link:" and its
 * target (a Windows junction counts as a link), or the identity of a file with more than one name.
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
      return "link:";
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

/** Makes again a link the user had made. On Windows a link to a folder is made as a junction, which needs no privileges. */
function relink(was: string, p: string, folder: boolean): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(was.slice("link:".length), p, folder && process.platform === "win32" ? "junction" : undefined);
}

function tryRead(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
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
    const { dirs, files } = controlEntries(this.home);
    for (const dir of dirs) {
      const f = form(dir);
      if (f) this.dirForms.set(dir, f);
    }
    for (const file of files) {
      const f = form(file);
      if (!f) continue;
      // An entry that cannot be read, such as a link to nothing, is still recorded: it was there
      // before the command, so it is not removed afterwards as if the command had made it.
      this.forms.set(file, f);
      const content = tryRead(file);
      if (content) this.baseline.set(file, content);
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

  /**
   * Replaces an entry that holds what this process wrote, but that the command has since linked
   * (a symlink or a second name), with a regular file holding that write.
   */
  private unlinkOwnWrite(file: string, restored: string[]): void {
    const noted = this.agentWrites.get(file)!;
    removeEntry(file);
    fs.writeFileSync(file, noted);
    restored.push(file);
  }

  /**
   * Puts every control file and folder back to the reference. Returns what had to be put back.
   * Nothing the command made is followed: a link it put in place is removed itself, and what it
   * points to is never touched. A link the user had made before the command is made again as it was.
   */
  private restore(): string[] {
    const restored: string[] = [];
    // Folders first, parents before what is in them, so that nothing below is read or written
    // through a link the command put in place. This includes the vault itself; when it was
    // replaced by a link to a copy, only the control files are written back into the new folder,
    // and the vault's other notes stay where the link pointed.
    for (const [dir, was] of this.dirForms) {
      const is = form(dir);
      if (is === was) continue;
      if (is) removeEntry(dir);
      if (was.startsWith("link:")) relink(was, dir, true);
      else fs.mkdirSync(dir, { recursive: true });
      if (is || was.startsWith("link:")) restored.push(dir);
    }
    // A new link among the control folders, such as an agent's folder pointing into the workspace
    // (even to nothing yet), is removed. So is a new subfolder of System, with everything in it.
    const system = path.join(path.resolve(this.home.vault), "System") + path.sep;
    for (const dir of controlEntries(this.home).dirs) {
      const is = form(dir);
      if (!is || this.dirForms.has(dir) || (is === "dir" && !dir.startsWith(system))) continue;
      removeEntry(dir);
      restored.push(dir);
    }
    for (const [file, was] of this.forms) {
      const is = form(file);
      const saved = this.baseline.get(file);
      const current = is && is !== "dir" ? tryRead(file) : null;
      // An entry that could not be read before (a link to nothing) is left alone while it is the same entry.
      if (is === was && (saved ? current !== null && current.equals(saved) : true)) continue;
      if (this.keptByAgent(file, current)) {
        // This process writes regular files, or through a link the user had made.
        if (is === null || is === "file" || is === was) continue;
        this.unlinkOwnWrite(file, restored);
        continue;
      }
      if (was.startsWith("link:")) {
        // The user made this link before the command: it is made again as it was, and the saved
        // content goes back through it, since that is where the user chose to keep the file.
        if (is !== was) {
          removeEntry(file);
          relink(was, file, false);
        }
        const now = tryRead(file);
        if (saved && !(now && now.equals(saved))) fs.writeFileSync(file, saved);
      } else {
        // Whatever is there and is not a regular file, a link with the same content included, is
        // removed itself, and the saved copy goes back as a regular file.
        if (is !== "file") removeEntry(file);
        if (saved) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, saved);
        }
      }
      restored.push(file);
    }
    for (const file of controlEntries(this.home).files) {
      if (this.forms.has(file)) continue;
      if (this.keptByAgent(file, tryRead(file))) {
        if (form(file) !== "file") this.unlinkOwnWrite(file, restored);
        continue;
      }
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
