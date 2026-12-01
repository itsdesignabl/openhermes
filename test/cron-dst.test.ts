import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { nextRun } from "../src/gateway/cron.js";
import { Scheduler, type ScheduledRun } from "../src/gateway/scheduler.js";
import { tempHome } from "./helpers.js";

// Schedules follow local time, and the time zone is fixed when the process starts, so these tests
// run this file again in a child process with New York time, which has both daylight saving changes.
const ZONE = "America/New_York";

if (process.env.TZ !== ZONE) {
  test(`schedules across daylight saving changes (run again with TZ=${ZONE})`, () => {
    const env: NodeJS.ProcessEnv = { ...process.env, TZ: ZONE };
    delete env.NODE_TEST_CONTEXT; // a standalone run, not part of the parent's report
    // TAP, whatever this Node version's default reporter is, so the count of passed tests can be read
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fileURLToPath(import.meta.url)], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /# pass [1-9]/, "the tests ran");
  });
} else {
  const utc = (s: string) => new Date(`${s}Z`);

  test("clocks going back: the next run is always after the given time", () => {
    // 2026-11-01 06:30Z is 01:30 EST, the second time 01:30 comes round that night
    const after = utc("2026-11-01T06:30:00");
    const next = nextRun("*/15 * * * *", after)!;
    assert.ok(next > after, `${next.toISOString()} is after ${after.toISOString()}`);
    assert.equal(next.toISOString(), "2026-11-01T06:45:00.000Z");
    // through the whole night, every answer moves forward by 15 real minutes
    let t = utc("2026-11-01T04:00:00");
    for (let i = 0; i < 16; i++) {
      const n = nextRun("*/15 * * * *", t)!;
      assert.equal(n.getTime() - t.getTime(), 15 * 60_000, n.toISOString());
      t = n;
    }
  });

  test("clocks going back: a job at a fixed time runs once, not in both repeated hours", () => {
    // 01:30 EDT is 05:30Z; 01:30 EST (06:30Z) is skipped; the next one is the following night
    assert.equal(nextRun("30 1 * * *", utc("2026-11-01T05:00:00"))!.toISOString(), "2026-11-01T05:30:00.000Z");
    assert.equal(nextRun("30 1 * * *", utc("2026-11-01T05:30:00"))!.toISOString(), "2026-11-02T06:30:00.000Z");
    assert.equal(nextRun("30 1 * * *", utc("2026-11-01T05:30:20"))!.toISOString(), "2026-11-02T06:30:00.000Z", "a run late in that minute");
    assert.equal(nextRun("0 9,17 * * *", utc("2026-11-01T05:30:00"))!.toISOString(), "2026-11-01T14:00:00.000Z");
  });

  test("clocks going back: a fixed time whose first occurrence came before `after` runs the second time", () => {
    // first seen at 01:45 EDT (05:45Z), after the first 01:30: the 01:30 EST one is not lost to the next day
    assert.equal(nextRun("30 1 * * *", utc("2026-11-01T05:45:00"))!.toISOString(), "2026-11-01T06:30:00.000Z");
  });

  test("a job that names every hour repeats through the day, however it is written", () => {
    // "0 0-23" is hourly: 01:00 EDT (05:00Z), then 01:00 EST (06:00Z)
    assert.equal(nextRun("0 0-23 * * *", utc("2026-11-01T05:00:00"))!.toISOString(), "2026-11-01T06:00:00.000Z");
    assert.equal(nextRun("0-59/15 * * * *", utc("2026-11-01T06:00:00"))!.toISOString(), "2026-11-01T06:15:00.000Z");
  });

  test("clocks going forward: a time that does not exist runs at the first minute after the gap", () => {
    // 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z), so there is no 02:30
    assert.equal(nextRun("30 2 * * *", utc("2026-03-08T05:00:00"))!.toISOString(), "2026-03-08T07:00:00.000Z");
    assert.equal(nextRun("30 2 * * *", utc("2026-03-08T07:00:00"))!.toISOString(), "2026-03-09T06:30:00.000Z", "and the next day as usual");
    assert.equal(nextRun("*/15 * * * *", utc("2026-03-08T06:50:00"))!.toISOString(), "2026-03-08T07:00:00.000Z");
    assert.equal(nextRun("0 3 * * *", utc("2026-03-08T05:00:00"))!.toISOString(), "2026-03-08T07:00:00.000Z");
  });

  test("clocks going forward: a job that repeats every hour just follows real time", () => {
    // no catch-up at 03:00 for the skipped 02:15 or 02:05/02:35
    assert.equal(nextRun("15 * * * *", utc("2026-03-08T06:20:00"))!.toISOString(), "2026-03-08T07:15:00.000Z");
    assert.equal(nextRun("5,35 * * * *", utc("2026-03-08T06:40:00"))!.toISOString(), "2026-03-08T07:05:00.000Z");
  });

  /** Drives a scheduler with 30-second ticks over [from, to] and returns the times (UTC hh:mm) the job ran. */
  async function drive(schedule: string, from: string, to: string): Promise<string[]> {
    const { home, cleanup } = tempHome();
    try {
      fs.writeFileSync(path.join(home.vault, "Jobs", "job.md"), `---\nschedule: "${schedule}"\ntarget: none\n---\n\nCheck.\n`);
      const runs: string[] = [];
      let now = utc(from);
      const scheduler = new Scheduler(
        home,
        () => "main",
        () => ({ every: "", target: "none", active_hours: "" }),
        async (_r: ScheduledRun) => {
          runs.push(now.toISOString().slice(11, 16));
          return "delivered";
        },
        () => {},
      );
      for (; now <= utc(to); now = new Date(now.getTime() + 30_000)) await scheduler.tick(now);
      return runs;
    } finally {
      cleanup();
    }
  }

  test("the scheduler runs a */15 job about 4 times an hour through the repeated hour, not on every tick", async () => {
    // from 01:00 EDT to 02:00 EST: two hours of real time, the hour 01:xx twice.
    // 05:00 runs too: a slot in the minute the job is first seen counts as due.
    assert.deepEqual(await drive("*/15 * * * *", "2026-11-01T05:00:00", "2026-11-01T07:00:00"), ["05:00", "05:15", "05:30", "05:45", "06:00", "06:15", "06:30", "06:45", "07:00"]);
  });

  test("the scheduler runs a fixed-time job once on the night clocks go back, even if it starts in between", async () => {
    assert.deepEqual(await drive("30 1 * * *", "2026-11-01T05:00:00", "2026-11-01T07:00:00"), ["05:30"]);
    assert.deepEqual(await drive("30 1 * * *", "2026-11-01T05:45:00", "2026-11-01T07:00:00"), ["06:30"]);
  });

  test("the scheduler on the night clocks go forward: a skipped fixed time runs at 03:00, an hourly job does not run twice", async () => {
    assert.deepEqual(await drive("30 2 * * *", "2026-03-08T06:00:00", "2026-03-08T08:00:00"), ["07:00"]);
    assert.deepEqual(await drive("15 * * * *", "2026-03-08T06:00:00", "2026-03-08T08:00:00"), ["06:15", "07:15"]);
  });
}
