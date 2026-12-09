import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { channelKey } from "../../src/adapters/types.js";
import { buildDossierPrompt, type Dossier } from "../../src/run/consult.js";
import { ATTEMPT_CAP_RELEASE, appendProfileDiscount, engagementComparable, formatJournalNarration, gateResultJournalData, Journal, newRunId, outstandingReviewFindings, parseRunId, readJournalSnapshot, readJournalStrict, readAllTelemetry, readProfileDiscounts, recordedGraphDefinitionHash, REVIEW_UPHELD_RELEASE, structuredFindings, TelemetryRowSchema } from "../../src/run/journal.js";
import { foldPairIntegrity, type DecisionEventWrite } from "../../src/run/protocol.js";
import { MASK, redactSecrets } from "../../src/run/redact.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { integrationAnchor, runDaemon } from "../../src/run/daemon.js";
import { createStackProofProducer, type StackProofOpening } from "../../src/run/stack-proof.js";
import { EXACT_CANDIDATE_WITNESS, sha256 } from "../../src/run/verification-checkout.js";
import { COMMIT, makeRepo, quietGitInit, setupRepo, T } from "../helpers/tmprepo.js";

// Queue row 194 (D-2102): the stale-reader seam — the allocator's ticket mkdir (a 16-digit leaf) is the
// instant between its read and its claim; `beforeTicket` runs there once, so other processes can overtake
// a paused reader.
const pause = vi.hoisted(() => ({
  beforeTicket: undefined as (() => void) | undefined,
  publicationCut: undefined as { path: string; keep: (bytes: Buffer) => number } | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const mkdirSync = ((path: Parameters<typeof actual.mkdirSync>[0], options?: Parameters<typeof actual.mkdirSync>[1]) => {
    const run = pause.beforeTicket;
    if (run && /^\d{16}$/.test(basename(String(path)))) { pause.beforeTicket = undefined; run(); }
    return actual.mkdirSync(path, options);
  }) as typeof actual.mkdirSync;
  const appendFileSync: typeof actual.appendFileSync = (path, body, options) => {
    const cut = pause.publicationCut;
    if (!cut || path !== cut.path || !actual.existsSync(`${path}.append.stage`)) {
      return actual.appendFileSync(path, body, options);
    }
    pause.publicationCut = undefined;
    const bytes = Buffer.from(body);
    actual.appendFileSync(path, bytes.subarray(0, cut.keep(bytes)), options);
    throw new Error("publication cut");
  };
  return { ...actual, mkdirSync, appendFileSync, default: { ...actual, mkdirSync, appendFileSync } };
});

// Phase 46 (RES-01/RES-02 derivation half): the verbatim vendored incident fixture — a line subset of
// run-20260711-185020 quoted at plan time, never regenerated from the live .tickmarkr tree.
const INCIDENT_FIX = join(import.meta.dirname, "..", "fixtures", "resume-replay", "incident-P43-03.jsonl");
const midA = (adapter: string, model: string) => ({ adapter, model, channel: "sub" as const, tier: "mid" as const });

const v15row = { taskId: "T1", shape: "implement", adapter: "fake", model: "fake-1", channel: "sub", attempts: 1, outcome: "done", durationMs: 12 };

const withAllocatorRepo = <T>(repoRoot: string, allocate: () => T): T => {
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repoRoot);
  try {
    return allocate();
  } finally {
    cwd.mockRestore();
  }
};

// Queue row 194: the run-id sequence lives at the trusted common git dir, so an allocator repo is a checkout.
const allocatorRepo = (prefix: string): string => {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  quietGitInit(repo);
  return repo;
};

const allocateInFreshProcess = (repoRoot: string, instant: string, timezone = "UTC"): string => {
  const source = pathToFileURL(join(import.meta.dirname, "..", "..", "src", "run", "journal.ts")).href;
  const script = `import { newRunId } from ${JSON.stringify(source)}; process.stdout.write(newRunId(new Date(${JSON.stringify(instant)})));`;
  const result = spawnSync(join(import.meta.dirname, "..", "..", "node_modules", ".bin", "tsx"), ["--eval", script], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, TZ: timezone },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};

test("test: the run-end record names every preserved ref in the run with its task id, and names none when the run preserved nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-preserved-end-"));
  const preserved = Journal.create(root, "run-preserved-end");
  const refs = [
    { taskId: "T2", ref: "refs/tickmarkr/preserved/222bbb" },
    { taskId: "T1", ref: "refs/tickmarkr/preserved/111aaa" },
  ];
  for (const { taskId, ref } of refs) preserved.append("worktree-preserved", taskId, { ref });
  preserved.append("run-end", undefined, { done: [], failed: [] });

  expect(preserved.read().at(-1)?.data.preservedRefs).toEqual(refs.map(({ taskId, ref }) => ({
    taskId,
    ref,
    diffCommand: `git diff '${ref}^!'`,
  })));

  const plain = Journal.create(root, "run-plain-end");
  plain.append("run-start");
  plain.append("run-end", undefined, { done: [], failed: [] });
  expect(plain.read().at(-1)?.data).not.toHaveProperty("preservedRefs");
});

test("test: a resume that restores upheld feedback names the task it was restored for, and a resume with no upheld feedback names no task", () => {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-upheld-restore-"));
  const upheld = Journal.create(root, "run-upheld-restore");
  upheld.append("gate-result", "T1", { gate: "review", pass: false, details: "retain the passing work" });
  upheld.append("task-human", "T1", { kind: "gate-fail" });
  // OBS-1178: only an uphold bound to the park it answers restores the brief
  upheld.append("task-approved", "T1", { release: REVIEW_UPHELD_RELEASE, park: upheld.newestBinding("T1") });
  upheld.append("resume-restore", "T1", { attempts: 0 });
  const restored = upheld.read().at(-1)!;
  expect(restored.data.upheldFeedbackRestoredFor).toBe("T1");
  expect(formatJournalNarration(restored)).toContain("upheld feedback restored for T1");

  const plain = Journal.create(root, "run-plain-restore");
  plain.append("resume-restore", "T2", { attempts: 1 });
  const unrestored = plain.read().at(-1)!;
  expect(unrestored.data).not.toHaveProperty("upheldFeedbackRestoredFor");
  expect(formatJournalNarration(unrestored)).not.toContain("upheld feedback restored for T2");
});

