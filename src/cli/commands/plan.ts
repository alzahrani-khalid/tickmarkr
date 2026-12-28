import { admitFleet } from "../../fleet/admission.js";
import { routingEvidence } from "../../fleet/inventory.js";
import { buildTaskPrompt } from "../../adapters/prompt.js";
import { seatPermissionLine, selectWorkerLaunch, type SeatRole } from "../../adapters/seat-permissions.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { allAdapters, discoverChannelIdentities, doctorAgeMs, modelAuthExclusions, servableExclusions, servabilityLine } from "../../adapters/registry.js";
import { aliasIdentityHeadlines } from "../../adapters/model-discovery-check.js";
import { formatModelAuthLine, contextWindowLints, modelLints, preferEntryLints, ttyVisual, type RoutedAssignment } from "../../adapters/model-lints.js";
import { GLYPHS, dim, rule, title, warn } from "../../brand.js";
import { collateralLints, sourceScopeLints } from "../../compile/collateral.js";
import { classifyContextPath } from "../../compile/native.js";
import { DEFAULT_CONFIG, effectiveReviewPolicy, overlayPreferShapes, ROUTING_MODES, type RoutingMode, TIER_RANK, type TickmarkrConfig } from "../../config/config.js";
import { concurrencyProfile } from "../../graph/concurrency.js";
import { batteryPriority, chainDepth, dispatchWaves, graphDefinitionHash, loadGraph, stateDirName } from "../../graph/graph.js";
import { filesGlob } from "../../graph/files-glob.js";
import { renderAcceptanceItem, type RunGraph, type Task, type TaskStatus } from "../../graph/schema.js";
import { pendingDaemonApprovalActions, replayedReviewNoVerdicts, replayedReviewerDemotions, resolveRunMode } from "../../run/daemon.js";
import { excludedChannels, exclusionLine, routingEntrySeatLines } from "../../route/preference.js";
import { decayWeight, HALF_LIFE_RUNS, staffLedEvidence } from "../../route/profile.js";
import { channelExclusion, inTaskPool, resolvedFloor, route, RoutingError } from "../../route/router.js";
import { detectGateCommands } from "../../gates/baseline.js";
import { auditNamedTestOracles, listNamedTests, type VitestListResult } from "../../gates/acceptance.js";
import { deadPreferences, effectiveReviewPool, isIndependentJudge, resolveSeats, reviewEntryMatcher, reviewPreferenceFallback, type SeatSkip } from "../../route/seat-resolver.js";
import { deadPreferenceLine } from "./doctor.js";
import { carriedAuthorVendors, gateReviewerFloor, modelId, modelProvider } from "../../gates/review.js";
import { Journal, pendingScopeGrantLines, loadRoutingProfile, readProfileCursor, readReviewDurationHistory, recordedGraphDefinitionHash, replayScopeAmendments, runHasEnded, scopeAdmissionApproval, RUNS_WINDOW, type JournalEvent } from "../../run/journal.js";
import { harnessLine, resolveHarness } from "../harness.js";
import { codexCommitHeadline, codexEscapeRoleLine } from "../../adapters/codex-commit-check.js";
import { codex } from "../../adapters/codex.js";
import { claudeGatewayHost } from "../../adapters/claude-code.js";
import { channelKey, shq, type Assignment, type BillingChannel, type WorkerAdapter } from "../../adapters/types.js";
import { shGit } from "../../run/git.js";
import { decideSlots, hostSlots, type HostSlots, slotLines, slotRequestOf, toldSlots } from "../../run/slots.js";
import { resumeStatuses } from "../../run/resume-statuses.js";
import { retiredSeats } from "../../run/seat-readmit.js";
import { runLockRunId, runStatusLine } from "../../run/lock.js";
import { admitRexHost, captureHost, driverEvidence, pickDriver } from "../../drivers/index.js";

// T4 (v1.50): TTY-only brand pass — the title helper frames the routing table, lint/unroutable
// markers carry the attention glyph, section labels dim to chrome (the doctor/status system).
// Gated on ttyVisual(): the non-TTY surface returns untouched (byte-pinned, machine-consumable).
const stylizePlan = (out: string): string => {
  if (!ttyVisual()) return out;
  return out.split("\n").map((line, i) => {
    if (i === 0) return `${title(line)}\n${rule()}`;
    if (/^(routing|context window|scope) lints:$/.test(line)) return dim(line);
    return line
      .replace(/^(\s+)! /, (_, s: string) => `${s}${warn(GLYPHS.attention)} `)
      .replace(/^(  \S+\s+\S+\s+)!! /, (_, p: string) => `${p}${warn("!!")} `);
  }).join("\n");
};

// Queue row 624(b): pair a routable writer with a review candidate using discovered identities.
const fleetCanCrossVendorReview = (
  workers: BillingChannel[], review: BillingChannel[], authorChannels: BillingChannel[],
) => workers.some((writer) => effectiveReviewPool({
  role: "review", pool: review, prefer: [], authors: [channelKey(writer)], authorChannels,
}).ranked.length > 0);

function repairReviewLints(
  task: Task, author: BillingChannel, workers: BillingChannel[], review: BillingChannel[],
  authorChannels: BillingChannel[], floor: BillingChannel["tier"], exclude: string[],
): string[] {
  const byVendor = new Map<string, string[]>();
  for (const worker of workers) {
    if (worker.vendor === author.vendor) continue;
    const members = byVendor.get(worker.vendor) ?? [];
    members.push(channelKey(worker));
    byVendor.set(worker.vendor, members);
  }
  // A sequence can accumulate commits from every candidate of a participating vendor. Keep their
  // channel keys: the resolver also excludes a shared provider or base model across vendor names.
  const groups = [...byVendor];
  const lines: string[] = [];
  function visit(start: number, vendors: string[], authors: string[]) {
    for (let i = start; i < groups.length; i++) {
      const [vendor, keys] = groups[i];
      const nextVendors = [...vendors, vendor];
      const nextAuthors = [...authors, ...keys];
      const { ranked } = resolveSeats({ role: "review", pool: review, prefer: [], authorChannels, author, authors: nextAuthors, floor, exclude });
      const identities = new Set(ranked.map((s) => s.identity ?? modelId(s.model)));
      if (identities.size <= 1) {
        lines.push(`${task.id}: repairs by ${nextVendors.join(", ")} leave ${identities.size} lawful reviewers (${ranked.map(channelKey).join(", ") || "none"})`);
      }
      visit(i + 1, nextVendors, nextAuthors);
    }
  }
  visit(0, [author.vendor], [channelKey(author)]);
  return lines;
}

// One task's routing as plan decided it, handed to PlanOpts.onTask once per task in graph order.
// judge/review are the printed seat lines without the cost suffix; blocked is the printed refusal reason.
export type PlanTaskRow = {
  id: string;
  title: string;
  shape: string;
  acceptance: number;
  worker?: { adapter: string; model: string; channel: string; tier: string };
  judge?: string;
  review?: string;
  blocked?: string;
  /** Its run has already ended or parked it: nothing starts it again before a decision. */
  settled?: true;
};

export type PlanOpts = {
  listTests?: (cwd: string) => Promise<VitestListResult>;
  onTask?: (row: PlanTaskRow) => void;
  /** The machine the run would work on; a test states its own. */
  host?: HostSlots;
};

