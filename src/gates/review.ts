import { describeTimeout } from "../run/host-interruption.js";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Assignment, type AuthHealth, type BillingChannel, channelKey, modelAuthed, seatCommandContext, shq, type WorkerAdapter } from "../adapters/types.js";
import {
  criticalPathHits, DEFAULT_DIFF_CAP, DEFAULT_REVIEW_CRITICAL_PATHS, declaredReviewPolicy,
  isReviewLeafPath, raiseReviewPolicy, type ReviewPolicy, REVIEW_VERSION_MIRRORS,
  type TickmarkrConfig, TIER_RANK, type Tier,
} from "../config/config.js";
import { filesGlob } from "../graph/files-glob.js";
import { renderAcceptanceItem, type Task, TIERS } from "../graph/schema.js";
import { getAdapter, invalidConfiguredModels, readDoctor } from "../adapters/registry.js";
import { claudeGatewayHost } from "../adapters/claude-code.js";
import { confirmedClaudeProxy, proxiedClaudeVendor } from "../adapters/cliproxy.js";
import { HcReadUnavailableError } from "../drivers/hc-client.js";
import { shGit, shGitOk } from "../run/git.js";
import { trustedCommonDir } from "../run/git-trust.js";
import { carryReviewFindings, isDeferredFinding, observedReviewFingerprints, reviewFingerprintMatches, structuredFindings, type StructuredFinding, UNIDENTIFIED } from "../run/journal.js";
import { redactSecrets } from "../run/redact.js";
import { exclusionCollector, modelProvider, observedSeat } from "../route/preference.js";
import { carriedAuthorVendors, effectiveReviewPool, modelId, resolveSeats, reviewPreferenceFallback, unresolvedAuthorKeys } from "../route/seat-resolver.js";
import { resolveStateDir, stampStructuredInfra } from "./cache.js";
import { appendAnchoredReview, COMPLETION_FAKING_CHECKLIST, dewrapPaneVerdict, extractVerdictJson, generateVerdictNonce, type GateVia, parseAnchoredComments, reviewResponseExample, runLlmDetailed, SeatLaunchError, verdictNonceLine, withoutReviewExampleEcho } from "./llm.js";
import type { GateResult } from "./types.js";
import { reviewCostSection } from "./test-cost.js";
import { classifyVerdictCause, type ReviewActivityTimeout, type VerdictUnparseableCause } from "./verdict-cause.js";
import { renderRulingsSection, type RuledTask } from "../run/rulings.js";
import {
  captureDiffCapFor,
  measureArtifactDiff,
  resolveDataFixtures,
  reviewableLogicDiff,
  type DataFixtureAdmission,
  type ArtifactDiffMeasurement,
  type ArtifactDiffSection,
} from "./artifact-manifest.js";
import { quoteGitPath } from "./git-paths.js";

export {
  isProtectedEvidence,
  PROTECTED_EVIDENCE_PREFIXES,
  REGENERABLE_CAPTURE_PATHS,
  setAsideReceiptPath,
  setAsideRegenerableCaptures,
} from "./artifact-manifest.js";

export type ReviewSeverity = "material" | "minor";

// v1.70 T5 (review-convergence): one classified finding. Only `material` findings block approval;
// `minor` findings never block. `defer` is the reviewer's channel for a concern it saw but chose not
// to block on — a deferred finding never blocks and MUST carry a `rationale`, which is recorded in the
// gate details rather than silently dropped.
export interface ReviewFinding {
  note: string;
  severity: ReviewSeverity;
  defer?: boolean;
  rationale?: string;
  /** Exact command or test body the reviewer executed. */
  reproducer?: string;
  /** Copy an id from the top-level reraised list to identify this restatement. */
  reraised?: string;
}

// `approve`/`issues` is the legacy flat shape (every issue blocks). `findings` is the classified shape;
// a verdict carrying it is decided by severity and the advisory `approve` flag is ignored for the gate.
export interface ReviewVerdict {
  approve?: boolean;
  resolved?: string[];
  reraised?: string[];
  issues?: string[];
  findings?: ReviewFinding[];
  comments?: Array<{ path: string; line: number; body: string }>;
}

interface ReviewDecision {
  pass: boolean;
  headline: string;
  lines: string[];
  findingLines: string[];
  blocking: boolean;
  inconsistent: boolean;
  malformedRows: number;
  reproducers: Array<{ note: string; text: string }>;
}

// legacy flat `issues` shape — every issue blocks; the approve flag must agree with the list.
function classifyReviewIssues(approve: boolean, issues: unknown[]): ReviewDecision {
  const inconsistencies: string[] = [];
  issues.forEach((issue, i) => {
    if (typeof issue !== "string") inconsistencies.push(`review verdict inconsistent: issues[${i}] must be a string`);
  });
  if (approve && issues.length) {
    inconsistencies.push("review verdict inconsistent: approve=true requires issues to be empty");
  } else if (!approve && !issues.length) {
    inconsistencies.push("review verdict inconsistent: approve=false requires at least one issue");
  }
  const pass = approve === true && inconsistencies.length === 0;
  const valid = issues.filter((issue): issue is string => typeof issue === "string");
  const findingLines = valid.map((issue) => `- ${issue}`);
  const lines = [...findingLines];
  lines.push(...inconsistencies);
  return { pass, headline: pass ? "approved" : approve ? "approval rejected" : "requested changes", lines,
    findingLines, blocking: valid.length > 0, inconsistent: inconsistencies.length > 0, malformedRows: issues.length - valid.length, reproducers: [] };
}

// v1.70 T5: classified findings — only material (non-deferred) findings block approval. Deferred
// findings carry their rationale into the details (never dropped). A malformed row is diagnostic
// evidence of a protocol failure, never blocking content or a finding to hand to a repair worker.
function classifyReviewFindings(findings: unknown[]): ReviewDecision {
  const inconsistencies: string[] = [];
  const lines: string[] = [];
  let material = 0;
  let deferred = 0;
  let malformedRows = 0;
  const reproducers: ReviewDecision["reproducers"] = [];
  findings.forEach((f, i) => {
    if (!f || typeof f !== "object") {
      inconsistencies.push(`review finding inconsistent: findings[${i}] must be an object`);
      malformedRows++;
      return;
    }
    const before = inconsistencies.length;
    const { note, severity, defer, rationale, reproducer } = f as Record<string, unknown>;
    if (typeof note !== "string") inconsistencies.push(`review finding inconsistent: findings[${i}].note must be a string`);
    if (severity !== "material" && severity !== "minor") inconsistencies.push(`review finding inconsistent: findings[${i}].severity must be "material" or "minor"`);
    if (defer !== undefined && typeof defer !== "boolean") inconsistencies.push(`review finding inconsistent: findings[${i}].defer must be a boolean`);
    if ("reproducer" in f && typeof reproducer !== "string") inconsistencies.push(`review finding inconsistent: findings[${i}].reproducer must be a string`);
    const isDeferred = defer === true;
    if (isDeferred && (typeof rationale !== "string" || !rationale.trim())) {
      inconsistencies.push(`review finding inconsistent: deferred findings[${i}] requires a rationale`);
    }
    if (inconsistencies.length > before) {
      malformedRows++;
      return;
    }
    if (severity === "material" && !isDeferred) {
      material++;
      if (typeof reproducer === "string" && reproducer.length) reproducers.push({ note: note as string, text: reproducer });
    }
    if (isDeferred) deferred++;
    const label = isDeferred ? `deferred/${severity ?? "?"}` : String(severity ?? "?");
    const why = isDeferred && typeof rationale === "string" ? ` — rationale: ${rationale}` : "";
    lines.push(`- [${label}] ${typeof note === "string" ? note : JSON.stringify(note)}${why}`);
  });
  const pass = material === 0 && inconsistencies.length === 0;
  const findingLines = [...lines];
  lines.push(...inconsistencies);
  const headline = pass
    ? deferred ? `approved (${deferred} deferred)` : "approved"
    : `requested changes (${material} material)`;
  return { pass, headline, lines, findingLines, blocking: material > 0,
    inconsistent: inconsistencies.length > 0, malformedRows, reproducers };
}

/** Keep the reviewer's bytes through the last complete Unicode character within the cap. */
function cappedReproducer(text: string): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= 4096) return text;
  let prefix = "";
  let used = 0;
  for (const character of text) {
    used += Buffer.byteLength(character, "utf8");
    if (used > 4096) break;
    prefix += character;
  }
  return `${prefix}\n… reproducer cut at 4096 of ${bytes} bytes`;
}

// OBS-48: cap on zero-context diff bytes (git diff -U0), not context-padded full diff — scattered
// one-line hunks no longer trip at ~370 diff-bytes per changed line. Full diff still goes to the judge.
const DIFF_CAP_REMEDY = "split the task, or raise gates.diffCap";

/**
 * The paths this task's diff ACTUALLY touched. `-z` so a path carrying spaces or non-ASCII bytes is
 * never mangled by git's quoting, `--no-renames` so a rename reports BOTH sides: a file renamed OUT of
 * the leaf class must be visible to the promotion test, and rename detection would hide the old side.
 */
export async function changedPaths(worktree: string, baseRef: string, headRef = "HEAD"): Promise<string[]> {
  const out = await shGitOk(`git diff --name-only --no-renames -z ${shq(`${baseRef}..${headRef}`)} --`, worktree);
  // Row 575: NUL-delimited names are exact; a name may begin or end with whitespace.
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

/**
 * A root manifest is a version MIRROR only when the bump is all it changed. `package.json` carries the
 * gate commands and the dependency set, so a diff that moves `scripts` or `dependencies` is executable
 * behaviour wearing a leaf-class path — the one thing a path predicate can never see for itself. Every
 * added or removed line must be a `"version":` line (a lockfile bump rewrites several of them); a
 * manifest whose diff cannot be read at all fails closed, out of the class.
 */
const VERSION_FIELD_LINE_RE = /^[+-]\s*"version":\s*"[^"]*",?\s*$/;

