import { afterEach, expect, test, vi } from "vitest";
import { herdrSealShellPrefix, sealHerdrEnv } from "../../src/drivers/subprocess.js";
import { sh, workerLimitExport, workerLimits } from "../../src/run/git.js";

// v2.51.0: Vitest 1 and 2 stop when their maximum is below their own minimum, one worker for each core, and Vitest 4 and 5 read
// VITEST_MAX_WORKERS alone. Until then the limit held in Vitest 3 only.
afterEach(() => { vi.unstubAllEnvs(); });
const PRINT = "printf '%s %s %s' \"$VITEST_MAX_FORKS\" \"$VITEST_MIN_FORKS\" \"$VITEST_MAX_WORKERS\"";

test("an exported VITEST_MAX_WORKERS lowers the limit and never raises it", () => {
  for (const [own, workers] of [[undefined, "4"], ["2", "2"], ["9", "4"], ["50%", "4"], ["0", "4"], ["", "4"], ["2; id", "4"]] as const)
    expect(workerLimits("4", own === undefined ? {} : { VITEST_MAX_WORKERS: own }), String(own)).toEqual({ VITEST_MAX_FORKS: "4", VITEST_MIN_FORKS: "1", VITEST_MAX_WORKERS: workers });
  expect(workerLimitExport("4", { VITEST_MAX_WORKERS: "3" })).toBe("export VITEST_MAX_FORKS='4'; export VITEST_MIN_FORKS='1'; export VITEST_MAX_WORKERS='3'");
});

test("a check's shell, a worker's process and a worker's pane all carry the three", async () => {
  vi.stubEnv("VITEST_MAX_FORKS", "5");
  vi.stubEnv("VITEST_MIN_FORKS", "8");
  vi.stubEnv("VITEST_MAX_WORKERS", undefined);
  const [max, min, workers] = (await sh(PRINT, "/tmp")).stdout.split(" ");
  expect([min, workers]).toEqual(["1", max]);
  const sealed = sealHerdrEnv(process.env);
  expect(sealed.VITEST_MIN_FORKS).toBe("1");
  expect(sealed.VITEST_MAX_WORKERS).toBe(sealed.VITEST_MAX_FORKS);
  const pane = (await sh(`${herdrSealShellPrefix(process.env)}${PRINT}`, "/tmp")).stdout.split(" ");
  expect(pane).toEqual([sealed.VITEST_MAX_FORKS, "1", sealed.VITEST_MAX_FORKS]);
});
