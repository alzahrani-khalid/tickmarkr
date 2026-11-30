import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetLsofProbeTimeoutMsForTests, setLsofProbeTimeoutMsForTests, workerReapHost } from "../../src/run/stall.js";

// v2.29.0 T4 (SCOPE-2290 A5): the lsof cwd read's timeout is seamed alone. The real execFile still runs
// and still enforces each timeout; the wrapper only records the options each probe was spawned with.
const { calls } = vi.hoisted(() => ({ calls: [] as { command: string; timeout: unknown }[] }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFile = (...args: Parameters<typeof real.execFile>) => {
    const [command, , options] = args as unknown as [string, string[], { timeout?: number }];
    calls.push({ command, timeout: options?.timeout });
    return (real.execFile as (...rest: unknown[]) => unknown)(...args);
  };
  return { ...real, execFile };
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const priorPath = process.env.PATH;
let dir: string;

beforeEach(() => {
  calls.length = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "tkr-clock-seams-")));
  // ps answers at once in both cases, so only lsof can hold a reading.
  writeFileSync(join(dir, "ps"), "#!/bin/sh\necho 'node TICKMARKR_SUITE_PARENT=4242'\n");
  chmodSync(join(dir, "ps"), 0o755);
  process.env.PATH = `${dir}:${priorPath ?? ""}`;
  // Linux reads /proc and never spawns lsof: take the Darwin branch on every host.
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
});

afterEach(() => {
  resetLsofProbeTimeoutMsForTests();
  Object.defineProperty(process, "platform", originalPlatform);
  if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
  rmSync(dir, { recursive: true, force: true });
});

const lsofStandIn = (body: string) => {
  writeFileSync(join(dir, "lsof"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "lsof"), 0o755);
};

test("an lsof reading that never answers is timed out at the seamed lsof timeout and read unreadable, while a ps call keeps its own fifteen-second timeout", async () => {
  lsofStandIn("exec sleep 30"); // exec: the timeout's SIGTERM lands on the sleeper itself, nothing outlives the test
  setLsofProbeTimeoutMsForTests(300);
  const started = Date.now();
  await expect(workerReapHost.inspect(process.pid)).resolves.toBeUndefined();
  const elapsed = Date.now() - started;
  expect(calls).toEqual([{ command: "lsof", timeout: 300 }, { command: "ps", timeout: 15_000 }]);
  expect(elapsed).toBeGreaterThanOrEqual(300);
  // loose guard (test-margins rule): far under the 15 s production timeout, so the seam, not the default, ended it
  expect(elapsed).toBeLessThan(10_000);
}, 30_000);

test("with the lsof setter off an lsof reading keeps its fifteen-second production timeout", async () => {
  lsofStandIn(`printf 'p%s\\nn%s\\n' "$3" ${JSON.stringify(dir)}`);
  setLsofProbeTimeoutMsForTests(300);
  resetLsofProbeTimeoutMsForTests();
  await expect(workerReapHost.inspect(process.pid)).resolves.toEqual({ cwd: dir, suiteParent: 4242 });
  expect(calls).toEqual([{ command: "lsof", timeout: 15_000 }, { command: "ps", timeout: 15_000 }]);
});