export async function mirrorsVersionOnly(worktree: string, baseRef: string, path: string, headRef = "HEAD"): Promise<boolean> {
  let diff: string;
  try {
    diff = await shGitOk(`git diff --full-index -U0 ${shq(`${baseRef}..${headRef}`)} -- ${shq(path)}`, worktree);
  } catch {
    return false;
  }
  const changed = diff.split("\n").filter((l) => /^[+-]/.test(l) && !/^(?:\+\+\+|---)/.test(l));
  return changed.length > 0 && changed.every((l) => VERSION_FIELD_LINE_RE.test(l));
}

export type TaskDiffMeasurement = {
  readonly full: string;
  readonly forCap: string;
  /** Strict-cap UTF-8 bytes left after capture payloads become receipts. */
  readonly logicBytes: number;
  /** UTF-8 bytes withheld by those receipts and charged to the larger cap. */
  readonly captureBytes: number;
  readonly classifications: readonly ArtifactDiffSection[];
  readonly fullMeasurement: ArtifactDiffMeasurement;
  readonly capMeasurement: ArtifactDiffMeasurement;
  readonly incremental?: Pick<TaskDiffMeasurement, "full" | "logicBytes" | "captureBytes">;
};

async function readTaskPatch(
  worktree: string, base: string, head: string, files: readonly string[],
  fixtures: ReadonlyMap<string, DataFixtureAdmission>, fixturePolicy: boolean, incremental = false,
): Promise<TaskDiffMeasurement> {
  // --full-index: abbreviated index lines vary with object-store density, so two measurements of
  // the same diff could disagree by a few bytes between invocations (CI-only red, release 1.89.0).
  const matched = files.length ? (await changedPaths(worktree, base, head)).filter(filesGlob([...files])) : [];
  // Literal exclusions project only the object-proven paths out of the patch. Git still renders every
  // other path normally, including the source-side removal of an edited move into a fixture directory.
  const exclusions = [...fixtures.keys()].map((path) => `:(top,exclude,literal)${path}`);
  const pathspec = [...matched, ...exclusions].map(shq).join(" ");
  const pathArgs = pathspec ? ` -- ${pathspec}` : fixturePolicy ? " --" : "";
  const gitDiff = fixturePolicy
    ? "git --no-replace-objects diff --no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/ --dst-prefix=b/ --full-index"
    : "git diff --full-index";
  const range = shq(`${base}..${head}`);
  const [rawFull, rawForCap] = files.length && matched.length === 0 ? ["", ""] : await Promise.all([
    shGitOk(`${gitDiff} ${range}${pathArgs}`, worktree),
    shGitOk(`${gitDiff} -U0 ${range}${pathArgs}`, worktree),
  ]);
  const receipts = incremental ? undefined : fixtures;
  const fullMeasurement = measureArtifactDiff(rawFull, undefined, receipts);
  const capMeasurement = measureArtifactDiff(rawForCap, undefined, receipts);
  return {
    full: fullMeasurement.rendered,
    forCap: capMeasurement.rendered,
    logicBytes: Buffer.byteLength(reviewableLogicDiff(capMeasurement.rendered), "utf8"),
    captureBytes: capMeasurement.captureBytes,
    classifications: capMeasurement.sections,
    fullMeasurement,
    capMeasurement,
  };
}

