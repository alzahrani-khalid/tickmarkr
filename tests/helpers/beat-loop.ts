import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TeardownLedger } from "./owned-process.js";

export const BEAT_LOOP_FIXTURE_DIR = "TICKMARKR_TEST_BEAT_LOOP_DIR";

type LoopIdentity = { birth: string; command: string };

type LoopRead = LoopIdentity | "DEAD" | "UNKNOWN";

// Read the same birth field as beat-lifecycle. One census bounds each sweep.
function inspectLoops(pids: readonly number[]): Map<number, LoopRead> {
  const result = new Map<number, LoopRead>();
  if (!pids.length) return result;
  const ps = spawnSync("ps", ["-ww", "-o", "pid=", "-o", "stat=", "-o", "lstart=", "-o", "command=", "-p", pids.join(",")], {
    encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C" },
  });
  if ((ps.status !== 0 && ps.status !== 1) || ps.stderr?.trim()) return result;
  for (const pid of pids) result.set(pid, "DEAD");
  for (const line of (ps.stdout ?? "").split("\n")) {
    const row = /^\s*(\d+)\s+(\S+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*\S)\s*$/.exec(line);
    if (row) {
      result.set(Number(row[1]), row[2]!.startsWith("Z") ? "DEAD" : { birth: row[3]!, command: row[4]! });
    } else if (line.trim()) {
      // A malformed census cannot prove that an omitted row is dead.
      return new Map();
    }
  }
  return result;
}

export async function releaseBeatLoops(
  directory: string,
  { inspect = inspectLoops, timeoutMs = 30_000 }: { inspect?: typeof inspectLoops; timeoutMs?: number } = {},
): Promise<void> {
  writeFileSync(join(directory, "release"), "");
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const loops = readdirSync(directory).filter(name => /^loop-[1-9]\d*\.json$/.test(name))
      .map(name => JSON.parse(readFileSync(join(directory, name), "utf8")) as LoopIdentity & { pid: number });
    const current = inspect(loops.map(loop => loop.pid));
    const remaining = loops.flatMap(({ pid, birth, command }) => {
      const seen = current.get(pid) ?? "UNKNOWN";
      if (seen === "DEAD" || (typeof seen === "object" && (seen.birth !== birth || seen.command !== command))) return [];
      return [`${pid} (birth ${birth}${seen === "UNKNOWN" ? ", identity unreadable" : ""})`];
    });
    if (!remaining.length) return;
    if (performance.now() >= deadline) throw new Error(`beat loop teardown survivors: ${remaining.join(", ")}`);
    await delay(25);
  }
}

/** The regular ledger still owns launchers and stand-ins. Registered loops respond to
 * the release marker and are reaped by identity, even if they detached from a launcher. */
export async function teardownBeatFixture(
  directory: string,
  processes: TeardownLedger,
  kill: Parameters<TeardownLedger["teardown"]>[0],
): Promise<void> {
  try {
    await releaseBeatLoops(directory);
  } finally {
    for (let i = processes.children.length - 1; i >= 0; i--) {
      if (existsSync(join(directory, `loop-${processes.children[i]!.pid}.json`))) processes.children.splice(i, 1);
    }
    await processes.teardown(kill);
  }
}

/** Only the loop registers itself, before dispatch can publish its first beat. */
export function registerBeatLoop(): string | undefined {
  const directory = process.argv.includes("--loop") ? process.env[BEAT_LOOP_FIXTURE_DIR] : undefined;
  if (!directory) return;
  const identity = inspectLoops([process.pid]).get(process.pid) ?? "UNKNOWN";
  if (typeof identity !== "object") throw new Error("fixture cannot record beat loop identity: " + identity);
  const path = join(directory, `loop-${process.pid}.json`);
  writeFileSync(path + ".tmp", JSON.stringify({ pid: process.pid, ...identity }));
  renameSync(path + ".tmp", path);

  const release = join(directory, "release");
  if (existsSync(release)) process.exit(0);
  return release;
}

/** Release only at the sleep boundary, after the claimed tick has returned.
 * The first tick can also be held over IPC by an individual test. */
export async function fixtureBeatSleep(ms: number, release: string | undefined): Promise<void> {
  if (!release) return delay(ms);
  const wake = new AbortController();
  const check = setInterval(() => { if (existsSync(release)) wake.abort(); }, 25);
  try {
    if (process.connected) {
      const resume = once(process, "message", { signal: wake.signal });
      process.send!("first beat sleep");
      await resume;
      process.disconnect!();
    } else {
      await delay(ms, undefined, { signal: wake.signal });
    }
  } catch (error) {
    if (!wake.signal.aborted) throw error;
    process.exit(0);
  } finally {
    clearInterval(check);
  }
}

export const beatLoopFixtureSource = `
import { registerBeatLoop, fixtureBeatSleep } from ${JSON.stringify(import.meta.url)};
const loopRelease = registerBeatLoop();
`;