describe("journal", () => {
  test("newRunId shape", () => {
    const repo = allocatorRepo("tickmarkr-run-id-");
    expect(withAllocatorRepo(repo, () => newRunId())).toMatch(/^run-\d{8}-\d{6}-\d{16}$/);
  });

  test("test: ids sort chronologically across the closed set of clock hazards — a westward-move fixture, an eastward-move fixture, a spring-forward fixture and a fall-back fixture — with no pair out of order and no pair equal", () => {
    const repo = allocatorRepo("tickmarkr-run-id-hazards-");
    const originalTimezone = process.env.TZ;
    const fixtures = [
      { hazard: "westward move", instant: "2026-01-15T10:00:00.000Z", timezone: "Asia/Tokyo" },
      { hazard: "westward move", instant: "2026-01-15T10:00:01.000Z", timezone: "America/Los_Angeles" },
      { hazard: "eastward move", instant: "2026-02-15T10:00:00.000Z", timezone: "America/Los_Angeles" },
      { hazard: "eastward move", instant: "2026-02-15T10:00:01.000Z", timezone: "Asia/Tokyo" },
      { hazard: "spring forward", instant: "2026-03-08T06:59:59.000Z", timezone: "America/New_York" },
      { hazard: "spring forward", instant: "2026-03-08T07:00:00.000Z", timezone: "America/New_York" },
      { hazard: "fall back", instant: "2026-11-01T05:30:00.000Z", timezone: "America/New_York" },
      { hazard: "fall back", instant: "2026-11-01T06:30:00.000Z", timezone: "America/New_York" },
    ];
    try {
      const ids = withAllocatorRepo(repo, () => fixtures.map(({ instant, timezone }) => {
        process.env.TZ = timezone;
        return newRunId(new Date(instant));
      }));
      expect(ids, fixtures.map(({ hazard }) => hazard).join(", ")).toEqual([...ids].sort());
      expect(new Set(ids).size).toBe(ids.length);
      for (let left = 0; left < ids.length; left += 1) {
        for (let right = left + 1; right < ids.length; right += 1) expect(ids[left]! < ids[right]!).toBe(true);
      }
      for (const id of ids) Journal.create(repo, id).append("run-start");
      expect(Journal.latestRunId(repo, { withJournal: true })).toBe(ids.at(-1));
    } finally {
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });

  test("test: two runs minted inside the same second receive distinct ids and the later one sorts later", () => {
    const repo = allocatorRepo("tickmarkr-run-id-second-");
    const [first, second] = withAllocatorRepo(repo, () => [
      newRunId(new Date("2026-08-05T00:00:00.001Z")),
      newRunId(new Date("2026-08-05T00:00:00.999Z")),
    ]);
    expect(second).not.toBe(first);
    expect(second > first).toBe(true);
  });

  test("test: two runs minted at the same instant by SEPARATE allocator invocations sharing no in-memory state, against one repo, receive distinct ids and the second sorts later, so the suffix cannot be a counter that resets when the process does", () => {
    const repo = allocatorRepo("tickmarkr-run-id-processes-");
    const instant = "2026-08-05T00:00:00.000Z";
    const first = allocateInFreshProcess(repo, instant);
    const second = allocateInFreshProcess(repo, instant);
    expect(second).not.toBe(first);
    expect(second > first).toBe(true);
  });

  test("test: an id minted at a known instant is identical whatever the host timezone is set to", () => {
    const instant = "2026-08-05T00:00:00.000Z";
    const utc = allocateInFreshProcess(allocatorRepo("tickmarkr-run-id-utc-"), instant, "UTC");
    const losAngeles = allocateInFreshProcess(allocatorRepo("tickmarkr-run-id-la-"), instant, "America/Los_Angeles");
    const tokyo = allocateInFreshProcess(allocatorRepo("tickmarkr-run-id-tokyo-"), instant, "Asia/Tokyo");
    expect([losAngeles, tokyo]).toEqual([utc, utc]);
  });

  test("test: an existing pre-change id still parses and still sorts against new ids without special-casing", () => {
    const repo = allocatorRepo("tickmarkr-run-id-legacy-");
    const legacy = "run-20260804-235959";
    const current = withAllocatorRepo(repo, () => newRunId(new Date("2026-08-05T00:00:00.000Z")));
    expect(parseRunId(legacy)).toBe(legacy);
    expect(parseRunId(current)).toBe(current);
    expect([current, legacy].sort()).toEqual([legacy, current]);
  });

  describe("parseRunId (Sol #4: strict journal path component)", () => {
    test("a run id containing a path separator is rejected", () => {
      expect(() => parseRunId("run-foo/bar")).toThrow(/invalid run id/i);
      expect(() => parseRunId("run-foo\\bar")).toThrow(/invalid run id/i);
      expect(() => Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "../escape")).toThrow(/invalid run id/i);
    });

    test("a run id containing a dot-segment is rejected", () => {
      expect(() => parseRunId("..")).toThrow(/invalid run id/i);
      expect(() => parseRunId(".")).toThrow(/invalid run id/i);
      expect(() => parseRunId("run-foo/..")).toThrow(/invalid run id/i);
    });

    test("an empty run id is rejected", () => {
      expect(() => parseRunId("")).toThrow(/invalid run id/i);
      expect(() => parseRunId("   ")).toThrow(/invalid run id/i);
    });

    test("fresh create refuses a run id whose journal already exists", () => {
      const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
      const j = Journal.create(dir, "run-20260717-120000");
      j.append("run-start");
      expect(() => Journal.create(dir, "run-20260717-120000")).toThrow(/journal already exists/i);
    });

    test("a well-formed run id opens and creates exactly as today", () => {
      const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
      const created = Journal.create(dir, "run-20260707-010101");
      created.append("run-start", undefined, { baseRef: "abc" });
      const opened = Journal.open(dir, "run-20260707-010101");
      expect(opened.runId).toBe("run-20260707-010101");
      expect(opened.read()).toEqual(created.read());
      // mkdir-only dir (no journal yet) still accepts a fresh create
      Journal.create(dir, "run-20260707-030303");
      expect(() => Journal.open(dir, "run-20260707-030303")).toThrow(/no journal/i);
    });
  });

  test("recordedGraphDefinitionHash and engagementComparable (T3 engagement identity)", () => {
    const withHash = [{ ts: "t", event: "run-start", data: { graphDefinitionHash: "abc" } }];
    const without = [{ ts: "t", event: "run-start", data: { baseRef: "x" } }];
    expect(recordedGraphDefinitionHash(withHash)).toBe("abc");
    expect(recordedGraphDefinitionHash(without)).toBeUndefined();
    expect(engagementComparable(withHash, "abc")).toEqual({ comparable: true, recorded: "abc" });
    expect(engagementComparable(withHash, "other")).toEqual({ comparable: false, reason: "mismatch", recorded: "abc" });
    expect(engagementComparable(without, "abc")).toEqual({ comparable: false, reason: "unbound" });
  });

  test("test: a journal whose run-start records hash A and whose last graph-rehash row records to B reports B as the recorded hash and compares comparable to B and mismatched to A and C, while a journal with no rehash row reports its run-start hash, so a reader that returns the run-start hash after a rehash fails", () => {
    const journalWithRehash = [
      { ts: "t1", event: "run-start", data: { graphDefinitionHash: "A" } },
      { ts: "t2", event: "graph-rehash", data: { from: "A", to: "B" } },
    ] as JournalEvent[];
    const journalNoRehash = [
      { ts: "t1", event: "run-start", data: { graphDefinitionHash: "A" } },
    ] as JournalEvent[];

    // Reports B as the recorded hash
    expect(recordedGraphDefinitionHash(journalWithRehash)).toBe("B");
    // Compares comparable to B
    expect(engagementComparable(journalWithRehash, "B")).toEqual({ comparable: true, recorded: "B" });
    // Compares mismatched to A and C
    expect(engagementComparable(journalWithRehash, "A")).toEqual({ comparable: false, reason: "mismatch", recorded: "B" });
    expect(engagementComparable(journalWithRehash, "C")).toEqual({ comparable: false, reason: "mismatch", recorded: "B" });

    // While a journal with no rehash row reports its run-start hash
    expect(recordedGraphDefinitionHash(journalNoRehash)).toBe("A");
    expect(engagementComparable(journalNoRehash, "A")).toEqual({ comparable: true, recorded: "A" });
    expect(engagementComparable(journalNoRehash, "B")).toEqual({ comparable: false, reason: "mismatch", recorded: "A" });

    // Multiple rehashes: last one wins
    const journalMultipleRehashes = [
      { ts: "t1", event: "run-start", data: { graphDefinitionHash: "A" } },
      { ts: "t2", event: "graph-rehash", data: { from: "A", to: "Z" } },
      { ts: "t3", event: "graph-rehash", data: { from: "Z", to: "B" } },
    ] as JournalEvent[];
    expect(recordedGraphDefinitionHash(journalMultipleRehashes)).toBe("B");
    expect(engagementComparable(journalMultipleRehashes, "B")).toEqual({ comparable: true, recorded: "B" });
  });

  test("a graph-rehash naming neither the identity it replaced nor the run-start one binds nothing until a release from null", () => {
    const start = { ts: "t1", event: "run-start", data: { graphDefinitionHash: "A" } };
    const forged = [start, { ts: "t2", event: "graph-rehash", data: { from: "X", to: "B" } }] as JournalEvent[];
    expect(engagementComparable(forged, "B")).toEqual({ comparable: false, reason: "unbound" });
    const released = [...forged, { ts: "t3", event: "graph-rehash", data: { from: null, to: "C" } }] as JournalEvent[];
    expect(recordedGraphDefinitionHash(released)).toBe("C");
    // pre-OBS-978 daemons named the run-start hash on every release
    const legacy = [start, { ts: "t2", event: "graph-rehash", data: { from: "A", to: "B" } }, { ts: "t3", event: "graph-rehash", data: { from: "A", to: "C" } }] as JournalEvent[];
    expect(recordedGraphDefinitionHash(legacy)).toBe("C");
  });

  test("append/read round-trip with ts and data", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.append("run-start", undefined, { baseRef: "abc" });
    j.append("task-dispatch", "T1", { adapter: "fake" });
    const evs = j.read();
    expect(evs).toHaveLength(2);
    expect(evs[0].event).toBe("run-start");
    expect(evs[0].data.baseRef).toBe("abc");
    expect(evs[1].taskId).toBe("T1");
    expect(Date.parse(evs[0].ts)).toBeGreaterThan(0);
  });

  test("test: a journal recorded before this change replays to the same run status it replayed to before", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-legacy");
    const legacyRows = [
      { ts: "2026-07-22T00:00:00.000Z", event: "run-start", data: {} },
      { ts: "2026-07-22T00:00:01.000Z", event: "task-dispatch", taskId: "T1", data: {} },
      { ts: "2026-07-22T00:00:02.000Z", event: "task-done", taskId: "T1", data: {} },
      { ts: "2026-07-22T00:00:03.000Z", event: "task-dispatch", taskId: "T2", data: {} },
      { ts: "2026-07-22T00:00:04.000Z", event: "task-human", taskId: "T2", data: {} },
      { ts: "2026-07-22T00:00:05.000Z", event: "task-dispatch", taskId: "T3", data: {} },
    ];
    writeFileSync(join(j.dir, "journal.jsonl"), legacyRows.map((row) => JSON.stringify(row)).join("\n") + "\n");

    const before = [...j.replayStatuses()];
    expect(before).toEqual([["T1", "done"], ["T2", "human"], ["T3", "pending"]]);

    j.phaseStart("T1", "worker");
    expect([...j.replayStatuses()]).toEqual(before);
  });

  test("optional narration receives persisted rows without changing bytes or replay, and cannot break append", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-12T00:00:00.000Z"));
      const root = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
      const silent = Journal.create(root, "run-silent");
      const narrated: ReturnType<typeof silent.read> = [];
      const spoken = Journal.create(root, "run-spoken", (event) => narrated.push(event));
      const assignment = midA("fake", "fake-1");

      silent.append("task-dispatch", "T1", { assignment, attempt: 0 });
      spoken.append("task-dispatch", "T1", { assignment, attempt: 0 });

      expect(readFileSync(join(silent.dir, "journal.jsonl"), "utf8")).toBe(readFileSync(join(spoken.dir, "journal.jsonl"), "utf8"));
      expect(narrated).toEqual(spoken.read());
      expect([...spoken.replayStatuses()]).toEqual([...silent.replayStatuses()]);
      expect([...spoken.replayResumeState()]).toEqual([...silent.replayResumeState()]);

      let calls = 0;
      const broken = Journal.create(root, "run-broken", () => {
        calls++;
        throw new Error("narration failed");
      });
      expect(() => broken.append("run-start")).not.toThrow();
      expect(calls).toBe(1);
      expect(broken.read()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("narration format is concise and includes event, task, and detail", () => {
    expect(formatJournalNarration({
      ts: "2026-07-12T00:00:00.000Z", event: "gate-result", taskId: "T1",
      data: { gate: "test", pass: true, details: "verbose output omitted" },
    })).toBe("gate-result — T1 — test passed");
    expect(formatJournalNarration({
      ts: "2026-07-12T00:00:00.000Z", event: "run-resume", data: { pid: 42 },
    })).toBe("run-resume — pid 42");
  });

  test("replayStatuses: interrupted running task returns to pending", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.append("task-dispatch", "T1");
    j.append("task-done", "T1");
    j.append("task-dispatch", "T2"); // interrupted — no terminal event
    j.append("task-dispatch", "T3");
    j.append("task-human", "T3");
    const s = j.replayStatuses();
    expect(s.get("T1")).toBe("done");
    expect(s.get("T2")).toBe("pending");
    expect(s.get("T3")).toBe("human");
  });

  test("read tolerates corrupt trailing line", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.append("run-start");
    appendFileSync(join(j.dir, "journal.jsonl"), '{"ts":"2026-'); // torn write
    expect(j.read()).toHaveLength(1);
  });

  test("open throws on missing run; latestRunId picks newest", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    expect(() => Journal.open(dir, "run-nope")).toThrow(/no journal/i);
    Journal.create(dir, "run-20260707-010101").append("run-start");
    Journal.create(dir, "run-20260707-020202").append("run-start");
    expect(Journal.latestRunId(dir)).toBe("run-20260707-020202");
    // a run dir mkdir'd by Journal.create but not yet appended to has no journal.jsonl — withJournal
    // callers (status, report) fall back to the newest readable run instead of a runId Journal.open
    // rejects; the raw default still sees it (profile's telemetry cursor semantics)
    Journal.create(dir, "run-20260707-030303");
    expect(Journal.latestRunId(dir)).toBe("run-20260707-030303");
    expect(Journal.latestRunId(dir, { withJournal: true })).toBe("run-20260707-020202");
  });

  // GATE-08 (v1.12): task-approved is a journal EVENT. Events replay in order, so task-human →
  // task-approved lands on pending (last write wins). RED on HEAD: unknown event ignored → stays "human".
  test("replayStatuses: task-approved after task-human replays to pending (GATE-08)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.append("task-human", "T1");
    j.append("task-approved", "T1", { by: "test", park: j.newestBinding("T1") }); // OBS-1178: bound to its park
    expect(j.replayStatuses().get("T1")).toBe("pending");
  });

  // D-04 compat pin: an approval-free journal replays byte-identically to today; an unknown event type
  // is ignored, not crashed on. Green on both sides by design — reddens only if the new branch is
  // implemented by restructuring the mapping instead of appending one additive else-if.
  test("replayStatuses (D-04): an approval-free journal replays identically; unknown events never crash", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.append("task-dispatch", "T1");
    j.append("task-done", "T1");
    j.append("task-dispatch", "T2");
    j.append("task-human", "T2");
    j.append("some-future-event", "T2", { whatever: 1 }); // unknown event type — ignored, never crashes
    const s = j.replayStatuses();
    expect(s.get("T1")).toBe("done");
    expect(s.get("T2")).toBe("human"); // last write is task-human (no task-approved) ⇒ unchanged
  });

  // GATE-09 (ROADMAP SC-4 second half): the judge-retry event is INERT to BOTH replay readers — a journal
  // containing it produces output identical to the same journal without it, through replayStatuses() AND
  // replayResumeState() (attempts uninflated). Extends the unknown-event pin above, not the corpus oracle.
  // GREEN by construction on HEAD — pins the event against ever becoming dispatch-shaped (research
  // anti-pattern: a judge retry must never bill the worker an attempt on resume — Phase 46 non-interaction).
  test("replay inertness (SC-4): judge-retry is invisible to replayStatuses AND replayResumeState", () => {
    const mk = (withEvent: boolean) => {
      const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
      j.append("run-start", undefined, { baseRef: "abc" });
      j.append("task-dispatch", "T1", { assignment: midA("fake", "fake-1"), attempt: 0 });
      if (withEvent) j.append("judge-retry", "T1", { gate: "acceptance", flaked: "a:b", retried: "c:d" });
      j.append("task-done", "T1", { attempts: 1, assignment: midA("fake", "fake-1") });
      return j;
    };
    const withEvt = mk(true);
    const without = mk(false);
    // replayStatuses: identical (judge-retry falls through the switch — not dispatch/done/failed/human/approved)
    expect([...withEvt.replayStatuses()]).toEqual([...without.replayStatuses()]);
    // replayResumeState: identical, including attempts (judge-retry is NOT task-dispatch — attempts uninflated)
    const rw = withEvt.replayResumeState().get("T1")!;
    const ro = without.replayResumeState().get("T1")!;
    expect(rw.attempts).toBe(ro.attempts);
    expect(rw.attempts).toBe(1); // Phase 46 non-interaction: one dispatch ⇒ one attempt; the retry adds nothing
    expect(rw.tried).toEqual(ro.tried);
    expect(channelKey(rw.lastAssignment!)).toBe(channelKey(ro.lastAssignment!));
  });

  // T3 secret redaction: append masks the persisted bytes only — memory, narration parity, and replay
  // outcomes are untouched (the credential-free corpus persists byte-identically by construction).
  test("a journaled event whose payload carries a vendor key shape persists the payload with the credential masked", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    const data = { output: "worker echoed ANTHROPIC_API_KEY=sk-ant-api03-AbCd1234EfGh5678IjKl" };
    j.append("worker-result", "T1", data);
    const raw = readFileSync(join(j.dir, "journal.jsonl"), "utf8");
    expect(raw).not.toContain("AbCd1234EfGh5678IjKl");
    expect(raw).toContain("sk-ant-[REDACTED]"); // credential class survives, value does not
    expect(j.read()[0].data.output).toBe("worker echoed ANTHROPIC_API_KEY=sk-ant-[REDACTED]");
    // the in-memory original is untouched — redaction happens at the persistence seam only
    expect(data.output).toContain("sk-ant-api03-AbCd1234EfGh5678IjKl");
  });

  test("telemetry rows round-trip", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    const j = Journal.create(dir, "run-1");
    j.telemetry({ taskId: "T1", shape: "implement", adapter: "fake", model: "fake-1", channel: "sub", attempts: 1, outcome: "done", durationMs: 12 });
    expect(j.readTelemetry()[0].shape).toBe("implement");
    appendFileSync(join(j.dir, "telemetry.jsonl"), '{"taskId":"T2"');
    expect(j.readTelemetry()).toHaveLength(1);
  });
});