export async function fetchTaskDiff(
  worktree: string, baseRef: string, files: readonly string[] = [], headRef = "HEAD",
  policy: { readonly globs?: readonly string[]; readonly reviewedCommit?: string; readonly includeIncremental?: boolean } = {},
): Promise<TaskDiffMeasurement> {
  const globs = policy.globs ?? [];
  const fixturePolicy = globs.length > 0;
  if (!fixturePolicy && !policy.reviewedCommit) return readTaskPatch(worktree, baseRef, headRef, files, new Map(), false);

  const refs = [...new Set(policy.reviewedCommit ? [baseRef, headRef, policy.reviewedCommit] : [baseRef, headRef])];
  const commits = new Map(await Promise.all(refs.map(async (ref) => [ref, await pinDiffCommit(worktree, ref)] as const)));
  const base = commits.get(baseRef)!;
  const head = commits.get(headRef)!;
  const reviewed = policy.reviewedCommit ? commits.get(policy.reviewedCommit) : undefined;
  // R199 / NOTES (DATA FIXTURE): resolve newness over the whole base and head trees once. Review and
  // acceptance with a fixture policy use the same whole-range patch and cap, including scope deviations.
  const fixtures = await resolveDataFixtures(worktree, base, head, globs, reviewed);
  const patchFiles = fixturePolicy ? [] : files;
  const full = await readTaskPatch(worktree, base, head, patchFiles, fixtures, fixturePolicy);
  if (!reviewed || policy.includeIncremental === false) return full;
  const incremental = await readTaskPatch(worktree, reviewed, head, patchFiles, fixtures, fixturePolicy, true);
  return { ...full, incremental };
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function pinDiffCommit(worktree: string, ref: string): Promise<string> {
  if (COMMIT_ID.test(ref)) return ref;
  const commit = (await shGitOk(`git --no-replace-objects rev-parse --verify --end-of-options ${shq(`${ref}^{commit}`)}`, worktree)).trim();
  if (!COMMIT_ID.test(commit)) throw new Error("Git did not resolve the diff subject to a commit id");
  return commit;
}

export async function pinTaskDiffSubject(worktree: string, baseRef: string, headRef = "HEAD") {
  const baseCommit = pinDiffCommit(worktree, baseRef);
  const [base, head] = await Promise.all([baseCommit, baseRef === headRef ? baseCommit : pinDiffCommit(worktree, headRef)]);
  return { base, head };
}

export async function readReviewedDiffCommit(worktree: string, commit?: string): Promise<string | undefined> {
  if (!commit || !COMMIT_ID.test(commit)) return undefined;
  const object = await shGit(`git --no-replace-objects cat-file -t ${commit}`, worktree);
  return object.code === 0 && object.stdout.trim() === "commit" ? commit : undefined;
}

export function checkDiffCap(gate: string, measured: number, cap: number, prefix = ""): GateResult | null {
  if (measured <= cap) return null;
  return stampStructuredInfra({
    gate,
    pass: false,
    details: prefix + `diff exceeds verifiable cap (${measured} > ${cap}) — ${DIFF_CAP_REMEDY}`,
    meta: {
      park: "diff-cap",
      parkKind: "diff-cap",
      measuredBytes: measured,
      permittedBytes: cap,
      measured,
      permitted: cap,
    },
  });
}

/** Apply the strict reviewable-logic cap and the finite, larger capture cap independently. */
export function checkTaskDiffCaps(
  gate: string,
  measured: Pick<TaskDiffMeasurement, "logicBytes" | "captureBytes">,
  logicCap: number,
  prefix = "",
): GateResult | null {
  const logicFail = checkDiffCap(gate, measured.logicBytes, logicCap, prefix);
  if (logicFail) return logicFail;
  const captureCap = captureDiffCapFor(logicCap);
  if (measured.captureBytes <= captureCap) return null;
  return stampStructuredInfra({
    gate,
    pass: false,
    details: prefix
      + `captured artifact diff exceeds verifiable capture cap (${measured.captureBytes} > ${captureCap}) — ${DIFF_CAP_REMEDY}`,
    meta: {
      park: "diff-cap",
      parkKind: "diff-cap",
      measuredBytes: measured.captureBytes,
      permittedBytes: captureCap,
      measured: measured.captureBytes,
      permitted: captureCap,
    },
  });
}

// C-12: a reviewer is excluded for garbage only on the typed malformed-verdict flag. A material finding whose
// prose mentions the word "unparseable" is a delivered verdict; matching the prose dropped T7's only reviewer.
export function isGarbageReview(result: GateResult): result is GateResult & { meta: { reviewer: string } } {
  return result.gate === "review" && !result.pass && result.meta?.unparseable === true
    && typeof result.meta?.reviewer === "string";
}

export function isDiffCapPark(result: GateResult): boolean {
  return result.pass === false
    && result.meta?.parkKind === "diff-cap"
    && /diff exceeds verifiable (?:capture )?cap/i.test(result.details);
}

// ponytail: single policy hook for callers after runGates — skips the escalation ladder on diff-cap trips.
export function diffCapParkReason(results: GateResult[]): string | null {
  return results.find(isDiffCapPark)?.details ?? null;
}

// FLEET-05: canonical model identity = the segment after the last "/". Provider-prefixed ids name ONE
// base model behind two harnesses (zai-coding-plan/glm-5.2, zai/glm-5.2 → "glm-5.2"); vendor alone (mixed vs
// zhipu) is not a diversity signal. Suffix-stripping over-excludes only if two genuinely different
// models share a bare suffix — that errs fail-closed, acceptable per "gates never trust". Row 367 R1:
// it lives beside the reviewer ranking in the seat resolver, not as a global identity concept.
export { carriedAuthorVendors, modelId, modelProvider };

/**
 * One function decides whether a reviewer's `resolved` or `reraised` id names a carried fingerprint,
 * comparing both sides with every whitespace run removed (`s.replace(/\s+/g, "")`).
 */
export function matchClosureId(candidate: unknown, fingerprint: string): boolean;
export function matchClosureId(candidate: unknown, fingerprints: Iterable<string | StructuredFinding>): string | undefined;
export function matchClosureId(candidate: unknown, target: string | Iterable<string | StructuredFinding>): boolean | string | undefined {
  if (typeof candidate !== "string") return typeof target === "string" ? false : undefined;
  // OBS-1068: the brief's copy block printed each id as `Fingerprint: <id>` and told the seat to copy
  // it EXACTLY — three faithful approvals in one run were discarded as closure-mismatch. A leading
  // `Fingerprint:` label is the brief's own wording, never the reviewer's id; strip it before comparing.
  if (typeof target === "string") {
    return reviewFingerprintMatches(candidate, target);
  }
  const matches = [...target].filter((finding) => {
    const ids = typeof finding === "string" ? [finding] : observedReviewFingerprints(finding);
    return ids.some((id) => reviewFingerprintMatches(candidate, id));
  });
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  return typeof match === "string" ? match : match.fingerprint;
}

/**
 * Validates closure ids in a review verdict: membership, duplication, and coverage of every prior id
 * all route through matchClosureId.
 */
export function isReviewClosureInvalid(
  v: Pick<ReviewVerdict, "resolved" | "reraised"> | null | undefined,
  priorIds: ReadonlySet<string> | readonly (string | StructuredFinding)[],
): boolean {
  const priors = priorIds instanceof Set ? priorIds : new Set(priorIds);
  const closureLists = [v?.resolved, v?.reraised];
  const allCandidateIds = closureLists.flatMap((list) => Array.isArray(list) ? list : []);
  return !!v && (priors.size > 0 || closureLists.some((list) => list !== undefined)) && (
    closureLists.some((list) => !Array.isArray(list) || list.some((id) => !matchClosureId(id, priors)))
    || new Set(allCandidateIds.map((id) => matchClosureId(id, priors) ?? id)).size !== allCandidateIds.length
    || [...priors].some((id) => !allCandidateIds.some((candidate) => matchClosureId(candidate, priors) === (typeof id === "string" ? id : id.fingerprint)))
  );
}

/**
 * OBS-1013 add.3: the reviewer ECHOED closure ids and at least one matches no carried fingerprint —
 * it answered about the materials and missed the id (a retyped, truncated or paraphrased fingerprint).
 * That is a no-verdict about the carried work (re-route), not a parse defect. A verdict that omits a
 * list, carries a non-string or duplicates an id stays malformed: its shape, not its ids, is wrong.
 */
export function isReviewClosureMismatch(
  v: Pick<ReviewVerdict, "resolved" | "reraised"> | null | undefined,
  priorIds: ReadonlySet<string> | readonly (string | StructuredFinding)[],
): boolean {
  if (!v || !Array.isArray(v.resolved) || !Array.isArray(v.reraised)) return false;
  const ids = [...v.resolved, ...v.reraised];
  if (!ids.every((id) => typeof id === "string")) return false;
  const priors = priorIds instanceof Set ? priorIds : new Set(priorIds);
  return ids.some((id) => matchClosureId(id, priors) === undefined);
}

export type ReviewerFloorCause = "author-tier" | "task-floor" | "config" | "prior-reviewer";

/**
 * RF-1 (OBS-922 add.2/3): the tier a reviewer must meet is the maximum of the author's tier, the
 * resolved task floor, a configured `review.floor` tier and, on a second round or a retry, the prior
 * reviewer's tier. The cause names the input that reached the maximum (earlier inputs win a tie, so a
 * floor the author's tier already satisfies is attributed to the author).
 */
export function resolveReviewerFloor(
  authorTier: Tier,
  taskFloor?: Tier,
  configFloor?: Tier,
  priorReviewerTier?: Tier,
): { floor: Tier; cause: ReviewerFloorCause } {
  const inputs: [Tier | undefined, ReviewerFloorCause][] = [
    [authorTier, "author-tier"], [taskFloor, "task-floor"], [configFloor, "config"], [priorReviewerTier, "prior-reviewer"],
  ];
  let best: { floor: Tier; cause: ReviewerFloorCause } = { floor: authorTier, cause: "author-tier" };
  for (const [tier, cause] of inputs) {
    if (tier !== undefined && TIER_RANK[tier] > TIER_RANK[best.floor]) best = { floor: tier, cause };
  }
  return best;
}

/** A prior reviewer of THIS task: a channel key, or a journaled row's key plus the tier it was DISPATCHED at. */
export type PriorReviewer = string | { reviewer: string; tier?: unknown };

/**
 * The highest tier among the task's prior reviewers — the prior reviewer's tier for RF-1. A recorded
 * dispatch tier is historical evidence and wins over the current pool; an unrecorded one falls back to
 * the seat's channel; a seat neither establishes (it left the pool on resume, or the journal holds
 * garbage) holds frontier — fail closed, never silently dropped.
 */
export function priorReviewerTier(channels: BillingChannel[], priorReviewers: readonly PriorReviewer[] = []): Tier | undefined {
  let top: Tier | undefined;
  for (const p of priorReviewers) {
    const key = typeof p === "string" ? p : p.reviewer;
    const seen = (typeof p === "string" ? undefined : p.tier) ?? channels.find((ch) => channelKey(ch) === key)?.tier;
    const tier: Tier = (TIERS as readonly unknown[]).includes(seen) ? seen as Tier : "frontier";
    if (top === undefined || TIER_RANK[tier] > TIER_RANK[top]) top = tier;
  }
  return top;
}

/**
 * The task floor is the higher of routingHints.floor and the mode-compiled routing.floors[shape],
 * matching the router's resolvedFloor. With no shape, only the task hint applies to this input.
 * The gate combines it with the author tier, review.floor (a tier — `worker` names none) and the seats
 * the caller names as THIS TASK's prior reviewers (earlier rounds' seats, a flaked seat). Eligibility
 * exclusions are NOT evidence — a retry bans a flaked seat's whole adapter, and those sibling channels
 * never reviewed — and neither is the run-scoped LRU rotation history, which names unrelated tasks' seats.
 */
export function gateReviewerFloor(
  task: Partial<Pick<Task, "routingHints" | "shape">>, cfg: TickmarkrConfig, author: Assignment, channels: BillingChannel[],
  priorReviewers: readonly PriorReviewer[] = [],
): { floor: Tier; cause: ReviewerFloorCause } {
  const hint = task.routingHints?.floor;
  const shapeFloor = task.shape && cfg.routing.floors[task.shape];
  const taskFloor = hint && (!shapeFloor || TIER_RANK[hint] >= TIER_RANK[shapeFloor]) ? hint : shapeFloor;
  return resolveReviewerFloor(
    author.tier, taskFloor, cfg.review.floor === "worker" ? undefined : cfg.review.floor,
    priorReviewerTier(channels, priorReviewers),
  );
}

interface ReviewClosureProvenance {
  reviewer: string;
  verdictLine: number;
  subject: string;
  reviewedCommit: string;
  findings: readonly StructuredFinding[];
}

export type ReviewClosure = ReviewClosureProvenance | { reason: string };

interface ReviewPick {
  poolMember: string;
  rotationSeat: number;
  rotationCount: number;
  reason: string;
  fallbackReason?: string;
}

interface ReviewClosurePick {
  reviewer?: string;
  closureReviewer?: string;
  verdictLine?: number;
  subject?: string;
  kept: boolean;
  reason: string;
}

interface ReviewGateOptions {
  authorChannels?: readonly BillingChannel[];
  closure?: ReviewClosure;
  head?: string;
  retired?: () => readonly string[];
  onPick?: (decision: ReviewClosurePick, pick?: ReviewPick) => void | Promise<void>;
  onCeiling?: (reviewer: string, ceilingMs: number) => void;
}

// The resolver already refused this seat. Explain the refusal without giving diagnostics
// any say in eligibility or changing which seat the ordinary ladder picks.
function closureSeatBlocker(
  key: string, channels: BillingChannel[], authors: readonly string[], authorVendors: ReadonlySet<string>,
  floor: Tier, exclude: string[], retired: readonly string[], demoted: ReadonlySet<string>,
): string {
  const seat = channels.find((channel) => channelKey(channel) === key);
  if (!seat) return "closure seat is unavailable in the live review pool";
  if (authorVendors.has(seat.vendor)) return `shares author vendor ${seat.vendor}`;
  if (!seat.vendor || seat.vendor === "unknown") return "closure seat has no known vendor";
  for (const author of authors) {
    const channel = channels.find((candidate) => channelKey(candidate) === author);
    if (!channel) return `cannot resolve author channel ${author}`;
    const provider = modelProvider(seat.model, seat.vendor);
    if (provider === modelProvider(channel.model, channel.vendor)) return `shares provider ${provider} with author ${author}`;
    if (modelId(seat.model) === modelId(channel.model)) return `shares base model ${modelId(seat.model)} with author ${author}`;
  }
  if (TIER_RANK[seat.tier] < TIER_RANK[floor]) return `below the live ${floor} review floor`;
  if (retired.includes(key)) return "closure seat is retired";
  if (demoted.has(key)) return "closure seat is demoted";
  if (exclude.includes(key)) return "closure seat is excluded from this pick";
  return "closure seat is ineligible under the live review resolver";
}

export function pickReviewer(
  author: Assignment,
  channels: BillingChannel[],
  exclude: string[] = [], // v1.1 failover: reviewer channels that already produced garbage for this task
  prefer: string[] = [], // v1.53 T2: review.prefer — reorders eligible channels, never changes eligibility
  floor?: Tier, // task/config/prior floor from the caller; the author's own tier is ALWAYS applied here (RF-1)
  history: string[] = [], // run-scoped picks, oldest to newest
  onSeat?: (seat: number, count: number) => void,
  demoted: ReadonlySet<string> = new Set(),
  // OBS-1033: vendors that authored a carried commit inside the accumulated diff — excluded for the round.
  excludeVendors: ReadonlySet<string> = new Set(),
  authors: readonly string[] = [channelKey(author)],
  medians?: ReadonlyMap<string, number>,
  closure?: { closure?: ReviewClosure; retired: readonly string[]; unavailable?: string; onPick?: (decision: ReviewClosurePick, pick?: ReviewPick) => void },
  cfg?: TickmarkrConfig,
  authorChannels?: readonly BillingChannel[],
): BillingChannel | null {
  // Row 367 R1 (D-2187): the review entry point of the one seat resolver. Every actual author resolves,
  // never a vendor guessed from an adapter id; RF-1 floors the reviewer at the author's tier; vendor,
  // resolved provider (OBS-946) and base model must all differ from every author, and that diversity
  // filter runs BEFORE preference ranking, so prefer cannot resurrect an excluded channel.
  const provenance = closure?.closure;
  const prior = provenance && "reviewer" in provenance ? provenance : undefined;
  const key = prior?.reviewer;
  const retired = closure?.retired ?? [];
  const retain = key && closure?.unavailable === undefined && !demoted.has(key) && !retired.includes(key) ? key : undefined;
  const { pick, seat, pickReason, ranked } = effectiveReviewPool({
    role: "review", cfg, pool: channels, prefer, author, authors, authorChannels, floor, exclude, history, demoted, excludeVendors, medians,
  }, retain);
  const reviewer = pick ? channelKey(pick) : undefined;
  const kept = retain !== undefined && reviewer === retain && !!pick?.vendor;
  let reason = provenance && "reason" in provenance ? provenance.reason : "no review-funded repair";
  if (prior) {
    reason = kept ? "kept lawful closure seat"
      : retain && ranked.some((c) => channelKey(c) === retain && c.vendor)
        ? "review.prefer orders another eligible reviewer first"
        : closure?.unavailable ?? closureSeatBlocker(prior.reviewer, channels,
          authors, excludeVendors, resolveReviewerFloor(author.tier, floor).floor, exclude, retired, demoted);
  }
  const decision = { reviewer, kept, reason, ...(prior ? {
    closureReviewer: prior.reviewer, verdictLine: prior.verdictLine, subject: prior.subject,
  } : {}) };
  if (pick && seat) {
    const fallbackReason = [prior && !kept ? `closure fallback from ${prior.reviewer}: ${reason}` : undefined,
      provenance && "reason" in provenance ? provenance.reason : undefined, reviewPreferenceFallback(pick, prefer, cfg)].filter(Boolean).join("; ");
    closure?.onPick?.(decision, { poolMember: channelKey(pick), rotationSeat: seat.seat, rotationCount: seat.count,
      reason: pickReason!, ...(fallbackReason ? { fallbackReason } : {}) });
    onSeat?.(seat.seat, seat.count);
  } else {
    closure?.onPick?.(decision);
  }
  return pick;
}

// OBS-196: the two observed unparseable causes are different defects — a cutoff/empty output is
// reviewer infrastructure dying mid-flight; a malformed verdict is a parse defect. Neither is
// evidence about the WORK, which is why run-gates retries the review, never the worker (OBS-193).
// OBS-1013 add.3: a parseable verdict whose closure ids match no carried fingerprint is a
// `closure-mismatch` — a no-verdict about the carried materials (infra: re-route), never a parse defect.
export type ReviewUnparseableCause = VerdictUnparseableCause | ReviewActivityTimeout | "launch-never-started" | "truncated" | "closure-mismatch" | "seat-launch-failed"
  // Row 417; D-2187 add.77: a reconnect-only stream (transport-death.ts), killed fast or ended so.
  | "transport";

/**
 * This shows the reviewer what the task DECLARED, never what the diff may actually reach. The diff
 * remains a separate stated input, so whether its touched paths fit the declaration stays a reviewer
 * judgement rather than a guarantee made by this renderer.
 */
export function renderDeclaredWriteScope(files: ReadonlyArray<string>): string {
  if (files.length === 0) {
    return "## Declared write scope\nUnrestricted: this task declared no write-scope patterns.";
  }
  return `## Declared write scope
The task DECLARED these write-scope patterns:
${files.map((path) => `- ${path}`).join("\n")}`;
}

// v2.6.8 T7: syntax only, never a filesystem glob. Explicit alternatives are finite at any count.
// ponytail: no expansion ceiling; the operator authors files[], so its product of alternatives is theirs to size.
const TEST_FILE_RE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Every finite, explicit `{a,b}` alternative of one entry, deduplicated; null when any part is not finite. */
function expandFiniteBraces(pattern: string): string[] | null {
  const open = pattern.indexOf("{");
  if (open < 0) return pattern.includes("}") ? null : [pattern];
  if (pattern.slice(0, open).includes("}")) return null;
  const cuts = [open];
  let depth = 0;
  for (let i = open; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "{") depth++;
    else if (c === "," && depth === 1) cuts.push(i);
    else if (c === "}" && --depth === 0) {
      if (cuts.length < 2) return null; // `{}`, `{a}`, `{1..3}`: no finite alternation
      cuts.push(i);
      const out = new Set<string>();
      for (let k = 0; k + 1 < cuts.length; k++) {
        const alt = pattern.slice(cuts[k]! + 1, cuts[k + 1]);
        const sub = alt ? expandFiniteBraces(pattern.slice(0, open) + alt + pattern.slice(i + 1)) : null;
        if (!sub) return null;
        for (const path of sub) out.add(path);
      }
      return [...out];
    }
  }
  return null; // unclosed brace
}

