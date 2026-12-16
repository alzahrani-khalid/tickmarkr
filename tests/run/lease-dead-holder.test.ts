import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:os";
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { shq } from "../../src/adapters/types.js";
import { acceptanceGate, type AcceptanceGateOpts } from "../../src/gates/acceptance.js";
import { validateGraph, type AcceptanceItem } from "../../src/graph/schema.js";
import { processIdentity } from "../../src/run/git.js";
import {
  LeaseOrphanTimeout, ORACLE_TOKEN_ENV, readHolder, REPOSITORY_LEASE_TOKEN_ENV,
  tryReserve, withRepositoryLease, type RepositoryLeaseHolder, type RepositoryLeaseOptions,
} from "../../src/run/lease.js";
import { makeRepo, T } from "../helpers/tmprepo.js";

const loader = pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href;
const leaseHook = pathToFileURL(resolve("scripts/vitest-lease.ts")).href;
const fixtureLimit = 12_000;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const gateLimit = 8_000;
afterEach(() => vi.restoreAllMocks());

function running(pid: number): boolean {
  try {
    return !execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1_000,
    }).trim().startsWith("Z");
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

async function waitFor<T>(read: () => T | undefined, message: string, ms = 6_000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (performance.now() >= end) throw new Error(`fixture did not reach ${message}`);
    await pause(20);
  }
}

const carrierSource = `
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const [ready, done, checkLease] = process.argv.slice(2);
const oracleToken = process.env[${JSON.stringify(ORACLE_TOKEN_ENV)}];
const token = process.env[${JSON.stringify(REPOSITORY_LEASE_TOKEN_ENV)}];
if (!oracleToken) throw Error("fixture did not inherit the oracle token");
if (checkLease && JSON.parse(readFileSync(".git/tickmarkr-runner.lease", "utf8")).token !== token) {
  throw Error("fixture child started outside its runner lease");
}
writeFileSync(ready + ".draft", JSON.stringify({ pid: process.pid, parent: process.ppid, oracleToken, token }));
renameSync(ready + ".draft", ready);
const poll = setInterval(() => { if (existsSync(done)) process.exit(0); }, 20);
setTimeout(() => process.exit(0), ${fixtureLimit});
`;

// Exercise the production Vitest setup and close hooks in the process that actually owns the
// lease. A detached Node child keeps running even after its runner exits or its pipes close.
function fixture() {
  const repo = realpathSync(makeRepo({
    "carrier.mjs": carrierSource,
    "runner.mts": `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import lease from ${JSON.stringify(leaseHook)};
const mode = process.argv[2];
let close;
console.error = (...args) => writeFileSync("runner-wait", args.join(" "), { flag: "a" });
const ceiling = setTimeout(() => process.exit(42), ${fixtureLimit});
const teardown = await lease({ vitest: { onClose: fn => { close = fn; } } });
if (mode === "follow") {
  writeFileSync("followed", process.env[${JSON.stringify(ORACLE_TOKEN_ENV)}]);
  await teardown();
  await close();
  clearTimeout(ceiling);
} else {
  const child = spawn(process.execPath, ["carrier.mjs", "ready", "release-child", "check-lease"],
    { stdio: "ignore", detached: true });
  child.unref();
  const poll = setInterval(() => {
    if (!existsSync("ready") || !existsSync("release-root")) return;
    process.exit(mode === "shaped" ? ${128 + constants.signals.SIGHUP} : 0);
  }, 20);
}
`,
  }));
  const cmd = (...args: string[]) => ["exec", ...[process.execPath, "--import", loader, "runner.mts", ...args].map(shq)].join(" ");
  return { repo, cmd, path: join(repo, ".git/tickmarkr-runner.lease") };
}

function gate(repo: string, acceptance: AcceptanceItem[], opts: AcceptanceGateOpts = {}) {
  const task = validateGraph({ version: 1, spec: { source: "native", paths: ["p"], hash: "h" },
    tasks: [T("T1", { acceptance })] }).tasks[0]!;
  const fake = join(repo, "unused-judge.json");
  writeFileSync(fake, JSON.stringify({ tasks: {} }));
  return acceptanceGate(task, repo, "HEAD", { adapter: new FakeAdapter(fake), model: "fake-1" }, undefined, {
    oracleTimeoutMs: gateLimit, ...opts,
  });
}

interface Ready { pid: number; parent: number; oracleToken: string; token?: string }
function readReady(repo: string, name = "ready"): Ready | undefined {
  const path = join(repo, name);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Ready;
}

async function holding(repo: string, path: string) {
  const child = await waitFor(() => readReady(repo), "detached child's lease and token");
  const holder = readHolder(path)!;
  expect(holder).toMatchObject({ pid: child.parent, token: child.token, oracleToken: child.oracleToken });
  const identity = await processIdentity(holder.pid);
  expect(identity).toBeTruthy();
  // Leave time for at least one census before an externally triggered exit can reparent the child.
  await pause(350);
  return { child, holder, identity };
}