// Deliberately top-level and titled verbatim: acceptance selects the full Vitest-visible name.
test("Journal append validation accepts one schema-valid gate, phase, role-invocation and run terminal row and rejects each corresponding new write after its task, attempt, role, outcome or reason field is removed, while an unrelated historical event with arbitrary data still round-trips opaque, so a fully open record or a fully closed historical reader fails", () => {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-protocol-write-"));
  const journal = Journal.create(root, "run-protocol-write");
  const writes = {
    phase: {
      event: "gate-phase-start", taskId: "T1", data: { attempt: 0, gate: "test" },
    },
    gate: {
      event: "gate-result", taskId: "T1",
      data: { attempt: 0, gate: "test", outcome: { kind: "passed" } },
    },
    role: {
      event: "role-invocation-terminal", taskId: "T1",
      data: { attempt: 0, role: "worker", outcome: "completed", reason: "worker returned" },
    },
    run: {
      event: "run-end",
      data: {
        outcome: "completed", reason: "all tasks and verification closed",
        runId: "run-protocol-write", branch: "tickmarkr/run-protocol-write",
        done: ["T1"], failed: [], human: [], blocked: [], pending: [],
      },
    },
  } as const satisfies Record<string, DecisionEventWrite>;

  for (const write of Object.values(writes)) journal.append(write);
  const beforeRejects = readFileSync(join(journal.dir, "journal.jsonl"), "utf8");

  const without = (write: DecisionEventWrite, path: readonly string[]): DecisionEventWrite => {
    const copy = structuredClone(write) as unknown as Record<string, unknown>;
    let owner = copy;
    for (const segment of path.slice(0, -1)) owner = owner[segment] as Record<string, unknown>;
    delete owner[path.at(-1)!];
    return copy as unknown as DecisionEventWrite;
  };
  const malformed = [
    without(writes.gate, ["taskId"]),
    without(writes.phase, ["data", "attempt"]),
    without(writes.role, ["data", "role"]),
    without(writes.gate, ["data", "outcome"]),
    without(writes.run, ["data", "reason"]),
  ];
  for (const write of malformed) expect(() => journal.append(write)).toThrow();
  expect(readFileSync(join(journal.dir, "journal.jsonl"), "utf8")).toBe(beforeRejects);

  const arbitrary = { nested: [1, { pass: true, outcome: "looks-clean-but-is-opaque" }], free: null };
  journal.append("pre-protocol-widget", "T-old", arbitrary);
  journal.append("phase-start", "T-live", { phase: "worker", attempt: 0, assignment: { adapter: "fake" } });
  const raw = journal.read();
  expect(raw).toHaveLength(6);
  expect(raw[4]?.data).toEqual(arbitrary);
  const opaque = journal.readTracked().find((row) => row.kind === "historical-unknown"
    && row.eventType === "pre-protocol-widget");
  expect(opaque?.rawData).toEqual(arbitrary);
  expect(journal.readTracked()).toContainEqual(expect.objectContaining({
    kind: "historical-unknown", eventType: "phase-start", rawData: raw[5]!.data,
  }));
});