/**
 * The test files one files[] entry names explicitly. A wildcard, escape, malformed or empty brace, or
 * a path leaving the repository anywhere in the expansion grants nothing for the whole entry.
 */
function explicitSuitePaths(entry: string): string[] {
  const paths = expandFiniteBraces(entry);
  const explicit = paths?.every((path) => !/[*?[\]{}()!\\]/.test(path)
    && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."));
  return explicit ? paths!.filter((path) => TEST_FILE_RE.test(path)) : [];
}

/**
 * OBS-1020: the compiled goal is the contract. After `resume --graph-changed` the worktree's copy of
 * the spec is the pre-change text on the integration branch, so a reviewer that reads it grades a
 * superseded contract. The daemon's repository root is where specs and planning records are current.
 */
export function renderGoalSection(goal: string, repoRoot?: string): string {
  return `## Goal (authoritative — compiled from the sealed graph; the worktree's spec file may be stale after resume --graph-changed)
${goal}
${repoRoot ? `Specs and planning records are read in the daemon's repository root ${repoRoot} (its specs/ and .planning/), never this worktree's copies.` : ""}`;
}

/**
 * The daemon's repository root: the parent of the state dir the run's artifacts live under. Named
 * only when that state dir exists — a guessed one would send the reviewer to a path that holds nothing.
 */
function daemonRepoRoot(worktree: string, artifactDir?: string): string | undefined {
  try {
    const stateDir = resolveStateDir(worktree, artifactDir);
    return stateDir.endsWith("/.tickmarkr") && existsSync(stateDir) ? dirname(stateDir) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * OBS-1013 add.3: each carried id is printed ONCE, verbatim, inside a fenced block the reviewer can
 * copy; the notes follow in the same order. A reviewer that retyped a 600-byte id from prose lost
 * closure on a typo and that read as malformed — the block is what a closure list is copied from.
 */
export function renderPriorMaterials(priorMaterials: readonly StructuredFinding[]): string {
  const fingerprints = priorMaterials.map((finding, i) => {
    const observed = observedReviewFingerprints(finding);
    // E2 (T4 D-766): every finding is headed. A one-spelling finding left unheaded read as one more
    // spelling of the multi-spelling finding above it, so a faithful seat closed F1 alone.
    const heading = observed.length > 1 ? `Finding ${i + 1} (choose one observed spelling):\n` : `Finding ${i + 1}:\n`;
    return heading + observed.map((id) => `Fingerprint: ${id}`).join("\n");
  }).join("\n");
  return `## Prior materials this attempt must close
For each finding below, copy exactly ONE of its observed fingerprints into resolved or reraised.
Use only these observed spellings. For every findings entry that restates a reraised prior, whether at the same path or a new path, set its "reraised" field to the copied id; unrelated defects need separate entries.
The fingerprints appear once, in this block:
\`\`\`text
${fingerprints}
\`\`\`
${priorMaterials.map((finding, i) => `${i + 1}. ${finding.note}`).join("\n\n")}`;
}

/**
 * OBS-1052(2): a seat that lost the top of a long brief, or believed it had already filed its review,
 * answered in prose — and prose is no verdict. So the requirement, naming THIS call's nonce with a
 * valid example, is both the first and the last instruction of the brief. It is best-effort wording:
 * the parser stays the authority, and nothing here reads approval out of prose.
 */
export { reviewResponseExample } from "./llm.js";

export function reviewResponseRequirement(nonce: string): string {
  return `## Response requirement
Your reply must end with exactly ONE JSON object whose "nonce" is "${nonce}" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
${reviewResponseExample(nonce)}
This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "${nonce}". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.`;
}

/**
 * OBS-1195: the parent an anchored comment names in its own optional `finding` field — a 1-based
 * index into this verdict's findings, or a carried prior's id. A deferred entry or a resolved prior
 * settles the anchor; any other valid parent binds it open; anything else leaves it unbound.
 */
function anchorParent(
  binding: unknown,
  findings: unknown,
  priors: readonly StructuredFinding[],
  resolved: readonly (string | undefined)[],
): { settled?: "deferred" | "resolved"; parent?: string; entry?: string } {
  if (typeof binding === "number") {
    const entry = Array.isArray(findings) && Number.isInteger(binding) && binding >= 1 ? findings[binding - 1] as unknown : undefined;
    if (!entry || typeof entry !== "object" || typeof (entry as ReviewFinding).note !== "string") return {};
    return (entry as ReviewFinding).defer === true ? { settled: "deferred" } : { entry: (entry as ReviewFinding).note };
  }
  const prior = matchClosureId(binding, priors);
  if (prior === undefined) return {};
  return resolved.includes(prior) ? { settled: "resolved", parent: prior } : { parent: prior };
}

type ReviewSubject = RuledTask & {
  // A daemon round diagnoses from the same snapshot that admitted its channels, including
  // an uncached startup probe. Read retirements at the pick, after any promotion-time awaits.
  reviewFleet?: () => { health: Record<string, AuthHealth>; retired: readonly string[] };
};

const resumeAfterConfig = "resume after changing the config: a running daemon reads its config once";
const noAuthVerdict = "no model auth verdict — run tickmarkr doctor";

// Standalone verify reads a linked checkout's local doctor file first, then the common repo's.
function cachedReviewHealth(worktree: string, artifactDir?: string): Record<string, AuthHealth> | null {
  const root = daemonRepoRoot(worktree, artifactDir) ?? worktree;
  if (existsSync(join(worktree, ".tickmarkr", "doctor.json"))) return readDoctor(worktree);
  if (existsSync(join(root, ".tickmarkr", "doctor.json"))) return readDoctor(root);
  try { return readDoctor(dirname(trustedCommonDir(worktree))); } catch { return null; }
}

function reviewSeatBlockers(
  seat: BillingChannel, floor: Tier, cfg: TickmarkrConfig, health: Record<string, AuthHealth> | null,
  authExclusion: string | undefined, excluded: boolean, retired: boolean | undefined,
): string[] {
  const key = channelKey(seat);
  const blockers: string[] = [];
  if (TIER_RANK[seat.tier] < TIER_RANK[floor]) {
    blockers.push(`below the ${floor} floor — set tiers.${seat.adapter}.models.${seat.model}: ${floor}`);
  }
  const policy = exclusionCollector(seat, cfg.routing, "review");
  if (policy.some((d) => d.by === "allow")) blockers.push(`not in routing.allow — add ${key} to routing.allow.models`);
  for (const d of policy.filter((d) => d.by === "deny")) {
    blockers.push(`denied by routing.deny entry ${d.entry} — remove ${d.entry} from ${d.path}`);
  }
  const cli = health?.[seat.adapter];
  if (authExclusion || (health && !modelAuthed(cli, seat.model, cfg.routing.allowUnverifiedModels))) {
    const verdict = cli?.modelAuth?.[seat.model];
    if (verdict?.authed === false || (authExclusion && authExclusion !== noAuthVerdict)) {
      blockers.push(`probe failed — ${verdict?.reason ?? verdict?.probeError ?? verdict?.failure ?? verdict?.cause ?? authExclusion ?? "no reason recorded"}`);
    } else blockers.push(noAuthVerdict);
  }
  if (health && !cli?.installed) blockers.push(cli
    ? `${seat.adapter} CLI not installed — install it`
    : `${seat.adapter} CLI has no installation record — run tickmarkr doctor to check it`);
  else if (cli?.authed === false) blockers.push(`${seat.adapter} CLI not signed in — sign in`);
  if (invalidConfiguredModels(cfg, seat.adapter, cli).includes(seat.model)) {
    blockers.push(cli?.modelsHidden?.includes(seat.model) ? "hidden by its CLI" : "unlisted by its CLI");
  }
  if (cli?.servable && !cli.servable.includes(seat.model)) blockers.push("outside its CLI's servable list");
  if (excluded) {
    const state = retired === undefined ? "flaked or retired" : retired ? "retired" : "flaked";
    const action = retired === false ? "approve --recheck requests a fresh review" : "approve --recheck re-probes a retired seat";
    blockers.push(`${state} this run — ${action}`);
  }
  return blockers;
}

function missingVendorRemedy(
  adapters: WorkerAdapter[], cfg: TickmarkrConfig, health: Record<string, AuthHealth> | null,
  authors: BillingChannel[], floor: Tier,
): string {
  const vendors = [...new Set(authors.map((a) => a.vendor))].sort();
  const missing = `no configured review model has a vendor outside the author vendors (${vendors.join(", ")}). Add a model of another vendor`;
  let template: string | undefined;
  for (const adapter of adapters) {
    const cli = health?.[adapter.id];
    if (!cli?.installed) continue;
    const entry = cfg.tiers[adapter.id] ?? { vendor: adapter.vendor, channel: "sub", models: {} };
    const line = (vendor: string, model: string) => `${missing} — for ${vendor}, set tiers.${adapter.id}.models.${model}: ${floor}`;
    if (entry.vendor && entry.vendor !== "unknown" && !vendors.includes(entry.vendor)) template ??= line(entry.vendor, "<model>");
    for (const model of cli.servable ?? cli.models ?? []) {
      if (cli.modelsHidden?.includes(model) || entry.models[model]) continue;
      // Some CLIs serve several vendors. Check the channel the proposed tier line would
      // actually add, including a model override or the adapter's own vendor mapping.
      const tiers = { ...cfg.tiers, [adapter.id]: { ...entry, models: { ...entry.models, [model]: floor } } };
      const seat = adapter.channels({ ...cfg, tiers }).find((c) => c.model === model);
      if (seat && seat.vendor !== "unknown" && !vendors.includes(seat.vendor) && authors.every((a) =>
        modelId(a.model) !== modelId(model) && modelProvider(a.model, a.vendor) !== modelProvider(model, seat.vendor))) {
        return line(seat.vendor, model);
      }
    }
  }
  return template ?? missing;
}

// Row 557: each fresh result is stamped where produced, so its infra class comes from structured fields only.
export async function reviewGate(...args: Parameters<typeof reviewGateFresh>): Promise<GateResult> {
  return stampStructuredInfra(await reviewGateFresh(...args));
}

async function reviewGateFresh(
  task: ReviewSubject,
  worktree: string,
  baseRef: string,
  author: Assignment,
  channels: BillingChannel[],
  adapters: WorkerAdapter[],
  cfg: TickmarkrConfig,
  via?: GateVia,
  exclusions?: string[] | (() => string[]),
  // OBS-196: run dir for raw-output persistence on an unparseable verdict; absent (older callers,
  // direct tests) skips persistence and changes nothing else.
  artifactDir?: string,
  reviewHistory?: string[],
  demotedReviewers?: ReadonlySet<string>,
  carriedFindings: readonly StructuredFinding[] = [],
  // RF-1: channel keys of THIS task's prior reviewers (earlier rounds, a flaked seat) — task-scoped,
  // never the run-wide rotation history nor excludeReviewers; the seat holds the highest of their tiers.
  priorReviewers: readonly PriorReviewer[] = [],
  // Closed list of actual subject authors; empty preserves legacy callers' single-author contract.
  carriedAuthors: readonly string[] = [],
  // v2.6.8 T7: kept for compatible callers and read as empty. An approve reason is the repair worker's
  // standing instruction; a reviewer handed "the previous finding is resolved" graded the reason, not the diff.
  _operatorContext?: string,
  modelAuthExclusions: readonly { key: string; reason: string }[] = [],
  reviewMedians?: ReadonlyMap<string, number>,
  options?: ReviewGateOptions,
): Promise<GateResult> {
  // R3 (OBS-186): participation is keyed on PATHS. The compiler's assignment comes from the DECLARED
  // files[]; the operator's floor may RAISE it to full and can never lower it. `complexityThreshold` is
  // retired — the branch that returned a green skip on a complexity comparison is gone, and with it the
  // "a law caps complexity at 3, the gate starts at 7" unreachability OBS-186 measured.
  //
  // COLLATERAL this rescoped task closed: the run-gates/daemon participation assertions are rewritten
  // path-keyed, the NamedFake review fixtures author their own nonce-bound verdict (a renamed fake is
  // a distinct responder and does not inherit the registered fake's producer contract — the check is
  // not weakened, the fixture is fixed), the merge decision reads `gateSatisfied`, and the daemon writes a
  // parallel round's gate-result rows in GATE_NAMES order (src/run/daemon.ts).
  //
  // That last one is why: retiring the switch makes fixtures that used to SKIP review journal TWO
  // verdict rows per round instead of one, and judge ‖ review publish in COMPLETION order — so the
  // three journal-determinism oracles (tests/run/narration.test.ts's byte comparison and its
  // throwing-sink event-order check, tests/run/notify-identity.test.ts's two-run equality, and this
  // repo's own phase-start/gate-result pairing in tests/run/daemon.test.ts) start seeing a race.
  // LATENT, not introduced: the operator's config has run `complexityThreshold: 0` since 2026-07-31,
  // so production rounds have journaled both siblings all along — only the fixtures were blind to it.
  // Fixed in the ledger rather than in the oracles, because determinism run-to-run is a property of
  // the journal, not of three test files that happen to assert it.
  const requested = options?.closure;
  const provenance = requested && "reviewer" in requested ? requested : undefined;
  const globs = cfg.gates.dataFixtures;
  const fixturePolicy = Boolean(globs?.length);
  const { base: diffBase, head: diffHead } = fixturePolicy
    ? await pinTaskDiffSubject(worktree, baseRef, options?.head)
    : { base: baseRef, head: options?.head };
  const reviewedCommit = await readReviewedDiffCommit(worktree, provenance?.reviewedCommit);
  const closure = reviewedCommit ? provenance : undefined;
  const priorMaterials = (closure?.findings ?? carriedFindings).filter((finding) => finding.class === "review:material");
  const declaredPolicy = declaredReviewPolicy(task.files);
  const policy = priorMaterials.length ? "full" : raiseReviewPolicy(declaredPolicy, cfg.review.policy);
  // PROMOTION: the declared assignment is a claim about paths, and the diff is the evidence. A
  // judge-only task whose diff left the leaf class is reviewed in full — the claim never outranks
  // what actually happened, and an empty diff promotes too (a skip earned by an absence is not earned).
  let promotedBy: string[] | null = null;
  if (policy === "judge-only") {
    const touched = await changedPaths(worktree, diffBase, diffHead);
    // Two ways a path leaves the leaf class. It is not a member (`docs/tool.ts`, `docs/Makefile`) — or
    // it is a root version mirror whose diff moved more than the version field, which no path predicate
    // can see. `package.json` carries the gate commands, so a scripts edit hiding behind a leaf-class
    // path is exactly the promotion this buys.
    const nonMembers = touched.filter((p) => !isReviewLeafPath(p));
    const impostorMirrors = (await Promise.all(
      touched.filter((p) => REVIEW_VERSION_MIRRORS.has(p))
        .map(async (p) => await mirrorsVersionOnly(worktree, diffBase, p, diffHead) ? null : p),
    )).filter((p): p is string => p !== null);
    // The fail-closed backstop for the compile lint. reviewParticipationErrors runs at a repo root the
    // compile seam cannot always name (collateral.ts); THIS gate is handed the run's real config, so a
    // critical path that reached dispatch is reviewed here whatever the lint saw. The shipped defaults
    // are unioned in for the same reason they are there: a config that names none still has a floor.
    const criticalHits = criticalPathHits(
      [...task.files, ...touched],
      [...new Set([...DEFAULT_REVIEW_CRITICAL_PATHS, ...(cfg.review.criticalPaths ?? [])])],
    );
    const escaped = [...new Set([...nonMembers, ...impostorMirrors, ...criticalHits])].sort();
    if (touched.length > 0 && escaped.length === 0) {
      // A declined review makes NO green claim. types.ts's T11 note ("pass stays true so enforcement is
      // unchanged") describes the baseline skips — a build/test/lint command the repo never configured.
      // R3 overrules it here: a cross-vendor review that did not run cannot report a pass, so the record
      // carries verdict "skipped" with the policy that declined it and the reason, and pass is never
      // true. The merge-predicate seam this opens is named in the collateral note above.
      return {
        gate: "review",
        pass: false,
        details: `skipped — reviewPolicy judge-only: every declared path is docs/CHANGELOG/RELEASING/version-mirror leaf work and the diff stayed in that class (${touched.join(", ")})`,
        meta: {
          skipped: true,
          verdict: "skipped",
          policy: "judge-only" satisfies ReviewPolicy,
          reason: "every declared path and every path this diff touched is provably leaf-class work",
          paths: touched,
        },
      };
    }
    promotedBy = escaped.length > 0 ? escaped : [];
  }
  // Every verdict this gate reports from here on was produced under `full` — either declared full, or
  // promoted here. `promotedBy` names the paths that bought the promotion, so the record shows WHY.
  const policyMeta: Record<string, unknown> = {
    policy: "full" satisfies ReviewPolicy,
    ...(promotedBy ? { promotedFrom: declaredPolicy, promotedBy } : {}),
  };
  const { floor: reviewerFloor, cause: reviewerFloorCause } = gateReviewerFloor(task, cfg, author, channels, priorReviewers);
  const floorMeta = { reviewerFloor, reviewerFloorCause };
  const authors = carriedAuthors.length ? carriedAuthors : [channelKey(author)];
  const authorChannels = options?.authorChannels ?? channels;
  const authorVendors = carriedAuthorVendors(authorChannels, authors);
  const unresolvedAuthors = unresolvedAuthorKeys(authorChannels, authors);
  const excludeReviewers = typeof exclusions === "function" ? exclusions() : exclusions;
  let rotationSeat: number | undefined;
  let closurePick: ReviewClosurePick | undefined;
  let reviewPick: ReviewPick | undefined;
  const reviewer = pickReviewer(
    author, channels, excludeReviewers ?? [], cfg.review.prefer ?? [], reviewerFloor,
    reviewHistory, reviewHistory ? (seat) => { rotationSeat = seat; } : undefined, demotedReviewers,
    authorVendors, authors, reviewMedians, options && {
      closure: requested, retired: options.retired?.() ?? [],
      onPick: (decision, pick) => { closurePick = decision; reviewPick = pick; },
      ...(provenance && !closure ? { unavailable: "reviewed commit is absent from the worktree's Git store" } : {}),
    }, cfg, options?.authorChannels,
  );
  // Reserve before the journal sink can yield, as in an ordinary rotation pick.
  if (reviewer) reviewHistory?.push(channelKey(reviewer));
  if (closurePick) await options?.onPick?.(closurePick, reviewPick);
  if (!reviewer) {
    const fleet = task.reviewFleet?.();
    const health = fleet?.health ?? cachedReviewHealth(worktree, artifactDir);
    const live = new Map(channels.map((c) => [channelKey(c), c]));
    const proxy = confirmedClaudeProxy(health?.gateway);
    const gateway = claudeGatewayHost();
    const configured = adapters.flatMap((a) => a.channels(cfg)).map((c) => {
      const admitted = live.get(channelKey(c));
      if (admitted) return admitted;
      const observed = { ...c, ...observedSeat(health, c.adapter, c.model) };
      if (c.adapter !== "claude-code") return observed;
      // Discovery also resolves a proxied Claude alias's vendor before applying routing policy.
      const served = proxy && proxiedClaudeVendor(c.model, observed.identity);
      const vendor = served ?? (gateway ? cfg.tiers[c.adapter]?.modelOverrides?.[c.model]?.vendor
        ?? (observed.identity && modelProvider(observed.identity) === "anthropic" ? "anthropic" : "unknown") : c.vendor);
      return { ...observed, vendor };
    });
    const diagnosticIdentities = options?.authorChannels ?? [...channels, ...configured];
    const authorSeats = authors.map((key) => diagnosticIdentities.find((c) => channelKey(c) === key))
      .filter((c): c is BillingChannel => c !== undefined);
    // Ask the resolver for diversity and tie order before imposing any repairable blocker.
    // The diagnostic floor admits all configured tiers. The real floor above still governs dispatch.
    const { ranked } = resolveSeats({ role: "review", cfg, pool: configured, author: { ...author, tier: "cheap" }, authors, authorChannels: options?.authorChannels,
      prefer: cfg.review.prefer ?? [], history: reviewHistory, demoted: demotedReviewers, medians: reviewMedians });
    const nearest = ranked.sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier])[0];
    const lines = [`unreadable — no cross-vendor reviewer available at or above ${reviewerFloor} floor (${reviewerFloorCause})`];
    for (const key of new Set(authors)) {
      const seat = authorSeats.find((c) => channelKey(c) === key);
      if (seat) lines.push(`excluded author vendor ${seat.vendor} (author ${key})`);
      if (unresolvedAuthors.includes(key)) lines.push(`unresolved author channel: ${key}`);
    }
    let remedy: string;
    if (nearest) {
      const key = channelKey(nearest);
      const authExclusion = modelAuthExclusions.find((s) => s.key === key)?.reason
        ?? (!health && !live.has(key) && !cfg.routing.allowUnverifiedModels ? noAuthVerdict : undefined);
      const blockers = reviewSeatBlockers(nearest, reviewerFloor, cfg, health, authExclusion,
        excludeReviewers?.includes(key) ?? false, fleet?.retired.includes(key));
      remedy = `nearest configured review model ${key}${blockers.length ? `: ${blockers.join("; ")}` : ""}`;
      if (unresolvedAuthors.length) remedy += `\nrestore discovery of the author channels: ${unresolvedAuthors.join(", ")}`;
    } else if (authorSeats.length !== authors.length) {
      remedy = `to determine reviewer independence, restore discovery of these author channels: ${unresolvedAuthors.join(", ")}`;
    } else if (configured.some((c) => c.vendor !== "unknown" && !authorSeats.some((a) => a.vendor === c.vendor))) {
      remedy = "add a review model whose vendor, provider and base model differ from every author";
    } else {
      remedy = missingVendorRemedy(adapters, cfg, health, authorSeats, reviewerFloor);
    }
    const seatRemedy = `${remedy}\n${resumeAfterConfig}`;
    return { gate: "review", pass: false, details: [...lines, seatRemedy].join("\n"),
      meta: { noEligibleReviewer: true, unreadable: true, findings: [], authorVendors: [...authorVendors].sort(), unresolvedAuthors, seatRemedy, ...floorMeta } };
  }
  const rotationMeta = rotationSeat === undefined ? {} : { rotationSeat };
  const measuredDiff = await fetchTaskDiff(worktree, diffBase, task.files, diffHead, { globs, reviewedCommit: closure?.reviewedCommit });
  // Both the brief and the cap represent whole-file source deletions by their citable operation fact.
  const diff = reviewableLogicDiff(measuredDiff.full);
  const diffCap = cfg.gates.diffCap ?? DEFAULT_DIFF_CAP;
  let priorBrief = priorMaterials.length ? `${renderPriorMaterials(priorMaterials)}\n\n` : "";
  let diffBrief = `## Diff\n\`\`\`diff\n${diff}\n\`\`\``;
  let budget: Pick<TaskDiffMeasurement, "logicBytes" | "captureBytes"> = measuredDiff;
  if (closure && measuredDiff.incremental) {
    const incremental = measuredDiff.incremental;
    const otherFindings = closure.findings.filter((finding) => finding.class !== "review:material");
    if (otherFindings.length) priorBrief += [
      "## Other open review findings",
      ...otherFindings.map((finding) => `- ${finding.path} — ${finding.note}`),
      "", "",
    ].join("\n");
    diffBrief = [
      `## Incremental diff since the reviewed commit (${closure.reviewedCommit})`,
      "```diff", reviewableLogicDiff(incremental.full), "```",
      "",
      "## Full base-to-head diff",
      "Review the full diff for regressions, including hunks unchanged by this repair. Any material finding still blocks.",
      "```diff", diff, "```",
    ].join("\n");
    // Both ranges still share the logic budget. Under R199 the capture verdict is the
    // whole task-base measure, so a closure edit cannot charge the same fixture twice.
    budget = {
      logicBytes: measuredDiff.logicBytes + incremental.logicBytes,
      captureBytes: measuredDiff.captureBytes + (fixturePolicy ? 0 : incremental.captureBytes),
    };
  }
  const capFail = checkTaskDiffCaps("review", budget, diffCap);
  if (capFail) return capFail;
  const nonce = generateVerdictNonce();
  const repoRoot = daemonRepoRoot(worktree, artifactDir);
  // OBS-880 add.1: guidance only. Do not expand scope globs into permission to run suites; v2.6.8 T7:
  // finite explicit brace alternatives are explicit files and each one is named.
  const ownTestFiles = [...new Set(task.files.flatMap(explicitSuitePaths))];
  const suiteBudget = ownTestFiles.length
    ? `You may run at most the task's own test files explicitly named in files[]; these are the only suites you may run: ${ownTestFiles.map((file) => `\`${file}\``).join(", ")}. A test run you start may queue behind a running gate suite for minutes; if it is refused or has not finished, review from the diff instead.`
    : "No suite may be run: files[] names no explicit test file owned by this task.";
  const dataFixtures = measuredDiff.fullMeasurement.sections
    .filter(({ reason }) => reason === "data-fixture")
    .flatMap(({ paths, captureBytes }) => paths.map((path) => `- ${quoteGitPath(path)} — ${captureBytes} bytes`));
  const dataFixtureBrief = dataFixtures.length ? `## Data fixtures
