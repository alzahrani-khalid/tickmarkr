import { execFileSync, spawn } from "node:child_process";
import { afterEach, expect, test, vi } from "vitest";
import { REMOTE_DRAIN_GRACE_MS, REMOTE_STDOUT_CAP, runRemoteCommand } from "../../src/cli/board-remote.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(spawn).mockClear();
});

const answer = '{"version":1,"empty":"no runs"}';
const printAnswer = `printf '%s' '${answer}'`;
const spill = (bytes: number) =>
  `printf '\\303\\277'; head -c ${bytes - 2} /dev/zero | LC_ALL=C tr '\\000' '\\377'`;
const delayedSpill = (bytes: number) => `(sleep 0.08; ${spill(bytes)}) &`;

async function expectGroupGone(pid: number | undefined): Promise<void> {
  if (pid === undefined) throw new Error("expected a spawned group leader");
  await vi.waitFor(() => {
    if (process.platform !== "linux") {
      expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/);
      return;
    }
    const rows = execFileSync("ps", ["-A", "-o", "pgid=,stat="], { encoding: "utf8" }).trim().split("\n");
    // An orphan can remain as a zombie until the host reaps it.
    const live = rows.some((row) => {
      const [group, state] = row.trim().split(/\s+/);
      return Number(group) === pid && !state?.startsWith("Z");
    });
    expect(live).toBe(false);
  });
}

test("a successful shell answer stands after the drain grace when a background member redirected its output or a descendant still holds the pipe and both are killed", async () => {
  const kill = vi.spyOn(process, "kill");
  for (const redirect of [">/dev/null", ""]) {
    const start = Date.now();
    const command = `sleep 20 ${redirect} & ${printAnswer}; exit 0`;
    expect(await runRemoteCommand(command, { timeoutMs: 200 })).toEqual({ ok: true, stdout: answer });
    const pid = vi.mocked(spawn).mock.results.at(-1)?.value?.pid;
    expect(kill).toHaveBeenCalledWith(-(pid ?? 0), "SIGKILL");
    if (!redirect) expect(Date.now() - start).toBeGreaterThanOrEqual(REMOTE_DRAIN_GRACE_MS - 5);
    await expectGroupGone(pid);
  }
  expect(spawn).toHaveBeenCalledTimes(2);
});

test("a stderr flood or a cap breach followed by a sleep each end with the process group gone within the bound", async () => {
  const cases = [
    { command: "yes stderr-flood >&2 & wait", timeoutMs: 200, reason: "timed out after 0.2 s" },
    { command: `sleep 20 & ${spill(REMOTE_STDOUT_CAP + 1)}; sleep 20`, timeoutMs: 1500, reason: "printed more than 4 MiB" },
  ];
  for (const { command, timeoutMs, reason } of cases) {
    const start = Date.now();
    expect(await runRemoteCommand(command, { timeoutMs })).toEqual({ ok: false, reason });
    expect(Date.now() - start).toBeLessThan(timeoutMs + REMOTE_DRAIN_GRACE_MS);
    expect(spawn).toHaveBeenLastCalledWith("/bin/sh", ["-c", command], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await expectGroupGone(vi.mocked(spawn).mock.results.at(-1)?.value?.pid);
  }
});

test("the cap refuses one raw stdout byte past four mebibytes before any decoding even when a descendant breaches it inside the drain grace after a valid answer and exit zero but passes exactly four mebibytes", async () => {
  const exact = await runRemoteCommand(spill(REMOTE_STDOUT_CAP));
  expect(exact.ok && exact.stdout.length).toBe(REMOTE_STDOUT_CAP - 1);
  expect(exact.ok && exact.stdout.slice(0, 2)).toBe("\u00FF\uFFFD");
  const refusal = { ok: false, reason: "printed more than 4 MiB" };
  expect(await runRemoteCommand(spill(REMOTE_STDOUT_CAP + 1))).toEqual(refusal);
  expect(await runRemoteCommand(
    `${printAnswer}; ${delayedSpill(REMOTE_STDOUT_CAP - Buffer.byteLength(answer) + 1)} exit 0`,
  )).toEqual(refusal);
}, 15_000);

test("compound terminal failures report the first matching reason in the closed order and a kill tickmarkr sent never reads as a signal and an external signal kill followed by an in-grace cap breach reads killed by signal", async () => {
  expect(await runRemoteCommand("sleep 20 & wait", { timeoutMs: 50 })).toEqual({
    ok: false, reason: "timed out after 0.05 s",
  });
  expect(await runRemoteCommand(`${spill(REMOTE_STDOUT_CAP + 1)}; sleep 20`)).toEqual({
    ok: false, reason: "printed more than 4 MiB",
  });
  expect(await runRemoteCommand(`${delayedSpill(REMOTE_STDOUT_CAP + 1)} exit 7`)).toEqual({
    ok: false, reason: "exited 7",
  });
  expect(await runRemoteCommand(`${delayedSpill(REMOTE_STDOUT_CAP + 1)} kill -KILL "$$"`)).toEqual({
    ok: false, reason: "killed by SIGKILL",
  });
}, 15_000);

test("a credential planted in the command or its stderr or a spawn failure appears in no remote reason or console output", async () => {
  const credential = "fixture-secret-board-credential";
  const writes = [vi.spyOn(process.stdout, "write"), vi.spyOn(process.stderr, "write")];
  expect(await runRemoteCommand(`printf '%s' '${credential}'; printf '%s' '${credential}' >&2; exit 9`)).toEqual({
    ok: false, reason: "exited 9",
  });
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error(credential); });
  expect(await runRemoteCommand(`printf '%s' '${credential}'`)).toEqual({ ok: false, reason: "could not start" });
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  vi.mocked(spawn).mockImplementationOnce(() =>
    real.spawn(`/dev/null/${credential}`, [], { stdio: ["ignore", "pipe", "ignore"] }));
  expect(await runRemoteCommand(`printf '%s' '${credential}'`)).toEqual({ ok: false, reason: "could not start" });
  for (const write of writes) {
    expect(write.mock.calls.some(([chunk]) => String(chunk).includes(credential))).toBe(false);
  }
});