// Deliberately top-level and titled verbatim: acceptance selects the full Vitest-visible name.
test("tracked-journal compatibility reader loads pre-protocol fixtures and exposes every malformed known decision row as a protocol issue with source index and raw data, while the same row repaired to a passed or declined GateOutcome becomes interpretable, so dropping malformed rows or defaulting them clean fails", () => {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-protocol-read-"));
  const journal = Journal.create(root, "run-protocol-read");
  const rows = [
    { ts: "2026-08-09T10:00:00.000Z", event: "task-dispatch", taskId: "T0", data: { arbitrary: [1, 2, 3] } },
    // Pre-protocol gate truth is interpreted through T31's legacy normalizer.
    { ts: "2026-08-09T10:00:01.000Z", event: "gate-result", taskId: "T1", data: { gate: "build", pass: true, details: "exit 0" } },
    { ts: "2026-08-09T10:00:02.000Z", event: "gate-result", data: { attempt: 0, gate: "test", outcome: { kind: "passed" } } },
    { ts: "2026-08-09T10:00:03.000Z", event: "gate-phase-start", taskId: "T2", data: { gate: "test" } },
    { ts: "2026-08-09T10:00:04.000Z", event: "role-invocation-terminal", taskId: "T3", data: { attempt: 0, role: "judge", outcome: "failed" } },
    { ts: "2026-08-09T10:00:05.000Z", event: "run-end", data: { outcome: "completed" } },
    { ts: "2026-08-09T10:00:06.000Z", event: "gate-result", taskId: "T4", data: { attempt: 0, gate: "review", outcome: { kind: "declined" } } },
    { ts: "2026-08-09T10:00:07.000Z", event: "gate-result", taskId: "T4", data: { attempt: 0, gate: "review", outcome: { kind: "passed" } } },
    { ts: "2026-08-09T10:00:08.000Z", event: "gate-result", taskId: "T4", data: { attempt: 0, gate: "review", outcome: { kind: "declined", reason: "judge-only policy" } } },
    // A canonical-looking `kind` on the legacy data object used to reach a throwing strict parse.
    { ts: "2026-08-09T10:00:09.000Z", event: "gate-result", taskId: "T5", data: { gate: "review", kind: "passed" } },
  ];
  writeFileSync(join(journal.dir, "journal.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

  // The compatibility pass is additive: not one parsed historical or malformed row disappears from
  // the ordinary Journal API.
  expect(journal.read()).toEqual(rows);
  const trackedRows = journal.readTracked();
  expect(trackedRows).toHaveLength(rows.length);
  expect(trackedRows[0]).toMatchObject({ kind: "historical-unknown", sourceIndex: 0 });

  const issues = trackedRows.filter((row) => row.kind === "protocol-issue");
  expect(issues.map(({ sourceIndex }) => sourceIndex)).toEqual([2, 3, 4, 5, 6, 9]);
  for (const issue of issues) {
    expect(issue.raw).toEqual(rows[issue.sourceIndex]);
    expect(issue.rawData).toEqual(rows[issue.sourceIndex]!.data);
    expect(issue.issues.length).toBeGreaterThan(0);
  }

  const decisions = trackedRows.filter((row) => row.kind === "decision");
  expect(decisions.map(({ sourceIndex }) => sourceIndex)).toEqual([1, 7, 8]);
  expect(decisions.map(({ event }) => event.event === "gate-result" ? event.data.outcome.kind : "not-gate"))
    .toEqual(["passed", "passed", "declined"]);

  const fixtureNames = ["run-20260712-193151", "run-20260712-190438", "old-run"] as const;
  const expectedKnownCounts = [13, 19, 37];
  for (const [fixtureIndex, fixtureName] of fixtureNames.entries()) {
    const fixtureText = readFileSync(
      join(import.meta.dirname, "..", "report", "fixtures", fixtureName, "journal.jsonl"),
      "utf8",
    );
    const fixtureRows = fixtureText.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const fixtureRoot = mkdtempSync(join(tmpdir(), `tickmarkr-protocol-${fixtureName}-`));
    const fixtureJournal = Journal.create(fixtureRoot, `run-protocol-${fixtureIndex}`);
    writeFileSync(join(fixtureJournal.dir, "journal.jsonl"), fixtureText);

    expect(fixtureJournal.read()).toEqual(fixtureRows);
    const fixtureTracked = fixtureJournal.readTracked();
    const knownSourceIndexes = fixtureRows.flatMap((row, sourceIndex) =>
      row.event === "gate-result" || row.event === "run-end" ? [sourceIndex] : []);
    expect(knownSourceIndexes).toHaveLength(expectedKnownCounts[fixtureIndex]);
    expect(fixtureTracked.filter((row) => row.kind === "protocol-issue"), fixtureName).toEqual([]);
    const fixtureDecisions = fixtureTracked.filter((row) => row.kind === "decision");
    expect(fixtureDecisions.map(({ sourceIndex }) => sourceIndex), fixtureName).toEqual(knownSourceIndexes);
    expect(foldPairIntegrity(fixtureTracked).pairs.length, fixtureName).toBeGreaterThan(0);
    expect(fixtureDecisions.filter(({ event }) => event.event === "gate-result")
      .every(({ event }) => event.event === "gate-result" && event.data.attempt === 0), fixtureName).toBe(true);
    expect(fixtureDecisions.find(({ event }) => event.event === "run-end")?.event, fixtureName)
      .toMatchObject({ event: "run-end", data: { outcome: "completed", runId: expect.any(String), branch: expect.any(String) } });
  }
});

describe("TelemetryRowSchema (TEL-03: absent ≠ false)", () => {
  test("v1.5 row parses; new fields are undefined, provably not false/0", () => {
    const r = TelemetryRowSchema.safeParse(v15row);
    expect(r.success).toBe(true);
    const row = r.data!;
    expect(row.firstAttemptOk).toBeUndefined();
    expect(row.firstAttemptOk).not.toBe(false);
    expect(row.gateFails).toBeUndefined();
    expect(row.gateFails).not.toBe(0);
    expect(row.consults).toBeUndefined();
    expect(row.consults).not.toBe(0);
    expect(row.parkKind).toBeUndefined();
    expect(row.tokens).toBeUndefined(); // v1.7 SPEND-02: absent = unmetered, never {input:0,...}
  });

  test("v1.7 SPEND-02: malformed tokens degrades to undefined (.catch fail-open), row survives", () => {
    // a metering bug must never safeParse-drop a row from profile derivation — the .catch keeps the row.
    const r = TelemetryRowSchema.safeParse({ ...v15row, tokens: { input: "garbage" } });
    expect(r.success).toBe(true);
    expect(r.data!.tokens).toBeUndefined();
  });

  test("forward-additivity (A1): a row with an unknown extra field still parses", () => {
    const r = TelemetryRowSchema.safeParse({ ...v15row, futureField: 1 });
    expect(r.success).toBe(true);
  });

  test("missing core field fails (core required)", () => {
    const { outcome: _outcome, ...noOutcome } = v15row;
    expect(TelemetryRowSchema.safeParse(noOutcome).success).toBe(false);
  });

  test("bad parkKind rejected (closed enum)", () => {
    expect(TelemetryRowSchema.safeParse({ ...v15row, parkKind: "made-up-kind" }).success).toBe(false);
  });

  test("TEL-05 absent≠false: a row without quotaFailover parses with the field undefined, never false", () => {
    const r = TelemetryRowSchema.safeParse(v15row);
    expect(r.success).toBe(true);
    expect(r.data!.quotaFailover).toBeUndefined();
    expect(r.data!.quotaFailover).not.toBe(false); // guards a schema-level ?? false poisoning (DECISIONS #92)
  });

  test("TEL-05 literal(true): true accepted, false rejected (false is unrepresentable)", () => {
    expect(TelemetryRowSchema.safeParse({ ...v15row, quotaFailover: true }).success).toBe(true);
    expect(TelemetryRowSchema.safeParse({ ...v15row, quotaFailover: false }).success).toBe(false);
  });
});

describe("readAllTelemetry (TEL-04: cross-run reader)", () => {
  const writeRun = (root: string, runId: string, lines: string[]) => {
    const dir = join(root, ".tickmarkr", "runs", runId);
    mkdirSync(dir, { recursive: true });
    for (const l of lines) appendFileSync(join(dir, "telemetry.jsonl"), l + "\n");
    return dir;
  };

  test("window + runId tagging: last K runs only, each row tagged", () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-rat-"));
    writeRun(root, "run-20260101-000000", [JSON.stringify({ ...v15row, taskId: "old" })]);
    writeRun(root, "run-20260102-000000", [JSON.stringify({ ...v15row, taskId: "mid" })]);
    writeRun(root, "run-20260103-000000", [JSON.stringify({ ...v15row, taskId: "new" })]);
    const rows = readAllTelemetry(root, 2);
    expect(rows.map((r) => r.taskId).sort()).toEqual(["mid", "new"]);
    expect(rows.find((r) => r.taskId === "mid")!.runId).toBe("run-20260102-000000");
    expect(rows.find((r) => r.taskId === "old")).toBeUndefined();
  });

  test("torn line + garbage row dropped, valid rows kept, no throw", () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-rat-"));
    const dir = writeRun(root, "run-20260101-000000", [
      JSON.stringify(v15row),
      JSON.stringify({ ...v15row, taskId: "t2", firstAttemptOk: true, parkKind: "stall" }),
      JSON.stringify({ nope: 1 }),
    ]);
    appendFileSync(join(dir, "telemetry.jsonl"), '{"taskId":"t3","sh');
    const rows = readAllTelemetry(root, 5);
    expect(rows.map((r) => r.taskId).sort()).toEqual(["T1", "t2"]);
    expect(rows.find((r) => r.taskId === "t2")!.firstAttemptOk).toBe(true);
  });

  test("TEL-05 fixture-compat: a pre-v1.8 row (no quotaFailover key) parses with the field undefined", () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-rat-"));
    writeRun(root, "run-20260101-000000", [JSON.stringify(v15row)]); // pre-v1.8 shape, no quotaFailover key
    const rows = readAllTelemetry(root, 5);
    expect(rows).toHaveLength(1);
    expect(rows[0].quotaFailover).toBeUndefined();
  });

  test("run dir with no telemetry.jsonl contributes zero rows; no runs → []", () => {
    const root = mkdtempSync(join(tmpdir(), "tickmarkr-rat-"));
    mkdirSync(join(root, ".tickmarkr", "runs", "run-20260101-000000"), { recursive: true });
    expect(readAllTelemetry(root, 5)).toEqual([]);
    const bare = mkdtempSync(join(tmpdir(), "tickmarkr-rat-"));
    expect(readAllTelemetry(bare, 5)).toEqual([]);
  });
});

