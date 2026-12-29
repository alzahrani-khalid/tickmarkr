import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { allAdapters, writeDoctor } from "../../src/adapters/registry.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { plan } from "../../src/cli/commands/plan.js";
import { report } from "../../src/cli/commands/report.js";
import { narrationSink, narrationLine as railLine, narrationRow as railRow, RAIL_ROWS, TTY_NOISE_EVENTS } from "../../src/cli/commands/run.js";
import { cellWidth } from "../../src/tui/cockpit/width.js";
import { loadGraph, saveGraph, setStatus, tickmarkrDir } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { HARVESTED_RESULT_SUMMARY } from "../../src/run/daemon.js";
import { formatJournalNarration, Journal, type JournalEvent } from "../../src/run/journal.js";
import { hostSlots } from "../../src/run/slots.js";
import { authedModels, makeRepo } from "../helpers/tmprepo.js";

// T4 (v1.50): plan, run narration, and report join the doctor/status visual system through the
// src/brand.ts helpers. Golden files in tests/fixtures/brand-surfaces/ were generated from the
// pre-change code — the non-TTY/markdown surfaces must stay byte-identical to them.

const ttyDesc = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const noColor0 = process.env.NO_COLOR;
const setTTY = (v: boolean) => Object.defineProperty(process.stdout, "isTTY", { value: v, configurable: true });
const onTTY = () => { setTTY(true); delete process.env.NO_COLOR; };

// v1.51 T4: goldens now carry the plan mode header — isolate XDG so an operator's global
// routing.mode declaration can never shift the pinned source layer ("default") at the gate.
let xdg0: string | undefined;
beforeEach(() => {
  xdg0 = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "tickmarkr-brand-xdg-"));
});

afterEach(() => {
  if (ttyDesc) Object.defineProperty(process.stdout, "isTTY", ttyDesc);
  else delete (process.stdout as { isTTY?: boolean }).isTTY;
  if (noColor0 === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = noColor0;
  if (xdg0 === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg0;
});

const golden = (name: string) => readFileSync(join(import.meta.dirname, "../fixtures/brand-surfaces", name), "utf8");

// v1.89 T4: plan names the harness that produced the table. An absolute path off THIS machine cannot enter
// a byte-pinned golden, so the goldens supply the resolver's location instead of letting it read the
// invoked entrypoint. The supplied path exists on no machine, so it resolves nowhere and the goldens pin
// the fail-closed rendering — the label a location with nothing to derive from earns. The provenance
// labels themselves are pinned against real trees in harness.test.ts; what these fix is the surface:
// where the line sits, what it is prefixed with, and that plan never invents a claim from raw text.
const PINNED_HARNESS = "/opt/tickmarkr/lib/node_modules/tickmarkr/dist/cli/index.js";
// These snapshots measure the fixed, old doctor observations below, not the operator's
// installed binaries or Codex listing. Keep all the production routing checks active.
const goldenPlan = async (repo: string, argv: string[] = []) => {
  const { PATH, CODEX_HOME } = process.env;
  const bin = mkdtempSync(join(tmpdir(), "tickmarkr-brand-inventory-"));
  symlinkSync(execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
  vi.stubEnv("CODEX_HOME", bin);
  vi.stubEnv("PATH", bin);
  try { return await plan(argv, repo, allAdapters(), PINNED_HARNESS, { host: hostSlots(12, {}) }); }
  finally { vi.stubEnv("PATH", PATH); vi.stubEnv("CODEX_HOME", CODEX_HOME); }
};

// The committed fixtures pin routing and layout. Check the appended permission diagnostics separately.
function expectPlanGolden(output: string, fixture: string, rows: number, notReady?: string): void {
  const [routing, rest] = output.split("\n\nseat permissions:\n");
  const [permissions, last] = rest.split("\n\n");
  expect(routing).toBe(fixture);
  expect(last).toBe(notReady);
  const permissionRows = permissions.split("\n");
  expect(permissionRows).toHaveLength(rows);
  expect(permissionRows).toContain("  claude-code worker headless permissions: confined");
  expect(permissionRows).toContain("  claude-code review headless permissions: unconfined (no probe for the streaming invocation)");
}

const LINT_REPO_NOT_READY = "not ready: 1 of 1 task cannot start (T1). The lines with !! say why.";

const verifiedDefaultModels = (id: string) => authedModels(Object.keys(DEFAULT_CONFIG.tiers[id]?.models ?? {}));

const DOCTOR5 = Object.fromEntries(
  ["claude-code", "codex", "cursor-agent", "opencode", "pi"].map((id) => [id, { installed: true, authed: true, models: [], modelAuth: verifiedDefaultModels(id) }]),
);

function mkBasicRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
  }));
  writeDoctor(repo, DOCTOR5);
  return repo;
}

// only claude-code installed, both frontier models unauthed, migration floor frontier ⇒ the plan
// output carries an unroutable `!!` row AND a `  ! T1: unroutable` routing lint (the golden pins both)
const DOCTOR_FABLE_UNAUTHED = {
  "claude-code": {
    installed: true, authed: true, models: ["fable", "opus", "sonnet", "haiku"],
    modelAuth: {
      fable: { authed: false, reason: "HTTP 403: forbidden", probedAt: "2026-07-13T09:12:00Z" },
      opus: { authed: false, reason: "insufficient credit", probedAt: "2026-07-13T09:12:00Z" },
      sonnet: { authed: true, probedAt: "2026-07-13T09:12:00Z" },
      haiku: { authed: true, probedAt: "2026-07-13T09:12:00Z" },
    },
  },
};

// OBS-1018: four leaves declared before a dependency-free root of a three-deep chain (R → A → B → C).
// The golden is authored by hand from the depth/wave definition; this file never regenerates it.
export function mkChainRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  const t = (id: string, deps: string[] = []) => ({ id, title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"], deps });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [t("L1"), t("L2"), t("L3"), t("L4"), t("R"), t("A", ["R"]), t("B", ["A"]), t("C", ["B"])],
  }));
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), "concurrency: 2\n");
  writeDoctor(repo, DOCTOR5);
  return repo;
}

function mkLintRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  saveGraph(repo, validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "migration", complexity: 2, acceptance: ["a"] }],
  }));
  writeDoctor(repo, DOCTOR_FABLE_UNAUTHED);
  return repo;
}

