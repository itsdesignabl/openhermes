/** "30m", "2h", "45s", "1d" → milliseconds. Returns null when the text is not a duration. */
export function parseDuration(text: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)\s*$/i.exec(text);
  if (!m) return null;
  const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase()]!;
  return Number(m[1]) * unit;
}

interface Field {
  values: Set<number>;
  any: boolean;
}

const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseField(text: string, index: number): Field {
  const [min, max] = RANGES[index]!;
  const names = index === 3 ? MONTHS : index === 4 ? DAYS : [];
  const num = (s: string): number => {
    const named = names.indexOf(s.toLowerCase());
    const n = named >= 0 ? named + (index === 3 ? 1 : 0) : Number(s);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`'${s}' is out of range in '${text}'`);
    return n;
  };
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in '${part}'`);
    let lo: number, hi: number;
    if (range === "*") [lo, hi] = [min, max];
    else if (range!.includes("-")) {
      const [a, b] = range!.split("-");
      [lo, hi] = [num(a!), num(b!)];
    } else {
      lo = num(range!);
      hi = stepText === undefined ? lo : max;
    }
    if (lo > hi) throw new Error(`bad range '${part}'`);
    for (let v = lo; v <= hi; v += step) values.add(index === 4 && v === 7 ? 0 : v);
  }
  return { values, any: text === "*" };
}

/** Wall-clock fields of a time: minute, hour, day of month, month (1-12), weekday (0 = Sunday). */
type Wall = [number, number, number, number, number];

interface Compiled {
  matches: (wall: Wall) => boolean;
  fixedTime: boolean;
}

// The scheduler asks about every job on every tick, so each expression is parsed once.
const compiled = new Map<string, Compiled>();

function compile(expr: string): Compiled {
  const known = compiled.get(expr);
  if (known) return known;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("a schedule needs five fields: minute hour day month weekday");
  const [minute, hour, dom, month, dow] = parts.map(parseField) as [Field, Field, Field, Field, Field];
  const matches = ([mi, h, day, mo, wd]: Wall): boolean => {
    if (!minute.values.has(mi) || !hour.values.has(h) || !month.values.has(mo)) return false;
    const domOk = dom.values.has(day);
    const dowOk = dow.values.has(wd);
    // cron rule: when both day fields are restricted, either one matching is enough
    return dom.any || dow.any ? domOk && dowOk : domOk || dowOk;
  };
  // A job at fixed times of day names one minute and not every hour ("30 2 * * *", "0 9,17 * * *").
  // Others repeat through the day ("*/15 * * * *", "0 * * * *", "5,35 0-23 * * *") and simply follow
  // real time when clocks change.
  const c = { matches, fixedTime: minute.values.size === 1 && hour.values.size < 24 };
  if (compiled.size >= 200) compiled.clear();
  compiled.set(expr, c);
  return c;
}

const localWall = (d: Date): Wall => [d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];

/** The local wall-clock time as if it were UTC, so wall-clock minutes can be counted and compared. */
const wallMs = (d: Date): number => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());

/** Standard five-field cron: minute hour day-of-month month day-of-week, in local time. */
export function parseCron(expr: string): (date: Date) => boolean {
  const { matches } = compile(expr);
  return (d) => matches(localWall(d));
}

/**
 * The first matching minute strictly after `after`, or null if there is none within about a year.
 *
 * Time moves forward in real minutes and only the fields are read in local time, because stepping the
 * local clock goes wrong when daylight saving time changes. Around those changes it follows the usual
 * cron rules:
 * - When clocks go forward, a job at a fixed time that does not exist that day (02:30 in a skipped
 *   hour) runs at the first minute after the gap (03:00), so a daily job is not lost.
 * - When clocks go back, a job at a fixed time ("30 1 * * *") runs only once in the repeated hour:
 *   the second time round is skipped if the first was in the minute of `after` or later, which is
 *   the case when `after` is the job's last run. If the first came earlier (the job was not being
 *   watched yet), the second one runs.
 * Jobs that repeat through the day just follow real time: none of this applies to them.
 */
export function nextRun(expr: string, after: Date): Date | null {
  const { matches, fixedTime } = compile(expr);
  const start = Math.floor(after.getTime() / 60_000) * 60_000;
  let t = start;
  let prevWall = wallMs(new Date(t));
  for (let i = 0; i < 366 * 24 * 60; i++) {
    t += 60_000;
    const d = new Date(t);
    const wall = wallMs(d);
    // clocks went forward: a fixed-time job checks the wall-clock minutes that were skipped
    for (let w = prevWall + 60_000; fixedTime && w < wall; w += 60_000) {
      const s = new Date(w);
      if (matches([s.getUTCMinutes(), s.getUTCHours(), s.getUTCDate(), s.getUTCMonth() + 1, s.getUTCDay()])) return d;
    }
    prevWall = wall;
    if (!matches(localWall(d))) continue;
    if (fixedTime) {
      // clocks went back within the last day: did this same wall-clock minute already come round?
      const shift = d.getTimezoneOffset() - new Date(t - 86_400_000).getTimezoneOffset();
      const first = t - shift * 60_000;
      if (shift > 0 && first >= start && wallMs(new Date(first)) === wall) continue;
    }
    return d;
  }
  return null;
}

/** "08:00-22:00" (may wrap past midnight). Empty text means always. */
export function withinHours(window: string, now: Date): boolean {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(window);
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const t = now.getHours() * 60 + now.getMinutes();
  return start <= end ? t >= start && t < end : t >= start || t < end;
}