// Phase 46 (RES-01/RES-02 derivation half): replayResumeState derives per-task resume state
// {attempts, tried, lastAssignment} from events the journal ALREADY records (task-dispatch +
// consult-verdict). RED on HEAD — the method does not exist yet; the tests below pin the contract.
describe("replayResumeState (Phase 46 derivation)", () => {
  const loadIncident = () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    writeFileSync(join(j.dir, "journal.jsonl"), readFileSync(INCIDENT_FIX, "utf8"));
    return j;
  };

  test("verbatim incident fixture (run-20260711-185020 P43-03): attempts=5, ordered tried, cursor-agent lastAssignment", () => {
    const st = loadIncident().replayResumeState().get("P43-03")!;
    expect(st.attempts).toBe(5);
    expect(st.tried).toEqual(["pi:zai/glm-5.2", "cursor-agent:composer-2.5"]); // ORDER asserted
    expect(st.lastAssignment).toBeDefined();
    expect(channelKey(st.lastAssignment!)).toBe("cursor-agent:composer-2.5");
    expect(st.lastAssignment!.tier).toBe("mid");
  });

  // Pitfall 2: attempts is a COUNT of task-dispatch events, never max(data.attempt)+1. Existing
  // journals' post-resume dispatches restart at 0 (the bug corrupted its own evidence, incident L58).
  test("attempts is a COUNT of dispatches, never max(data.attempt)+1", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const a = midA("pi", "glm");
    j.append("task-dispatch", "T1", { assignment: a, attempt: 0 });
    j.append("task-dispatch", "T1", { assignment: a, attempt: 1 });
    j.append("task-dispatch", "T1", { assignment: a, attempt: 0 }); // post-resume restart at 0
    expect(j.replayResumeState().get("T1")!.attempts).toBe(3); // max+1 would yield 2
  });

  test("tried dedups consecutive retries on the same channel", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const a = midA("pi", "glm");
    for (let i = 0; i < 4; i++) j.append("task-dispatch", "T1", { assignment: a, attempt: i });
    const st = j.replayResumeState().get("T1")!;
    expect(st.tried).toHaveLength(1);
    expect(st.attempts).toBe(4);
  });

  // Trailing-reroute edge (D-01 kill between verdict and dispatch): a reroute verdict as the task's
  // last event bans the last-dispatched channel and clears lastAssignment (no dispatch acted on it).
  test("trailing reroute bans the last-dispatched channel and clears lastAssignment", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const B = midA("claude-code", "sonnet");
    j.append("task-dispatch", "T1", { assignment: midA("codex", "gpt-5"), attempt: 0 });
    j.append("task-dispatch", "T1", { assignment: B, attempt: 1 });
    j.append("consult-verdict", "T1", { action: "reroute", notes: "ban B" });
    const st = j.replayResumeState().get("T1")!;
    expect(st.tried).toContain(channelKey(B));
    expect(st.lastAssignment).toBeUndefined();
  });

  // A retry verdict in the trailing position bans nothing and clears nothing (reroute-only rule, D-03).
  test("trailing retry bans nothing and clears nothing", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const A = midA("codex", "gpt-5");
    const B = midA("claude-code", "sonnet");
    j.append("task-dispatch", "T1", { assignment: A, attempt: 0 });
    j.append("task-dispatch", "T1", { assignment: B, attempt: 1 });
    j.append("consult-verdict", "T1", { action: "retry", notes: "same channel" });
    const st = j.replayResumeState().get("T1")!;
    expect(channelKey(st.lastAssignment!)).toBe(channelKey(B));
    expect(st.tried).toEqual([channelKey(A), channelKey(B)]); // retry adds nothing
  });

  // Fail-closed parsing (repo invariant): a malformed assignment still COUNTS toward attempts but
  // contributes nothing to tried; a malformed LAST dispatch makes lastAssignment undefined. Never throws.
  test("malformed assignment fails closed: counts toward attempts, absent from tried, poisons only lastAssignment", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const A = midA("codex", "gpt-5");
    j.append("task-dispatch", "T1", { assignment: A, attempt: 0 });
    j.append("task-dispatch", "T1", { assignment: "garbage", attempt: 1 }); // malformed
    const st = j.replayResumeState().get("T1")!;
    expect(st.attempts).toBe(2);
    expect(st.tried).toEqual([channelKey(A)]);
    expect(st.lastAssignment).toBeUndefined();
  });

  test("a task with no dispatch events has no resume-state entry", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    j.append("run-start");
    j.append("task-human", "T1");
    expect(j.replayResumeState().has("T1")).toBe(false);
  });

  // v1.24 OBS-18: task-approved{release:attempt-cap} grants a fresh attempt budget on resume.
  // attempts zeroed; tried survives (consult bans / burned channels); lastAssignment cleared so the
  // daemon's nextChannel-over-tried path skips burned channels first. Pre-v1.24 task-approved (no
  // release key) is inert — status still pending, resume attempts unchanged.
  test("v1.24/v2.5.6: task-approved release:attempt-cap zeros attempts AND tried (a fresh budget on a cleared seat list), clears lastAssignment", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const A = midA("fake", "fake-1");
    const B = midA("fake", "fake-2");
    for (let i = 0; i < 10; i++) j.append("task-dispatch", "T1", { assignment: A, attempt: i });
    j.append("consult-verdict", "T1", { action: "reroute", notes: "ban A" });
    j.append("task-dispatch", "T1", { assignment: B, attempt: 10 });
    j.append("task-human", "T1", { reason: "attempt cap (10) reached" });
    // without release: attempts === 11 (count of dispatches), lastAssignment = B
    const before = j.replayResumeState().get("T1")!;
    expect(before.attempts).toBe(11);
    expect(before.tried).toEqual([channelKey(A), channelKey(B)]);
    expect(channelKey(before.lastAssignment!)).toBe(channelKey(B));

    j.append("task-approved", "T1", { by: "op", release: ATTEMPT_CAP_RELEASE, park: j.newestBinding("T1") });
    const st = j.replayResumeState().get("T1")!;
    expect(st.attempts).toBe(0); // fresh budget — daemon will not re-park at the cap
    expect(st.tried).toEqual([]); // v2.5.6 T5 (OBS-1028): a fresh-budget release resets BOTH halves of the ladder
    expect(st.lastAssignment).toBeUndefined();
    // status replay still maps task-approved → pending (GATE-08, unchanged)
    expect(j.replayStatuses().get("T1")).toBe("pending");
  });

  test("v1.24: pre-v1.24 task-approved (no release key) is inert to resume attempts", () => {
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-j-")), "run-1");
    const A = midA("fake", "fake-1");
    for (let i = 0; i < 10; i++) j.append("task-dispatch", "T1", { assignment: A, attempt: i });
    j.append("task-human", "T1", { reason: "attempt cap (10) reached" });
    j.append("task-approved", "T1", { by: "op", via: "cli", park: j.newestBinding("T1") }); // GATE-08 shape, no release
    const st = j.replayResumeState().get("T1")!;
    expect(st.attempts).toBe(10); // NOT zeroed — pre-v1.24 corpus outcome-identical
    expect(st.tried).toEqual([channelKey(A)]);
    expect(channelKey(st.lastAssignment!)).toBe(channelKey(A));
    expect(j.replayStatuses().get("T1")).toBe("pending"); // status mapping still works
  });
});

describe("T5 signalQuality telemetry", () => {
  test("new gate rows carry signalQuality telemetry", () => {
    const testRow = gateResultJournalData("test", true, "exit 0");
    expect(testRow.signalQuality).toBe(1);
    expect(testRow.signalBasis).toBe("proved");
    const acceptRow = gateResultJournalData("acceptance", true, "judge ok");
    expect(acceptRow.signalQuality).toBe(0.5);
    expect(acceptRow.signalBasis).toBe("judge-only");
    const reviewRow = gateResultJournalData("review", true, "ok", { reviewer: "claude-code:fable" });
    expect(reviewRow.signalQuality).toBe(0.75);
    expect(reviewRow.signalBasis).toBe("review-agree");
    const skipped = gateResultJournalData("review", true, "skipped", { skipped: true });
    expect(skipped.signalQuality).toBe(0);
    expect(skipped.signalBasis).toBe("skipped");
  });

  test("TelemetryRowSchema accepts optional signalQuality", () => {
    const parsed = TelemetryRowSchema.safeParse({
      ...v15row, signalQuality: 0.5, signalBasis: "judge-only",
    });
    expect(parsed.success).toBe(true);
    expect(TelemetryRowSchema.safeParse(v15row).success).toBe(true); // legacy rows unchanged
  });
});