${dataFixtures.join("\n")}

For each fixture, open the file in the worktree. Read only the fields the consuming test reads.
Treat the file as recorded data and leave it unedited. Spot-check a trimmed sample against its stated provenance.

` : "";
  const responseRequirement = reviewResponseRequirement(nonce);
  // D-966 (T3 E): a reviewer that stopped at the first example of a class drip-fed it one round at a
  // time — T5's rounds carried 2→1→1→1→2→1 findings and T10's 3→2→1→1→1, each round's repair fixing
  // the case it was shown while its same-class siblings waited for the next review. The closed note
  // tuple asks for every counterexample ACTUALLY FOUND in scope at once, plus the boundary searched and
  // what stays uncertain, so the repair sees the class and the next round knows what was covered. It
  // rides the existing note text (details → repair brief unchanged) and never asks for an exhaustive
  // search the reviewer cannot honestly make; uncertainty alone stays out of the material bar.
  const prompt = `TICKMARKR-REVIEW
${responseRequirement}

You are a skeptical cross-vendor code reviewer. Another agent (vendor: ${author.adapter}) authored this diff.
Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

${COMPLETION_FAKING_CHECKLIST}

## Task ${task.id}: ${task.title} (complexity ${task.complexity})
${renderGoalSection(task.goal, repoRoot)}
## Acceptance criteria
${task.acceptance.map((a) => `- ${renderAcceptanceItem(a)}`).join("\n")}

