import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { channelKey, MODEL_ID_RE, type Assignment } from "../adapters/types.js";
import { ModelPricingSchema, SubPricingSchema } from "../config/config.js";
import { graphDefinitionHash, taskContentDigest } from "../graph/graph.js";
import { EFFORTS, GATE_NAMES, TIERS, type Task } from "../graph/schema.js";
import { estimateCosts } from "../report/cost.js";
import { modelProvider } from "../route/preference.js";
import type { JournalEvent, TelemetryRow } from "../run/journal.js";
import { normalizeGateOutcome } from "../run/outcome.js";
import { GateEvidenceReceiptSchema } from "../run/protocol.js";
import type { History } from "./outcomes-store.js";

const assignment = z.object({
  adapter: z.string().max(64).regex(/^[a-z0-9-]+$/), model: z.string().max(200).regex(MODEL_ID_RE),
  channel: z.enum(["sub", "api"]), tier: z.enum(TIERS), effort: z.enum(EFFORTS).optional(),
}).strict();
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const oid = (v: unknown): v is string => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const name = (v: unknown): v is string => typeof v === "string" && /^[\w.-]{1,128}$/.test(v);
const ms = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const only = <T>(items: T[]) => items.length === 1 ? items[0] : undefined;
const one = (rows: JournalEvent[], event: string) => only(rows.filter(r => r.event === event));
const empty = (list: unknown) => Array.isArray(list) && list.length === 0;
const toolGates = ["build", "lint", "test"];