// T3 secret redaction (repo-scan Tier A #2): the shared pass every persistence seam for captured
// agent text routes through — journal payloads and telemetry (Journal.append/telemetry) and consult
// dossier artifacts (consult.ts). Lives beside the journal suite rather than its own file so the
// tests/run file count documented in docs/codebase/TESTING.md stays truthful.
describe("redactSecrets (persistence-seam redaction pass)", () => {
  // Fixture literals stay below scripts/export-public.sh's leak-scanner thresholds; the AWS shape
  // (scanner threshold == the real shape) is assembled at runtime so the file bytes never match.
  const AWS_EXAMPLE_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

  test("text without credential shapes passes through byte-identical", () => {
    const samples = [
      "plain prose about gates, tasks and worktrees",
      JSON.stringify({ ts: "t", event: "gate-result", taskId: "T1", data: { gate: "test", pass: true, details: "842 tests passed" } }),
      "task-dispatch pi:zai/glm-5.2 attempt 0 — risk-based mode",
      "the token refresh flow needs another look", // secret-ish word without an assignment shape
      '{"tokens":{"input":52340,"output":1200},"maxTokens":30000000}', // telemetry counts, not credentials
      "commit abc1234deadbeef on tickmarkr/run-20260721-231121",
    ];
    for (const s of samples) expect(redactSecrets(s)).toBe(s);
  });

  test("masking preserves enough prefix to identify the credential class without exposing the value", () => {
    expect(redactSecrets("sk-ant-api03-AbCd1234EfGh5678")).toBe(`sk-ant-${MASK}`);
    expect(redactSecrets("ghp_AbCdEfGhIjKlMnOp1234")).toBe(`ghp_${MASK}`);
    expect(redactSecrets(AWS_EXAMPLE_KEY)).toBe(`AKIA${MASK}`);
    expect(redactSecrets("xoxb-12345678")).toBe(`xoxb-${MASK}`);
    expect(redactSecrets("sk-proj-AbCd1234EfGh5678IjKl")).toBe(`sk-proj-${MASK}`);
  });

  test("vendor key families are masked with the class prefix kept", () => {
    expect(redactSecrets("sk-AbCdEfGh12345678")).toBe(`sk-${MASK}`);
    expect(redactSecrets("github_pat_11AAAAAAA0abcdefgh")).toBe(`github_pat_${MASK}`);
    expect(redactSecrets("glpat-AbCdEfGh1234")).toBe(`glpat-${MASK}`);
    expect(redactSecrets("npm_AbCdEfGhIjKlMnOp1234")).toBe(`npm_${MASK}`);
    expect(redactSecrets("AIzaSyA1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUvW")).toBe(`AIza${MASK}`);
  });

  test("secret assignment patterns mask the value and keep the key name", () => {
    expect(redactSecrets("OPENAI_API_KEY=Zx9AbCdEfGh12345")).toBe(`OPENAI_API_KEY=${MASK}`);
    expect(redactSecrets('"apiKey": "Zx9AbCdEfGh12345"')).toBe(`"apiKey": "${MASK}"`);
    expect(redactSecrets("password: correcthorsebattery")).toBe(`password: ${MASK}`);
    expect(redactSecrets('export DEPLOY_TOKEN="hunter2secretvalue99"')).toBe(`export DEPLOY_TOKEN="${MASK}"`);
    expect(redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload")).toBe(`Authorization: Bearer ${MASK}`);
  });

  test("a redacted JSON journal line still parses", () => {
    const line = JSON.stringify({
      ts: "t", event: "worker-result", taskId: "T1",
      data: { output: 'echoed ANTHROPIC_API_KEY=sk-ant-api03-AbCd1234EfGh5678 and set password: "hunter2secretvalue99"' },
    });
    const parsed = JSON.parse(redactSecrets(line)) as { data: { output: string } };
    expect(parsed.data.output).toContain(`sk-ant-${MASK}`);
    expect(parsed.data.output).not.toContain("hunter2secretvalue99");
  });

  test("redaction is idempotent — re-persisting a masked line changes nothing", () => {
    const once = redactSecrets("journal captured OPENAI_API_KEY=Zx9AbCdEfGh12345 beside sk-ant-api03-AbCd1234EfGh5678");
    expect(once).toContain(MASK);
    expect(redactSecrets(once)).toBe(once);
  });

  test("test: redaction's cost on twice the payload stays under three times its cost on the payload above a one hundred millisecond noise floor, while a deliberately quadratic stand-in measured by the same ratio fails it (T-F4)", () => {
    // ANL-022 §3 T1 #19 (REL): the former 5 s ceiling tested machine speed.
    // Preserve both backtracking triggers and byte equality; T remains the default 20 s.
    const giantToken = "A".repeat(130_000);
    const diffWithKeyword = `--- a/big.min.js\n+${"sha512-AbCdEf0123456789".repeat(7000)}\ntoken refresh flow`;
    // Keep this token uninterrupted: repeating separated tokens would let per-token
    // quadratic backtracking masquerade as linear growth.
    const payload = giantToken + "sha512-AbCdEf0123456789".repeat(7000);
    const doubled = payload.repeat(2);
    expect(redactSecrets(giantToken)).toBe(giantToken);
    expect(redactSecrets(diffWithKeyword)).toBe(diffWithKeyword);
    expect(redactSecrets(doubled)).toBe(doubled);

    let observed: unknown;
    const costRatio = (work: (text: string) => unknown) => {
      const measure = (text: string, repeats: number) => {
        const start = process.cpuUsage();
        for (let i = 0; i < repeats; i++) observed = work(text);
        const used = process.cpuUsage(start);
        return (used.user + used.system) / 1_000;
      };
      // Warm both sizes, then calibrate one batch count above the 100 ms CPU-time noise floor.
      measure(payload, 1); measure(doubled, 1);
      let repeats = 1;
      while (measure(payload, repeats) < 100) repeats *= 2;
      // CPU time excludes descheduling under suite load. The minimum of five batches
      // per size reduces the effect of occasional extra CPU work such as garbage collection.
      let minPayload = Infinity;
      let minDoubled = Infinity;
      for (let i = 0; i < 5; i++) {
        // Alternate order to avoid systematically favouring either size as the host load changes.
        const [payloadTime, doubledTime] = i % 2
          ? [measure(doubled, repeats), measure(payload, repeats)].reverse()
          : [measure(payload, repeats), measure(doubled, repeats)];
        minPayload = Math.min(minPayload, payloadTime!);
        minDoubled = Math.min(minDoubled, doubledTime!);
      }
      return minDoubled / minPayload;
    };
    const linear = (ratio: number) => expect(ratio).toBeLessThan(3);
    linear(costRatio(redactSecrets));
    // Every sampled character is paired with every other: doubling the input quadruples work.
    // Sampling keeps this deliberately quadratic stand-in within the unchanged test timeout.
    const quadratic = (text: string) => {
      let sum = 0;
      for (let i = 0; i < text.length; i += 128)
        for (let j = 0; j < text.length; j += 128) sum = (sum + text.charCodeAt(i) * text.charCodeAt(j)) | 0;
      return sum;
    };
    const badRatio = costRatio(quadratic);
    expect(badRatio).toBeGreaterThanOrEqual(3);
    expect(() => linear(badRatio)).toThrow();
    expect(Number.isFinite(observed)).toBe(true); // consume the measured stand-in's result
  });

  test("existing journal replay and dossier fixtures keep their outcomes under the redaction pass", () => {
    // Journal side: the vendored incident fixture is credential-free ⇒ the pass is byte-inert, and a
    // journal persisted through the redacting seam replays to the same statuses and resume state.
    const fixture = readFileSync(INCIDENT_FIX, "utf8");
    expect(redactSecrets(fixture)).toBe(fixture);
    const j = Journal.create(mkdtempSync(join(tmpdir(), "tickmarkr-redact-")), "run-1");
    writeFileSync(join(j.dir, "journal.jsonl"), fixture);
    const st = j.replayResumeState().get("P43-03")!;
    expect(st.attempts).toBe(5);
    expect(st.tried).toEqual(["pi:zai/glm-5.2", "cursor-agent:composer-2.5"]);
    expect(j.replayStatuses().get("P43-03")).toBe("pending");
    // Dossier side: a credential-free dossier prompt persists byte-identical under the same pass.
    const d: Dossier = {
      taskId: "T1", trigger: "gate-fail", journalTail: '[{"event":"gate-result"}]',
      transcript: "worker said things", diff: "scope: touched README.md",
      gates: [{ gate: "scope", pass: false, details: "undeclared out-of-scope edits" }],
    };
    const prompt = buildDossierPrompt(d, "abc12345");
    expect(redactSecrets(prompt)).toBe(prompt);
  });
});

describe("T5 profile-discounts state file", () => {
  test("readProfileDiscounts returns [] when absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    expect(readProfileDiscounts(dir)).toEqual([]);
  });

  test("appendProfileDiscount round-trips run and task marks", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-j-"));
    appendProfileDiscount(dir, { runId: "run-20200101-000000", weight: 0, reason: "vacuous" });
    appendProfileDiscount(dir, { runId: "run-20200102-000000", taskId: "T2", weight: 0.5, reason: "OBS-51" });
    expect(readProfileDiscounts(dir)).toEqual([
      { runId: "run-20200101-000000", weight: 0, reason: "vacuous" },
      { runId: "run-20200102-000000", taskId: "T2", weight: 0.5, reason: "OBS-51" },
    ]);
  });
});

// OBS-1195 repair (D-616): an anchor bound to a parent this verdict explicitly defers retires even when the
// verdict repeats the bound comment, and a link an EARLIER verdict drew (carried metadata) never counts as
// this verdict's material claim on that parent. An unbound repeat and a parent this verdict itself claims
// as material stay open — ambiguity is never retired.
describe("outstandingReviewFindings — bound anchors retire on explicit deferral (OBS-1195)", () => {
  const gate = (data: Record<string, unknown>) => ({ ts: "2026-09-27T00:00:00.000Z", event: "gate-result", taskId: "T1", data: { gate: "review", pass: false, ...data } });
  const [parent] = structuredFindings("review", "- [material] src/page.ts:3 — page() double-counts the header");
  const anchor = { ...structuredFindings("review", "- src/page.ts:3 — header counted twice here").find((f) => f.class === "review:anchored")!, boundTo: parent!.fingerprint };
  const deferral = { ...structuredFindings("review", "- [deferred: the empty page renders no header] src/page.ts:3 — page() header count is off by one only on the empty page")[0]!, reraisedFrom: parent!.fingerprint };
  const round1 = gate({ resolved: [], reraised: [], findings: [parent, anchor] });

  test("a deferring verdict that repeats the bound comment does not re-seat the retired anchor, while an unbound repeat stays open", () => {
    const loose = structuredFindings("review", "- src/page.ts:3 — unbound misc note").find((f) => f.class === "review:anchored")!;
    const round2 = gate({ resolved: [], reraised: [parent!.fingerprint], findings: [parent, deferral, anchor, loose] });
    const notes = outstandingReviewFindings([round1, round2], "T1").map((f) => f.note);
    expect(notes).not.toContain(anchor.note);
    expect(notes).toContain(loose.note);
    expect(notes).toContain(parent!.note);
    expect(notes).toContain(deferral.note);
  });

  test("a stale carried reraisedFrom is lineage, not a material claim; a claim named in this verdict's reraised list keeps the anchor open", () => {
    // The chain was once spelled `older`; round 2 restated it and drew the link. Round 3 carries that
    // link unrestated while deferring the chain by its older spelling: the link claims nothing now.
    const older = "review:material|src/page.ts|page#0000000000ab";
    const chain = { ...parent!, observedFingerprints: [older, parent!.fingerprint] };
    const deferOlder = { ...deferral, reraisedFrom: older };
    const stale = { ...chain, reraisedFrom: older };
    const seeded = gate({ resolved: [], reraised: [], findings: [chain, anchor] });
    const round2 = gate({ resolved: [], reraised: [parent!.fingerprint], findings: [stale, deferOlder] });
    expect(outstandingReviewFindings([seeded, round2], "T1").map((f) => f.note)).not.toContain(anchor.note);
    // The same link, named in this verdict's own reraised list, is a live material claim: ambiguous, open.
    const round2Claimed = gate({ resolved: [], reraised: [older], findings: [stale, deferOlder] });
    expect(outstandingReviewFindings([seeded, round2Claimed], "T1").map((f) => f.note)).toContain(anchor.note);
  });
});