// Planning can defer authorship only to this criterion's explicitly owned landing.
// This advisory does not change runtime oracle execution or name resolution.
export function plannedOracleDisposition(
  task: Pick<Task, "files" | "acceptance">,
  listing: VitestListResult,
): { refusals: string[]; advisories: string[] } {
  const refusals: string[] = [];
  const advisories: string[] = [];
  const items = task.acceptance.filter((item) => typeof item === "object" && item.oracle === "test");
  if (listing.status === "failed") {
    if (items.length) refusals.push(`acceptance oracle unresolved — runner listing failed: ${listing.error.split("\n")[0]}`);
    return { refusals, advisories };
  }
  if (listing.status === "unlisted") {
    if (items.length && listing.problem) refusals.push(`acceptance oracle unresolved — ${listing.problem}`);
    return { refusals, advisories };
  }
  const owns = filesGlob(task.files.map((path) => path.replace(/^\.\//, "")));
  for (const item of items) {
    const audit = auditNamedTestOracles([item], listing.tests)[0]!;
    if (audit.matches.length === 0 && item.landing && owns(item.landing)) {
      advisories.push(`acceptance oracle ${JSON.stringify(audit.criterion)} not yet written (worker authors ${item.landing})`);
    } else if (audit.matches.length === 0) {
      refusals.push(`acceptance oracle ${JSON.stringify(audit.criterion)} matches zero runner-listed test names`);
    } else if (audit.matches.length > 1) {
      refusals.push(`acceptance oracle ${JSON.stringify(audit.criterion)} matches ${audit.matches.length} runner-listed test names`);
    }
  }
  return { refusals, advisories };
}

type TaskInputFinding = {
  taskId: string;
  severity: "refuse" | "warn";
  detail: string;
};

const NAMED_CRITERION_PATH = /(?:^|[\s("'`])((?:src|tests|fixtures|scripts)\/[A-Za-z0-9_@{}*?.,/+-]+\.(?:tsx|ts|jsx|json|js|mjs|cjs|md|txt))(?![A-Za-z0-9])/g;

const judgeOracle = (task: Task): boolean =>
  task.acceptance.some((item) => typeof item === "string" || (typeof item === "object" && item.oracle === "judge"));

const latestRunStatusLine = (cwd: string): string | null => {
  const locked = runLockRunId(cwd);
  const runId = locked ?? Journal.latestRunId(cwd, { withJournal: true });
  if (!runId) return null;
  let events: JournalEvent[] = [];
  try { events = Journal.open(cwd, runId).read(); } catch { /* lock may exist before first journal row */ }
  return runStatusLine(cwd, runId, events);
};

async function taskInputFindings(tasks: readonly Task[], cwd: string): Promise<TaskInputFinding[]> {
  const pathsByTask = tasks.map((task) => {
    const paths = new Set(task.files.map((path) => path.replace(/^\.\//, "")));
    for (const item of task.acceptance) {
      const texts = typeof item === "string"
        ? [item]
        : [renderAcceptanceItem(item), ...Object.values(item).filter((value): value is string => typeof value === "string")];
      for (const text of texts) {
        for (const match of text.matchAll(NAMED_CRITERION_PATH)) paths.add(match[1]!);
      }
    }
    return { task, paths: [...paths] };
  });
  if (pathsByTask.every(({ paths }) => paths.length === 0)) return [];

  const [tree, diff] = await Promise.all([
    shGit("git ls-tree --full-tree -r --name-only -z HEAD", cwd),
    shGit("git diff --name-only -z HEAD --", cwd),
  ]);
  if (tree.code !== 0 || diff.code !== 0) return [];

  const tracked = new Set(tree.stdout.split("\0").filter(Boolean));
  const changed = new Set(diff.stdout.split("\0").filter(Boolean));
  const findings: TaskInputFinding[] = [];
  for (const { task, paths } of pathsByTask) {
    for (const path of paths) {
      const state = classifyContextPath(path, tracked, cwd);
      if (state.kind === "untracked") {
        findings.push({
          taskId: task.id,
          severity: "refuse",
          detail: `task path ${JSON.stringify(path)} exists in the working tree but no commit holds it`,
        });
      } else if (
        state.kind === "ok"
        && (changed.has(path) || [...changed].some((candidate) => candidate.startsWith(`${path}/`)))
      ) {
        findings.push({
          taskId: task.id,
          severity: "warn",
          detail: `tracked path ${JSON.stringify(path)} differs from HEAD — run git restore -- ${shq(path)} to discard the divergence, or commit it before dispatch`,
        });
      }
    }
  }
  return findings;
}

/**
 * v2.6.5 T9 (D-862): a task the run never dispatched gates under the fresh route's author, so plan can
 * mirror its review eligibility exactly. Once dispatched, resume state only the daemon decides (a restored
 * or failed-over author, a tier climb, carried commits, a parked recheck) picks the author — fail closed.
 * ponytail: unknown, not exact; call production's own resume functions once daemon.ts can export them (POOL).
 */
/** Whether the run has ended with every task done. A spec can reopen one of them later. */
const finishedAll = (events: readonly JournalEvent[]): boolean => {
  const end = runHasEnded(events) ? events.filter((event) => event.event === "run-end").at(-1)?.data : undefined;
  return !!end && end.fatal !== true && ["failed", "human", "blocked", "pending"].every((bucket) => Array.isArray(end[bucket]) && !end[bucket].length);
};

const resumeDecidesAuthor = (events: readonly JournalEvent[], taskId: string): boolean =>
  events.some((row) => row.taskId === taskId && row.event === "task-dispatch");

// v1.89 T4: harnessFrom is the resolver's INPUT — a caller (the byte-pinned goldens) fixes the location
// and keeps this machine's absolute paths out of a fixture. The default is the INVOKED entrypoint,
// `process.argv[1]`: the bin symlink a global install puts on PATH, which resolves to dist/cli/index.js.
// It is NOT `import.meta.url` — that names dist/cli/commands/plan.js, an internal module of the harness
// rather than the harness that was invoked, so the banner would identify the wrong file entirely.
export async function plan(
  argv: string[],
  cwd = process.cwd(),
  adapters: WorkerAdapter[] = allAdapters(),
  harnessFrom: string | undefined = process.argv[1],
  opts: PlanOpts = {},
  gateway: string | undefined = claudeGatewayHost(),
): Promise<string> {
  // Legacy file-age diagnostic only; never used to date individual observations.
  const DOCTOR_STALE_MS = 24 * 60 * 60 * 1000;
  // v1.51 T2: plan previews any mode without a config edit — same source precedence as run
  // (flag > spec front-matter > repo > global > default), same preset compiler.
  const { values } = parseArgs({ args: argv, options: { mode: { type: "string" }, driver: { type: "string" }, concurrency: { type: "string" } }, allowPositionals: true });
  const asked = values.concurrency === undefined ? undefined : slotRequestOf(values.concurrency);
  if (values.mode !== undefined && !(ROUTING_MODES as readonly string[]).includes(values.mode)) {
    throw new Error(`--mode must be one of ${ROUTING_MODES.join(" | ")} (got ${values.mode})`);
  }
  let g = loadGraph(cwd);
  let taskStatuses = new Map<string, TaskStatus>();
  const gHash = graphDefinitionHash(g);
  const runsRoot = join(cwd, stateDirName(cwd), "runs");
  let matchingEvents: JournalEvent[] | undefined;
  let matchingRunId: string | undefined;
  if (existsSync(runsRoot)) {
    const locked = runLockRunId(cwd);
    const candidates = readdirSync(runsRoot)
      .filter((d) => d.startsWith("run-") && existsSync(join(runsRoot, d, "journal.jsonl")))
      .sort();
    const ordered = locked && candidates.includes(locked)
      ? [locked, ...candidates.filter((id) => id !== locked).reverse()]
      : candidates.reverse();
    for (const runId of ordered) {
      try {
        const journal = Journal.open(cwd, runId);
        const events = journal.read();
        const recorded = recordedGraphDefinitionHash(events);
        const candidate = recorded !== gHash && events.some((row, index) => scopeAdmissionApproval(events, row, index))
          ? replayScopeAmendments(g, events) : g;
        if (recorded === graphDefinitionHash(candidate)) {
          if (journal.successor()) break; // another run took over from it: nobody resumes it, and this graph's next run starts anew
          const resumed = resumeStatuses({ graph: candidate, events, actions: pendingDaemonApprovalActions(events) });
          const statuses = new Map([...resumed].map(([id, { status }]) => [id, status]));
          // It has nothing left, so nobody resumes it either: the same tasks compiled again are for a new run.
          if (g.tasks.every((task) => (statuses.get(task.id) ?? task.status) === "done") || finishedAll(events)) break;
          taskStatuses = statuses;
          g = candidate;
          matchingEvents = events;
          matchingRunId = runId;
          break;
        }
      } catch {
        // ignore unreadable or torn journals
      }
    }
  }
  const hasRun = matchingEvents !== undefined;
  const statusOf = new Map(g.tasks.map((task) => [task.id, taskStatuses.get(task.id) ?? task.status]));
  const reviewMedians = new Map([...readReviewDurationHistory(cwd, { runId: matchingRunId }).channels]
    .map(([key, { medianMs }]) => [key, medianMs]));
  const reviewHistory: string[] = matchingEvents
    ? matchingEvents
        .filter((event) => event.event === "gate-result" && event.data.gate === "review" && typeof event.data.reviewer === "string")
        .map((event) => event.data.reviewer as string)
    : [];
  // daemon.ts demotedReviewers: a journaled review-pool-demotion is a SOFT preference in the resumed run
  // this plan previews (ranked last, never excluded; reviewer role only) — never a launch-caused one (v2.6.8 T1).
  const demotedReviewers = replayedReviewerDemotions(matchingEvents ?? []);
  // daemon.ts demotedChannels: the resumed run's worker exclusions (journal replayExcludedChannels).
  const runJournal = matchingRunId ? Journal.open(cwd, matchingRunId) : undefined;
  const demotedWorkers = runJournal?.replayExcludedChannels() ?? new Set<string>();
  // OBS-947 repair: a resumed run re-dispatches only tasks whose replayed status is pending (or that the
  // journal never mentions). done, failed and human are all skipped alike, so rendering their preview
  // picks must not advance the shared reviewHistory — a phantom draw wraps the LRU and makes a later
  // pending task print the ranked-first seat while the journal's actual next draw is a later channel.
  const oracleRefusals = new Map<string, string[]>();
  const oracleAdvisories = new Map<string, string[]>();
  const { cfg, mode, source } = resolveRunMode(cwd, { flag: values.mode as RoutingMode | undefined, spec: g.mode });
  let unlistedBy: string | undefined;
  if (g.tasks.some((task) => task.acceptance.some((item) => typeof item === "object" && item.oracle === "test"))) {
    const listing = await (opts.listTests ?? ((dir) => listNamedTests(dir, detectGateCommands(dir, cfg).test)))(cwd);
    if (listing.status === "unlisted" && !listing.problem) unlistedBy = listing.runner;
    for (const task of g.tasks) {
      const { refusals, advisories } = plannedOracleDisposition(task, listing);
      if (refusals.length) oracleRefusals.set(task.id, refusals);
      if (advisories.length) oracleAdvisories.set(task.id, advisories);
    }
  }
  const inputFindings = await taskInputFindings(g.tasks, cwd);
  const inputRefusals = new Map<string, string[]>();
  for (const finding of inputFindings) {
    if (finding.severity !== "refuse") continue;
    inputRefusals.set(finding.taskId, [...(inputRefusals.get(finding.taskId) ?? []), finding.detail]);
  }
  // A preview refuses nothing: Rex is asked only where auto would pick it, so the driver line says what the run will use.
  const host = captureHost();
  const auto = (values.driver ?? cfg.driver) === "auto";
  const selectedDriver = pickDriver(cfg, values.driver, host, auto ? await admitRexHost(cfg, values.driver, host.host) : {});
  const { cached, health, inventory } = await routingEvidence(cwd, cfg, adapters);
  const { pools, snapshot: team } = admitFleet(cwd, { cfg, mode }, adapters, health, inventory, g.tasks, matchingEvents);
  const retiredReviewers = retiredSeats(replayedReviewNoVerdicts(matchingEvents ?? [], pools.review));
  const authorChannels = discoverChannelIdentities(cfg, adapters, health);
  const channels = pools.worker;
  const workerExcluded = channelExclusion(channels, demotedWorkers);
  // VIS-04 trust ramp (VALIDATION 13-01-11): preview:true bypasses the routing.learned:off short-circuit so
  // the static-vs-learned comparison renders even when the daemon's learned routing is off. Cold ⇒ undefined ⇒
  // output byte-identical to today.
  const profile = loadRoutingProfile(cwd, cfg, { preview: true });
  // T10: the headline row names the channel the run would actually DISPATCH. The daemon builds its profile
  // without preview, so routing.learned: off means it dispatches the static pick — the preview profile may
  // only feed the "learned would pick" comparison line below, never the row itself. Scoped to the switch:
  // with learned on, dispatchProfile === profile and the surface is byte-identical to before.
  const dispatchProfile = cfg.routing.learned === "off" ? undefined : profile;
  let deviations = 0;
  // v1.51 T4: the mode is never invisible — the header names the resolved mode, its winning
  // source, and the explore posture; each task row carries a floor-derivation line below.
  // v1.89 T4: the harness names itself ABOVE the routing table — the table is only as trustworthy as the
  // binary that produced it, and version equality cannot tell an installed package from a checkout.
  const runLine = latestRunStatusLine(cwd);
  const lines: string[] = [
    `tickmarkr plan — dry run (${channels.length} channels available)`,
    `mode: ${mode.mode} (${source}) · explore ${cfg.routing.explore?.mode ?? "on"}`,
    `driver: ${driverEvidence(cfg, selectedDriver, values.driver)}`,
    harnessLine(resolveHarness(harnessFrom)),
    ...(runLine ? [runLine] : []),
    ...pendingScopeGrantLines(matchingEvents ?? []),
    "",
  ];
  const slotsAt = lines.length - 1;
  // Queue row 624(b): use the runtime's J1–J4 decision with doctor's cached identity.
  const judgePool = resolveSeats({ role: "judge", cfg, pool: pools.judge, authorChannels, health, authors: [] });
  if (judgePool.disallowed?.by === "deny") {
    lines.push(
      `REFUSAL OBS-576: judge seat ${channelKey(cfg.judge)} is removed by flat routing.deny (${judgePool.disallowed.entry}) — move worker-only policy to routing.deny.workers`,
      "",
    );
  } else if (judgePool.judgeRoleDeny) {
    const { channel, path, entry } = judgePool.judgeRoleDeny;
    lines.push(`judge seat ${channel} is excluded by ${path} (${entry})`, "");
  }
  // v2.6.5 T9 (H): alias drift is read from the identity doctor persisted, never re-probed here.
  const aliasHeadlines = aliasIdentityHeadlines(cfg, health);
  if (aliasHeadlines.length) lines.push(...aliasHeadlines, "");
  const entrySeats = routingEntrySeatLines(cfg);
  if (entrySeats.length) lines.push(...entrySeats, "");
  // v2.6.6 T9 (K): Codex judge/review/consult seats launch with the worker grant (llm.ts, consult.ts), so a
  // doctor-probed escape blocks them too; worker rows carry their own headline below.
  const codexRoles = [
    ...(cfg.judge.adapter === codex.id ? ["judge"] : []),
    ...(pools.review.some((c) => c.adapter === codex.id) ? ["review"] : []),
    ...(cfg.consult.adapter === codex.id || pools.consult.some((c) => c.adapter === codex.id) ? ["consult"] : []),
  ];
  const codexEscape = codexEscapeRoleLine(codexRoles, adapters, health);
  if (codexEscape) lines.push(codexEscape, "");
  // OBS-1185: the floor route() resolved for THIS task — a task hint over the configured/mode floor.
  const derivation = (t: Task): string | null => {
    const floor = resolvedFloor(t, cfg);
    if (!floor) return null;
    return `    floor ${floor.tier} ← ${floor.source === "task" ? "task hint" : mode.provenance[t.shape] ?? "config floors"}`;
  };
  const excluded = excludedChannels(cfg, adapters, health);
  if (excluded.length) lines.push(exclusionLine(excluded), "");
  const servable = servableExclusions(cfg, adapters, health);
  if (servable.length) lines.push(servabilityLine(servable), "");
  // T2 (2026-07-13): per-model unauthed verdicts from doctor — one lint per exclusion (reason + date).
  const modelUnauthed = modelAuthExclusions(cfg, adapters, health);
  if (modelUnauthed.length) lines.push(formatModelAuthLine(modelUnauthed, ttyVisual()), "");
  const unauthed = adapters.filter((a) => health[a.id]?.installed && !health[a.id]?.authed).map((a) => a.id);
  if (unauthed.length) lines.push(`installed but unauthed: ${unauthed.join(", ")} — channels excluded from routing`, "");
  const blocked = inventory.adapters.flatMap(a => a.models.filter(m => m.tier && m.blocked).map(m => `${a.adapter}:${m.model}`));
  if (blocked.length) lines.push(`Fleet: unavailable or context changed: ${blocked.join(", ")} — tkr fleet scan for evidence`, "");
  if (team) lines.push(`Adaptive fleet: ${team.team.preference} · ${team.team.paid ? "paid paths permitted" : "subscriptions only"} · ${matchingEvents ? "frozen" : "preview"} ${team.team.revision.slice(0, 12)}`, "");
  if (inventory.listingRefresh) lines.push(`Fleet: stale listing conflicts with newer probe evidence. ${inventory.listingRefresh}`, "");
  const checks = inventory.probes.length;
  if (checks) lines.push(`Fleet: ${checks} ${checks === 1 ? "path needs" : "paths need"} a check — tkr fleet sync lists them (no model calls)`, "");
  if (!cached && !channels.length) lines.push("No doctor evidence — tkr fleet scan, then tkr fleet sync (no model calls).", "");
  if (cached) {
    const age = doctorAgeMs(cwd);
    if (age !== null && age > DOCTOR_STALE_MS) {
      lines.push(`doctor.json is ${Math.floor(age / 3_600_000)}h old — run 'tickmarkr doctor' to refresh (servability/auth may have changed)`, "");
    }
  }
  // HYG-07(a)/T2 pin honesty: append the drop reason when a pin/miss message names a filtered channel —
  // servable (not served) or model-auth (unauthed). Floor-failure errors name only surviving channels, so
  // these never fire there; the standalone exclusion lines above carry that attribution.
  const exclusionReason = (msg: string): string => {
    const s = servable.find((x) => msg.includes(x.key));
    if (s) return ` — ${s.key} is unservable (not in ${s.adapter}'s served model list)`;
    const m = modelUnauthed.find((x) => msg.includes(x.key));
    if (m) return ` — ${m.key} is unauthed (${m.reason}, probed ${m.probedAt.split("T")[0]})`;
    return "";
  };
  // v1.51 T1: mode-resolution lints (shadowed deltas, below-integrity operator floors) surface here every run.
  const lints: string[] = [...mode.lints];
  // v1.51 T5: staff-led economics guard — when the MODE (never an explicit operator line) lowered a
  // shape's floor and warm evidence shows the cheap band materially under the mid incumbent, say so.
  // Advisory only: no floor is raised here or anywhere on prediction — raises stay evidence-triggered
  // (task-hint floors, the in-run retry ladder), each journaled with provenance.
  if (mode.mode === "staff-led") {
    const fmtScore = (s: number) => `${s < 0 ? "" : "+"}${s.toFixed(3)}`;
    for (const [shape, floor] of Object.entries(cfg.routing.floors)) {
      const dflt = DEFAULT_CONFIG.routing.floors[shape];
      if (mode.provenance[shape] !== "mode staff-led" || !dflt || TIER_RANK[floor] >= TIER_RANK[dflt]) continue;
      const ev = staffLedEvidence(profile, shape, channels);
      if (ev) {
        lints.push(
          `staff-led may cost more than risk-based on ${shape} (cheap best ${fmtScore(ev.cheapBest)} vs mid ${fmtScore(ev.midBest)}, n=${ev.n}) — advisory only, floor stays ${floor}`,
        );
      }
    }
  }
  lints.push(...tierEscalationAdvisories(cwd, cfg, g.tasks));
  for (const [role, sel] of [["judge", cfg.judge], ["consult", cfg.consult]] as const) {
    if (!health[sel.adapter]?.installed) lints.push(`${role}: ${sel.adapter}:${sel.model} not installed — that gate/consult will fail closed`);
  }
  lints.push(...modelLints(cfg, health, adapters, { tty: ttyVisual() })); // health may be pre-v1.5/probeAll-fallback — no-detection branch covers both
  // v1.54 T3: dead-steering sweep — advisory only, renders with the routing lints, never alters routing.
  lints.push(...preferEntryLints(cfg, health, overlayPreferShapes(cwd), adapters));
  const reviewMatches = reviewEntryMatcher(cfg);
  const lintInertPrefer = (surface: string, entries: readonly string[] | undefined, poolName: string, pool: BillingChannel[]) => {
    const matches = poolName === "review" ? reviewMatches : (entry: string, c: BillingChannel) =>
      entry === c.adapter || entry === channelKey(c);
    for (const entry of entries ?? []) {
      if (!pool.some((c) => matches(entry, c))) lints.push(`${surface} '${entry}' resolves to no live channel of ${poolName} pool`);
    }
  };
  for (const [shape, entry] of Object.entries(cfg.routing.map)) {
    lintInertPrefer(`routing.map.${shape}.prefer`, entry.prefer, "worker", pools.worker);
  }
  lintInertPrefer("review.prefer", cfg.review.prefer, "review", pools.review);
  lintInertPrefer("consult.prefer", cfg.consult.prefer, "consult", pools.consult);
  const reviewProviders = new Set(pools.review.map((c) => modelProvider(c.model, c.vendor)));
  if (pools.review.length > 0 && reviewProviders.size < 2) {
    lints.push(`review pool concentration: ${pools.review.length} channel(s), ${reviewProviders.size} provider(s)`);
  }
  // The guard here was `channels.length && !fleetCanCrossVendorReview(channels)`, so the review lint went
  // SILENT at zero channels — the first-run state, where review.required is set and nothing can route at all.
  // Deleting that clause outright is worse than the silence: it fires "no cross-vendor reviewer pair in fleet"
  // when there IS no fleet. An empty fleet and a single-vendor fleet are different faults with different
  // repairs — install or auth ANY adapter vs. add a second VENDOR — so they are two lints, not one clause.
  // The pair text stays byte-identical: tests/fixtures/brand-surfaces/plan-lints.txt pins it and this task
  // does not own that fixture, so the pair lint keeps naming the waiver as the repair it can offer inline.
  if (cfg.review.required && channels.length === 0) {
    lints.push("review: review.required is set but no channel can route — the fleet is empty; install or authenticate an adapter");
  } else if (cfg.review.required && !fleetCanCrossVendorReview(channels, pools.review, authorChannels)) {
    lints.push("review: no cross-vendor reviewer pair in fleet — set review.required: false to waive");
  }
  // Queue row 311 (a): a detected gateway benches every claude-code model with no declared vendor —
  // those seats never review or judge — so plan says so once, naming the host and the repair.
  // Review/judge pools keep channels routing.deny.workers removes from the worker pool, so the bench
  // list is collected (deduplicated) across every role pool: a worker-only exclusion must not hide a
  // gateway-benched review or judge seat from the operator.
  const benchedByGateway = gateway
    ? [...new Set(
        [pools.worker, pools.review, pools.judge, pools.consult]
          .flat()
          .filter((c) => c.adapter === "claude-code" && c.vendor === "unknown")
          .map((c) => c.model),
      )]
    : [];
  if (benchedByGateway.length) {
    lints.push(
      `claude-code via gateway ${gateway}: ${benchedByGateway.join(", ")} have no declared vendor, so they work but never review or judge; declare tiers.claude-code.modelOverrides.<model>.vendor to seat one`,
    );
  }

  let cost = 0;
  const seatCost = (seat: BillingChannel | undefined): number => seat?.channel === "api" ? cfg.pricing[seat.tier] : 0;
  // Rows 362 and 367 R5 (D-2187 condition 5): the run's primary judge for this task's routed author, from
  // the one seat resolver (run-gates' request), annotated as the run annotates a not-independent judge.
  const judgeSeats = [...pools.judge, ...pools.review];
  const judgeSeat = (task: Task, author: Assignment): { line: string; cost: number } => {
    const shapeGates = cfg.gates.byShape?.[task.shape];
    if (!task.gates.includes("acceptance") || shapeGates?.acceptance === false) return { line: "none — acceptance gate disabled", cost: 0 };
    if (!judgeOracle(task)) return { line: "none — no judge oracle", cost: 0 };
    const authors = [channelKey(author)];
    const { pick, disallowed, judgeRoleDeny, pinRefusal } = resolveSeats({ role: "judge", cfg, pool: pools.judge, authorChannels, health, authors });
    if (pinRefusal) return { line: `none — ${channelKey(cfg.judge)}: ${pinRefusal}`, cost: 0 };
    if (disallowed) return { line: `none — ${channelKey(cfg.judge)} is disallowed by routing.${disallowed.by} (${disallowed.entry})`, cost: 0 };
    if (!pick) return {
      line: `none — no judge with a known vendor is available${judgeRoleDeny ? ` after ${judgeRoleDeny.path} excluded ${judgeRoleDeny.channel}` : ""}`,
      cost: 0,
    };
    const seat = judgeSeats.find((c) => channelKey(c) === channelKey(pick));
    const independent = !!seat && isIndependentJudge(seat, carriedAuthorVendors(authorChannels, authors), authors);
    return { line: `${channelKey(pick)}${independent ? "" : " (not independent)"}`, cost: seatCost(pools.judge.find((c) => c === seat)) };
  };
  const reviewSeat = (task: Task, author: Assignment): { line: string; cost: number } => {
    const shapeGates = cfg.gates.byShape?.[task.shape];
    if (!task.gates.includes("review") || shapeGates?.review === false) return { line: "none — review gate disabled", cost: 0 };
    const policy = effectiveReviewPolicy(task.files, cfg.review);
    if (policy === "judge-only") return { line: "none — reviewPolicy judge-only: declared leaf paths", cost: 0 };
    // Dispatched before: no count, no single-seat claim, no previewed reviewer (and so no rotation draw this
    // plan could name). Never a guess.
    if (resumeDecidesAuthor(matchingEvents ?? [], task.id)) {
      lints.push(`${task.id}: eligible cross-vendor review seat count unknown — resume state decides the author`);
      return { line: "unknown — resume state decides the author", cost: 0 };
    }
    // Never dispatched, daemon.ts subjectAuthors is just the fresh author; its vendor stays off the review.
    const authors = [channelKey(author)];
    const authorVendors = carriedAuthorVendors(authorChannels, authors);
    // Production's inputs as the task's first review round sees them: excludeReviewers = daemon badReviewers,
    // empty at resume (a replayed demotion is soft). run-gates floors on THIS task's journaled reviewers at their
    // dispatched tiers (daemon taskReviewers) ∪ excludeReviewers, and picks with excludeReviewers ∪ retired.
    const priorReviewers = (matchingEvents ?? []).filter((e) => e.taskId === task.id && typeof e.data.reviewer === "string"
      && ((e.event === "gate-result" && e.data.gate === "review") || e.event === "review-no-verdict"))
      .map((e) => ({ reviewer: e.data.reviewer as string, tier: e.data.reviewerTier }));
    const reviewFloor = gateReviewerFloor(task, cfg, author, pools.review, priorReviewers).floor;
    const exclusions = retiredReviewers;
    const first = channels.find((c) => channelKey(c) === channelKey(author));
    if (first) {
      const candidates = channels.filter((c) => inTaskPool(task, cfg, channelKey(c)) && !workerExcluded(c));
      lints.push(...repairReviewLints(task, first, candidates, pools.review, authorChannels, reviewFloor, exclusions));
    }
    const { pick: reviewer, seat, ranked: seats } = effectiveReviewPool({
      role: "review", cfg, pool: pools.review, authorChannels, prefer: cfg.review.prefer ?? [], author, authors, floor: reviewFloor,
      exclude: exclusions, history: reviewHistory, demoted: demotedReviewers, excludeVendors: authorVendors, medians: reviewMedians,
    });
    if (!reviewer || !seat) return { line: "none — no cross-vendor reviewer available", cost: 0 };
    const { seat: rotationSeat, count: rotationCount } = seat;
    const identities = new Set(seats.map((c) => c.identity ?? modelId(c.model)));
    if (identities.size === 1) {
      lints.push(`${task.id}: exactly one eligible cross-vendor review seat remains — identity ${[...identities][0]} via ${seats.map(channelKey).join(", ")}; one flake or demotion leaves no reviewer`);
    }
    // Advance the simulated rotation only for tasks the run would actually dispatch next — the same
    // rule as readyTasks (src/graph/graph.ts): pending, with every dependency already done. A pending
    // task behind a parked/failed/pending dependency cannot run, so it consumes no draw (RULING-229-14).
    const ready = statusOf.get(task.id) === "pending" && task.deps.every((d) => statusOf.get(d) === "done");
    if (hasRun && ready) reviewHistory.push(channelKey(reviewer));
    const rotationNote = rotationCount > 1
      ? (hasRun ? ` (seat ${rotationSeat} of ${rotationCount})` : ` (seat ${rotationSeat} of ${rotationCount} — rotation applies at run time)`)
      : "";
    return { line: `${channelKey(reviewer)}${rotationNote} — reviewPolicy full`, cost: seatCost(reviewer) };
  };
  // OBS-1018: depth and wave come from the same functions the daemon admits by, so the plan shows the
  // critical path the run will actually follow at this concurrency.
  const depths = chainDepth(g);
  // OBS-1158: waves simulate the graph the daemon would admit on resume — the journal's replayed
  // statuses (an approval releases its park to pending) and its pending recheck approvals ranked
  // through the same seam the daemon admits by.
  const projected: RunGraph = { ...g, tasks: g.tasks.map((t) => ({ ...t, status: statusOf.get(t.id)! })) };
  const priority = batteryPriority(pendingDaemonApprovalActions(matchingEvents ?? []).values());
  // The daemon takes the same decision over the same graph when it starts (src/run/slots.ts).
  const width = concurrencyProfile(projected, priority);
  // Work is left of the run whose statuses these are, so what follows is its resume, and that keeps the run's own count.
  const kept = asked === undefined && width.pending > 0 ? toldSlots(matchingEvents ?? []) : undefined;
  const slotDecision = decideSlots({
    ...(asked !== undefined ? { requested: asked, source: "flag" } : kept ?? { requested: cfg.concurrency, source: "config" }), profile: width, host: opts.host ?? hostSlots(), workerChannels: new Set(pools.worker.map(channelKey)).size,
  });
  lines.splice(slotsAt, 0, ...slotLines(slotDecision, kept && matchingRunId));
  const waves = dispatchWaves(projected, slotDecision.chosen, priority);
  const byId = new Map(projected.tasks.map((t) => [t.id, t]));
  const chainLine = (t: Task) => {
    const wave = waves.get(t.id);
    // Map absence never implies status: a pending task stays wave-less when a dependency is
    // running/gated/failed/human, so render the real status and name the blocking deps.
    const tail = wave !== undefined
      ? `wave ${wave} at concurrency ${slotDecision.chosen}`
      : byId.get(t.id)!.status !== "pending"
        ? `no wave (${byId.get(t.id)!.status})`
        : `no wave (pending; blocked by ${t.deps.filter((d) => byId.get(d)?.status !== "done").map((d) => `${d}:${byId.get(d)?.status ?? "missing"}`).join(", ")})`;
    return `    chain: depth ${depths.get(t.id)} · ${tail}`;
  };
  // Rows 362 and 367 R5 (D-2187 condition 5): each role's seats in the seat resolver's order, the
  // preferences it skipped and every DEAD entry beneath the role. Plan ranks no seat of its own.
  const view = { cfg, adapters: adapters.filter((a) => typeof a.channels === "function"), health };
  const seatList = (seats: readonly { adapter: string; model: string }[], none = "none") => seats.map(channelKey).join(", ") || none;
  const beneath = (role: "review" | "consult", skips: SeatSkip[]) => [
    ...skips.map((s) => `    skipped ${s.entry}${s.channel ? ` (${s.channel})` : ""} — ${s.reason}${s.detail ? `: ${s.detail}` : ""}`),
    ...deadPreferences(cfg, view.adapters, health).filter((d) => d.role === role).map((d) => `    ${deadPreferenceLine(d)}`),
  ];
  const prefer = cfg.review.prefer ?? [];
  const reviewPool = effectiveReviewPool({ role: "review", pool: pools.review, authorChannels, prefer, exclude: retiredReviewers,
    floor: cfg.review.floor === "worker" ? undefined : cfg.review.floor, ...view });
  const reviewMembers = reviewPool.ranked.map((c) => {
    const fallback = reviewPreferenceFallback(c, prefer, cfg);
    return fallback ? `${channelKey(c)} (${fallback})` : channelKey(c);
  });
  const consultPool = resolveSeats({ role: "consult", pool: pools.consult, pin: { adapter: cfg.consult.adapter, model: cfg.consult.model }, ...view });
  const interactive = cfg.visibility.worker === "interactive" && selectedDriver.interactive;
  const workerBriefs = interactive ? g.tasks.map((task) => ({
    promptFile: join(cwd, "prompts", `${task.id}-a0.md`),
    promptBytes: Buffer.byteLength(buildTaskPrompt(task)),
  })) : [];
  const permissions = (role: SeatRole, seats: readonly { adapter: string; model: string }[]) =>
    [...new Map(seats.map((seat) => [seat.adapter, seat])).values()].flatMap(({ adapter, model }) => {
      const entry = adapters.find((candidate) => candidate.id === adapter);
      const modes = role === "worker"
        ? new Set((workerBriefs.length ? workerBriefs : [{ promptFile: "T1-a0.md", promptBytes: 0 }])
          .map(({ promptFile, promptBytes }) => selectWorkerLaunch(interactive, false, !!entry?.interactiveSeed,
            () => entry?.interactiveCommand?.(promptFile, model, undefined, {
              cwd, branch: "", repoRoot: cwd, promptBytes,
            }) ?? null).launchMode))
        : [cfg.visibility.llm === "headless" ? "headless" : "pane"] as const;
      return [...modes].map((launchMode) => seatPermissionLine({
        adapter, role, launchMode, installedRelease: health?.[adapter]?.version,
        ...(entry?.streamTurn && (role === "judge" || role === "review") ? { output: "stream" } : {}),
      }));
    });
  lines.push(
    "seat pools:",
    `  worker: ${seatList(resolveSeats({ role: "worker", pool: pools.worker }).ranked)}`,
    `  judge: ${judgePool.pinRefusal ? `none — pin ${channelKey(cfg.judge)}: ${judgePool.pinRefusal}`
      : judgePool.disallowed ? `none — ${channelKey(cfg.judge)} is disallowed by routing.${judgePool.disallowed.by} (${judgePool.disallowed.entry})` : seatList(judgePool.ranked)}`,
    `  review: ${prefer.length ? reviewMembers.join(", ") || "none" : "none preferred — each task's review line names its author's reviewer"}`,
    ...beneath("review", reviewPool.skips),
    `  consult: ${seatList(consultPool.ranked)}`,
    ...beneath("consult", consultPool.skips),
    ...(consultPool.pinRefusal ? [`    skipped pin ${channelKey(cfg.consult)} — ${consultPool.pinRefusal}`] : []),
    "",
  );
  const routed: RoutedAssignment[] = [];
  const stuck: string[] = [];
  for (const t of g.tasks) {
    const refusals = [...(oracleRefusals.get(t.id) ?? []), ...(inputRefusals.get(t.id) ?? [])];
    // A task can also come done from its spec (a checked box), which no journal knows.
    const settled = !["pending", "running"].includes(statusOf.get(t.id)!);
    const base: PlanTaskRow = { id: t.id, title: t.title, shape: t.shape, acceptance: t.acceptance.length, ...(settled ? { settled } : {}) };
    if (refusals.length) {
      if (!settled) stuck.push(t.id);
      const blocked = refusals.join("; ");
      lines.push(`  ${t.id.padEnd(6)} ${t.shape.padEnd(10)} !! pre-dispatch refusal — ${blocked}`, chainLine(t));
      opts.onTask?.({ ...base, blocked });
      continue;
    }
    let row: PlanTaskRow = base;
    try {
      // daemon.ts:3322: the resumed run routes around its replayed worker exclusions.
      // Rows 501, 502 (D-2187 add.367): the whole graph, done and pending alike, so turns match the daemon.
      const r = route(t, cfg, channels, dispatchProfile, undefined, demotedWorkers, undefined, g.tasks);
      routed.push({ taskId: t.id, adapter: r.assignment.adapter, model: r.assignment.model });
      for (const l of r.lints) {
        const suf = exclusionReason(l);
        lints.push(suf ? `${l}${suf}` : l);
      }
      const est = r.assignment.channel === "sub" ? 0 : cfg.pricing[r.assignment.tier];
      const judge = judgeSeat(t, r.assignment);
      const review = reviewSeat(t, r.assignment);
      const { adapter, model, channel, tier } = r.assignment;
      row = { ...base, worker: { adapter, model, channel, tier }, judge: judge.line, review: review.line };
      cost += est + judge.cost + review.cost;
      lines.push(
        `  ${t.id.padEnd(6)} ${t.shape.padEnd(10)} c${String(t.complexity).padEnd(3)}→ ${r.assignment.adapter}:${r.assignment.model} [${r.assignment.channel}/${r.assignment.tier}]${t.timeoutMinutes !== undefined ? ` (timeout ${t.timeoutMinutes}m)` : ""}${t.humanGate ? " (human gate)" : ""}${est ? ` ~$${est.toFixed(2)}` : ""} — ${r.provenance}`,
        ...[codexCommitHeadline(r.assignment.adapter, adapters, health)].filter((l): l is string => l !== null),
        `    judge: ${judge.line}${judge.cost ? ` ~$${judge.cost.toFixed(2)}` : ""}`,
        `    review: ${review.line}${review.cost ? ` ~$${review.cost.toFixed(2)}` : ""}`,
        chainLine(t),
      );
      const d = derivation(t);
      if (d) lines.push(d);
      if (r.deviation) {
        deviations++;
        const d = r.deviation;
        lines.push(`    ⇄ static would pick ${d.static} — learned picked ${d.chosen} (score ${d.score.toFixed(3)} n=${d.n} vs ${d.staticScore.toFixed(3)})`);
      } else if (dispatchProfile !== profile && profile) {
        // learned off: the row above already names the static dispatch pick; the preview keeps its
        // value by naming what learned routing WOULD have picked instead (same scores, same shape).
        const pv = route(t, cfg, channels, profile, undefined, undefined, undefined, g.tasks);
        if (pv.deviation) {
          deviations++;
          const d = pv.deviation;
          lines.push(`    ⇄ learned would pick ${d.chosen} (score ${d.score.toFixed(3)} n=${d.n} vs ${d.staticScore.toFixed(3)}) — routing.learned: off keeps the static pick`);
        }
      }
    } catch (e) {
      if (!(e instanceof RoutingError)) throw e;
      const msg = `${e.message}${exclusionReason(e.message)}`;
      lines.push(`  ${t.id.padEnd(6)} ${t.shape.padEnd(10)} !! ${msg}`, chainLine(t));
      const d = derivation(t);
      if (d) lines.push(d);
      lints.push(`${t.id}: unroutable — ${msg}`);
      row = { ...base, blocked: msg };
      if (!settled) stuck.push(t.id);
    }
    // Outside the catch: a callback's throw (a RoutingError included) propagates, never an unroutable row.
    opts.onTask?.(row);
    for (const advisory of oracleAdvisories.get(t.id) ?? []) lines.push(`    ! ${advisory}`);
  }
  const inputWarnings = inputFindings.filter((finding) => finding.severity === "warn");
  if (inputWarnings.length) {
    lines.push("", "input warnings:", ...inputWarnings.map((finding) => `  ! ${finding.taskId}: ${finding.detail}`));
  }
  lines.push("", `est. cost (API LLM seats, rough): ~$${cost.toFixed(2)} + consult calls`);
  // VIS-04: summary only when a profile is active AND something deviates. Labeled by the switch — off = preview.
  if (profile && deviations) {
    lines.push(cfg.routing.learned === "off"
      ? `learned routing (preview — currently OFF): ${deviations}/${g.tasks.length} tasks would deviate from static (set routing.learned: on to adopt)`
      : `learned routing: ${deviations}/${g.tasks.length} tasks deviate from static (routing.learned: off to disable)`);
  }
  if (unlistedBy) lines.push("", `named tests: ${unlistedBy} names them only while it runs them, so a misspelled one shows during the run`);
  if (lints.length) lines.push("", "routing lints:", ...lints.map((l) => `  ! ${l}`));
  // v1.47 T3: advisory only — never blocks plan or --route-strict (run refuses on route().lints only)
  const windowLints = contextWindowLints(g.tasks, routed, cfg, cwd);
  if (windowLints.length) lines.push("", "context window lints:", ...windowLints.map((l) => `  ! ${l}`));
  // OBS-12/13/14/21 + OBS-76: advisory only — never blocks --route-strict (run refuses on routing lints only)
  const scopeLints = [...collateralLints(g.tasks, cwd), ...sourceScopeLints(g.tasks, cwd)];
  if (scopeLints.length) lines.push("", "scope lints:", ...scopeLints.map((l) => `  ! ${l}`));
  const permissionRows = [
    ...permissions("worker", pools.worker),
    ...permissions("judge", judgePool.ranked),
    ...permissions("review", reviewPool.ranked),
    ...permissions("consult", consultPool.ranked),
  ];
  if (permissionRows.length) lines.push("", "seat permissions:", ...permissionRows);
  if (stuck.length) {
    lines.push("", `not ready: ${stuck.length} of ${g.tasks.length} task${g.tasks.length === 1 ? "" : "s"} cannot start (${stuck.join(", ")}). The lines with !! say why.${cached ? "" : " This folder has no doctor results: run `tickmarkr doctor`."}`);
  }
  return stylizePlan(lines.join("\n"));
}

/** Row 598: the command a script or an agent gates on. It fails when a run would leave a task unstarted. */
export async function planCommand(argv: string[], cwd?: string, adapters?: WorkerAdapter[], opts: PlanOpts = {}): Promise<{ out: string; code: number; report: true }> {
  let ready = true;
  const onTask = (row: PlanTaskRow) => {
    if (row.blocked && !row.settled) ready = false;
    opts.onTask?.(row);
  };
  const out = await plan(argv, cwd, adapters, undefined, { ...opts, onTask });
  return { out, code: ready ? 0 : 1, report: true };
}

function extractClimb(event: Record<string, unknown>, taskShapeMap: Map<string, string>): { shape: string; fromTier: string; toTier: string } | undefined {
  if (event.event !== "tier-escalated") return undefined;
  const d = (event.data && typeof event.data === "object") ? (event.data as Record<string, unknown>) : {};
  const shape = (typeof d.shape === "string" && d.shape)
    || (typeof event.shape === "string" && event.shape)
    || (typeof event.taskId === "string" ? taskShapeMap.get(event.taskId) : undefined)
    || (typeof d.taskId === "string" ? taskShapeMap.get(d.taskId) : undefined);

  if (!shape) return undefined;

  const beforeAssignment = (d.beforeAssignment && typeof d.beforeAssignment === "object") ? (d.beforeAssignment as Record<string, unknown>) : undefined;
  const afterAssignment = (d.afterAssignment && typeof d.afterAssignment === "object") ? (d.afterAssignment as Record<string, unknown>) : undefined;

  let fromTier = (typeof d.fromTier === "string" && d.fromTier)
    || (typeof d.from === "string" && d.from)
    || (typeof d.tierBefore === "string" && d.tierBefore)
    || (typeof d.before === "string" && d.before)
    || (typeof d.previousTier === "string" && d.previousTier)
    || (typeof event.fromTier === "string" && event.fromTier)
    || (typeof event.from === "string" && event.from)
    || (typeof beforeAssignment?.tier === "string" && beforeAssignment.tier);

  let toTier = (typeof d.toTier === "string" && d.toTier)
    || (typeof d.to === "string" && d.to)
    || (typeof d.tierAfter === "string" && d.tierAfter)
    || (typeof d.after === "string" && d.after)
    || (typeof d.nextTier === "string" && d.nextTier)
    || (typeof d.tier === "string" && d.tier)
    || (typeof event.toTier === "string" && event.toTier)
    || (typeof event.to === "string" && event.to)
    || (typeof afterAssignment?.tier === "string" && afterAssignment.tier);
  if (!fromTier || !toTier) {
    const text = [d.details, d.message, d.reason, d.summary, d.provenance].filter((s) => typeof s === "string").join(" ");
    const m = /\b(cheap|mid|frontier)\s+to\s+(cheap|mid|frontier)\b/i.exec(text);
    if (m) {
      fromTier = fromTier || m[1].toLowerCase();
      toTier = toTier || m[2].toLowerCase();
    }
  }

  if (!fromTier || !toTier) return undefined;

  return { shape, fromTier, toTier };
}

function tierEscalationAdvisories(cwd: string, cfg: TickmarkrConfig, graphTasks: readonly Task[]): string[] {
  const runsRoot = join(cwd, stateDirName(cwd), "runs");
  if (!existsSync(runsRoot)) return [];

  let candidateRunIds: string[];
  try {
    candidateRunIds = readdirSync(runsRoot)
      .filter((d) => d.startsWith("run-") && existsSync(join(runsRoot, d, "journal.jsonl")))
      .sort();
  } catch {
    return [];
  }

  const cursor = readProfileCursor(cwd);
  if (cursor) candidateRunIds = candidateRunIds.filter((id) => id > cursor);

  const windowRunIds = candidateRunIds.slice(-RUNS_WINDOW);
  if (!windowRunIds.length) return [];

  // Leg-2 T5 (OBS-971): task ids restart at T1 every spec, so a shape lookup is only valid against the
  // graph the run actually executed. Fallback to the current graph only when the run left no snapshot.
  const currentShapeMap = new Map<string, string>(graphTasks.map((t) => [t.id, t.shape]));

  const numDistinct = windowRunIds.length;
  const ascIndex = new Map(windowRunIds.map((id, i) => [id, i]));
  const halfLife = cfg.routing.learnedTuning?.halfLifeRuns ?? HALF_LIFE_RUNS;

  const shapeClimbs = new Map<string, {
    fromTier: string;
    toTier: string;
    runs: Set<string>;
    weighted: number;
  }>();

  for (const runId of windowRunIds) {
    const journalPath = join(runsRoot, runId, "journal.jsonl");
    let lines: string[];
    try {
      lines = readFileSync(journalPath, "utf8").split("\n");
    } catch {
      continue;
    }

    let taskShapeMap = currentShapeMap;
    const runGraphPath = join(runsRoot, runId, "graph.json");
    if (existsSync(runGraphPath)) {
      try {
        const runGraph = JSON.parse(readFileSync(runGraphPath, "utf8"));
        if (Array.isArray(runGraph.tasks)) {
          taskShapeMap = new Map<string, string>();
          for (const rt of runGraph.tasks) {
            if (typeof rt?.id === "string" && typeof rt?.shape === "string") taskShapeMap.set(rt.id, rt.shape);
          }
        }
      } catch {
        // unreadable snapshot: fall back to the current graph
      }
    }

    const runClimbedShapes = new Map<string, { fromTier: string; toTier: string }>();

    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const event = parsed as Record<string, unknown>;
      if (event.event !== "tier-escalated") continue;

      const climb = extractClimb(event, taskShapeMap);
      if (climb) {
        runClimbedShapes.set(climb.shape, { fromTier: climb.fromTier, toTier: climb.toTier });
      }
    }

    const age = numDistinct - 1 - ascIndex.get(runId)!;
    const w = decayWeight(age, halfLife);

    for (const [shape, { fromTier, toTier }] of runClimbedShapes) {
      let entry = shapeClimbs.get(shape);
      if (!entry) {
        entry = { fromTier, toTier, runs: new Set(), weighted: 0 };
        shapeClimbs.set(shape, entry);
      }
      const tierRank = (t: string): number => (t in TIER_RANK ? TIER_RANK[t as keyof typeof TIER_RANK] : 0);
      if (tierRank(toTier) > tierRank(entry.toTier)) {
        entry.toTier = toTier;
      }
      entry.runs.add(runId);
      entry.weighted += w;
    }
  }

  const advisories: string[] = [];
  for (const shape of [...shapeClimbs.keys()].sort()) {
    const info = shapeClimbs.get(shape)!;
    const climbedRuns = info.runs.size;
    const totalRuns = numDistinct;
    const weightVal = Number.isInteger(info.weighted) ? info.weighted : Number(info.weighted.toFixed(2));
    advisories.push(
      `${shape}: climbed from ${info.fromTier} to ${info.toTier} in ${climbedRuns} of ${totalRuns} runs (weighted ${weightVal}) — consider routing.floors.${shape}: ${info.toTier}`,
    );
  }

  return advisories;
}