// Scope equality, not a prefix or a glob intersection. Don't leak filenames to
// Fleet output. A synthetic sample task with no paths has no local evidence.
export function family(task: Task) {
  if (!task.files.length || task.files.some(p => !/^[\w.@(-]/.test(p) || /[\\\x00-\x1f]/.test(p)
    || p.split("/").some(part => !part || part === "." || part === ".."))) return;
  return {
    shape: task.shape, difficulty: task.complexity >= 8 ? "8-10" : task.complexity >= 4 ? "4-7" : "1-3",
    scope: createHash("sha256").update(JSON.stringify([...new Set(task.files)].sort())).digest("hex"),
  };
}

export function workerKey(seat: Assignment & { vendor: string }) {
  return { adapter: seat.adapter, vendor: seat.vendor, model: seat.model, channel: seat.channel, effort: seat.effort, tier: seat.tier };
}

// Use the recorded operator rate for that engagement. No loading current
// overlays, mixing channels or treating a subscription counterfactual as spend.
function cost(t: TelemetryRow, config: Record<string, unknown>): [number, number] | undefined {
  const table = record(config.cost);
  if (t.channel === "api") {
    const price = ModelPricingSchema.safeParse(record(table.models)[t.model]);
    if (!price.success || !t.tokens || t.meteredAttempts !== 1 || t.tokens.cacheWrite || t.tokens.reasoning
      || (t.tokens.cacheRead && price.data.cacheReadPerMtok === undefined)) return;
    const usd = estimateCosts([t], { models: { [t.model]: price.data } })[0].apiUsd;
    if (ms(usd)) return [usd, usd];
  } else {
    const plan = SubPricingSchema.safeParse(record(table.subs)[t.adapter]);
    if (!plan.success) return;
    const range = estimateCosts([t], { subs: { [t.adapter]: plan.data } })[0].amortizedUsd;
    if (range?.every(ms)) return range;
  }
}

export interface Observation {
  run: string; at: number; proofs: string[]; family: NonNullable<ReturnType<typeof family>>;
  worker: ReturnType<typeof workerKey>; passed: boolean; usd?: [number, number];
  reviewer: { reviewer: string; provider: string; vendor: string; channel: string }; reviewMs: number;
}

// Test execution, not a selected screen, listing, waiver, or a green reused
// from another subject. The primary receipt is also repeated in the array.
function invocation(data: JournalEvent["data"], run: string, task: string, head: string) {
  const parsed = GateEvidenceReceiptSchema.safeParse(data.evidenceReceipt);
  if (!parsed.success) return;
  const r = parsed.data, s = r.subject, end = r.termination;
  if (data.evidenceReceipts !== undefined && !isDeepStrictEqual(data.evidenceReceipts, [data.evidenceReceipt])) return;
  if (s.runId !== run || s.taskId !== task || s.attempt !== 0 || s.subjectCommit !== head || s.gate !== data.gate
    || r.nonce !== data.nonce || r.invocationId.endsWith("-listing") || r.availability !== "available"
    || r.stdout.availability !== "available" || r.stderr.availability !== "available"
    || end.kind !== "exit" || end.timedOut !== false || end.signal !== null || end.exitCode !== (data.pass ? 0 : 1)) return;
  return r.invocationId;
}

function measured(d: JournalEvent["data"], subject: string): boolean {
  return d.attempt === 0 && d.commit === subject && ms(d.durationMs) && typeof d.pass === "boolean"
    && normalizeGateOutcome(d).kind === (d.pass ? "passed" : "failed")
    && (d.judgeIndependent === undefined || d.judgeIndependent === true) && d.classification !== "infra"
    && (d.pass === false || d.disposition === undefined)
    && !["skipped", "infra", "infraStructured", "waived", "forgiven", "recoveryBlocked", "partial", "reused", "replayMeasurement", "unseated", "unparseable", "noVerdict",
      "noEligibleReviewer", "testOwed", "dirtyWorktree", "notReusable", "runnerInfraRerun", "hostStarvedRerun"].some(k => d[k] !== undefined && d[k] !== false)
    && !["gateOwed", "replayedFromAttempt", "cause", "testProof", "selectedTests", "verdict", "interruptions", "sourceHead",
      "outcome", "executionKey", "waiver", "interruptedReason", "jobKey", "originAttempt", "reviewVerdictLine"].some(k => k in d)
    && (d.forgivenFingerprints === undefined || empty(d.forgivenFingerprints));
}

function billing(config: Record<string, unknown>, adapter: string, model: string) {
  const tier = record(record(config.tiers)[adapter]);
  const override = record(record(tier.modelOverrides)[model]);
  return { vendor: override.vendor ?? tier.vendor, channel: override.channel ?? tier.channel };
}

function reviewSeat(d: JournalEvent["data"], worker: Assignment, author: string,
  roles: Record<string, unknown>, config: Record<string, unknown>) {
  const reviewer = d.reviewer, vendor = d.vendor, provider = d.provider;
  if (typeof reviewer !== "string" || !name(vendor) || !name(provider) || !Array.isArray(roles.review) || !roles.review.includes(reviewer)) return;
  const i = reviewer.indexOf(":"), model = reviewer.slice(i + 1);
  if (i < 1 || !/^[a-z0-9-]{1,64}$/.test(reviewer.slice(0, i)) || model.length > 200 || !MODEL_ID_RE.test(model)
    || model === worker.model || modelProvider(model, vendor) !== provider) return;
  if (author === vendor || modelProvider(worker.model, author) === provider) return;
  const path = billing(config, reviewer.slice(0, i), model);
  if (path.vendor !== vendor || (path.channel !== "api" && path.channel !== "sub")) return;
  return { reviewer, provider, vendor, channel: path.channel };
}

// A test regression is evidence AGAINST this first delivery only. Don't
// transfer a later seat's repair, failure, metering or publication to it.
function observe(task: Task, rows: JournalEvent[], t: TelemetryRow | undefined, id: string,
  start: JournalEvent, end: JournalEvent): Observation | string {
  const group = family(task);
  if (!group) return "unscoped";
  if (!t || t.attempts !== 1 || t.quotaFailover || t.overrun || t.consults !== 0 || !ms(t.durationMs)
    || t.shape !== task.shape || t.retryMode !== "fresh" || t.signalQuality === 0
    || t.signalBasis === "vacuous" || t.signalBasis === "skipped") return "ambiguousTelemetry";
  const dispatch = one(rows, "task-dispatch"), launch = one(rows, "worker-launch"), result = one(rows, "worker-result");
  if (!dispatch || !launch || !result || rows.indexOf(dispatch) >= rows.indexOf(launch) || rows.indexOf(launch) >= rows.indexOf(result)
    || [dispatch, launch, result].some(r => r.data.attempt !== 0 || r.data.workerDispatchOrdinal !== 0)
    || launch.data.assignment !== undefined || launch.data.model !== undefined || launch.data.adapter !== undefined
    || result.data.finished !== true || result.data.cause !== undefined || !oid(dispatch.data.base)) return "unprovenLaunch";
  const parsed = assignment.safeParse(dispatch.data.assignment), roles = record(start.data.channelsByRole);
  if (!parsed.success || parsed.data.adapter !== t.adapter || parsed.data.model !== t.model || parsed.data.channel !== t.channel
    || !Array.isArray(roles.worker) || !roles.worker.includes(channelKey(parsed.data))) return "identityMismatch";
  const worker = parsed.data, config = record(record(start.data.effectivePolicy).config);
  const { vendor, channel } = billing(config, worker.adapter, worker.model);
  if (!name(vendor) || channel !== worker.channel) return "unboundBillingPath";
  const gates = rows.filter(r => r.event === "gate-result");
  const byName = new Map(gates.map(r => [r.data.gate, r.data]));
  if (gates.length !== GATE_NAMES.length || !GATE_NAMES.every(g => task.gates.includes(g) && byName.has(g))
    || rows.indexOf(gates[0]) <= rows.indexOf(result) || gates.at(-1)?.data.gate !== "test"
    || rows.some(r => ["review-no-verdict", "gate-replayed", "gate-reused", "gate-reused-verdict", "task-failed", "worktree-recreation"].includes(r.event))) return "incompleteBattery";
  const test = byName.get("test")!, head = test.subjectHead, subject = test.commit;
  if (!oid(subject) || !oid(head) || !oid(test.tree) || head === dispatch.data.base || test.testExecution !== "executed"
    || (test.fullSuite !== undefined && test.fullSuite !== true)
    || (test.selectionDecision !== undefined && record(test.selectionDecision).scope !== "full")
    || gates.some(({ data }) => !measured(data, subject) || (data.gate !== "test" && data.pass !== true)
      || (data.verificationTree !== undefined && data.verificationTree !== test.tree))
    || !/^all [1-9]\d* changed files in scope$/.test(String(byName.get("scope")!.details))
    || !["acceptance", "review"].every(g => {
      const d = byName.get(g)!;
      return d.subjectHead === head && d.subjectBase === dispatch.data.base && d.tree === test.tree && oid(d.semanticInputs);
    })) return "unverifiedGates";
  const invocations = toolGates.map(g => invocation(byName.get(g)!, id, task.id, head));
  if (!invocations.every((i): i is string => !!i) || new Set(invocations).size !== toolGates.length) return "invalidReceipt";
  const review = byName.get("review")!, reviewer = reviewSeat(review, worker, vendor, roles, config);
  if (!reviewer || !ms(review.seatDurationMs)) return "unprovenReview";
  const passed = test.pass === true;
  const digest = taskContentDigest(task);
  const proofs = [digest, subject, head, test.tree, ...invocations];
  for (const g of toolGates) {
    const nonce = byName.get(g)!.nonce;
    if (typeof nonce === "string") proofs.push(nonce);
  }
  const done = one(rows, "task-done"), merge = one(rows, "merge"), park = one(rows, "task-human");
  if (passed) {
    if (t.outcome !== "done" || t.firstAttemptOk !== true || t.gateFails !== 0 || t.parkKind !== undefined
      || !done || !merge || rows.some(r => r.event === "task-human") || rows.indexOf(done) <= rows.indexOf(gates.at(-1)!)
      || rows.indexOf(merge) <= rows.indexOf(done) || done.data.attempts !== 1 || done.data.taskContentDigest !== digest
      || !isDeepStrictEqual(done.data.assignment, worker) || !isDeepStrictEqual(done.data.authors, [channelKey(worker)])
      || merge.data.branch !== `${start.data.branch}--${task.id}` || !oid(merge.data.commit)
      || !Array.isArray(end.data.done) || !end.data.done.includes(task.id)) return "unprovenPublication";
    proofs.push(merge.data.commit);
  } else if (test.classification !== "regression" || test.disposition !== "behavioral" || t.outcome !== "human" || t.gateFails !== 1
    || !park || park.data.kind !== t.parkKind || !["gate-fail", "ladder-exhausted", "attempt-cap", "reroute-exhausted"].includes(String(t.parkKind))
    || rows.indexOf(park) <= rows.indexOf(gates.at(-1)!) || rows.some(r => r.event === "merge" || r.event === "task-done")
    || !Array.isArray(end.data.human) || !end.data.human.includes(task.id)) return "inconclusiveFailure";
  return { run: id, at: Date.parse(end.ts), proofs, family: group, worker: workerKey({ ...worker, vendor }), passed, usd: cost(t, config), reviewer, reviewMs: review.seatDurationMs };
}

// Publication is a chain, not a collection of "done" labels. Tip proof
// closes the chain; it never substitutes for a task's own full test.
function publication(events: JournalEvent[], start: JournalEvent, end: JournalEvent): boolean {
  const commands = record(start.data.commands), tips = new Set<unknown>([start.data.baseRef]);
  let tip = start.data.baseRef;
  if (!oid(tip) || start.data.testIntent !== "configured" || !toolGates.every(k => typeof commands[k] === "string" && commands[k].trim())) return false;
  for (const row of events) {
    if (row.event === "task-dispatch" && !tips.has(row.data.base)) return false;
    if (row.event !== "merge") continue;
    if (row.data.from !== tip || !oid(row.data.commit) || tips.has(row.data.commit)) return false;
    tip = row.data.commit;
    tips.add(tip);
  }
  if (tips.size === 1) return empty(end.data.done) && end.data.tipVerify === undefined && !events.some(r => r.event.startsWith("tip-"));
  const hash = createHash("sha256").update(JSON.stringify(Object.entries(commands).sort())).digest("hex").slice(0, 12);
  const cycle = one(events, "tip-verify-start"), close = one(events, "tip-identity-close");
  if (!cycle || !close || events.indexOf(cycle) <= events.map(e => e.event).lastIndexOf("merge")
    || cycle.data.tip !== tip || cycle.data.cmdHash !== hash || !Array.isArray(cycle.data.gates)
    || !isDeepStrictEqual([...cycle.data.gates].sort(), toolGates) || close.data.cmdHash !== cycle.data.cmdHash
    || !name(close.data.key) || close.data.key !== end.data.tipCloseKey || close.data.branch !== start.data.branch
    || close.data.tip !== tip || close.data.disposition !== "passed" || end.data.tipVerify !== "passed"
    || record(end.data.tipProof).tip !== tip || !["fresh", "reused"].includes(String(record(end.data.tipProof).kind))) return false;
  const verified = events.filter(r => r.event === "tip-verify");
  return verified.length === toolGates.length && toolGates.every(gate => {
    const row = verified.find(r => r.data.gate === gate);
    return row && events.indexOf(row) > events.indexOf(cycle) && events.indexOf(row) < events.indexOf(close)
      && row.data.tip === tip && row.data.cmdHash === cycle.data.cmdHash && row.data.cmd === commands[gate]
      && row.data.pass === true && row.data.exitCode === 0 && row.data.forgiven !== true && normalizeGateOutcome(row.data).kind === "passed";
  });
}

export const DAY = 86_400_000;
export function verifyHistory({ id, graph, events, telemetry }: History, since: number, now: number): (Observation | string)[] {
  const start = one(events, "run-start"), end = one(events, "run-end");
  if (!start || !end || events.indexOf(start) >= events.indexOf(end) || end.data.runId !== id || end.data.fatal !== undefined
    || (start.data.runId !== undefined && start.data.runId !== id) || start.taskId || end.taskId
    || start.data.graphDefinitionHash !== graphDefinitionHash(graph) || start.data.integrationAnchor !== "journal"
    || typeof start.data.branch !== "string" || !start.data.branch.endsWith(id) || start.data.branch !== end.data.branch
    || events.some((row, i) => Date.parse(row.ts) > now || (i > 0 && Date.parse(row.ts) < Date.parse(events[i - 1].ts)))) return ["invalidEngagement"];
  if (Date.parse(start.ts) <= since) return ["beforeReset"];
  if (now - Date.parse(end.ts) >= 90 * DAY) return ["expired"];
  const owed = record(end.data.owedChecks);
  if (owed.known !== true || owed.debt !== 0 || !empty(owed.outstanding) || !empty(owed.acceptedRisk) || !empty(owed.unknown)
    || (end.data.outstandingApprovals !== undefined && !empty(end.data.outstandingApprovals))
    || end.data.approvalDisposition !== "complete" || end.data.testProof !== undefined
    || events.some(r => r.event.includes("waiv") || ["run-resume", "graph-rehash", "task-approved", "task-removed", "superseded",
      "tip-verify-failed", "tip-verify-cancelled"].includes(r.event))) return ["waivedOrAmbiguousRun"];
  const taskRows = new Map<string, JournalEvent[]>(), meters = new Map<string, TelemetryRow[]>();
  for (const { id } of graph.tasks) { taskRows.set(id, []); meters.set(id, []); }
  const buckets = ["done", "human", "failed", "pending", "blocked"].map(k => end.data[k]);
  const tasks = buckets.flat();
  if (!buckets.every(Array.isArray) || tasks.length !== graph.tasks.length || new Set(tasks).size !== tasks.length
    || tasks.some(k => typeof k !== "string" || !taskRows.has(k))) return ["invalidBuckets"];
  const first = events.indexOf(start), last = events.indexOf(end);
  for (const [i, row] of events.entries()) {
    if (["task-dispatch", "worker-launch", "worker-result", "gate-result", "task-done", "merge", "task-human", "task-failed"].includes(row.event)
      && (i <= first || i >= last || !row.taskId || !taskRows.has(row.taskId))) return ["orphanEvent"];
    if (row.taskId) taskRows.get(row.taskId)?.push(row);
  }
  for (const t of telemetry) if (t.kind !== "judge") {
    if (!meters.has(t.taskId)) return ["orphanTelemetry"];
    meters.get(t.taskId)!.push(t);
  }
  if (!publication(events.slice(first + 1, last), start, end)) return ["invalidPublicationChain"];
  return graph.tasks.map(task => observe(task, taskRows.get(task.id)!, only(meters.get(task.id)!), id, start, end));
}