async function finishFixture(repo: string, result: Promise<unknown>) {
  writeFileSync(join(repo, "release-root"), "");
  writeFileSync(join(repo, "release-child"), "");
  await Promise.allSettled([result]);
  const child = readReady(repo);
  if (child) await waitFor(() => !running(child.pid) || undefined, "fixture child exit");
}

function copiedToken(repo: string, oracleToken: string) {
  const child = spawn(process.execPath, ["carrier.mjs", "outsider-ready", "release-outsider"], {
    cwd: repo, stdio: "ignore", env: { ...process.env, [ORACLE_TOKEN_ENV]: oracleToken, [REPOSITORY_LEASE_TOKEN_ENV]: "" },
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  return {
    ready: async () => {
      const row = await waitFor(() => readReady(repo, "outsider-ready"), "unrelated token carrier");
      expect(row).toMatchObject({ pid: child.pid, parent: process.pid, oracleToken, token: "" });
      return row.pid;
    },
    close: async () => { writeFileSync(join(repo, "release-outsider"), ""); await exit; },
  };
}

test("an oracle ended at its limit, by cancellation, by a signal or by a signal-shaped exit leaves no proved process that carries its token", async () => {
  for (const mode of ["limit", "cancel", "signal", "shaped"] as const) {
    const { repo, cmd, path } = fixture();
    const controller = new AbortController();
    // Exercise a test oracle as well as a command oracle. The named runner ignores the appended -t
    // because the fixture ends before it can report a verdict.
    const acceptance: AcceptanceItem[] = mode === "shaped" ? [{ oracle: "test", test: "never reports a verdict" }]
      : [{ oracle: "command", command: cmd(mode) }];
    const result = gate(repo, acceptance, { testCmd: cmd(mode), signal: controller.signal });
    try {
      const { child, holder, identity } = await holding(repo, path);
      expect(running(child.pid)).toBe(true);
      if (mode === "cancel") controller.abort(new Error("fixture cancelled"));
      if (mode === "signal") {
        expect(await processIdentity(holder.pid)).toBe(identity);
        process.kill(holder.pid, "SIGKILL");
      }
      if (mode === "shaped") writeFileSync(join(repo, "release-root"), "");
      const red = await result;
      expect(red).toMatchObject({ pass: false, meta: { infra: true, retryable: false } });
      expect(red.details).toContain({ limit: "time limit reached", cancel: "cancelled", signal: "terminated by signal",
        shaped: "signal-shaped exit" }[mode]);
      expect(running(child.pid), mode).toBe(false);
      expect(running(holder.pid), mode).toBe(false);
      expect(readHolder(path), mode).toBeUndefined();
    } finally { await finishFixture(repo, result); }
  }
}, 45_000);

test("the oracle after a killed one takes the runner lease at once", async () => {
  const { repo, cmd, path } = fixture();
  const result = gate(repo, [{ oracle: "command", command: cmd("signal") }, { oracle: "command", command: cmd("follow") }]);
  try {
    const { child, holder, identity } = await holding(repo, path);
    expect(await processIdentity(holder.pid)).toBe(identity);
    process.kill(holder.pid, "SIGKILL");
    const red = await result;
    expect(red.meta?.oracles).toMatchObject([{ index: 0, failure: "unverified" }]);
    expect(running(child.pid)).toBe(false);
    expect(readFileSync(join(repo, "followed"), "utf8")).not.toBe(holder.oracleToken);
    expect(existsSync(join(repo, "runner-wait"))).toBe(false);
    expect(readHolder(path)).toBeUndefined();
    expect(existsSync(`${path}.orphan`)).toBe(false);
  } finally { await finishFixture(repo, result); }
}, 25_000);

const leaseAttempt = (repo: string, opts: RepositoryLeaseOptions = {}) =>
  withRepositoryLease(repo, async () => "admitted", { isolated: true, inherited: "", pollMs: 10, protectOrphans: false, ...opts });

async function firstWait(repo: string, bound: number) {
  const stop = new AbortController();
  await expect(leaseAttempt(repo, { orphanBoundMs: bound, signal: stop.signal, onWait: () => stop.abort(new Error("saw the orphan")) }))
    .rejects.toThrow("saw the orphan");
}

test("two acquisitions that meet the same dead or released holder share one orphan bound", async () => {
  for (const released of [false, true]) {
    const { repo, path } = fixture();
    const oracleToken = `shared-bound-${released}`;
    const carrier = copiedToken(repo, oracleToken);
    try {
      const blocker = await carrier.ready();
      const holder: RepositoryLeaseHolder = { pid: released ? process.pid : 2_000_000_000,
        cwd: repo, at: 1, token: "lease-token", oracleToken, protectOrphans: true, ...(released ? { ownerReleased: true } : {}) };
      expect(tryReserve(path, holder)).toBe(true);
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
      try {
        await firstWait(repo, 60);
        clock.mockReturnValue(1_060);
        const onWait = vi.fn();
        const error = await leaseAttempt(repo, { orphanBoundMs: 60, onWait, signal: AbortSignal.timeout(2_000) }).catch(e => e);
        expect(error).toBeInstanceOf(LeaseOrphanTimeout);
        expect(error.blockers).toEqual([{ pid: blocker, executable: expect.stringContaining("node"), cwd: repo }]);
        expect(onWait).not.toHaveBeenCalled();
        expect(readHolder(path)).toEqual(holder);
      } finally { clock.mockRestore(); }
    } finally { await carrier.close(); }
    await expect(leaseAttempt(repo)).resolves.toBe("admitted");
    expect(existsSync(`${path}.orphan`)).toBe(false);
  }
}, 25_000);

test("a new holder identity or a record from the future starts a new bound", async () => {
  const { repo, path } = fixture();
  const oracleToken = "restart-orphan-clock";
  const carrier = copiedToken(repo, oracleToken);
  try {
    await carrier.ready();
    const holder = { pid: 2_000_000_000, cwd: repo, at: 1, token: "same-token", oracleToken, protectOrphans: true } as const;
    expect(tryReserve(path, holder)).toBe(true);
    const recordPath = `${path}.orphan`;
    const record = () => JSON.parse(readFileSync(recordPath, "utf8")) as { identity: string; at: number };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      await firstWait(repo, 60);
      const old = record();
      unlinkSync(path);
      expect(tryReserve(path, { ...holder, at: 2 })).toBe(true);
      clock.mockReturnValue(2_000);
      await firstWait(repo, 60);
      const next = record();
      expect(next).toEqual({ identity: expect.not.stringMatching(old.identity), at: 2_000 });
      writeFileSync(`${recordPath}.fixture`, JSON.stringify({ ...next, at: 9_000 }));
      renameSync(`${recordPath}.fixture`, recordPath);
      clock.mockReturnValue(3_000);
      await firstWait(repo, 60);
      expect(record()).toEqual({ ...next, at: 3_000 });
      clock.mockReturnValue(3_060);
      await expect(leaseAttempt(repo, { orphanBoundMs: 60, signal: AbortSignal.timeout(2_000) }))
        .rejects.toBeInstanceOf(LeaseOrphanTimeout);
    } finally { clock.mockRestore(); }
  } finally { await carrier.close(); }
}, 25_000);

test("an oracle survivor that cannot be ended keeps the lease and is named in the gate result", async () => {
  const { repo, cmd, path } = fixture();
  const result = gate(repo, [{ oracle: "command", command: cmd("shaped") }]);
  try {
    const { child, holder } = await holding(repo, path);
    const realKill = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === child.pid && signal === "SIGKILL") throw Object.assign(new Error("fixture denied kill"), { code: "EPERM" });
      return realKill(pid, signal);
    });
    writeFileSync(join(repo, "release-root"), "");
    const red = await result;
    expect(kill).toHaveBeenCalledWith(child.pid, "SIGKILL");
    expect(running(child.pid)).toBe(true);
    expect(readHolder(path)).toEqual(holder);
    expect(red.meta?.blockers).toEqual([{ pid: child.pid, executable: expect.stringContaining("node"), cwd: repo }]);
    expect(red.details).toContain(`pid ${child.pid} `);
    expect(red.details).toContain(`cwd ${repo}`);
  } finally { await finishFixture(repo, result); }
  await expect(leaseAttempt(repo)).resolves.toBe("admitted");
}, 25_000);

