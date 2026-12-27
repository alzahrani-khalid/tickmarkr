import { join } from "node:path";
// T7: journal + telemetry identical with vs without the attention-only notify sink
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExecutorDriver } from "../../src/drivers/types.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitHead, worktreePath } from "../../src/run/git.js";
import { Journal, readJournalSnapshot, type JournalEvent, type TelemetryRow } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";
import { comparableWorkerDigest } from "../helpers/worker-stream.js";

// Hold measured host input constant when comparing the observational sinks byte for byte.
import { resetHostLatencySampleForTests, setHostLatencySampleForTests } from "../../src/run/host-health.js";
beforeEach(() => { setHostLatencySampleForTests(async () => 20); });
afterEach(() => { resetHostLatencySampleForTests(); });

const VERDICT = "fake-judge-verdict-marker-39";

// Keep Git's per-repository branch and commit summary out of the compared worker output.
const tasks = {
  T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1 >/dev/null`, result: { ok: true, summary: "t1" } }],
};
const cleanScript = { tasks };

const failScript = {
  judge: { pass: false, criteria: [{ criterion: "c1", met: false, reason: VERDICT }] },
  review: { approve: true, issues: [] },
  tasks,
};

// Artifact paths (review rawPath/briefPath) are absolute and rooted in each fixture's tmp repo; mask
// only that root so the run-relative tail — `.tickmarkr/runs/<runId>/review-raw-T1-<channel>.txt` —
// still has to agree byte-for-byte (the runId inside it is swapped by the exact runId pass).
function swapPrefix<T>(obj: T, from: string, to: string): T {
  if (typeof obj === "string") return (obj.startsWith(from + "/") ? to + obj.slice(from.length) : obj) as T;
  if (Array.isArray(obj)) return obj.map((x) => swapPrefix(x, from, to)) as T;
  if (obj && typeof obj === "object") {
    return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, swapPrefix(v, from, to)])) as T;
  }
  return obj;
}

function swapExact<T>(obj: T, from: string, to: string): T {
  if (from === to) return obj;
  if (typeof obj === "string") return (obj === from ? to : obj) as T;
  if (Array.isArray(obj)) return obj.map((x) => swapExact(x, from, to)) as T;
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = swapExact(v, from, to);
    return out as T;
  }
  return obj;
}

// v2.0 T2 (OBS-554): a gate-result row carries its own measurement — the gate's wall-clock
// durationMs (plus per-invocation spans for judge/review, and the test gate's two halves) bracketed
// by host load samples. Same standing as `ts` above and `durationMs` in normTelemetry below:
// notifications could in principle make a gate slower or land it on a busier host; they cannot
// change what it does. That the measurement is PRESENT on all seven gates is pinned by
// tests/run/gate-telemetry.test.ts — this oracle only asks whether notifying changed the run.
const MEASURED = new Set(["durationMs", "seatDurationMs", "selectedDurationMs", "fullDurationMs", "load1Start", "load1End", "load1Max", "load1Mean"]);
function maskMeasured<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map(maskMeasured) as T;
  if (obj && typeof obj === "object") {
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, MEASURED.has(k) ? "<MEASURED>" : maskMeasured(v)]),
    ) as T;
  }
  return obj;
}

function normJournal(events: JournalEvent[], repo: string, runId: string, baseRef: string, taskId = "T1") {
  const engagements = new Map<string, number>();
  const invocations = new Map<string, number>();
  const closes = new Map<unknown, number>();
  return events.map((e, i) => {
    let row = { ...e, ts: String(i) };
    const engagementId = row.data.engagementId;
    if (engagementId !== undefined) {
      expect(engagementId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      if (typeof engagementId !== "string") throw new Error("invalid engagement ID");
      if (!engagements.has(engagementId)) engagements.set(engagementId, engagements.size);
      row = { ...row, data: { ...row.data, engagementId: `ENGAGEMENT-${engagements.get(engagementId)}` } };
    }
    if (row.event === "build-receipt") {
      // Canonicalize random identities, retaining start/terminal correlation and distinct rounds.
      const attribution = row.data.attribution as { invocation: string };
      expect(attribution).toMatchObject({ runId, taskId });
      expect(attribution.invocation).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      if (!invocations.has(attribution.invocation)) invocations.set(attribution.invocation, invocations.size);
      row = { ...row, data: { ...row.data, attribution: {
        ...attribution, invocation: `INVOCATION-${invocations.get(attribution.invocation)}`,
      } } };
    }
    if (row.event === "tip-identity-close") {
      expect(row.data.tip).toMatch(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
      expect(row.data.key).toMatch(/^[0-9a-f-]{36}$/);
      closes.set(row.data.key, closes.size);
      row = { ...row, data: { ...row.data, key: `CLOSE-${closes.get(row.data.key)}`, tip: "<TIP>" } };
    }
    if (row.event === "run-end" && row.data.tipCloseKey !== undefined) {
      expect(closes.has(row.data.tipCloseKey)).toBe(true);
      row = { ...row, data: { ...row.data, tipCloseKey: `CLOSE-${closes.get(row.data.tipCloseKey)}` } };
    }
    if (row.event === "run-end" && row.data.commandFreeTip !== undefined) {
      const merge = events.slice(0, i).reverse().find((event) => event.event === "merge");
      expect(row.data.commandFreeTip).toBe(merge?.data.commit ?? baseRef);
      row = { ...row, data: { ...row.data, commandFreeTip: "<TIP>" } };
    }
    if (row.event === "worker-launch") {
      // Focus needs the recorded ownership. Prove the actual launch identity
      // before normalizing the two fixtures' different repositories/runs.
      const slot = row.data.slot as { name: string; cwd: string };
      expect(slot.cwd).toBe(worktreePath(repo, `tickmarkr/${runId}--${taskId}`));
      expect(slot.name).toBe(`${taskId}-worker-fake-a${row.data.attempt}-${runId.replace(/^run-/, "")}`);
      // OBS-1109: the attempt's ownership evidence — a fresh random nonce and its run's dispatch script.
      expect(row.data.nonce).toMatch(/^[0-9a-f]{8}$/);
      expect(row.data.dispatchScript).toBe(`${Journal.open(repo, runId).dir}/prompts/${taskId}-a${row.data.attempt}.sh`);
      row = { ...row, data: { ...row.data, nonce: "<NONCE>", dispatchScript: `<PROMPTS>/${taskId}-a${row.data.attempt}.sh`,
        slot: { ...slot, cwd: "<WORKTREE>", name: `<RUNID>-${taskId}-${row.data.attempt}` } } };
    }
    if (row.event === "worker-result") {
      const streamSha256 = comparableWorkerDigest(Journal.open(repo, runId).dir, events, row);
      row = { ...row, data: { ...row.data, streamSha256 } };
    }
    if (row.event === "worker-process-reaped") {
      // PGIDs and slot run IDs are host identities, not effects of the notification sink.
      expect(row.data.slot).toBe(`${taskId}-worker-fake-a${row.data.attempt}-${runId.replace(/^run-/, "")}`);
      expect(row.data).toHaveProperty("processGroup");
      expect(row.data.survivors === null || Array.isArray(row.data.survivors)).toBe(true);
      row = { ...row, data: { ...row.data, processGroup: typeof row.data.processGroup === "number" ? "<PGID>" : null,
        slot: `<RUNID>-${taskId}-${row.data.attempt}` } };
    }
    if (row.event === "gate-result") {
      // Mask values only after proving the row carried one. Two equally missing durationMs fields
      // must fail this identity oracle rather than normalize into a false equality.
      if (row.data.replayedFromAttempt !== undefined) {
        // The newly funded repairs can replay an unchanged subject; replay measures no new gate.
        expect(Object.hasOwn(row.data, "durationMs")).toBe(false);
      } else {
        expect(Object.hasOwn(row.data, "durationMs")).toBe(true);
        expect(typeof row.data.durationMs).toBe("number");
      }
      row = { ...row, data: maskMeasured(row.data) };
    }
    // Keep the provenance check while normalizing the measured round's clock and Git identity.
    if (row.data.sourceHead !== undefined || row.data.sourceTs !== undefined) {
      const source = events.slice(0, i).find((event) => event.event === "gate-result" && event.taskId === row.taskId
        && event.data.gate === row.data.gate && event.data.sourceHead === undefined
        && event.ts === row.data.sourceTs && event.data.attempt === row.data.sourceAttempt
        && event.data.subjectHead === row.data.sourceHead);
      expect(source).toBeDefined();
      row = { ...row, data: { ...row.data, sourceHead: "<COMMIT>", sourceTs: "<MEASURED-AT>" } };
    }
    // Queue row 240 (D-2138): cleanup hashes and paths vary by fixture, while every recovery row remains compared.
    if (row.event === "worktree-preserved" || row.event === "worktree-removed") {
      expect(row.data.ref).toMatch(/^refs\/tickmarkr\/preserved\/[a-f0-9]{40}$/);
      row = { ...row, data: { ...row.data, ref: "refs/tickmarkr/preserved/<HASH>" } };
      if (row.event === "worktree-removed") {
        expect(row.data.head).toMatch(/^[a-f0-9]{40}$/);
        expect(row.data.dir).toBe(worktreePath(repo, `tickmarkr/${runId}--${row.data.task}`));
        row = { ...row, data: { ...row.data, head: "<HASH>", dir: "<WORKTREE>" } };
      }
    }
    row = swapPrefix(row, repo, "<REPO>");
    row = row.event === "gate-result"
      ? { ...row, data: Object.fromEntries(Object.entries(row.data).map(([k, v]) =>
          [k, typeof v === "string" && (k === "rawPath" || k === "briefPath") ? v.replace(`/${runId}/`, "/<RUNID>/") : v])) }
      : row;
    row = swapExact(row, runId, "<RUNID>");
    row = swapExact(row, `tickmarkr/${runId}`, "tickmarkr/<RUNID>");
    row = swapExact(row, `tickmarkr/${runId}--${taskId}`, "tickmarkr/<RUNID>--T1");
    row = swapExact(row, baseRef, "<BASEREF>");
    if (row.event === "merge" && typeof row.data.commit === "string") {
      row = { ...row, data: { ...row.data, commit: "<COMMIT>" } };
    }
    // OBS-1151: a judgment names the commit it judged — repository-specific exactly like a merge commit.
    if (row.event === "gate-result" && row.data.judgment && typeof row.data.judgment === "object") {
      const judgment = row.data.judgment as Record<string, unknown>;
      expect(judgment.commit).toMatch(/^[0-9a-f]{40}$/);
      row = { ...row, data: { ...row.data, judgment: { ...judgment, commit: "<COMMIT>" } } };
    }
    // Test and semantic rows name the git commit their subject was measured on.
    if (row.event === "gate-result" && ["test", "acceptance", "review"].includes(String(row.data.gate)) && row.data.subjectHead !== undefined) {
      expect(row.data.subjectHead).toMatch(/^[0-9a-f]{40}$/);
      row = { ...row, data: { ...row.data, subjectHead: "<COMMIT>" } };
    }
    if (row.event === "worktree-recreation") {
      const d = row.data as { attempted?: string[]; carried?: string[] };
      row = {
        ...row,
        data: {
          attempted: (d.attempted ?? []).map(() => "<HASH>"),
          carried: (d.carried ?? []).map(() => "<HASH>"),
        },
      };
    }
    return row;
  });
}

// durationMs is the ONE field the oracle cannot pin — notifications could in principle make a run slower;
// they cannot change what it does (daemon control flow, gate ordering, merge behavior).
function normTelemetry(rows: TelemetryRow[]) {
  return rows.map((r) => {
    expect(typeof r.durationMs).toBe("number");
    return { ...r, durationMs: "<DUR>" as unknown as number };
  });
}

function driverWithNotify(sink: string[]): ExecutorDriver {
  const inner = new SubprocessDriver();
  const orig = inner.notify.bind(inner);
  inner.notify = async (msg, opts) => {
    sink.push(msg);
    if (opts?.tier === "attention" || opts?.sound) sink.push("sound:request");
    return orig(msg, opts);
  };
  return inner;
}

function noopDriver(): ExecutorDriver {
  const inner = new SubprocessDriver();
  inner.notify = async () => {};
  return inner;
}

async function identityPair(script: object, runTag: string) {
  const { repo: repoA, fake: fakeA } = setupRepo([T("T1")], script);
  const { repo: repoB, fake: fakeB } = setupRepo([T("T1")], script);
  const runIdA = `run-id-a-${runTag}`;
  const runIdB = `run-id-b-${runTag}`;
  const captured: string[] = [];
  await Promise.all([
    runDaemon(repoA, { approvalWindowMs: 1, adapters: [fakeA], runId: runIdA, driver: driverWithNotify(captured) }),
    runDaemon(repoB, { approvalWindowMs: 1, adapters: [fakeB], runId: runIdB, driver: noopDriver() }),
  ]);
  const baseA = (await gitHead(repoA)) as string;
  const baseB = (await gitHead(repoB)) as string;
  const jA = normJournal(Journal.open(repoA, runIdA).read(), repoA, runIdA, baseA);
  const jB = normJournal(Journal.open(repoB, runIdB).read(), repoB, runIdB, baseB);
  const tA = normTelemetry(Journal.open(repoA, runIdA).readTelemetry());
  const tB = normTelemetry(Journal.open(repoB, runIdB).readTelemetry());
  expect(jA).toEqual(jB);
  expect(tA).toEqual(tB);
  return captured;
}

describe("VIS-08 notify-identity oracle (D-07)", () => {
  test("clean run: journal + telemetry stay identical and only run-end notifies", async () => {
    const captured = await identityPair(cleanScript, "clean");
    const messages = captured.filter((m) => !m.startsWith("sound:"));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("integration branch");
    expect(captured).toEqual([messages[0]]);
  });

  test("gate-failing run: journal + telemetry stay identical and every attention event pings once", async () => {
    const captured = await identityPair(failScript, "fail");
    const messages = captured.filter((m) => !m.startsWith("sound:"));
    expect(messages.filter((m) => /escalation:/.test(m))).toHaveLength(5);
    expect(messages.filter((m) => /: T1 consult verdict:/.test(m))).toHaveLength(1);
    expect(messages.filter((m) => /needs a human/.test(m))).toHaveLength(1);
    expect(messages.filter((m) => /integration branch/.test(m))).toHaveLength(1);
    expect(captured.filter((m) => m === "sound:request")).toHaveLength(messages.length - 1);
  });
});

describe("T7 notification tiers", () => {
  test("the notify ternary resolves to two distinct tiers", async () => {
    const calls: Array<{ message: string; tier?: string }> = [];
    const driver = new SubprocessDriver();
    driver.notify = async (message, opts) => { calls.push({ message, tier: opts?.tier }); };
    const { repo, fake } = setupRepo([T("T1")], cleanScript);

    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId: "run-routine-tier", driver });

    expect(calls.find((call) => call.message.includes("integration branch"))?.tier).toBe("routine");
  });

  test("human gates and quota failovers each notify once with attention", async () => {
    const captured: string[] = [];
    const { repo, fake } = setupRepo(
      [T("T1", { humanGate: true }), T("T2")],
      { tasks: { T2: [
        { shell: "echo 'usage limit reached for this model'; exit 1" },
        { shell: `echo two > t2.txt && ${COMMIT} t2`, result: { ok: true, summary: "t2" } },
      ] } },
    );
    await runDaemon(repo, { approvalWindowMs: 1, adapters: [fake], runId: "run-tiers", driver: driverWithNotify(captured) });
    const messages = captured.filter((m) => !m.startsWith("sound:"));
    expect(messages.filter((m) => /T1 needs a human/.test(m))).toHaveLength(1);
    expect(messages.filter((m) => /T2 quota failover/.test(m))).toHaveLength(1);
    expect(messages.filter((m) => /integration branch/.test(m))).toHaveLength(1);
    expect(captured.filter((m) => m === "sound:request")).toHaveLength(messages.length - 1);
  });

  test("subprocess fallback logs attention and suppresses routine tiers", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const driver = new SubprocessDriver();
      await driver.notify("routine", { tier: "routine" });
      await driver.notify("attention", { tier: "attention" });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith("[tickmarkr] attention");
    } finally {
      log.mockRestore();
    }
  });
});

const append = Journal.prototype.append;
const notifyCut = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const appendFileSync: typeof fs.appendFileSync = (path, body, options) => {
    if (path === notifyCut.path && fs.existsSync(`${path}.append.stage`)) {
      notifyCut.path = undefined;
      fs.appendFileSync(path, Buffer.from(body).subarray(0, 24), options);
      throw new Error("publication cut");
    }
    fs.appendFileSync(path, body, options);
  };
  return { ...fs, appendFileSync, default: { ...fs, appendFileSync } };
});

test("run-end notification decodes a classified tip cut before posting the fatal close", async () => {
  const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
  const runId = "run-notified-publication-cut";
  const driver = new SubprocessDriver();
  const posts = vi.fn();
  driver.postSync = posts;
  const original = new Error("publication cut");
  const broken = vi.spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, ...args: unknown[]) {
    const data = args[2] as Record<string, unknown> | undefined;
    if (args[0] === "run-end" && data?.commandFreeTip !== undefined) {
      notifyCut.path = join(this.dir, "journal.jsonl");
    }
    try {
      return append.apply(this, args as [string, string | undefined, Record<string, unknown>]);
    } catch (error) {
      if (error instanceof Error && error.message === original.message) throw original;
      throw error;
    }
  });
  try {
    await expect(runDaemon(repo, { adapters: [fake], driver, runId, approvalWindowMs: 0 })).rejects.toBe(original);
    const result = readJournalSnapshot(join(Journal.open(repo, runId).dir, "journal.jsonl"));
    expect(result.unreadableLines).toEqual([]);
    expect(result.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "tip-verify-cancelled", data: expect.objectContaining({
        reason: "publication-cut", publication: "run-end",
      }) }),
    ]));
    expect(posts.mock.calls.filter(([post]) => post.kind === "run-end")).toEqual([
      [expect.objectContaining({ text: expect.stringContaining("NOT GREEN") })],
    ]);
  } finally { broken.mockRestore(); }
});