function mkReportRepo(): string {
  const repo = makeRepo({ "keep.txt": "x\n" });
  const j = Journal.create(repo, "run-brand-pin");
  writeFileSync(join(j.dir, "journal.jsonl"), [
    { ts: "2026-07-18T10:00:00.000Z", event: "run-start", data: { baseRef: "abc123def456" } },
    { ts: "2026-07-18T10:00:01.000Z", event: "task-dispatch", taskId: "T1", data: { assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "cheap" }, attempt: 0, workerDispatchOrdinal: 0, provenance: "floor cheap" } },
    { ts: "2026-07-18T10:00:02.000Z", event: "gate-result", taskId: "T1", data: { gate: "build", pass: true, details: "exit 0" } },
    { ts: "2026-07-18T10:00:03.000Z", event: "gate-result", taskId: "T1", data: { gate: "test", pass: false, details: "1 failed" } },
    { ts: "2026-07-18T10:00:04.000Z", event: "consult-verdict", taskId: "T1", data: { action: "retry", notes: "fix the test" } },
    { ts: "2026-07-18T10:00:05.000Z", event: "task-done", taskId: "T1", data: { attempts: 2 } },
    { ts: "2026-07-18T10:00:06.000Z", event: "merge", taskId: "T1", data: { branch: "tickmarkr/run-brand-pin--T1", commit: "deadbeef" } },
    { ts: "2026-07-18T10:01:20.000Z", event: "tip-verify-start", data: { tip: "deadbeef", gates: ["build", "test", "lint"], cached: false } },
    { ts: "2026-07-18T10:01:21.000Z", event: "tip-verify", data: { tip: "deadbeef", gate: "build", pass: true, cached: true } },
    { ts: "2026-07-18T10:01:22.000Z", event: "tip-verify", data: { tip: "deadbeef", gate: "test", pass: true } },
    { ts: "2026-07-18T10:01:23.000Z", event: "tip-verify", data: { tip: "deadbeef", gate: "lint", pass: true, cached: true } },
    { ts: "2026-07-18T10:01:30.000Z", event: "run-end", data: { runId: "run-brand-pin", branch: "tickmarkr/run-brand-pin", tipVerify: "passed", done: ["T1"], failed: [], human: [], blocked: [], pending: [] } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  return repo;
}

// a representative slice of the lifecycle stream — prefixed events and untouched bystanders
const NARRATION_EVENTS: JournalEvent[] = [
  { ts: "t", event: "run-start", data: { pid: 1, baseRef: "abc123def456" } },
  { ts: "t", event: "task-dispatch", taskId: "T1", data: { assignment: { adapter: "fake", model: "fake-1" }, attempt: 0 } },
  { ts: "t", event: "gate-result", taskId: "T1", data: { gate: "test", pass: false } },
  { ts: "t", event: "task-done", taskId: "T1", data: { summary: "ok" } },
  { ts: "t", event: "task-failed", taskId: "T2", data: { error: "boom" } },
  { ts: "t", event: "task-human", taskId: "T3", data: { reason: "quota exhausted on every eligible channel" } },
  { ts: "t", event: "run-end", data: { done: ["T1"], failed: ["T2"] } },
];

// ── v1.99 T2: the TTY event rail ───────────────────────────────────────────────────────────────
// The rail's two closed sets are SPECIFIED here — hand-written literals, never read off the shipped
// tables. Production is then COMPARED against this specification, so dropping an event from
// TTY_NOISE_EVENTS or RAIL_ROWS shrinks the behaviour without shrinking its oracle and the
// comparison fails. Every fixture carries the data the daemon really journals for that event (the
// `journal.append` sites in src/run/daemon.ts), so a detail the rail clips is a real detail.
//
// Membership is written down here for the same reason: an event belongs on the rail when it changes
// what the run will DO next or reports an OUTCOME of it — so the daemon's decisions (a recycled or
// banned channel, a reset session, a dispatch-mode fallback), its worker outcomes (a harvest, lost
// commits) and its lifecycle steps (a reclaimed lock, a restored resume, a moved tip) are all listed
// below whether or not production remembers them, while the mechanics and poll-time observations the
// daemon also journals stay on the pipe.

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

// The narration sink is BOUND TO A RUN (src/cli/commands/run.ts `narrationSink`): `run` mints this
// id and hands it to the daemon, `resume` carries the one the operator named. Every call below goes
// through that binding, so a run-scoped row's identity is a real run id and never a generic word.
const RUN_ID = "run-20260821-070000-0000000000001734";
const narrationLine = (event: JournalEvent) => railLine(event, RUN_ID);
const narrationRow = (event: JournalEvent, columns?: number) => railRow(event, RUN_ID, columns);

/** The repetitive polls a TTY must never show — the whole suppressed set, written out. */
const NOISE_SPEC = ["worker-contact", "worker-status"] as const;

/** The quiet hierarchy as the operator must SEE it: one glyph shape and one live-palette colour per
 *  tone, spelled out here rather than imported, so a swapped mapping in production is a diff here.
 *  fail and attention share amethyst deliberately — the SHAPE is what separates them. */
type ToneName = "pass" | "fail" | "attention" | "active" | "neutral";
const TONE_SIGNAL: Record<ToneName, { glyph: string; hex: string }> = {
  pass: { glyph: "✓", hex: "#90C4A4" },
  fail: { glyph: "✗", hex: "#B07BAC" },
  attention: { glyph: "!", hex: "#B07BAC" },
  active: { glyph: "❯", hex: "#5A76AE" },
  neutral: { glyph: "-", hex: "#D9D7DD" },
};
const paint = (hex: string, text: string) =>
  `\x1b[38;2;${hex.slice(1).match(/.{2}/gu)!.map((c) => Number.parseInt(c, 16)).join(";")}m${text}\x1b[0m`;

interface RailSpec {
  event: string;
  /** the short operator label RAIL_ROWS must declare for this event */
  label: string;
  /** the DEFAULT tone RAIL_ROWS must declare */
  tone: ToneName;
  /** the tone THIS fixture must actually render, when its own verdict datum overrides the default */
  renders?: ToneName;
  /** the salient datum the TTY projection must put on this row — the fact the event exists to report
   *  and the raw formatter's one-detail ladder cannot reach. Absent ⇒ this fixture carries none. */
  salient?: string;
  data: Record<string, unknown>;
  /** run-scoped events carry no taskId */
  run?: true;
}

/** The closed salient vocabulary — the fields the raw formatter's one-detail ladder cannot reach,
 *  written out here so a field quietly dropped from the shipped projection loses its fixture too. */
const SALIENT_KEYS = ["conflict", "gates", "channel", "pane", "status", "cause", "silentMs", "tokens", "lost", "transcript"] as const;

const RAIL_SPEC: RailSpec[] = [
  // run lifecycle
  { event: "run-start", label: "started", tone: "active", run: true, data: { pid: 4321, baseRef: "abc123def4567890" } },
  { event: "run-resume", label: "resumed", tone: "active", run: true, data: { pid: 4321, from: "run-rail" } },
  // the operator's audited `--graph-changed` release (src/run/daemon.ts): the resumed run appends it
  // through the SAME journal this sink narrates, so it reaches the rail like any other lifecycle row.
  { event: "graph-rehash", label: "graph rehashed", tone: "attention", salient: "to 5f5f5f5f5f5f", run: true, data: { from: "a1a1a1a1a1a1a1a1", to: "5f5f5f5f5f5f5f5f" } },
  // run --set: the daemon appends its answer to a person's request through the same journal
  { event: "concurrency-changed", label: "concurrency", tone: "attention", salient: "to 3", run: true, data: { from: 1, to: 3, request: 9, inflight: 1, decision: { chosen: 3 } } },
  { event: "concurrency-set-refused", label: "concurrency kept", tone: "attention", run: true, data: { request: 9, reason: "neither a positive integer nor auto" } },
  { event: "tier-escalated", label: "tier climbed", tone: "attention", data: { from: "fake:mid", to: "fake:frontier", cause: "gate-fingerprint-cap", gate: "test", fingerprint: "expected true", attempt: 2, poolBefore: ["fake:frontier"], costDelta: 0 } },
  { event: "restore-rerouted", label: "restore rerouted", tone: "attention", data: { from: "fake:mid", to: "fake:frontier", reason: "pin changed" } },
  { event: "resume-restore", label: "restored", tone: "neutral", data: { attempts: 2, tried: ["claude-code:sonnet"], assignment: { adapter: "codex", model: "gpt-5.6-sol" } } },
  { event: "lock-reclaimed", label: "lock reclaimed", tone: "neutral", run: true, data: { pid: 4321, mtimeMs: 1787294382459 } },
  // WB-1 (OBS-988): the daemon's own cockpit died (src/run/daemon.ts) and the reopen that followed
  { event: "watch-board-lost", label: "board lost", tone: "attention", salient: "pane wZ:p1EB", run: true, data: { pane: "wZ:p1EB", pid: 2428, beatAgeMs: 61000 } },
  { event: "watch-board-reopened", label: "board reopened", tone: "pass", salient: "pane wZ:p1F1", run: true, data: { pane: "wZ:p1F1", attempt: 1 } },
  // Leg-2 T7 M2: a reopen that failed is its own row — the loss above is journaled once, not once per poll
  { event: "watch-board-reopen-failed", label: "board reopen failed", tone: "fail", salient: "pane wZ:p1EB", run: true, data: { pane: "wZ:p1EB", attempt: 2, error: "no caller pane" } },
  { event: "run-end", label: "finished", tone: "neutral", renders: "pass", run: true, data: { runId: "run-rail", done: ["T1"], failed: [], human: [], blocked: [], pending: [], tipVerify: "passed", owedChecks: { known: true, debt: 0, outstanding: [], acceptedRisk: [], discharged: [], unknown: [] } } },
  { event: "tip-verify", label: "tip verify", tone: "pass", run: true, data: { gate: "test" } },
  { event: "tip-verify-failed", label: "tip verify", tone: "fail", run: true, data: { gate: "test", lastMergedTask: "T1" } },
  { event: "tip-verify-start", label: "tip verify", tone: "active", run: true, data: { tip: "deadbeefcafe", cmdHash: "c0ffee", gates: ["build", "test"], cached: false } },
  { event: "tip-verify-cached", label: "tip verify", tone: "pass", run: true, data: { tip: "deadbeefcafe", cmdHash: "c0ffee", gates: ["build", "test"] } },
  { event: "exit-cause", label: "exit cause", tone: "neutral", salient: "cause unclean", run: true, data: { cause: "unclean", priorPid: 4321, evidence: "reclaimed-lock-with-open-journal" } },
  // decisions — every routing decision the daemon takes on the operator's behalf
  { event: "task-dispatch", label: "dispatch", tone: "active", data: { assignment: { adapter: "claude-code", model: "sonnet" }, attempt: 1 } },
  { event: "dispatch-retry", label: "redispatch", tone: "attention", data: { wedgedPane: "w1:p7", reason: "the delivery read-back never landed" } },
  { event: "route-deviation", label: "reroute", tone: "attention", data: { reason: "preferred channel quota-banned this run" } },
  { event: "failover-deviation", label: "reroute", tone: "attention", salient: "to codex:gpt-5.6-sol over claude-code:sonnet", data: { site: "quota-failover", static: "claude-code:sonnet", chosen: "codex:gpt-5.6-sol" } },
  { event: "quota-failover", label: "failover", tone: "attention", data: { from: "claude-code:sonnet", to: "codex:gpt-5.6-sol" } },
  { event: "dead-channel-failover", label: "failover", tone: "attention", data: { reason: "channel produced no output twice", from: "claude-code:sonnet", to: "codex:gpt-5.6-sol" } },
  { event: "provider-death-requeue", label: "requeue", tone: "attention", data: { attempt: 2, requeue: 1, assignment: { adapter: "claude-code", model: "sonnet" } } },
  { event: "channel-demotion", label: "channel demoted", tone: "attention", salient: "channel claude-code:sonnet", data: { channel: "claude-code:sonnet", streak: 3 } },
  { event: "channel-exclusion", label: "channel excluded", tone: "attention", salient: "channel claude-code:sonnet", data: { channel: "claude-code:sonnet", reason: "no output twice", kind: "dead-channel" } },
  { event: "consult-verdict", label: "consult", tone: "attention", data: { action: "retry", notes: "the failing assertion is the fixture, not the code" } },
  // queue row 372 (D-2186): a graph-changed resume's OWN release of a park whose definition changed
  // (src/run/daemon.ts), and its kept-park answer where it may not release — both run-owned rows
  { event: "task-approved", label: "released", tone: "attention", salient: "released the park at journal line 1085 — the run had ended — re-gating its head 9f3c2a1b7d4e",
    data: { by: "resume --graph-changed", via: "resume", release: "recheck", park: { line: 1085, ts: "2026-11-06T09:12:44.120Z" },
      engagement: { cause: "graph-changed", rehash: { from: "f2909a1fa36e0edf", to: "dcf0bb60f626be53" }, from: { fingerprint: "a1a1a1a1a1a1a1a1", files: ["src/a.ts"] },
        to: { fingerprint: "b2b2b2b2b2b2b2b2", files: ["src/a.ts", "src/b.ts"] }, path: "the run had ended", head: "9f3c2a1b7d4e5f60718293a4b5c6d7e8f9012345" } } },
  { event: "graph-change-park-kept", label: "park kept", tone: "attention",
    data: { park: 1085, reason: "park at journal line 1085 kept — human-gate park — release with `tickmarkr approve run-rail T1`" } },
  // the daemon accepted a trust dialog FOR the operator (src/run/daemon.ts): a decision, automatic,
  // and the one an operator is least likely to expect — it names the adapter it answered for.
  { event: "trust-auto-answer", label: "trust accepted", tone: "attention", salient: "claude-code seed", data: { slot: "tickmarkr:worker:T1:0:run-rail", adapter: "claude-code", phase: "seed" } },
  // queue row 363 (D-2187 add.3): a consult reroute with no other eligible channel, journaled right before
  // the channel-recycle row that names the same channel (src/run/daemon.ts)
  { event: "reroute-unavailable", label: "reroute unavailable", tone: "attention", salient: "no other eligible channel in routing.map.implement.pool (ordered: claude-code:sonnet), channel claude-code:sonnet",
    data: { pool: "routing.map.implement.pool (ordered: claude-code:sonnet)", channel: "claude-code:sonnet", attempt: 2 } },
  { event: "channel-recycle", label: "channel recycled", tone: "attention", salient: "channel claude-code:sonnet", data: { site: "gate-fail", channel: "claude-code:sonnet" } },
  { event: "retry-same-banned", label: "retry banned", tone: "attention", data: { gate: "review", from: "claude-code:sonnet", to: "codex:gpt-5.6-sol" } },
  { event: "gate-fingerprint-cap", label: "repeat capped", tone: "attention", salient: "channel claude-code:sonnet", data: { gate: "test", occurrences: 2, fingerprint: "expected 7 to be 6", retrySameBanned: true, channel: "claude-code:sonnet", attempt: 3 } },
  { event: "scope-request", label: "scope requested", tone: "attention", data: { paths: ["src/run/daemon.ts"], chargeable: false } },
  { event: "worktree-litter-cleared", label: "litter cleared", tone: "attention", data: { paths: ["seat/note.txt"], preservedRef: "refs/tickmarkr/preserved/abc123", reason: "Cleared 1 untracked seat litter path, seat/note.txt, preserved at refs/tickmarkr/preserved/abc123." } },
  { event: "scope-authoring", label: "authoring defect", tone: "attention", salient: "channel claude-code:sonnet", data: { gate: "scope", predicted: ["src/run/daemon.ts"], repair: "declare src/run/daemon.ts in files[]", attempt: 1, chargeable: false, channel: "claude-code:sonnet" } },
  { event: "session-reset", label: "session reset", tone: "attention", salient: "tokens 174000", data: { tokens: 174000, threshold: 160000, attempt: 2 } },
  { event: "worker-mode-fallback", label: "dispatch mode", tone: "attention", data: { reason: "adapter" } },
  { event: "delivery-readiness-failed", label: "delivery failed", tone: "fail", salient: "the input box never took the dispatch", data: { attempt: 1, waitedMs: 120000, transcript: "the input box never took the dispatch" } },
  // worker results
  { event: "worker-result", label: "worker", tone: "active", renders: "pass", data: { ok: true, summary: "narration became a rail", finished: true } },
  // the producer's own record (src/run/daemon.ts): a harvest carries NO `ok` — the daemon synthesized
  // the result from committed work — so this row's glyph is its declared tone and nothing else.
  { event: "worker-result-harvested", label: "worker", tone: "attention", data: { attempt: 1, commits: ["c1", "c2"], summary: HARVESTED_RESULT_SUMMARY, source: "harvest" } },
  // the nudge DECISION and its three outcomes (src/run/daemon.ts): the daemon contacted a silent
  // worker and armed a grace deadline, and answered/failed/expired is what that contact bought.
  { event: "worker-nudge", label: "nudged", tone: "attention", salient: "attempt 2", data: { slot: "tickmarkr:worker:T1:0:run-rail", attempt: 2 } },
  { event: "worker-nudge-answered", label: "nudge answered", tone: "pass", salient: "attempt 2", data: { slot: "tickmarkr:worker:T1:0:run-rail", attempt: 2 } },
  { event: "worker-nudge-failed", label: "nudge undelivered", tone: "attention", salient: "attempt 2", data: { slot: "tickmarkr:worker:T1:0:run-rail", attempt: 2 } },
  { event: "worker-nudge-expired", label: "nudge expired", tone: "attention", salient: "attempt 2, grace 240s", data: { slot: "tickmarkr:worker:T1:0:run-rail", attempt: 2, graceMs: 240000 } },
  { event: "worker-dead", label: "worker dead", tone: "fail", salient: "silent 900s", data: { slot: "s", attempt: 1, silentMs: 900000, cpuMs: 12, cpuResolutionMs: 10 } },
  { event: "worker-harvest", label: "harvested", tone: "attention", salient: "silent 900s", data: { slot: "s", attempt: 1, commits: 3, silentMs: 900000, cpuMs: 12, cpuResolutionMs: 10 } },
  { event: "work-loss", label: "work lost", tone: "fail", salient: "lost 1", data: { site: "dispatch", base: "deadbeefcafe", attempted: ["c1", "c2"], carried: ["c1"], lost: ["c2"] } },
  { event: "task-done", label: "done", tone: "pass", data: { attempts: 2, summary: "green" } },
  { event: "task-failed", label: "failed", tone: "fail", data: { error: "gate battery red after three attempts" } },
  { event: "task-human", label: "parked", tone: "attention", data: { reason: "attempt cap reached" } },
  // gate starts and verdicts
  { event: "post-merge-failed", label: "after the merge", tone: "attention", data: { error: "Error: the app did not answer" } },
  { event: "phase-start", label: "gate start", tone: "active", data: { phase: "gate:test", gate: "test", index: 2, total: 7 } },
  { event: "gate-result", label: "gate", tone: "pass", renders: "fail", data: { gate: "test", pass: false, details: "1 failed" } },
  { event: "baseline-wait", label: "baseline wait", tone: "active", data: { baseRef: "abc123" } },
  { event: "outdated-packages", label: "packages", tone: "attention", run: true, salient: "kept 1.0.0 is installed, package-lock.json names 2.0.0; run npm install", data: { said: "kept 1.0.0 is installed, package-lock.json names 2.0.0", command: "npm install", name: "kept", installed: "1.0.0", named: "2.0.0" } },
  { event: "dependency-install", label: "packages", tone: "pass", salient: "pnpm install, 12s", data: { ok: true, stage: "gates", commands: ["pnpm install"], durationMs: 12_000, reused: false } },
  // SB-1 (v2.5.2): a verdict round released at the suite-wait ceiling beside a foreign suite ran
  // under the conservative budget — the row names the census and both caps.
  { event: "suite-wait", label: "suite wait", tone: "active", data: { count: 1 } },
  { event: "suite-wait-ceiling", label: "suite wait ceiling", tone: "attention", data: { count: 1, waitedMs: 600000 } },
  { event: "worker-reaped-before-harvest", label: "worker reaped", tone: "attention", data: { cause: "startup-failure", evidence: { matchedBytes: "model-not-found", offset: 7, row: "Error: model-not-found", rowNumber: 1 } } },
  { event: "suite-budget", label: "suite budget", tone: "attention", salient: "beside 1, cap 3 not 6", data: { count: 1, occupancyCap: 6, conservativeCap: 3 } },
  { event: "gate-replayed", label: "gate replayed", tone: "attention", renders: "fail", data: { gate: "test", attempt: 1, priorAttempt: 0, commit: "deadbeefcafe", pass: false, details: "assertion failed" } },
  { event: "gate-reused", label: "gate reused", tone: "neutral", data: { gate: "lint", commit: "deadbeefcafe" } },
  { event: "judge-retry", label: "judge retry", tone: "attention", data: { gate: "acceptance", flaked: "codex:gpt-5.6-sol", retried: "claude-code:opus" } },
  { event: "review-no-verdict", label: "review unavailable", tone: "attention", data: { reviewer: "codex:gpt-5.6-sol", cause: "silent" } },
  { event: "review-pool-demotion", label: "review seat demoted", tone: "attention", data: { reviewer: "codex:gpt-5.6-sol", cause: "silent", seatAuthoredBytes: 0 } },
  { event: "review-infra-retry", label: "review infra retry", tone: "attention", data: { reviewer: "claude-code:opus", cause: "silent" } },
  { event: "review-retry", label: "review retry", tone: "attention", data: { gate: "review", flaked: "codex:gpt-5.6-sol", retried: "claude-code:opus" } },
  // repairs and escalations
  { event: "repair-dispatch", label: "repair", tone: "attention", salient: "diff 4096B", data: { diffBytes: 4096, capped: false } },
  { event: "repair-attempt", label: "repair", tone: "attention", salient: "gates test, lint", data: { repair: 1, of: 2, gates: ["test", "lint"], commits: 3, findings: "expected 7 to be 6" } },
  { event: "repair-cancelled", label: "repair off", tone: "attention", salient: "lost 1", data: { reason: "carry incomplete", attempted: ["c1", "c2"], lost: ["c2"] } },
  { event: "repair-exhausted", label: "repair spent", tone: "fail", salient: "gates review", data: { repairs: 2, of: 2, gates: ["review"] } },
  { event: "escalation", label: "escalated", tone: "attention", data: { step: "retry", attempt: 2 } },
  { event: "operator-page", label: "page", tone: "attention", salient: "status blocked", data: { slot: "s", attempt: 2, status: "blocked" } },
  { event: "tip-moved", label: "tip moved", tone: "attention", salient: "gated deadbeefcafe, tip c0ffeebabe11", data: { gatedCommit: "deadbeefcafe", branchTip: "c0ffeebabe11" } },
  // merges
  { event: "merge", label: "integrated", tone: "pass", data: { branch: "tickmarkr/run-rail--T1", commit: "deadbeefcafe" } },
  // `{conflict}` is the whole payload the daemon writes, and the raw formatter's ladder reaches none
  // of it — the paths that collided are projected onto the row or the operator never sees them.
  { event: "merge-conflict", label: "conflict", tone: "fail", salient: "src/cli/commands/run.ts", data: { conflict: "CONFLICT (content): Merge conflict in src/cli/commands/run.ts" } },
];

/** The repetitive polls and the ungated phase counters: the whole of what a TTY must not show. */
const NOISE_EVENTS: JournalEvent[] = [
  ...NOISE_SPEC.map((event) => ({ ts: "t", event, taskId: "T1", data: { slot: "s", attempt: 0, evidence: "worktree" } })),
  { ts: "t", event: "phase-start", taskId: "T1", data: { phase: "worker", attempt: 0 } },
  { ts: "t", event: "phase-start", taskId: "T1", data: { phase: "gates" } },
  { ts: "t", event: "phase-start", taskId: "T1", data: { phase: "merge" } },
];

const specEvent = (spec: RailSpec): JournalEvent => ({
  ts: "t", event: spec.event, ...(spec.run ? {} : { taskId: "T1" }), data: spec.data,
});
// A task row is its task; a run row is the run the sink was bound to, unless the event names one
// itself. There is no generic identity here on purpose — the lifecycle events the daemon writes
// (`run-start`, `run-resume`, `lock-reclaimed`, every tip-verification row) carry no run id, and a
// constant standing in for one made every run's rail read identically.
const specIdentity = (spec: RailSpec) =>
  spec.run ? (typeof spec.data.runId === "string" ? spec.data.runId : RUN_ID) : "T1";
const RETAINED_EVENTS = RAIL_SPEC.map(specEvent);
// Keep the existing golden's event corpus stable. The new row is covered by the complete rail
// specification below and by the real journal event in gates/seat-litter.test.ts.
// Row 372's release and kept-park rows are likewise covered by the specification, not the golden bytes.
const GOLDEN_RETAINED_EVENTS = RETAINED_EVENTS.filter((event) => !["worktree-litter-cleared", "task-approved", "graph-change-park-kept", "concurrency-changed", "concurrency-set-refused", "post-merge-failed", "dependency-install", "outdated-packages"].includes(event.event));

/**
 * The ONE rejection oracle every rail row is judged by — the shipped rows and every control alike.
 * Names each way a row can betray the rail: the wrong semantic glyph or colour, a width that wraps,
 * the raw journal event name the rail exists to replace, a missing label or identity, a second line.
 */
const railViolations = (row: string, spec: RailSpec, columns: number): string[] => {
  const signal = TONE_SIGNAL[spec.renders ?? spec.tone];
  const plain = stripAnsi(row);
  const bad: string[] = [];
  if (!row.startsWith(`${paint(signal.hex, signal.glyph)} `)) bad.push("glyph"); // shape AND live colour
  if (cellWidth(row) > columns) bad.push("width");
  if (plain.includes(spec.event)) bad.push("raw-label");
  if (!plain.includes(spec.label)) bad.push("label");
  // A run id is long, so a narrow terminal clips it — but a CLIPPED identity is still a real one.
  // What the row may never do is substitute something that is not this run's id for it.
  const identity = specIdentity(spec);
  if (!plain.includes(identity) && !(plain.includes("…") && plain.includes(identity.slice(0, 12)))) bad.push("identity");
  if (row.includes("\n")) bad.push("multi-line");
  // every escape on a rail row must be the palette's own: what stripAnsi leaves is what a
  // terminal PRINTS, and a control byte in there is a row moving the cursor, erasing the board
  // above it or repainting the palette from inside itself while measuring as zero cells.
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(plain)) bad.push("control");
  return bad;
};

describe("T4 v1.50 brand pass — plan, run narration, report", () => {
  test("the seed-prefer lint emitted for a dead adapter states the absence of a DECLARED preference, asserted on the string the shipped lint path actually emits and on the regenerated brand-surface golden it feeds, so the corrected text is pinned by production output rather than by any search over source", async () => {
    setTTY(false);
    const expected = "routing seed names dead adapter 'cursor-agent' for shape 'implement' — no declared preference overrides it";
    const output = await goldenPlan(mkLintRepo());
    const fixture = golden("plan-lints.txt");

    expect(output).toContain(expected);
    expect(fixture).toContain(expected);
    expect(output).not.toContain("auto-prefer is routing around it");
    expect(fixture).not.toContain("auto-prefer is routing around it");
    expectPlanGolden(output, fixture, 4, LINT_REPO_NOT_READY);
  });

  test("plan non-tty output is byte-identical to the golden fixture (regenerated for the v1.51 T4 mode header + derivation lines)", async () => {
    setTTY(false);
    expectPlanGolden(await goldenPlan(mkBasicRepo()), golden("plan-basic.txt"), 16);
    expectPlanGolden(await goldenPlan(mkLintRepo()), golden("plan-lints.txt"), 4, LINT_REPO_NOT_READY);
    // Rows 362 and 367 R5 (D-2187): the goldens carry the seat pools block, and the routed author
    // claude-code:haiku shares the configured judge's vendor, so the run's judge is the independent pick.
    expect(golden("plan-basic.txt")).toContain("\nseat pools:\n  worker: claude-code:fable, ");
    expect(golden("plan-basic.txt")).toContain("\n  judge: claude-code:fable, codex:gpt-6-astra, ");
    expect(golden("plan-basic.txt")).toContain("\n    judge: codex:gpt-6-astra\n");
    expect(golden("plan-basic.txt")).not.toContain("\n    judge: claude-code:fable\n");
  });

  test("test: production plan rendering the chained fixture graph prints depth three counted by downstream edges and wave one for the chain root, wave one for the first declared leaf and later waves for the remaining leaves at concurrency two with depth zero on every leaf, its output equals the independently authored committed expected bytes under the brand-surfaces fixtures without the oracle regenerating them, and a graph with no chains prints depth zero on every row, so a plan whose depth or wave disagrees with readyTasks or an oracle that writes its own expected file fails", async () => {
    setTTY(false);
    const out = await goldenPlan(mkChainRepo());
    const chainOf = (id: string) => new RegExp(`^  ${id} .*\\n(?:    .*\\n)*?    chain: (.*)$`, "m").exec(out)?.[1];
    expect(chainOf("R")).toBe("depth 3 · wave 1 at concurrency 2");
    expect(chainOf("L1")).toBe("depth 0 · wave 1 at concurrency 2");
    expect(chainOf("L2")).toBe("depth 0 · wave 2 at concurrency 2");
    expect(chainOf("L3")).toBe("depth 0 · wave 3 at concurrency 2");
    expect(chainOf("L4")).toBe("depth 0 · wave 4 at concurrency 2");
    expect(chainOf("A")).toBe("depth 2 · wave 2 at concurrency 2");
    expect(chainOf("C")).toBe("depth 0 · wave 4 at concurrency 2");
    // the committed bytes are the oracle; this test only reads them
    const before = golden("plan-chain.txt");
    expectPlanGolden(out, before, 16);
    expect(golden("plan-chain.txt")).toBe(before);
    // no chains: every row is depth 0
    const flat = await goldenPlan(mkBasicRepo());
    expect(flat.match(/^    chain: depth (\d+)/gm)).toEqual(["    chain: depth 0"]);
    expectPlanGolden(flat, golden("plan-basic.txt"), 16);
  });

  test("plan renders the real status for wave-less tasks: a pending task behind a running dependency is blocked, not 'not pending' (OBS-1018 review)", async () => {
    setTTY(false);
    const repo = mkChainRepo();
    const g = loadGraph(repo);
    saveGraph(repo, setStatus(setStatus(g, "R", "running"), "L1", "done"));
    const out = await goldenPlan(repo);
    const chainOf = (id: string) => new RegExp(`^  ${id} .*\\n(?:    .*\\n)*?    chain: (.*)$`, "m").exec(out)?.[1];
    expect(chainOf("A")).toBe("depth 2 · no wave (pending; blocked by R:running)");
    expect(chainOf("B")).toBe("depth 1 · no wave (pending; blocked by A:pending)");
    expect(chainOf("R")).toBe("depth 3 · no wave (running)");
    expect(chainOf("L1")).toBe("depth 0 · no wave (done)");
    expect(chainOf("L2")).toBe("depth 0 · wave 1 at concurrency 2");
    expect(out).not.toContain("not pending");
  });

  test("a plan lint renders the attention glyph on a tty", async () => {
    onTTY();
    const out = await goldenPlan(mkLintRepo());
    expect(out.startsWith("\x1b[1mtickmarkr plan — dry run")).toBe(true); // title frame
    expect(out).toContain("\x1b[2m─"); // rule under the title
    expect(out).toContain("\x1b[33m!\x1b[0m T1: unroutable"); // attention glyph, amber, on the lint
    expect(out).toContain("\x1b[33m!!\x1b[0m "); // unroutable row marker shares the semantics
    expect(out).toContain("\x1b[2mrouting lints:\x1b[0m"); // section label is chrome
  });

  test("test: narration events written to a pipe remain byte-identical to the raw journal formatter while a styled or filtered pipe fails", () => {
    setTTY(false);
    // every event of BOTH sets, not a lifecycle sample: what the TTY rail suppresses is exactly what
    // a machine reading the pipe would silently lose if the filter reached this surface.
    for (const e of [...NARRATION_EVENTS, ...NOISE_EVENTS, ...RETAINED_EVENTS]) {
      expect(narrationLine(e), e.event).toBe(formatJournalNarration(e));
    }
    // literal pin — the exact pre-change bytes of a lifecycle line
    expect(narrationLine({ ts: "t", event: "task-failed", taskId: "T2", data: { error: "boom" } }))
      .toBe("task-failed — T2 — boom");

    // the two ways a pipe could stop being byte-identical, each a control this surface must fail:
    const contact = NOISE_EVENTS[0]!;
    const styledPipe = (e: JournalEvent) => `\x1b[31m✗\x1b[0m ${formatJournalNarration(e)}`;
    const filteredPipe = (e: JournalEvent) =>
      (NOISE_SPEC as readonly string[]).includes(e.event) ? null : formatJournalNarration(e);
    expect(styledPipe(contact)).not.toBe(formatJournalNarration(contact));
    expect(filteredPipe(contact)).not.toBe(formatJournalNarration(contact));
    expect(narrationLine(contact)).toBe(formatJournalNarration(contact)); // the shipped pipe is neither
  });

  test("test: every event in the closed TTY noise set produces no narration row while an unfiltered contact control produces one", () => {
    onTTY();
    // the shipped suppression list is COMPARED against the specification above, so an event dropped
    // from production cannot quietly drop out of this test's expectation with it.
    expect([...TTY_NOISE_EVENTS]).toEqual([...NOISE_SPEC]);
    for (const e of NOISE_EVENTS) {
      expect(narrationLine(e), `${e.event} ${String(e.data.phase ?? "")}`).toBeNull();
    }
    // the control: the SAME contact event through the unfiltered surface renders a row, so the
    // silence above is this rail's filter and not an event that happens to format to nothing.
    const contact = NOISE_EVENTS[0]!;
    expect(formatJournalNarration(contact)).toBe("worker-contact — T1");
    expect(formatJournalNarration(contact).length).toBeGreaterThan(0);
    expect(narrationLine(contact)).toBeNull();
  });

  test("test: every event in the closed retained set produces exactly one TTY narration row while an over-filtered gate verdict control produces none", () => {
    onTTY();
    // the shipped table is COMPARED against the hand-written specification — same events, same
    // labels, same default tones. Deleting a row from RAIL_ROWS (worker-status's sibling decisions,
    // a failover, a tip-verify step) now fails here instead of shrinking the oracle along with it.
    expect(RAIL_ROWS).toEqual(Object.fromEntries(RAIL_SPEC.map((r) => [r.event, { label: r.label, tone: r.tone }])));
    for (const spec of RAIL_SPEC) {
      const row = narrationLine(specEvent(spec));
      expect(row, spec.event).not.toBeNull();
      expect(row!.split("\n"), spec.event).toHaveLength(1); // one compact line per event, never a block
      expect(stripAnsi(row!), spec.event).toContain(spec.label);
      expect(stripAnsi(row!), spec.event).toContain(specIdentity(spec));
    }
    // the control: a filter that also swallowed gate verdicts would take the operator's most
    // consequential row with it — it produces none exactly where the shipped rail produces one.
    const verdict = specEvent(RAIL_SPEC.find((r) => r.event === "gate-result")!);
    const overFiltered = (e: JournalEvent) => (e.event === "gate-result" ? null : narrationLine(e));
    expect(overFiltered(verdict)).toBeNull();
    expect(narrationLine(verdict)).not.toBeNull();
  });

  // The retained set is only as real as its PRODUCERS. `task-approved` was once on this rail with no
  // run-owned producer: `tickmarkr approve` is a separate CLI process appending through its own
  // Journal (src/cli/commands/approve.ts) and the daemon reads that event back without re-appending
  // it. It is back because the daemon now appends it itself — a graph-changed resume's release of a
  // park whose definition changed (queue row 372, D-2186). Every row is written by the daemon itself
  // or by the driver whose journal `bindNarration` binds to this sink.
  test("test: the gate-replayed row renders one labelled narrator row with a non-empty label and the run narration golden regenerated for it is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    const replay = RAIL_SPEC.find((spec) => spec.event === "gate-replayed")!;
    const row = narrationLine(specEvent(replay))!;
    expect(RAIL_ROWS["gate-replayed"]!.label.trim()).not.toBe("");
    expect(row.split("\n")).toHaveLength(1);
    expect(stripAnsi(row)).toContain(RAIL_ROWS["gate-replayed"]!.label);
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    if (process.env.UPDATE_BRAND_GOLDEN === "1") {
      writeFileSync(join(import.meta.dirname, "../fixtures/brand-surfaces/run-narration.txt"), regenerated);
    }
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("test: the scope-request park and the approval-authored graph-rehash each render one labelled narrator row and the run narration golden regenerated for them is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    for (const event of ["scope-request", "graph-rehash"]) {
      const spec = RAIL_SPEC.find((s) => s.event === event)!;
      const row = narrationLine({ ...specEvent(spec), data: { ...spec.data, source: "approval", approval: "2026-09-14T00:00:00Z" } })!;
      expect(RAIL_ROWS[event]!.label.trim()).not.toBe("");
      expect(row.split("\n")).toHaveLength(1);
      expect(stripAnsi(row)).toContain(RAIL_ROWS[event]!.label);
    }
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("test: suite-wait, suite-wait-ceiling and worker-reaped-before-harvest each render one labelled narrator row with a non-empty label through the production narration sink and the run narration golden regenerated for them is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const event of ["suite-wait", "suite-wait-ceiling", "worker-reaped-before-harvest"]) {
      const spec = RAIL_SPEC.find((spec) => spec.event === event)!;
      narrationSink("run-brand-pin")(specEvent(spec));
      const row = String(output.mock.calls.at(-1)![0]);
      expect(RAIL_ROWS[event]!.label.trim()).not.toBe("");
      expect(row.split("\n")).toHaveLength(1);
      expect(stripAnsi(row)).toContain(RAIL_ROWS[event]!.label);
    }
    expect(output).toHaveBeenCalledTimes(3);
    output.mockRestore();
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("test: tier-escalated and restore-rerouted each render one labelled narrator row with a non-empty label and the run narration golden regenerated for them is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    for (const event of ["tier-escalated", "restore-rerouted"]) {
      const spec = RAIL_SPEC.find((spec) => spec.event === event)!;
      const row = narrationLine(specEvent(spec))!;
      expect(RAIL_ROWS[event]!.label.trim()).not.toBe("");
      expect(row.split("\n")).toHaveLength(1);
      expect(stripAnsi(row)).toContain(RAIL_ROWS[event]!.label);
    }
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("test: watch-board-lost and watch-board-reopened each render one labelled narrator row with a non-empty label and the run narration golden regenerated for them is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    for (const event of ["watch-board-lost", "watch-board-reopened"]) {
      const spec = RAIL_SPEC.find((spec) => spec.event === event)!;
      const row = narrationLine(specEvent(spec))!;
      expect(RAIL_ROWS[event]!.label.trim()).not.toBe("");
      expect(row.split("\n")).toHaveLength(1);
      expect(stripAnsi(row)).toContain(RAIL_ROWS[event]!.label);
      expect(stripAnsi(row)).toContain(spec.salient!);
    }
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("test: reroute-unavailable renders one labelled attention narrator row naming the pool and the channel and the run narration golden regenerated for it is byte-identical to the shipped fixture, so a journal row the narrator cannot label fails", () => {
    onTTY();
    const spec = RAIL_SPEC.find((s) => s.event === "reroute-unavailable")!;
    expect(RAIL_ROWS["reroute-unavailable"]).toEqual({ label: "reroute unavailable", tone: "attention" });
    const row = narrationRow(specEvent(spec), 200)!;
    expect(row.split("\n")).toHaveLength(1);
    expect(railViolations(row, spec, 200)).toEqual([]);
    expect(stripAnsi(row)).toBe(`${TONE_SIGNAL.attention.glyph} T1 reroute unavailable — ${spec.salient}`);
    const regenerated = GOLDEN_RETAINED_EVENTS.map((event) => stripAnsi(narrationRow(event, 120)!)).join("\n") + "\n";
    expect(regenerated).toBe(golden("run-narration.txt"));
  });

  test("every retained event has a producer that appends through the run's own journal, so a row nothing in this process can ever emit fails", () => {
    const RUN_OWNED = ["src/run/daemon.ts", "src/run/journal.ts", "src/drivers/herdr.ts"];
    const src = (path: string) => readFileSync(join(import.meta.dirname, "../..", path), "utf8");
    const appends = (files: string[], event: string) => files.some((f) => src(f).includes(`append("${event}"`));

    const splitPark = (event: string) => event === "graph-change-park-kept"
      && src("src/run/daemon.ts").includes('journal.appendSplitBookkeeping("graph-change-park-kept",')
      && src("src/run/journal.ts").includes("this.append(event, taskId, data, true)");
    for (const event of Object.keys(RAIL_ROWS)) {
      // Gate notes flow through the daemon's note callback into this same journal.
      const gateNote = ["review-no-verdict", "review-pool-demotion", "worktree-litter-cleared"].includes(event)
        && src("src/gates/run-gates.ts").includes(`name: "${event}"`)
        && src("src/run/daemon.ts").includes("journal.append(e.name, t.id, e.payload)");
      expect(appends(RUN_OWNED, event) || gateNote || splitPark(event), `${event} has no run-owned producer`).toBe(true);
    }
    // the recorded instance this guard exists for: `task-approved` was a real journal event whose ONLY
    // producer was a separate CLI command, and it stayed off the rail until a run-owned producer existed.
    // Queue row 372 (D-2186): the daemon's graph-changed release is that producer, so the row is retained.
    expect(src("src/cli/commands/approve.ts")).toContain("journal.appendApproval(");
    expect(src("src/run/journal.ts")).toContain('this.append("task-approved", taskId, data, true)');
    expect(appends(RUN_OWNED, "task-approved")).toBe(true);
    expect(splitPark("graph-change-park-kept")).toBe(true);
    expect(RAIL_ROWS["task-approved"]).toEqual({ label: "released", tone: "attention" });
  });

  test("test: every retained TTY narration row uses the quiet semantic glyph hierarchy and fits the current terminal width without wrapping; a raw event label or over-width worker summary fails", () => {
    onTTY();
    // every shipped row, judged by railViolations: the glyph its tone demands, painted the live
    // colour that tone demands, inside the terminal, carrying the rail's label and not the journal's.
    for (const columns of [48, 80, 200]) {
      for (const spec of RAIL_SPEC) {
        expect(railViolations(narrationRow(specEvent(spec), columns)!, spec, columns), `${spec.event} @${columns}`).toEqual([]);
      }
    }
    // the same verdict event both ways: a datum that flips the outcome flips the SHAPE, so a failed
    // gate can never wear the pass tickmark (and a passing one can never wear the cross).
    const gate = RAIL_SPEC.find((r) => r.event === "gate-result")!;
    const passing = { ...gate, renders: "pass" as const, data: { gate: "test", pass: true, details: "7 passed" } };
    expect(railViolations(narrationRow(specEvent(passing), 80)!, passing, 80)).toEqual([]);
    expect(stripAnsi(narrationRow(specEvent(gate), 80)!).slice(0, 1)).toBe(TONE_SIGNAL.fail.glyph);
    expect(stripAnsi(narrationRow(specEvent(passing), 80)!).slice(0, 1)).toBe(TONE_SIGNAL.pass.glyph);

    // control 1 — a SEMANTICALLY SWAPPED glyph: the failing gate row rebuilt with the pass signal in
    // front of it. Nothing else about the row changes, so the oracle's only complaint is the glyph —
    // which is exactly the substitution a membership-in-the-vocabulary check would wave through.
    const failing = narrationRow(specEvent(gate), 80)!;
    const swapped = paint(TONE_SIGNAL.pass.hex, TONE_SIGNAL.pass.glyph) + failing.slice(paint(TONE_SIGNAL.fail.hex, TONE_SIGNAL.fail.glyph).length);
    expect(railViolations(swapped, gate, 80)).toEqual(["glyph"]);
    // …and so is a right glyph in the wrong colour: the shape survives NO_COLOR, the colour carries
    // the same verdict, and the oracle rejects a row that keeps one and drops the other.
    const miscoloured = paint(TONE_SIGNAL.active.hex, TONE_SIGNAL.fail.glyph) + failing.slice(paint(TONE_SIGNAL.fail.hex, TONE_SIGNAL.fail.glyph).length);
    expect(railViolations(miscoloured, gate, 80)).toEqual(["glyph"]);

    // control 2 — a row that kept the RAW journal event label: what the rail replaced, judged by the
    // same oracle, rejected for the one thing that is wrong with it.
    const dispatch = RAIL_SPEC.find((r) => r.event === "task-dispatch")!;
    const rawLabelRow = `${paint(TONE_SIGNAL.active.hex, TONE_SIGNAL.active.glyph)} T1 ${dispatch.event} — claude-code:sonnet`;
    expect(railViolations(rawLabelRow, dispatch, 80)).toEqual(["raw-label"]);

    // control 3 — an over-width worker summary: 400 cells of it. The shipped row clips through the
    // width authority and is marked as cut; the unclipped journal line the rail replaced is rejected
    // for width by the same oracle at the same terminal.
    const worker = RAIL_SPEC.find((r) => r.event === "worker-result")!;
    const flood = { ...worker, data: { ok: true, summary: "x".repeat(400) } };
    const unclipped = `${paint(TONE_SIGNAL.pass.hex, TONE_SIGNAL.pass.glyph)} T1 worker — ${"x".repeat(400)}`;
    expect(railViolations(unclipped, flood, 48)).toContain("width");
    const clipped = narrationRow(specEvent(flood), 48)!;
    expect(railViolations(clipped, flood, 48)).toEqual([]);
    expect(stripAnsi(clipped)).toContain("…"); // clipped, and the operator can see it was

    // control 4 - a LEGAL LONG TASK ID at the narrowest terminal. The rail's contract is identity
    // AND a short label, so clipping the two as ONE head is the defect: the id runs off the end of
    // the budget and takes the row's whole meaning with it. Here the label survives intact and the
    // identity is what gets cut.
    const longId = `T${"9".repeat(62)}`; // 64 chars: a legal id, and wider than a 48-column rail
    const longRow = narrationRow({ ts: "t", event: "task-dispatch", taskId: longId, data: dispatch.data }, 48)!;
    expect(cellWidth(longRow)).toBeLessThanOrEqual(48);
    expect(stripAnsi(longRow)).toContain(dispatch.label); // the label is NOT what a long id eats
    expect(stripAnsi(longRow)).toContain(longId.slice(0, 24)); // and the identity is still readable
    // the control: clipping identity and label together drops the label off the end of the budget.
    expect(`${longId} ${dispatch.label}`.slice(0, 46)).not.toContain(dispatch.label);

    // control 5 - a worker summary carrying TERMINAL CONTROLS rather than printable flood: cursor
    // forward, erase screen, an OSC title string and a raw SGR. cellWidth charges every one of them
    // zero cells, so the unsanitized row MEASURES AS FITTING while it walks the cursor across the
    // board the rail sits under and repaints the quiet palette from inside the line.
    const hostile = { ...worker, data: { ok: true, summary: "\u001b[100Cwedge\u001b[2J\u001b]0;pwn\u0007\u001b[31mred" } };
    const injected = `${paint(TONE_SIGNAL.pass.hex, TONE_SIGNAL.pass.glyph)} T1 worker \u2014 ${String(hostile.data.summary)}`;
    expect(cellWidth(injected)).toBeLessThanOrEqual(48); // it measures as fitting...
    expect(railViolations(injected, hostile, 48)).toEqual(["control"]); // ...and is rejected anyway
    const sanitized = narrationRow(specEvent(hostile), 48)!;
    expect(railViolations(sanitized, hostile, 48)).toEqual([]);
    expect(stripAnsi(sanitized)).toContain("wedge"); // the operator still reads the worker's words

    // control 6 - a UNICODE boundary at a WIDE terminal, where the rail clips nothing at all. The
    // raw formatter ends its line with a UTF-16 `.slice(0, 120)`, so a summary of 119 ASCII
    // characters followed by an emoji comes back cut BETWEEN THE SURROGATES - and a rail that read
    // its detail off that line painted the unpaired half at a terminal with 80 free cells to spare.
    // The row's only cut must come from the width authority, which cuts whole grapheme clusters.
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
    const emojiTail = { ...worker, data: { ok: true, summary: `${"x".repeat(119)}\u{1F680}` } };
    expect(formatJournalNarration(specEvent(emojiTail))).toMatch(loneSurrogate); // the pipe's legacy cut
    const wide = narrationRow(specEvent(emojiTail), 200)!;
    expect(wide).not.toMatch(loneSurrogate);
    expect(stripAnsi(wide)).toContain("\u{1F680}"); // whole cluster, not half of one
    expect(railViolations(wide, emojiTail, 200)).toEqual([]);
    // …and where the terminal DOES force a cut, it lands on a cluster boundary: a run of ZWJ family
    // emoji clipped at 48 columns never ends mid-sequence on a joiner or a half pair.
    const zwj = { ...worker, data: { ok: true, summary: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}".repeat(20) } };
    const clippedZwj = stripAnsi(narrationRow(specEvent(zwj), 48)!);
    expect(clippedZwj).not.toMatch(loneSurrogate);
    expect(clippedZwj.replace(/…$/u, "")).not.toMatch(/\u200D$/u);
    expect(railViolations(narrationRow(specEvent(zwj), 48)!, zwj, 48)).toEqual([]);
  });

  test("the rail's TTY detail carries the raw formatter's own selected datum WHOLE, past the 120-code-unit slice the pipe still applies, so a ladder that drifts or a projection cut by code units fails", () => {
    onTTY();
    // The TTY projection cannot re-read the formatter's line — that line is already cut by UTF-16
    // code units — so the ladder is stated twice (src/cli/commands/run.ts `formatterDetail`). It is
    // pinned against the shipped formatter over the WHOLE corpus here: for every fixture the rail's
    // detail must BEGIN with the exact datum the formatter selected, so a field reordered, dropped or
    // differently rendered on either side fails on some fixture rather than in an operator's tab.
    const pipeDetail = (e: JournalEvent) => {
      const line = formatJournalNarration(e);
      return line.split(" — ").slice(e.taskId ? 2 : 1).join(" — ");
    };
    const ttyDetail = (e: JournalEvent) => {
      const row = stripAnsi(narrationRow(e, 4000) ?? "");
      return row.includes(" — ") ? row.slice(row.indexOf(" — ") + 3) : "";
    };
    for (const spec of RAIL_SPEC) {
      const e = specEvent(spec);
      expect(pipeDetail(e).length, spec.event).toBeLessThan(120); // no fixture is truncated…
      expect(ttyDetail(e), spec.event).toContain(pipeDetail(e)); // …so the two ladders agree exactly
      // …and `toContain("")` cannot fail, so the rows the formatter's ladder reaches NONE of —
      // a reroute, a repair dispatch, a moved tip, an auto-answered trust dialog —
      // are pinned by their own assertion: every fixture carries a meaningful payload and every
      // one of them must put SOMETHING on the row past its identity and label.
      expect(ttyDetail(e), `${spec.event} renders no detail at unlimited width`).not.toBe("");
    }
    // …and the control the corpus cannot supply: a datum LONGER than the legacy slice. The pipe
    // still cuts it at 120 code units (that surface is byte-frozen); the rail must not inherit that
    // cut — its only cut comes from the width authority, and at 4000 columns there is none.
    const long = { ts: "t", event: "task-done", taskId: "T1", data: { summary: "y".repeat(400) } } as JournalEvent;
    expect(pipeDetail(long)).toHaveLength(120);
    expect(ttyDetail(long)).toBe("y".repeat(400));

    // …and the PRECEDENCE control the corpus also cannot supply: no journaled event carries two
    // ladder fields at once, so a reordered ladder would agree with the pipe on every fixture above.
    // Walk the ladder down, dropping its winner each time — at every step the rail must name exactly
    // what the formatter named, which is what a swapped pair fails.
    const LADDER = ["summary", "reason", "error", "step", "action", "lint", "branch", "from"];
    for (const [i, field] of LADDER.entries()) {
      const data = Object.fromEntries(LADDER.slice(i).map((key) => [key, `${key}-datum`]));
      const e = { ts: "t", event: "task-done", taskId: "T1", data } as JournalEvent;
      expect(pipeDetail(e), field).toBe(`${field}-datum`);
      expect(ttyDetail(e), field).toBe(`${field}-datum`);
    }
  });

  test("test: a gate result carrying a selected-test list renders narration detail naming a screen rather than the word passed", () => {
    onTTY();
    const row = stripAnsi(narrationRow({
      ts: "t",
      event: "gate-result",
      taskId: "T1",
      data: {
        gate: "test",
        pass: true,
        selectedTests: ["tests/cli/brand-surfaces.test.ts"],
        details: "1 passed",
      },
    }, 160)!);

    expect(row).toContain("test selected-test screen");
    expect(row).not.toContain("test passed");
    expect(row).not.toMatch(/\bpassed\b/u);
  });

  test("test: a full-suite pass still renders passed, so the two greens stop sharing one string", () => {
    onTTY();
    const row = stripAnsi(narrationRow({
      ts: "t",
      event: "gate-result",
      taskId: "T1",
      data: {
        gate: "test",
        pass: true,
        selectedTests: ["tests/cli/brand-surfaces.test.ts"],
        fullSuite: true,
        details: "full suite passed",
      },
    }, 160)!);

    expect(row).toContain("test passed");
    expect(row).not.toContain("selected-test screen");
  });

  test("run-scoped rows name the run the sink is bound to, so two runs' lifecycle rails are distinguishable and a generic identity fails", () => {
    onTTY();
    // The daemon hands `narrate` one event and nothing else, and NONE of the run-scoped lifecycle
    // events carries a run id of its own — so the identity can only come from the binding. A
    // constant standing in for it renders every run's rail identically, which is the defect here.
    const OTHER = "run-20260821-090000-0000000000001735";
    const lifecycle = RAIL_SPEC.filter((spec) => spec.run && typeof spec.data.runId !== "string");
    expect(lifecycle.map((s0) => s0.event)).toContain("run-start"); // run-start, run-resume, lock, tip…
    expect(lifecycle.map((s0) => s0.event)).toContain("run-resume");
    expect(lifecycle.map((s0) => s0.event)).toContain("lock-reclaimed");
    expect(lifecycle.some((s0) => s0.event.startsWith("tip-verify"))).toBe(true);
    for (const spec of lifecycle) {
      const mine = stripAnsi(railRow(specEvent(spec), RUN_ID, 200)!);
      const theirs = stripAnsi(railRow(specEvent(spec), OTHER, 200)!);
      expect(mine, spec.event).toContain(RUN_ID);
      expect(theirs, spec.event).toContain(OTHER);
      expect(mine, spec.event).not.toBe(theirs); // the control: a constant identity makes these equal
    }
    // an event that DOES name its run keeps naming it — the binding is the fallback, not an override.
    const ended = RAIL_SPEC.find((s0) => s0.event === "run-end")!;
    expect(stripAnsi(railRow(specEvent(ended), OTHER, 200)!)).toContain(String(ended.data.runId));
  });

  test("the run-end row's tone comes from the terminal record — fatal, a failed task and a red tip are failures and an incomplete run is attention — not from the pass/ok datum it never carries", () => {
    onTTY();
    // run-end states its outcome in buckets, `fatal` and `tipVerify`; it states neither `pass` nor
    // `ok`, so the generic verdict read finds NOTHING and the last row of every run — the one the
    // operator acts on — rendered the same neutral dash over a green, a crash and a park alike.
    const glyphOf = (data: Record<string, unknown>) =>
      stripAnsi(narrationRow({ ts: "t", event: "run-end", data: { runId: "run-rail", ...data } }, 120)!).slice(0, 1);
    const known = { known: true, debt: 0, outstanding: [], acceptedRisk: [], discharged: [], unknown: [] };
    const clean = { done: ["T1"], failed: [], human: [], blocked: [], pending: [], tipVerify: "passed", owedChecks: known };
    expect(glyphOf(clean)).toBe(TONE_SIGNAL.pass.glyph);
    // CG2: execution green is not green while the record's own fold owes a check or is unknown —
    // and a legacy record carrying no fold at all is unknown debt, never zero.
    const owed = { taskId: "T1", gate: "review" };
    const rowOf = (data: Record<string, unknown>) =>
      stripAnsi(narrationRow({ ts: "t", event: "run-end", data: { runId: "run-rail", ...data } }, 120)!);
    expect(rowOf(clean)).toContain("outstanding 0");
    for (const [label, data] of [
      ["one owed check", { ...clean, owedChecks: { ...known, debt: 1, outstanding: [owed], acceptedRisk: [owed] } }],
      ["unknown fold", { ...clean, owedChecks: { ...known, known: false, debt: "unknown", unknown: [{ reason: "legacy waiver without an owed-check obligation" }] } }],
      ["legacy record", { ...clean, owedChecks: undefined }],
    ] as const) {
      expect(glyphOf(data), label).toBe(TONE_SIGNAL.attention.glyph);
    }
    expect(rowOf({ ...clean, owedChecks: { ...known, debt: 1, outstanding: [owed] } })).toContain("outstanding 1");
    expect(rowOf({ ...clean, owedChecks: undefined })).toContain("outstanding unknown");

    // control 1 — a FAILED task, everything else identical to the green above.
    expect(glyphOf({ ...clean, done: [], failed: ["T1"] })).toBe(TONE_SIGNAL.fail.glyph);
    // control 2 — a FATAL crash: the record recordFatalRunEnd writes (src/run/daemon.ts) has every
    // bucket empty, so buckets alone read it as clean; `fatal` is the only thing that says otherwise.
    const fatal = { done: [], failed: [], human: [], blocked: [], pending: [], phase: "setup", fatal: true, error: "boom" };
    expect(glyphOf(fatal)).toBe(TONE_SIGNAL.fail.glyph);
    expect(fatal.failed).toHaveLength(0); // the control's premise: no bucket carries this failure
    // a red integration tip is a failure too — it is why the run exits 2 with every bucket clean.
    expect(glyphOf({ ...clean, tipVerify: "failed", lastMergedTask: "T1" })).toBe(TONE_SIGNAL.fail.glyph);
    // incomplete is not failed: parked, blocked and still-pending work want attention, not a cross.
    for (const bucket of ["human", "blocked", "pending"]) {
      expect(glyphOf({ ...clean, [bucket]: ["T2"] }), bucket).toBe(TONE_SIGNAL.attention.glyph);
    }
  });

  test("every retained event's salient datum reaches the TTY row at a permitting width, and none of it reaches the pipe", () => {
    onTTY();
    const projected = RAIL_SPEC.filter((s) => s.salient !== undefined);
    // the whole closed vocabulary is exercised, by fixtures carrying the data the daemon really
    // journals — a field dropped from the shipped projection has no fixture left to hide behind.
    for (const key of SALIENT_KEYS) {
      expect(projected.some((s) => Object.prototype.hasOwnProperty.call(s.data, key)), key).toBe(true);
    }
    for (const spec of projected) {
      expect(stripAnsi(narrationRow(specEvent(spec), 200)!), spec.event).toContain(spec.salient!);
    }
    // the control that makes the projection load-bearing: the raw formatter picks ONE detail off a
    // fixed ladder and reaches NONE of these fields — which is why the row needed projecting at all.
    expect(projected.filter((s) => !formatJournalNarration(specEvent(s)).includes(s.salient!)).map((s) => s.event))
      .toEqual(projected.map((s) => s.event));
    // and the projection is TTY-only: the pipe stays the raw formatter's bytes, salient fields and all.
    setTTY(false);
    for (const spec of projected) {
      expect(narrationLine(specEvent(spec)), spec.event).toBe(formatJournalNarration(specEvent(spec)));
    }
  });

  // CG1 regenerated the golden: it now leads with finished/time/needs-you and labels telemetry engagement-local.
  test("report markdown output is byte-identical to before this change", async () => {
    setTTY(false);
    expect(await report(["run-brand-pin", "--md"], mkReportRepo())).toBe(golden("report-md.md"));
    onTTY(); // --md is a document surface — byte-identical even on a tty
    expect(await report(["run-brand-pin", "--md"], mkReportRepo())).toBe(golden("report-md.md"));
  });

  test("report tty text summary gains the title frame without altering message content", async () => {
    const repo = mkReportRepo();
    setTTY(false);
    const plain = await report(["run-brand-pin"], repo);
    onTTY();
    const tty = await report(["run-brand-pin"], repo);
    // CG1: three unstyled lead lines, then the title frame on the engagement title line.
    expect(tty.split("\n").slice(0, 3)).toEqual(plain.split("\n").slice(0, 3));
    expect(tty.split("\n").slice(3).join("\n").startsWith("\x1b[1mtickmarkr engagement — run-brand-pin\x1b[0m\n\x1b[2m─")).toBe(true);
    expect(tty.replace(/\x1b\[[0-9;]*m/g, "").split("\n").filter((l) => !/^─+$/.test(l)).join("\n")).toBe(plain);
  });
});

// Launch confinement is opt-in (activeSeatConfinement, queue row SEAT-PROFILES-ACTIVATE); this file exercises confined launches.
beforeEach(() => { vi.stubEnv("TICKMARKR_SEAT_CONFINEMENT", "all"); });
afterEach(() => { vi.unstubAllEnvs(); });