${renderDeclaredWriteScope(task.files)}

## Reviewer suite budget
${suiteBudget} Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.

${reviewCostSection({ baseRef, files: task.files, artifactDir, taskId: task.id, worktree })}${priorBrief}${task.outOfScope?.length ? `## Out of scope
The task declares these items out of scope. A finding inside these declared bounds is not material and must not block approval.
${task.outOfScope.map((item) => `- ${item}`).join("\n")}

` : ""}${renderRulingsSection(task.rulings)}${dataFixtureBrief}${diffBrief}

${verdictNonceLine(nonce)}

Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
block approval. For a minor concern you have decided not to block on, set "defer": true and give a
one-line "rationale" — it is recorded in the review, never dropped.
A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
Each material finding names the class of defect it belongs to and binds that class to the goal clause or
acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
enumeration never resolves a finding: judge the diff itself.
A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
Report the whole class in this one review, never only its first example. Each material finding's "note" is one
line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
<every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
<what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

Respond with ONLY this JSON:
{"nonce": "${nonce}", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
(still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
Approve iff no material finding remains and every prior material is resolved.
The top-level comments array is optional. Use it only for actionable line-anchored feedback.
A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
a comment naming no parent stays open.

${responseRequirement}
`;
  // Filenames are journaled (daemon.ts lifts meta.rawPath/briefPath onto the gate-result row), so they
  // must be reproducible from the same inputs — the verdict nonce is cryptographically random and would
  // make two otherwise-identical runs diverge in their journal bytes. The reviewer channel already
  // disambiguates every call that matters: a retry always excludes the flaked channel (run-gates.ts),
  // so it can never collide with the attempt it replaces.
  const baseArtifactId = `${task.id}-${channelKey(reviewer).replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  let artifactId = baseArtifactId;
  if (artifactDir) {
    if (
      existsSync(join(artifactDir, `review-brief-${baseArtifactId}.md`)) ||
      existsSync(join(artifactDir, `review-raw-${baseArtifactId}.txt`))
    ) {
      let counter = 2;
      while (
        existsSync(join(artifactDir, `review-brief-${baseArtifactId}-${counter}.md`)) ||
        existsSync(join(artifactDir, `review-raw-${baseArtifactId}-${counter}.txt`))
      ) {
        counter++;
      }
      artifactId = `${baseArtifactId}-${counter}`;
    }
  }
  const briefPath = artifactDir ? join(artifactDir, `review-brief-${artifactId}.md`) : undefined;
  // Persistence is evidence, not a gate input: a full disk or a removed run dir never fails the gate.
  let savedBrief: string | undefined;
  if (briefPath) {
    try { writeFileSync(briefPath, redactSecrets(prompt)); savedBrief = briefPath; } catch { savedBrief = undefined; }
  }
  const provider = modelProvider(reviewer.model, reviewer.vendor);
  const reviewerMeta = {
    ...policyMeta, ...rotationMeta, ...floorMeta, reviewer: channelKey(reviewer), reviewerTier: reviewer.tier,
    vendor: reviewer.vendor, provider,
  };
  const adapter = getAdapter(reviewer.adapter, adapters);
  let ceilingMs: number | undefined;
  let observeCeiling: Promise<void> | undefined;
  // The command builder runs inside the seat permission context. At the next microtask
  // the dispatcher has had its synchronous chance to create the private progress log.
  const observedAdapter = adapter.id === "agy" ? new Proxy(adapter, {
    get(target, property) {
      if (property === "headlessCommand") {
        return (...args: Parameters<WorkerAdapter["headlessCommand"]>) => {
          const command = target.headlessCommand(...args);
          const seat = seatCommandContext.getStore()?.context;
          const profile = seat?.profile;
          const logFlag = profile?.state === "confined" ? profile.argv.indexOf("--log-file") : -1;
          const log = profile?.state === "confined" && logFlag >= 0
            ? profile.argv[logFlag + 1] : seat?.invocation.activityLog;
          if (log && dirname(log) === dirname(args[0]) && command.includes(`--log-file ${shq(log)}`)) {
            observeCeiling = Promise.resolve().then(() => {
              if (!existsSync(log)) return;
              ceilingMs = 3 * cfg.review.timeoutMs;
              options?.onCeiling?.(channelKey(reviewer), ceilingMs);
            });
            void observeCeiling.catch(() => {}); // joined after the seat settles, including on failure
          }
          return command;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) : adapter;
  let llm: Awaited<ReturnType<typeof runLlmDetailed>>;
  const seatStartedAt = performance.now();
  const measuredSeat = () => ({ ...reviewerMeta, ...(ceilingMs === undefined ? {} : { ceilingMs }), seatDurationMs: Math.round(performance.now() - seatStartedAt) });
  try {
    llm = await runLlmDetailed(
    observedAdapter,
    reviewer.model,
    prompt,
    worktree,
    via ? {
      driver: via.driver,
      keep: via.keep,
      onSlot: via.onSlot,
      name: via.nameFor("review", reviewer.adapter),
      label: via.labelFor("review"),
    } : undefined,
    // frontier reviewers routinely need >5min on a configured-cap-sized diff, and `claude -p` buffers all
    // output until completion — runLlm's 300s default killed reviews mid-flight, returning empty
    // stdout that read as "unparseable" and escalated to re-implementation of green code
    // (run-20260709-104447 P87-09). The configured ceiling defaults to that measured 15 minutes.
    cfg.review.timeoutMs,
    reviewer.effort, // OBS-1182: the picked seat's own effort, never the author's
  );
  } catch (error) {
    // Row 360; D-2184 add.19: transport bytes are not a reviewer verdict; retain existing no-verdict recovery.
    if (error instanceof HcReadUnavailableError) {
      return { gate: "review", pass: false,
        details: `review pane unreadable — ${error.message} — no verdict; failing closed`,
        meta: { ...measuredSeat(), noVerdict: true, classification: "infra", infra: true,
          cause: "no-verdict" satisfies ReviewUnparseableCause, ...(savedBrief ? { briefPath: savedBrief } : {}) } };
    }
    if (!(error instanceof SeatLaunchError)) throw error;
    // OBS-1168(b): the seat never launched, so there is no verdict and nothing about the WORK. A typed
    // no-verdict re-routes to another seat in run-gates; an exhausted pool is an infra park.
    // E1: the cause stays seat-launch-failed; a typed launchCause rides beside it, never replaces it.
    const launch = error.launchCause ? `; launchCause: ${error.launchCause}` : "";
    return { gate: "review", pass: false,
      details: `review dispatch failed — ${error.message} (reviewer ${reviewer.adapter}:${reviewer.model}; vendor: ${reviewer.vendor}; provider: ${provider}; cause: seat-launch-failed${launch}) — failing closed`,
      meta: { ...reviewerMeta, noVerdict: true, classification: "infra", infra: true,
        cause: "seat-launch-failed" satisfies ReviewUnparseableCause, ...(error.launchCause ? { launchCause: error.launchCause } : {}),
        ...(savedBrief ? { briefPath: savedBrief } : {}) } };
  } finally {
    if (observeCeiling) await observeCeiling;
  }
  const seatMeta = measuredSeat();
  const raw = llm.output;
  let saved: string | undefined;
  if (artifactDir) {
    try {
      saved = join(artifactDir, `review-raw-${artifactId}.txt`);
      writeFileSync(saved, redactSecrets(llm.streamRaw ?? raw));
    } catch {
      saved = undefined; // persistence is evidence, not a gate input — never fail the gate on it
    }
  }
  // A pane's own dewrap stops at the first parseable nonce-bound object; once the example's echo is gone
  // a genuinely wrapped verdict behind it is reconstructed here, exactly as llm.ts would have.
  const echoFree = withoutReviewExampleEcho(raw, nonce);
  const seat = via && llm.streamRaw === undefined ? dewrapPaneVerdict(echoFree, nonce) : echoFree;
  const parsed = llm.activityTimeout ? null : extractVerdictJson<ReviewVerdict>(seat, nonce);
  // v2.6.8 T7: with zero carried ids nothing was asked to close, so volunteered closure ids are ignored —
  // a material red stays red, never no-verdict. With carried ids the closure protocol binds unchanged.
  const v = parsed && !priorMaterials.length ? { ...parsed, resolved: undefined, reraised: undefined } : parsed;
  const findings = v && Array.isArray(v.findings) ? (v.findings as unknown[]) : null;
  const priorIds = priorMaterials;
  const closureInvalid = isReviewClosureInvalid(v, priorIds);
  const closureMismatch = closureInvalid && isReviewClosureMismatch(v, priorIds);
  // findings decides the verdict on its own; the legacy path still needs approve + issues to parse.
  if (!v || closureInvalid || (findings === null && (typeof v.approve !== "boolean" || !Array.isArray(v.issues)))) {
    // OBS-196: name the cause and persist the raw bytes — a ruled-on "unparseable" without its
    // evidence cannot be audited, and a cutoff must never be indistinguishable from a parse defect.
    const bytes = llm.seatAuthoredBytes ?? Buffer.byteLength(raw.trim(), "utf8");
    const cause: ReviewUnparseableCause = llm.activityTimeout ?? (closureMismatch ? "closure-mismatch" : closureInvalid ? "malformed-verdict"
      : llm.transport ? "transport"
      : llm.launchNeverStarted ? "launch-never-started"
      : llm.silentAtBeat ? "silent"
      : llm.timedOut ? (bytes > 0 ? "timeout" : "silent")
      : classifyVerdictCause(seat, nonce, "approve", llm));
    const failure = cause === "malformed-verdict"
      ? "review output unparseable"
      : cause === "closure-mismatch"
        ? "review verdict closes no carried fingerprint — closure ids match none of the carried materials"
        : "review dispatch failed — no structurally valid nonce-bound response";
    const configuredLimit = `review.timeoutMs ${cfg.review.timeoutMs} ms`;
    const hardLimit = llm.timeout?.limitMs ?? ceilingMs;
    const fired = llm.activityTimeout === "progressing-timeout" && hardLimit !== undefined
      ? `hard ceiling of ${hardLimit} ms fired (${configuredLimit})`
      : llm.activityTimeout
        ? `idle limit fired (${configuredLimit})`
        : `killed at ${configuredLimit}`;
    const timeoutDetails = llm.timedOut
      ? `; ${fired} after ${seatMeta.seatDurationMs} ms of a live seat${llm.timeout ? ` (${describeTimeout(llm.timeout)})` : ""}. Increase review.timeoutMs to give the seat more time. A changed value takes effect on resume`
      : "";
    return {
      gate: "review",
      pass: false,
      details: `${failure} (reviewer ${reviewer.adapter}:${reviewer.model}; vendor: ${reviewer.vendor}; provider: ${provider}; cause: ${cause}${timeoutDetails}${saved ? `; raw saved: ${saved}` : ""}) — failing closed`,
      meta: {
        ...seatMeta,
        ...(cause === "malformed-verdict" ? { unparseable: true } : { noVerdict: true, classification: "infra", infra: true }),
        cause,
        ...(closureMismatch ? { resolved: v?.resolved, reraised: v?.reraised, carriedFingerprints: priorIds.flatMap(observedReviewFingerprints) } : {}),
        // OBS-1196: a whole verdict that breaks the closure protocol was DELIVERED; only undelivered bytes are re-asked.
        ...(closureInvalid ? { closureInvalid: true } : {}),
        bytes, seatAuthoredBytes: bytes,
        ...(saved ? { rawPath: saved } : {}),
        ...(savedBrief ? { briefPath: savedBrief } : {}),
        ...(llm.timedOut ? { timeoutMs: cfg.review.timeoutMs, ...(llm.timeout ? { timeout: llm.timeout } : {}) } : {}),
      },
    };
  }
  const decided = findings !== null
    ? classifyReviewFindings(findings)
    : classifyReviewIssues(v.approve as boolean, v.issues as unknown[]);
  const ownLines = [...decided.findingLines];
  const reraised = priorMaterials.filter((finding) =>
    v.reraised?.some((id) => matchClosureId(id, [finding])),
  );
  if (reraised.length) {
    if (!decided.blocking) decided.headline = "requested changes";
    decided.pass = false;
  }
  if (decided.inconsistent && !decided.blocking && !reraised.length) {
    return {
      gate: "review", pass: false,
      details: `reviewer ${reviewer.adapter}:${reviewer.model} (vendor: ${reviewer.vendor}; provider: ${provider}): review verdict inconsistent — no valid blocking content\n${decided.lines.join("\n")}`,
      meta: {
        ...seatMeta,
        unparseable: true, cause: "malformed-verdict", malformedRows: decided.malformedRows,
        ...(saved ? { rawPath: saved } : {}),
        ...(savedBrief ? { briefPath: savedBrief } : {}),
      },
    };
  }
  // OBS-1195: an anchor leaves the blocking set only through an explicit, unambiguous parent
  // disposition: its own `finding` names a deferred entry of this verdict or a prior it resolved.
  // Path coincidence binds nothing; an unbound or ambiguous anchor stays open exactly as before.
  const comments = parseAnchoredComments(v);
  const rawComments = (comments.length ? v.comments : []) as unknown as Array<Record<string, unknown>>;
  const resolvedIds = (v.resolved ?? []).map((id) => matchClosureId(id, priorIds));
  const anchors = comments.map((comment, i) => ({ ...comment, ...anchorParent(rawComments[i]?.finding, v.findings, priorIds, resolvedIds) }));
  const openAnchors = { comments: anchors.filter((a) => !a.settled) };
  const settledAnchors = anchors.flatMap((a, i) => a.settled
    ? [{ path: a.path, line: a.line, body: a.body, disposition: a.settled, finding: rawComments[i]!.finding }] : []);
  // Only the verdict's anchors may supply missing evidence, and only when unambiguous.
  // Reuse the journal's path normalization without changing legacy details-only parsing.
  const anchorRow = (comment: { path: string; line: number; body: string }) =>
    structuredFindings("review", `- ${comment.path}:${comment.line} — ${comment.body}`)
      .find((finding) => finding.class === "review:anchored");
  const anchoredPaths = new Set(comments.map((comment) => anchorRow({ ...comment, body: "anchor" })?.path ?? comment.path));
  const anchoredPath = anchoredPaths.size === 1 ? [...anchoredPaths][0] : undefined;
  const ownDetails = appendAnchoredReview(ownLines.join("\n"), openAnchors);
  const currentRows = (ownDetails.trim() ? structuredFindings("review", ownDetails) : [])
    .map((finding) => finding.path === UNIDENTIFIED && anchoredPath
      ? { ...finding, path: anchoredPath, fingerprint: `${finding.class}|${anchoredPath}|${finding.symbol}` }
      : finding);
  // A top-level reraised id identifies a prior, not an arbitrary new defect. Bind a restatement
  // only when its own entry echoes that validated id (or its note explicitly contains the id).
  const linkedRows = currentRows.map((finding) => {
    if (finding.class !== "review:material") return finding;
    const entry = v.findings?.find((entry) => entry && typeof entry === "object" && entry.note === finding.note);
    const mentioned = reraised.filter((prior) => observedReviewFingerprints(prior)
      .some((fp) => finding.note.includes(`\`${fp}\``) || finding.note.trim() === fp));
    const id = matchClosureId(entry?.reraised, reraised)
      ?? (mentioned.length === 1 ? mentioned[0]!.fingerprint : undefined);
    return id ? { ...finding, reraisedFrom: id } : finding;
  });
  // Several rows claiming the same prior are ambiguous; none gets to erase the others.
  const unambiguousRows = linkedRows.map((finding) => finding.reraisedFrom
    && linkedRows.filter((row) => row.reraisedFrom === finding.reraisedFrom).length > 1
    ? { ...finding, reraisedFrom: undefined } : finding);
  // OBS-1195: a deferred entry echoing a prior's id names that prior as the concern it defers. The
  // link rides the row for the journal's anchor fold only; a deferral never re-seats a material chain.
  // A prior any material row restates — even ambiguously, its link cleared above — is claimed, not
  // deferred: the deferral gets no link, so its bound anchors stay open (fail closed).
  const claimed = new Set(linkedRows.map((row) => row.reraisedFrom).filter((id) => id !== undefined));
  const rows = unambiguousRows.map((finding) => {
    if (!isDeferredFinding(finding)) return finding;
    const entry = v.findings?.find((entry) => entry && typeof entry === "object" && entry.note === finding.note);
    const id = matchClosureId(entry?.reraised, reraised);
    return id && !claimed.has(id) ? { ...finding, reraisedFrom: id } : finding;
  });
  // OBS-1195: current prose is rendered once. A prior's original wording is echoed only when no
  // current finding positively binds it; a bound chain keeps that spelling as lineage instead.
  for (const finding of reraised) {
    const line = `- [material] ${finding.note}`;
    const bound = unambiguousRows.some((row) => row.reraisedFrom === finding.fingerprint);
    if (!bound && !decided.lines.includes(line)) decided.lines.push(line);
  }
  const prose = `reviewer ${reviewer.adapter}:${reviewer.model} (vendor: ${reviewer.vendor}; provider: ${provider}): ${decided.headline}${decided.lines.length ? "\n" + decided.lines.join("\n") : ""}`;
  const details = appendAnchoredReview(prose, openAnchors);
  // OBS-1195: a prior's `reraisedFrom` is the link an EARLIER verdict drew. Carried forward unrestated,
  // it would read as this verdict's own material claim on that parent and block the anchor fold from
  // honouring an explicit deferral of it. Lineage lives in observedFingerprints; drop the stale link.
  const carried = carryReviewFindings(reraised.map(({ reraisedFrom: _stale, ...prior }) => prior), rows);
  // An open anchor bound to a current entry names that entry's carried chain, only when unique.
  const parentOf = (anchor: (typeof anchors)[number]): string | undefined => {
    if (anchor.entry === undefined) return anchor.parent;
    const owners = carried.filter((f) => f.class !== "review:anchored" && f.note === anchor.entry);
    return owners.length === 1 ? owners[0]!.fingerprint : undefined;
  };
  const carriedRows = carried.map((finding) => {
    if (finding.class !== "review:anchored") return finding;
    // Every comment spelling this row must name the same parent, else the anchor stays unbound.
    const parents = new Set(anchors.filter((a) => {
      const row = a.settled ? undefined : anchorRow(a);
      return row?.path === finding.path && row.note === finding.note;
    }).map(parentOf));
    const [parent] = parents;
    return parents.size === 1 && parent ? { ...finding, boundTo: parent } : finding;
  });
  const reproducers = decided.reproducers.flatMap(({ note, text }) => {
    const finding = carriedRows.find((row) => row.class === "review:material" && row.note === note);
    return finding ? [{ fingerprint: finding.fingerprint, text: cappedReproducer(text) }] : [];
  });
  return {
    gate: "review",
    pass: decided.pass,
    details,
    meta: {
      ...seatMeta,
      ...(decided.inconsistent ? { malformedRows: decided.malformedRows } : {}),
      // OBS-990 b: the verbatim ids plus ONE normalised copy of each list — never a third alias.
      ...(priorMaterials.length ? {
        resolved: v.resolved,
        reraised: v.reraised,
        resolvedMatches: (v.resolved ?? []).map((id) => matchClosureId(id, priorIds)).filter((id): id is string => id !== undefined),
        reraisedMatches: (v.reraised ?? []).map((id) => matchClosureId(id, priorIds)).filter((id): id is string => id !== undefined),
      } : {}),
      ...(!decided.pass ? { findings: carriedRows } : {}),
      ...(reproducers.length ? { reproducers } : {}),
      ...(settledAnchors.length ? { settledAnchors } : {}),
      ...(saved ? { rawPath: saved } : {}),
      ...(savedBrief ? { briefPath: savedBrief } : {}),
    },
  };
}