// Queue row 194 (D-2102): the run-id sequence is the REPOSITORY's — shared by its main checkout M and its
// session worktrees W (nested at M/.claude/worktrees/<name>) — never one per checkout.
describe("run-id sequence shared across a main checkout and its session worktrees (queue row 194)", () => {
  const TSX = join(import.meta.dirname, "..", "..", "node_modules", ".bin", "tsx");
  const JOURNAL_SRC = pathToFileURL(join(import.meta.dirname, "..", "..", "src", "run", "journal.ts")).href;
  const INSTANT = "2026-10-17T12:00:00.000Z";
  const seq = (id: string): bigint => BigInt(id.slice(-16));

  const sessionPair = (name: string): { M: string; W: string } => {
    const M = realpathSync(makeRepo({ "base.txt": "base\n" }));
    const W = join(M, ".claude", "worktrees", name);
    execFileSync("git", ["-C", M, "worktree", "add", "-q", "-b", `session-${name}`, W], { stdio: "ignore" });
    return { M, W };
  };

  // separate processes sharing no in-memory state, minting from `cwd` (the allocator keys on the process cwd)
  const mintConcurrently = (cwd: string, count: number): Promise<string[]> => new Promise((ok, fail) => {
    const script = `import { newRunId } from ${JSON.stringify(JOURNAL_SRC)};
const ids = []; for (let i = 0; i < ${count}; i++) ids.push(newRunId(new Date(${JSON.stringify(INSTANT)})));
process.stdout.write(ids.join("\\n"));`;
    const child = spawn(TSX, ["--eval", script], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.once("exit", (code) => (code === 0 ? ok(out.trim().split("\n")) : fail(new Error(`minter exited ${code}: ${err}`))));
  });
  const mintHere = (cwd: string): string => withAllocatorRepo(cwd, () => newRunId(new Date(INSTANT)));

  // every ticket-shaped entry anywhere under the repository's common git dir
  const sharedTickets = (M: string): string[] =>
    readdirSync(join(M, ".git"), { recursive: true }).map(String).filter((entry) => /^\d{16}$/.test(basename(entry)));

  test("test: run ids minted at one instant from a main checkout and from its session worktree differ and the later sorts later, concurrent allocation from both checkouts in which a paused stale reader is overtaken by two allocations and their pruning stays unique through that interleaving, the first id a checkout mints after the change carries a sequence above every ticket its own earlier sequence held, and many mints leave a bounded number of ticket entries in the shared sequence, so a per-checkout sequence, a restart at one, a prune that lets a stale reader reissue an id or an ever-growing ticket directory fails", async () => {
    // one instant, two checkouts, separate processes: distinct, and the later sorts later
    {
      const { M, W } = sessionPair("instant");
      const fromMain = allocateInFreshProcess(M, INSTANT);
      const fromSession = allocateInFreshProcess(W, INSTANT);
      const fromMainAgain = allocateInFreshProcess(M, INSTANT);
      expect(fromSession).not.toBe(fromMain);
      expect(fromSession > fromMain).toBe(true);
      expect(fromMainAgain > fromSession).toBe(true);
    }

    // a reader in W paused between its read and its claim, overtaken by two allocations from M (which
    // prune behind them), still mints an id neither of them holds
    {
      const { M, W } = sessionPair("stale");
      let overtaking: string[] = [];
      pause.beforeTicket = () => { overtaking = [allocateInFreshProcess(M, INSTANT), allocateInFreshProcess(M, INSTANT)]; };
      const stale = mintHere(W);
      expect(overtaking).toHaveLength(2);
      expect(new Set([...overtaking, stale]).size).toBe(3);
      expect(stale > overtaking[1]!).toBe(true);

      // and truly concurrent allocators from both checkouts stay unique
      const all = (await Promise.all([mintConcurrently(M, 15), mintConcurrently(W, 15), mintConcurrently(M, 15), mintConcurrently(W, 15)])).flat();
      expect(all).toHaveLength(60);
      expect(new Set([...all, ...overtaking, stale]).size).toBe(63);
    }

    // the first id after the change sits above the checkout's own earlier per-checkout sequence
    {
      const { M, W } = sessionPair("legacy");
      for (const ticket of ["0000000000000017", "0000000000000900"]) mkdirSync(join(M, ".tickmarkr", "run-id-sequence", ticket), { recursive: true });
      mkdirSync(join(W, ".tickmarkr", "run-id-sequence", "0000000000000004"), { recursive: true });
      expect(seq(mintHere(W))).toBeGreaterThan(4n);
      expect(seq(mintHere(M))).toBeGreaterThan(900n);
    }

    // many mints, a bounded shared sequence (and it is the common dir's, not a checkout's)
    {
      const { M, W } = sessionPair("bounded");
      const ids = Array.from({ length: 60 }, (_, i) => mintHere(i % 2 ? W : M));
      expect(new Set(ids).size).toBe(60);
      expect(ids).toEqual([...ids].sort());
      const tickets = sharedTickets(M);
      expect(tickets.length).toBeGreaterThanOrEqual(1);
      expect(tickets.length).toBeLessThanOrEqual(2);
    }
  }, 120_000);
});

const tsxLoader = createRequire(import.meta.url).resolve("tsx");
// The child runs in a fixture checkout, where a runner's bare tsx preload cannot resolve.
const approvalCliEnv = () => ({
  ...process.env,
  NODE_OPTIONS: process.env.NODE_OPTIONS?.replace(/(^|\s)--import[= ]tsx(?=\s|$)/g, () => ` --import ${JSON.stringify(tsxLoader)}`),
});
const approveInCli = (repo: string, runId: string) => spawnSync(
  process.execPath,
  ["--import", tsxLoader, join(import.meta.dirname, "..", "..", "src", "cli", "index.ts"),
    "approve", runId, "T1", "--by", "operator"],
  { cwd: repo, encoding: "utf8", env: approvalCliEnv(), timeout: 30_000 },
);

test("test: real CLI approval as first writer preserves the classified physical prefix across staged cuts. Cut F0/F5/F6/F7/F8-lifecycle/F9 at zero bytes or a proper prefix or after complete JSON without newline. F8 first start validates creation, origin graph/anchor and a legal initial prefix without admitting work. Cut real scope approval inside its first row or between rows or inside audit JSON or after complete audit JSON without newline in tests/cli/approve-scope-merge.test.ts. Cut real plain approve or waive at zero bytes or a proper prefix or complete JSON without newline in tests/cli/approve.test.ts. Apply those three cuts to non-amending recheck in tests/cli/approve-recheck.test.ts. Compare snapshots before repair to CLI-approval-first recovery and two resumes. Incomplete first rows confer zero authority until fresh approval. Match each complete scope approval to its one audit at the reserved position. Each complete valid single yields one decision retaining its full payload. A valid waiver yields exactly one owed item. Preserve original park positions. Unrelated synced spend remains readable. The locked-E rebuild stays eligible. Finalization stays eligible where applicable", async () => {
  for (const family of ["leave", "join", "tip", "resume", "beat"] as const) {
    const { repo } = setupRepo([T("T1"), T("T2")], { tasks: {} });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    const tree = git("rev-parse", "HEAD^{tree}");
    const graph = loadGraph(repo);
    const graphDefinition = graphDefinitionHash(graph);
    for (const cut of ["empty", "prefix", "json"] as const) {
      const runId = `run-approval-first-${family}-${cut}`;
      git("branch", runId, base);
      const journal = Journal.create(repo, runId);
      const path = join(journal.dir, "journal.jsonl");
      writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
      journal.append("baseline-start", undefined, { baseRef: base });
      journal.append("run-start", undefined, { baseRef: base, branch: runId, pid: process.pid, engagementKey: "first",
        graphDefinitionHash: graphDefinition, integrationAnchor: "journal" });
      journal.append("task-human", "T1", { kind: "human-gate", reason: "operator decision" });
      journal.append("task-dispatch", "T2", { attempt: 1 });
      journal.append("test-interrupted-retry-reserved", "T2", { commit: base, attempt: 1 });
      const park = journal.newestBinding("T1")!;
      const keys = { runId, engagementKey: "first", joinKey: "join", attempt: 1 };
      const joinStack = () => journal.append("stack-join", "T2", {
        ...keys, branch: `${runId}--T2`, subject: base, H: base, taskTree: tree, E: base,
      });
      if (family === "leave") joinStack();
      const prefix = readFileSync(path);
      const previous = journal.readSourced();
      pause.publicationCut = { path, keep: (bytes) => cut === "empty" ? 0 : cut === "prefix" ? 25 : bytes.length - 1 };
      expect(() => {
        switch (family) {
          case "leave": return journal.append("stack-leave", "T2", { ...keys, dispositionKey: "leave", disposition: "park" });
          case "join": return joinStack();
          case "tip": return journal.append("tip-verify-start", undefined, { tip: base, cmdHash: "cmd", gates: ["test"] });
          case "resume": return journal.append("run-resume", undefined, {
            pid: process.pid, graphDefinitionHash: graphDefinition, integrationAnchor: "journal",
          });
          case "beat": return journal.append("run-beat", undefined, {
            pid: process.pid, predecessor: previous.lines.at(-1), engagementKey: "first", progressLine: park.line,
          });
        }
      }).toThrow("publication cut");
      const interrupted = readFileSync(path);
      expect(readJournalSnapshot(path).unreadableLines).toEqual([]);
      const approval = approveInCli(repo, runId);
      expect(approval.status, approval.stderr).toBe(0);
      const repaired = readJournalSnapshot(path);
      expect(repaired.unreadableLines).toEqual([]);
      expect(readFileSync(path).subarray(0, interrupted.length)).toEqual(interrupted);
      expect(readFileSync(path).subarray(0, prefix.length)).toEqual(prefix);
      expect(journal.readSourced().lines.slice(0, previous.lines.length)).toEqual(previous.lines);
      expect(journal.newestBinding("T1")).toEqual(park);
      expect(repaired.events.filter((row) => row.event === "task-approved")).toHaveLength(1);
      expect(repaired.events.filter((row) => row.event === "test-interrupted-retry-reserved")).toHaveLength(1);
      if (family === "leave") expect(repaired.events.at(-2)?.data.dispositionKey).toBe("leave");
      if (family === "tip" && cut !== "json") expect(repaired.events.at(-2)).toMatchObject({
        event: "tip-verify-cancelled", data: { reason: "publication-cut", publication: "tip-verify-start" },
      });
      if (family === "beat" || family === "resume" || family === "join") {
        expect(repaired.events.some((row) => row.event === { beat: "run-beat", resume: "run-resume", join: "stack-join" }[family])).toBe(false);
      }
    }
  }

  stackPublicationCuts();

  const initial = setupRepo([T("T1")], { tasks: {} });
  const origin = loadGraph(initial.repo);
  const originBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: initial.repo, encoding: "utf8" }).trim();
  for (const cut of ["empty", "prefix", "json"] as const) {
    const first = Journal.create(initial.repo, `run-first-start-${cut}`);
    const source = join(first.dir, "journal.jsonl");
    writeFileSync(join(first.dir, "graph.json"), JSON.stringify(origin));
    first.append("baseline-start", undefined, { baseRef: originBase });
    pause.publicationCut = { path: source, keep: (bytes) => cut === "empty" ? 0 : cut === "prefix" ? 30 : bytes.length - 1 };
    expect(() => first.append("run-start", undefined, {
      pid: process.pid, branch: first.runId, graphDefinitionHash: graphDefinitionHash(origin),
      integrationAnchor: "journal", baseRef: originBase,
    })).toThrow("publication cut");
    expect(approveInCli(initial.repo, first.runId).status).toBe(1);
    expect(readJournalStrict(source)?.map((row) => row.event)).toEqual(["baseline-start"]);
  }

  const { repo, fake } = setupRepo([T("T1", { humanGate: true,
    files: ["work.txt"],
    acceptance: [{ oracle: "command", command: "test -f work.txt" }],
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"], })], {
    tasks: { T1: [{ shell: `printf done > work.txt && ${COMMIT} work`, result: { ok: true, summary: "done" } }] },
  }, "routing:\n  map:\n    implement:\n      pin: { via: fake, model: fake-1 }\n");
  const runId = "run-approval-first-resumes";
  await runDaemon(repo, { runId, adapters: [fake], approvalWindowMs: 0 });
  const journal = Journal.open(repo, runId);
  const path = join(journal.dir, "journal.jsonl");
  const park = journal.newestBinding("T1");
  expect(park).toBeDefined();
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const append = fs.appendFileSync;
    fs.appendFileSync = (path, data, ...options) => {
      if (typeof path === "string" && path.endsWith(${JSON.stringify(`/${runId}/journal.jsonl`)})
        && fs.existsSync(path + ".append.stage")) {
        append(path, Buffer.from(data).subarray(0, 20), ...options);
        process.kill(process.pid, "SIGKILL");
      }
      return append(path, data, ...options);
    };
    syncBuiltinESMExports();
  `;
  const cut = spawnSync(process.execPath, ["--import", tsxLoader,
    "--import", `data:text/javascript;base64,${Buffer.from(preload).toString("base64")}`,
    join(import.meta.dirname, "..", "..", "src", "cli", "index.ts"), "approve", runId, "T1", "--by", "cut",
  ], { cwd: repo, encoding: "utf8", env: approvalCliEnv(), timeout: 30_000 });
  expect(cut.signal, cut.stderr).toBe("SIGKILL");
  expect(journal.replayStatuses().get("T1")).toBe("human");
  const approved = approveInCli(repo, runId);
  expect(approved.status, approved.stderr).toBe(0);
  for (let index = 0; index < 2; index++) {
    const resumed = await runDaemon(repo, { runId, adapters: [fake], resume: true, approvalWindowMs: 0 });
    expect(resumed.done).toEqual(["T1"]);
    expect(readJournalStrict(path)?.filter((row) => row.event === "task-approved")).toHaveLength(1);
  }
}, 120_000);

function stackPublicationCuts() {
  const { repo } = setupRepo([T("T1"), T("T2")], { tasks: {} });
  const checkoutAlias = `${repo}-alias`;
  symlinkSync(repo, checkoutAlias, "dir");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const E = git("rev-parse", "HEAD");
  git("checkout", "-qb", "stack-member");
  writeFileSync(join(repo, "stack-member.txt"), "stack member");
  git("add", "stack-member.txt");
  git("commit", "-qm", "stack member");
  const H = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const S = git("commit-tree", tree, "-p", E, "-p", H, "-m", "candidate");
  const graph = loadGraph(repo);
  for (const event of ["stack-intent", "stack-publish"] as const) {
    for (const cut of ["empty", "prefix", "json"] as const) {
      const runId = `run-${event}-${cut}`;
      git("branch", runId, E);
      const journal = Journal.create(checkoutAlias, runId);
      const path = join(journal.dir, "journal.jsonl");
      writeFileSync(join(journal.dir, "graph.json"), JSON.stringify(graph));
      journal.append("baseline-start", undefined, { baseRef: E });
      journal.append("run-start", undefined, {
        branch: runId, baseRef: E, integrationAnchor: "journal", graphDefinitionHash: graphDefinitionHash(graph),
        pid: process.pid, engagementKey: "engagement",
      });
      journal.append("task-human", "T1", { kind: "human-gate" });
      journal.append("task-dispatch", "T2", { attempt: 1 });
      const park = journal.newestBinding("T1");
      const joined = { runId, engagementKey: "engagement", attempt: 1, joinKey: "join" };
      const closed = { ...joined, closeKey: "close" };
      const job = { ...closed, jobKey: "job" };
      const subject = sha256("task diff");
      const commands = { test: "true" };
      journal.append("stack-join", "T2", { ...joined, branch: "stack-member", subject, H, taskTree: tree, E });
      journal.append("stack-close", "T2", { ...closed, cap: 1, parents: [E, H], tree, S });
      journal.append("stack-job-start", "T2", { ...job, engineVersion: "engine", commands });
      const nonce = "test-execution";
      const opening: StackProofOpening = { gate: "test", configuredCommand: "true", actualCommand: "true", role: "scripted",
        invocationId: nonce, nonce, witness: { policy: EXACT_CANDIDATE_WITNESS, id: "open", rawS: S } };
      journal.append("stack-invocation", "T2", { ...job, opening });
      journal.append("stack-reservation", "T2", { ...job, reservationKey: "spent", invocationId: nonce });
      const proofDir = join(journal.dir, "proof");
      mkdirSync(proofDir);
      const producer = createStackProofProducer(proofDir, { ...job, taskId: "T2", engineVersion: "engine", rawS: S });
      const ticket = producer.authorize(opening);
      const receipt = {
        invocationId: nonce, nonce, subject: { runId, taskId: "T2", attempt: 1, gate: "test" as const, subjectCommit: S },
        termination: { kind: "exit" as const, exitCode: 0, signal: null, timedOut: false },
      };
      producer.close(ticket, {
        invocationId: nonce, openingWitnessId: "open", witness: { ...opening.witness, id: "close" },
        completion: { outcome: "completed", confirmedStart: true, exitCode: 0, signal: null }, quiescent: true, receipt,
      });
      producer.seal(ticket, nonce, { verdict: { kind: "green" }, manifest: { kind: "not-required" } });
      const artifact = (stream: string) => ({
        path: `gate-evidence/${nonce}-${stream}.log`, availability: "expired", sha256: sha256("retained digest"),
        retainedBytes: 0, droppedBytes: 0, truncated: false,
      });
      const evidenceReceipt = { ...receipt, availability: "expired", redaction: { material: false },
        stdout: artifact("stdout"), stderr: artifact("stderr") };
      const keys = { ...job, transactionKey: "transaction", executionKey: "execution", E, S };
      journal.append("gate-result", "T2", {
        ...job, branch: "stack-member", gate: "test", commit: subject, subjectHead: H, tree, measuredTree: tree,
        E, S, executionKey: keys.executionKey, cmd: "true", fullSuite: true, testExecution: "executed", originRunRoot: journal.dir,
        pass: true, exitCode: 0, fingerprints: [], nonce, evidenceReceipt, evidenceReceipts: [evidenceReceipt],
      });
      expect(journal.read().at(-1)).toMatchObject({ event: "stack-publication-incomplete",
        data: { publication: "gate-result", executionKey: keys.executionKey } });
      expect(() => journal.append("stack-intent", "T2", keys)).toThrow(/lost its journal binding/);
      journal.append("stack-job-complete", "T2", { ...job, outcome: "green", execution: { executionKey: keys.executionKey, invocationId: nonce } });
      if (event === "stack-publish") {
        journal.append("stack-intent", "T2", keys);
        git("update-ref", `refs/heads/${runId}`, S, E);
      }
      pause.publicationCut = { path, keep: (bytes) => cut === "empty" ? 0 : cut === "prefix" ? 32 : bytes.length - 1 };
      expect(() => journal.append(event, "T2", keys)).toThrow("publication cut");
      const bytes = readFileSync(path);
      if (event === "stack-intent" && cut === "json") {
        const foreign = join(repo, ".tickmarkr", "other-checkout");
        mkdirSync(join(foreign, ".tickmarkr", "runs", runId), { recursive: true });
        unlinkSync(checkoutAlias);
        symlinkSync(foreign, checkoutAlias, "dir");
        try {
          const refused = approveInCli(repo, runId);
          expect(refused.status).toBe(1);
          expect(refused.stderr).toContain("cannot revalidate the staged publication");
          const originalPath = join(repo, ".tickmarkr", "runs", runId, "journal.jsonl");
          expect(readFileSync(originalPath)).toEqual(bytes);
          expect(readJournalSnapshot(originalPath).events.some((row) => row.event === "task-approved")).toBe(false);
        } finally {
          unlinkSync(checkoutAlias);
          symlinkSync(repo, checkoutAlias, "dir");
        }
      }
      const observed = approveInCli(repo, runId);
      expect(observed.status, observed.stderr).toBe(0);
      expect(readFileSync(path).subarray(0, bytes.length)).toEqual(bytes);
      expect(journal.newestBinding("T1")).toEqual(park);
      expect(readJournalStrict(path)?.filter((row) => row.event === "stack-reservation")).toHaveLength(1);
      if (event === "stack-intent" && cut !== "json") {
        expect(journal.read().filter((row) => row.event === "stack-intent")).toEqual([]);
        expect(git("rev-parse", runId)).toBe(E);
        journal.append("stack-intent", "T2", keys);
      }
      if (event === "stack-intent") {
        git("update-ref", `refs/heads/${runId}`, S, E);
        journal.append("stack-publish", "T2", keys);
      }
      journal.append("merge", "T2", { ...keys, commit: S });
      expect(integrationAnchor(journal.read())).toEqual({ anchor: S });
      for (const name of ["stack-intent", "stack-publish", "merge"]) {
        expect(journal.read().filter((row) => row.event === name)).toHaveLength(1);
      }
    }
  }
}