test("a process that only carries the token text is never signalled and blocks the reclaim by name", async () => {
  const { repo, cmd, path } = fixture();
  const result = gate(repo, [{ oracle: "command", command: cmd("shaped") }]);
  let carrier: ReturnType<typeof copiedToken> | undefined;
  try {
    const { child, holder } = await holding(repo, path);
    carrier = copiedToken(repo, child.oracleToken);
    const outsider = await carrier.ready();
    const kill = vi.spyOn(process, "kill");
    writeFileSync(join(repo, "release-root"), "");
    const red = await result;
    expect(kill.mock.calls.filter(([pid, signal]) => Math.abs(pid) === outsider && signal !== 0)).toEqual([]);
    expect(running(child.pid)).toBe(false);
    expect(running(outsider)).toBe(true);
    expect(readHolder(path)).toEqual(holder);
    expect(red.meta?.blockers).toEqual([{ pid: outsider, executable: expect.stringContaining("node"), cwd: repo }]);
    expect(red.details).toContain(`pid ${outsider} `);
    await expect(leaseAttempt(repo, { orphanBoundMs: 20, signal: AbortSignal.timeout(2_000) })).rejects.toMatchObject({
      name: "LeaseOrphanTimeout", blockers: red.meta?.blockers,
    });
  } finally {
    await finishFixture(repo, result);
    await carrier?.close();
  }
  await expect(leaseAttempt(repo)).resolves.toBe("admitted");
}, 25_000);
