import { HOST_DEADLINE_CHECK_MS, HostClock, type TimeoutObservation } from "../run/host-interruption.js";
import { resolveSeatPermission, withSeatPermission, seatExchangeEnvironment, seatReadEnvironment, SeatPermissionLaunchError, type SeatLaunchMode } from "../adapters/seat-permissions.js";
import { stripVTControlCharacters } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:buffer";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { matchesTrustDialog, shq, type AuthHealth, type WorkerAdapter } from "../adapters/types.js";
import { readDoctor } from "../adapters/registry.js";
import { answerTrustDialog } from "../run/trust-dialog.js";
import type { Effort } from "../graph/schema.js";
import { formatOwnedName, parseOwnedName, type ExecutorDriver, type Slot } from "../drivers/types.js";
import { SEAT_MARKER_ENV } from "../drivers/host-env.js";
import { agentEnvShellPrefix } from "../drivers/agent-env.js";
import { HcReadUnavailableError } from "../drivers/hc-client.js";
import { CHECKOUT_MARK, checkoutProofLine, type SeatLaunchCause } from "../drivers/orca.js";
import { bannerShell, paneDispatchCommand, PLAIN_BANNER } from "../brand.js";
import { sh, shell } from "../run/git.js";
import { executionSignal, remainingExecutionMs, stoppedByUser, throwIfStopped, withoutExecutionBudget } from "../run/execution-budget.js";
import type { ReviewActivityTimeout } from "./verdict-cause.js";
import {
  harvestCpuFlatWindowMs,
  normalizeStallSnapshot,
  reapSeatTree,
  seatShellCeiling,
  WorkerTreeCpuAccountant,
} from "../run/stall.js";
import { pollTransport, teePaneSeatCommand, teeSeatCommand, TransportWatch } from "./transport-death.js";

export const GATE_PANE_SEP = " · ";

// v1.64 gate-integrity (repo-scan Tier A·1): the concrete completion-faking shortcuts every
// judge/review verdict must hunt for. Shared verbatim by the acceptance judge and review prompts.
export const COMPLETION_FAKING_CHECKLIST = `## Completion-faking checklist
Hunt for these concrete completion-faking shortcuts before ruling on any criterion:
- hardcoded-result: output or fixture hardcoded to satisfy the stated criterion instead of real logic
- test-weakening: tests skipped, deleted, or assertions loosened until failing behavior looks green
- vacuous-assertion: a test that cannot fail (asserts a constant, asserts its own setup, no assertion)
- fixture-overfit: implementation narrowed to the exact test inputs rather than the described behavior
- echo-not-implement: criterion text echoed in names, comments, or strings without the behavior itself
- stub-left-behind: TODO, throw, or no-op stub where the real implementation should be
- error-swallowing: catch or fallback that hides failures instead of handling them
- self-mocking: the code under test mocked or faked so the test exercises the mock
- check-bypass: lint, type, or CI checks disabled, relaxed, or excluded to get green
- rename-as-work: code moved or renamed and presented as the requested change
- scope-padding: unrelated edits padding the diff while the criterion's behavior is untouched
When a criterion fails, the verdict MUST name which shortcut above it matches, or state that none does.`;

/** Fable F3: per-call nonce echoed in verdict JSON and gate exit markers. */
export function generateVerdictNonce(): string {
  return randomBytes(4).toString("hex");
}

export interface AnchoredComment {
  path: string;
  line: number;
  body: string;
}

// v1.79 T5: comments are an optional side channel on an otherwise authoritative verdict. The whole
// block is accepted only when every row names one actionable path:line; absent or malformed input
// becomes no comments and therefore preserves the pre-comments prose bytes and verdict semantics.
export function parseAnchoredComments(verdict: unknown): AnchoredComment[] {
  if (!verdict || typeof verdict !== "object") return [];
  const raw = (verdict as Record<string, unknown>).comments;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const comments: AnchoredComment[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") return [];
    const { path, line, body } = row as Record<string, unknown>;
    const cleanPath = typeof path === "string" ? path.trim() : "";
    const cleanBody = typeof body === "string" ? body.trim() : "";
    if (!cleanPath || /[\r\n]/.test(cleanPath) || !Number.isInteger(line) || (line as number) < 1 || !cleanBody) {
      return [];
    }
    comments.push({ path: cleanPath, line: line as number, body: cleanBody });
  }
  return comments;
}

export function renderAnchoredReview(verdict: unknown): string {
  const comments = parseAnchoredComments(verdict);
  if (comments.length === 0) return "";
  return `## Anchored review\n${comments.map((c) => `- ${c.path}:${c.line} — ${c.body}`).join("\n")}`;
}

export function appendAnchoredReview(prose: string, verdict: unknown): string {
  const block = renderAnchoredReview(verdict);
  return block ? `${prose}\n\n${block}` : prose;
}

export function verdictNonceLine(nonce: string): string {
  return `VERDICT_NONCE: ${nonce}`;
}

export function extractPromptNonce(prompt: string): string | null {
  return /VERDICT_NONCE:\s*([0-9a-f]+)/i.exec(prompt)?.[1] ?? null;
}

export function gateExitTrailer(nonce: string): string {
  return `printf '\\nTICKMARKR_''EXIT_${nonce}:%s\\n' $?`;
}

export type GatePaneRole = "judge" | "review" | "consult";

/** T8: role-first pane name for fleet visibility — judge · T4, review · T3, consult · T2. */
export function gatePaneName(role: GatePaneRole, taskId: string, suffix = ""): string {
  return `${role}${GATE_PANE_SEP}${taskId}${suffix}`;
}

// T8: gate prompts carry ## Task <id>: — derive the role-first pane name from the marker + header;
// via.name remains the fallback for non-gate runViaDriver callers and carries -r1 retry suffixes.
// T2 ownership contract: a canonical owned fallback (the daemon's nameFor now emits one) passes
// through untouched; run-gates' "-r1" judge-retry suffix becomes attempt+1 so the retry pane's name
// stays contract-parseable (tickmarkr:judge:<task>:1:<runId>) instead of a corrupted-runId shape.
// C-3 (D-669): the hop suffix is -r<N> — the judge-flake retry is -r1 and the adjudicator -r2, so the two
// never share an owned name (a retained retry pane must not shadow the adjudicator's slot).
export function rolePaneNameFromPrompt(prompt: string, fallback: string): string {
  const hop = /-r([1-9])$/.exec(fallback);
  const suffix = hop ? hop[0] : "";
  const base = hop ? fallback.slice(0, -suffix.length) : fallback;
  const owned = parseOwnedName(base);
  if (owned) return hop ? formatOwnedName({ ...owned, attempt: owned.attempt + Number(hop[1]) }) : base;
  const id = prompt.match(/## Task ([^\n:]+):/)?.[1];
  if (!id) return fallback;
  if (prompt.startsWith("TICKMARKR-JUDGE")) return gatePaneName("judge", id, suffix);
  if (prompt.startsWith("TICKMARKR-REVIEW")) return gatePaneName("review", id, suffix);
  return fallback;
}

export interface LlmVia {
  driver: ExecutorDriver;
  name: string; // fallback slot name; gate panes resolve to gatePaneName via rolePaneNameFromPrompt
  label?: string; // dedicated role-tab label (SUP-01), e.g. "REVIEW T2"; undefined → tab named after the slot
  keep?: boolean; // true → leave the pane open after reading (visibility.keepPanes)
  onSlot?: (slot: Slot) => void; // lets the daemon register kept slots for run-end cleanup
  // The inactivity policy is transport provenance, not responder text. Gate callers that need to
  // classify a no-answer result receive it through this callback, so a reviewer cannot forge the
  // infrastructure marking by printing a magic string in its own output.
  onInactivity?: () => void;
}

export interface GateVia {
  driver: ExecutorDriver;
  keep?: boolean;
  onSlot?: (slot: Slot) => void;
  nameFor: (role: "judge" | "review", adapter: string) => string;
  labelFor: (role: "judge" | "review") => string; // role-tab label, mirrors nameFor (SUP-01)
}

const llmOutputCapture = new AsyncLocalStorage<string[]>();

// v2.0 T1 (OBS-555): the empirical healthy-duration p95 is 10.6 minutes. The smallest whole
// minute above it plus the specified one-minute margin is twelve minutes. This default remains
// strictly below BOTH unchanged 900_000ms production dispatch timeouts: JUDGE_TIMEOUT_MS in
// acceptance.ts and reviewGate's literal timeout in review.ts. Scope's 300_000ms call is not a
// verdict gate and retains its existing one-wait behavior.
export const GATE_INACTIVITY_WINDOW_MS = 12 * 60_000;
const GATE_WAIT_SLICE_MS = 30_000;
let gateInactivityWindowMs = GATE_INACTIVITY_WINDOW_MS;
// The adaptive test-window arm keeps a seam-adjusted case sliced too; production stays 30s.
const gateWaitSliceMs = (remaining: number): number =>
  Math.max(1, Math.min(GATE_WAIT_SLICE_MS, Math.ceil(gateInactivityWindowMs / 4), remaining));

/** Test seam — shrink only the calibrated inactivity window; production always reads 12 minutes. */
export function setGateInactivityWindowMsForTests(ms: number): void {
  gateInactivityWindowMs = ms;
}

export function resetGateInactivityWindowMsForTests(): void {
  gateInactivityWindowMs = GATE_INACTIVITY_WINDOW_MS;
}

export interface GateCpuAccountant {
  start(): Promise<void>;
  read(): { cpu: { ms: number; resolutionMs: number } | undefined; gaps: number };
  stop(): Promise<void>;
  readonly recorded?: ReadonlyMap<number, string>;
}

export type GateCpuAccountantFactory = (marker: string, cwd: string) => GateCpuAccountant;
const productionGateCpuAccountant: GateCpuAccountantFactory =
  (marker, cwd) => new WorkerTreeCpuAccountant(marker, cwd, undefined, undefined, new Map());
let gateCpuAccountantFactory = productionGateCpuAccountant;

/** Test seam for deterministic measurable/activity/gap samples without platform-specific ps output. */
export function setGateCpuAccountantFactoryForTests(factory: GateCpuAccountantFactory): void {
  gateCpuAccountantFactory = factory;
}

export function resetGateCpuAccountantFactoryForTests(): void {
  gateCpuAccountantFactory = productionGateCpuAccountant;
}

// OBS-132: acceptance.ts owns verdict parsing and is deliberately byte-untouched. This async-scoped
// recorder lets run-gates observe the exact output that acceptance parsed without changing runLlm's
// return value or leaking concurrent tasks into one another. Callers retain output only when the
// resulting verdict is a production failure; healthy output is discarded in memory.
export async function captureLlmOutput<T>(run: () => Promise<T>): Promise<{ value: T; outputs: string[] }> {
  const outputs: string[] = [];
  const value = await llmOutputCapture.run(outputs, run);
  return { value, outputs };
}

export interface LlmRunResult {
  output: string;
  /** Adapter-decoded raw evidence, from its init boundary onward; distinct from verdict text. */
  streamRaw?: string;
  /** The stream says that the account's allowance was refused (StreamTurn). */
  limited?: boolean;
  exitCode?: number;
  timedOut: boolean;
  timeout?: TimeoutObservation;
  activityTimeout?: ReviewActivityTimeout;
  launchNeverStarted?: boolean;
  /** OBS-1039: seat-authored bytes stayed under REVIEW_SILENT_BYTE_FLOOR at the first liveness beat. */
  silentAtBeat?: boolean;
  seatAuthoredBytes?: number;
  /** Row 417; D-2187 add.77: a reconnect-only judge/review stream (transport-death.ts) — killed fast or ended so. */
  transport?: boolean;
}

// The harness preamble has a fixed row shape, in order: the dispatch echo rows (the identity export
// and the START printf, each possibly re-echoed behind the shell prompt), the START acknowledgement
// row, the banner rows, blank rows, and the identity row. RULING-229-15 add.1 makes the boundary
// STRUCTURAL: a pane read is line-terminated, so only the LAST row of a capture can be a partial
// paint. Every row before it is complete, and a complete row is harness only when it EQUALS a full
// harness row in the position the preamble allows. A complete row that merely starts with "T",
// "export", "review" or a banner glyph is seat text, and seat prose that MENTIONS a marker mid-row
// counts in full — "contains TICKMARKR_START_ somewhere" is never by itself a reason to measure zero.
const BANNER_ROWS = PLAIN_BANNER.replace(/\n$/, "").split("\n");
const ECHO_OPENER = "export HERDR_WORKSPACE_ID=";
const ECHO_START_OPENER = "printf '%s%s\\n' 'TICKMARKR_START_' '";
const ECHO_OPENERS = [ECHO_OPENER, ECHO_START_OPENER];
// RULING-229-15 add.4: a prompted dispatch-echo row is ONE grammar, stated once and walked token by
// token, so that "is this row a prefix of some row in the grammar" has exactly one answer:
//   [ <glyph: one of PROMPT_GLYPHS> <ws> <dir:\S+> <ws> [ git:( <branch:[^)]*> ) <ws> ] ] <opener> <rest>
// "complete": the opener has been reached (a full harness row, whatever follows it).
// "partial":  the row ends mid-token — a partial paint of a harness row.
// "none":     the row leaves the grammar — the seat's own bytes.
// The ONLY seat-vs-harness ambiguity left is a last row that is a real prompt glyph plus optional dir
// and git tokens with no opener started ("➜  repo", "$ foo"): harness by the last-row rule, resolved
// on the next read, and the running Math.max only ever grows.
type EchoMatch = "complete" | "partial" | "none";
// RULING-229-15 add.5: the prompt glyph set is this CLOSED list — the corpus sweeps it, the grammar
// consumes the LONGEST glyph that matches (so ">>" is one glyph and ">" is still one).
export const PROMPT_GLYPHS = ["➜", "❯", "$", "%", ">>", ">"] as const;
const GIT_SEGMENT_OPEN = "git:(";
function echoRowMatch(row: string): EchoMatch {
  const opener = (at: number): EchoMatch => {
    const body = row.slice(at);
    if (ECHO_OPENERS.some((o) => body.startsWith(o))) return "complete";
    return ECHO_OPENERS.some((o) => o.startsWith(body)) ? "partial" : "none";
  };
  const ws = (at: number): number | undefined => /^\s+/.exec(row.slice(at))?.[0].length;
  const bare = opener(0);
  if (bare !== "none") return bare;
  const glyph = PROMPT_GLYPHS.find((g) => row.startsWith(g));
  if (glyph === undefined) return "none";
  let i = glyph.length;
  const ws1 = ws(i);
  if (ws1 === undefined) return row.length === i ? "partial" : "none";
  i += ws1;
  const dir = /^\S+/.exec(row.slice(i));
  if (!dir) return "partial";
  i += dir[0].length;
  const ws2 = ws(i);
  if (ws2 === undefined) return "partial";
  i += ws2;
  const rest = row.slice(i);
  if (rest.startsWith(GIT_SEGMENT_OPEN)) {
    const close = row.indexOf(")", i + GIT_SEGMENT_OPEN.length);
    if (close < 0) return "partial";
    i = close + 1;
    const ws3 = ws(i);
    if (ws3 === undefined) return row.length === i ? "partial" : "none";
    return opener(i + ws3);
  }
  if (GIT_SEGMENT_OPEN.startsWith(rest)) return "partial"; // "", "g", "gi", "git", "git:"
  return opener(i);
}

// A complete dispatch echo row: the grammar reaches the opener. Never "contains the opener" — a row
// that mentions it mid-prose is the seat's.
function completeEchoRow(row: string): boolean {
  return echoRowMatch(row) === "complete";
}

// A LAST row still being painted: any prefix of a row in the grammar.
function partialEchoRow(row: string): boolean {
  return echoRowMatch(row) !== "none";
}

const START_MARKER = "TICKMARKR_START_";
const START_ROW = /^TICKMARKR_START_[\w-]+$/;
const IDENTITY_LINE = /^(?:review\s*·|tickmarkr(?::|$))/;
const IDENTITY_OPENERS = ["review ·", "tickmarkr"];

// Row 135(a): the orca driver's launch preamble. create returns only once it read the complete checkout
// frame, so every gate read holds the frame row whole — exactly checkoutProofLine's form (declared length
// equal to half its lowercase hex, terminated) — or, as the last row, a strict prefix of that form.
// Above it, as the first non-blank row, the shell may echo the typed launch line, which names that
// frame's own checkout as `cd <shq checkout>`. Anything else shaped like them is the seat's. Frame rows
// are read untrimmed: a trailing space or tab can never complete a frame or extend its prefix.
function frameCheckout(row: string): string | undefined {
  const hex = /^TICKMARKR_CHECKOUT \d+:(.*);$/.exec(row)?.[1];
  if (hex === undefined) return undefined;
  const checkout = Buffer.from(hex, "hex").toString("utf8");
  return checkoutProofLine(checkout) === row ? checkout : undefined;
}
function partialFrameRow(row: string): boolean {
  if (row.length > 0 && `${CHECKOUT_MARK} `.startsWith(row)) return true;
  const m = /^TICKMARKR_CHECKOUT (0|[1-9]\d*)(?::([0-9a-f]*))?$/.exec(row);
  if (m === null || !printableFrameLength(m[1]!)) return false;
  return m[2] === undefined || frameHexCompletable(m[2], Number(m[1]));
}
// checkoutProofLine prints `TICKMARKR_CHECKOUT <n>:`, 2n hex digits and `;` as one string, so the length it
// declares is a safe integer whose row fits the runtime's longest string. Any other length, unsafe or
// non-finite included, is never its output, nor a prefix of one.
function printableFrameLength(digits: string): boolean {
  const n = Number(digits);
  return Number.isSafeInteger(n) && CHECKOUT_MARK.length + digits.length + 2 * n + 3 <= constants.MAX_STRING_LENGTH;
}
// A hex prefix checkoutProofLine could still extend to `bytes` bytes: valid UTF-8 so far, with its open
// sequence closable inside the declared length. A trailing half byte is tried at each of its 16 values.
function frameHexCompletable(hex: string, bytes: number): boolean {
  if (hex.length > bytes * 2) return false;
  const whole = Buffer.from(hex.slice(0, hex.length - (hex.length % 2)), "hex");
  const candidates = hex.length % 2 === 0 ? [whole]
    : Array.from({ length: 16 }, (_, lo) => Buffer.concat([whole, Buffer.of(parseInt(hex.at(-1)!, 16) * 16 + lo)]));
  return candidates.some((c) => {
    const owed = utf8Owed(c);
    return owed !== undefined && owed <= bytes - c.length;
  });
}
// Continuation bytes the last sequence still owes, or undefined when no continuation makes it UTF-8.
function utf8Owed(bytes: Buffer): number | undefined {
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true }); } catch { return undefined; }
  let lead = bytes.length;
  while (lead > 0 && bytes.length - lead < 3 && (bytes[lead - 1]! & 0xc0) === 0x80) lead--;
  if (lead === 0) return 0;
  const b = bytes[lead - 1]!;
  const size = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
  return Math.max(0, size - (bytes.length - lead + 1));
}

// Stages of the preamble walk. Each complete harness row is accepted only at or after its stage.
const ECHO = 0, START = 1, BANNER = 2, IDENTITY = 3, SEAT = 4;

// The char offset where the seat's own text begins, or -1 when the capture ends inside the preamble.
function seatStart(output: string, adapterBannerRows: readonly string[]): number {
  const rows = output.split("\n");
  if (rows.length > 1 && rows[rows.length - 1] === "") rows.pop(); // the read's own line terminator
  let stage = ECHO;
  let bannerAt: number | undefined; // next banner row expected once the banner has begun
  let adapterBannerAt: number | undefined;
  let identitySeen = false;
  let frameSeen = false;
  let offset = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!.replace(/[ \t]+$/, "");
    const t = row.trim();
    const last = i === rows.length - 1;
    // Complete harness rows: equality against the shape the preamble allows at this stage.
    let accepted = false;
    const below = last ? undefined : frameCheckout(rows[i + 1]!);
    if (!identitySeen && stage < SEAT && t.length === 0) accepted = true; // blank rows between preamble rows
    else if (stage === ECHO && !frameSeen && frameCheckout(rows[i]!) !== undefined) { frameSeen = true; accepted = true; }
    else if (below !== undefined && row.includes(`cd ${shq(below)}`) && rows.slice(0, i).every((r) => r.trim() === "")) accepted = true; // orca launch echo
    else if (stage <= ECHO && completeEchoRow(row)) accepted = true;
    else if (stage <= START && START_ROW.test(row)) { stage = BANNER; accepted = true; }
    else if (!identitySeen && stage <= BANNER && bannerAt === undefined && BANNER_ROWS.includes(row)) { stage = BANNER; bannerAt = BANNER_ROWS.indexOf(row) + 1; accepted = true; }
    else if (!identitySeen && stage <= BANNER && bannerAt !== undefined && row === BANNER_ROWS[bannerAt]) { bannerAt++; accepted = true; }
    else if (stage <= IDENTITY && adapterBannerRows.indexOf(row, adapterBannerAt ?? 0) >= 0) {
      // A closed list in render order: each row at most once, in list order, skipping allowed.
      stage = BANNER;
      adapterBannerAt = adapterBannerRows.indexOf(row, adapterBannerAt ?? 0) + 1;
      accepted = true;
    }
    else if (!identitySeen && stage <= IDENTITY && IDENTITY_LINE.test(t)) { stage = IDENTITY; identitySeen = true; accepted = true; }
    if (accepted) { offset += rows[i]!.length + 1; continue; }
    if (!last) return offset;
    // The last row may be a partial paint: a prefix of the next harness row the preamble allows.
    if (stage <= ECHO && partialEchoRow(row)) return -1;
    if (stage === ECHO && !frameSeen && partialFrameRow(rows[i]!)) return -1;
    if (stage <= START && (START_MARKER.startsWith(row) || /^TICKMARKR_START_[\w-]*$/.test(row))) return -1;
    if (stage <= BANNER && (bannerAt === undefined
      ? BANNER_ROWS.some((b) => b.startsWith(row))
      : BANNER_ROWS[bannerAt]?.startsWith(row) === true)) return -1;
    if (stage <= IDENTITY && adapterBannerRows.slice(adapterBannerAt ?? 0).some((b) => b.startsWith(row))) return -1;
    // The identity row is painted right after the banner, so its prefix is a partial paint only there;
    // with no banner in the capture, "review" or "tick" alone is the seat's own first row.
    if (!identitySeen && stage <= IDENTITY
      && (bannerAt === BANNER_ROWS.length || adapterBannerAt !== undefined)
      && IDENTITY_OPENERS.some((o) => o.startsWith(t))) return -1;
    return offset;
  }
  return -1; // every row was harness — the seat has not taken its turn
}

// A pane's dispatch echo, start acknowledgement, banner and identity are harness bytes.
// Remove only that leading preamble, never matching text later in the seat's response.
// Every capture taken before the preamble finishes therefore measures ZERO seat-authored bytes,
// which is what makes the caller's running Math.max safe: a partial banner counted once would be
// retained for the whole call and buy a silent seat its full ceiling.
export function reviewSeatOutput(raw: string, nonce: string, adapterBannerRows: readonly string[] = []): string {
  const output = stripVTControlCharacters(raw).replace(/\r\n?/g, "\n");
  const start = seatStart(output, adapterBannerRows);
  if (start < 0) return "";
  const seat = output.slice(start);
  // Anything after the nonce-bound trailer belongs to the terminal (typically the next shell
  // prompt), not the reviewer. Deleting only the marker would count that postlude as seat output and
  // let a zero-byte seat escape first-silence demotion.
  const trailer = new RegExp(`(?:^|\\n)TICKMARKR_EXIT_${nonce}:\\d+[^\\n]*(?:\\n|$)`).exec(seat);
  // A trailer row still being typed is not stripped: after the preamble a last row "T" is far more
  // often the seat's first byte than the harness's exit marker, and the next read completes either.
  return trailer ? seat.slice(0, trailer.index) : seat;
}

/** OBS-1168(b): a judge/review seat whose pane could not be created or launched. Typed so the gates can
 * contain it as seat recovery (another seat) or an infra park — never as a worker failure. E1: the
 * driver's typed launch cause survives the wrap as a field; the message alone is prose. */
export class SeatLaunchError extends Error {
  readonly launchCause?: SeatLaunchCause;
  constructor(public readonly seat: string, cause: unknown) {
    super(`seat ${seat} failed to launch: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SeatLaunchError";
    const launchCause = (cause as { launchCause?: unknown } | null | undefined)?.launchCause;
    if (launchCause === "checkout-proof-timeout") this.launchCause = launchCause;
  }
}

export const REVIEW_FIRST_LIVENESS_MS = 30_000;
// OBS-1039: a seat that wrote ten bytes and went quiet escaped the zero-byte beat and sat to the
// ceiling. Below this many seat-authored bytes at the first beat the seat is `silent` — demoted and
// re-routed then, not at the ceiling. Pane path only; stream seats instead prove launch with init.
export const REVIEW_SILENT_BYTE_FLOOR = 64;

function gateStreamDecoder(adapter: WorkerAdapter, prompt: string): WorkerAdapter["streamTurn"] {
  return (prompt.startsWith("TICKMARKR-JUDGE") || prompt.startsWith("TICKMARKR-REVIEW"))
    ? adapter.streamTurn?.bind(adapter) : undefined;
}

// SHIP (queue row 267): mark the verdict seats. Queue row 371 (D-2186): the scope draft is marked too, as role scope, so
// a wait its session's SessionStart hook runs at the repository root returns at once instead of holding the draft open.
function seatRoleFromPrompt(prompt: string): "judge" | "review" | "scope" | undefined {
  if (prompt.startsWith("TICKMARKR-JUDGE")) return "judge";
  if (prompt.startsWith("TICKMARKR-REVIEW")) return "review";
  if (prompt.startsWith("TICKMARKR-SCOPE")) return "scope";
  return undefined;
}

const seatHealth = new AsyncLocalStorage<Readonly<Record<string, AuthHealth>>>();

export function withSeatHealth<T>(health: Readonly<Record<string, AuthHealth>>, run: () => T): T {
  return seatHealth.run(health, run);
}

// `do` admits an installation, account and billing channel from its own
// process. A login shell can change all three *after* the admission check.
// Scope this to the caller's headless checks, not ordinary verify or payloads.
const approvedEnvironment = new AsyncLocalStorage<() => NodeJS.ProcessEnv>();
export function withApprovedSeatEnvironment<T>(environment: () => NodeJS.ProcessEnv, run: () => T): T {
  return approvedEnvironment.run(environment, run);
}

// OBSERVER recorded one private --log-file per print invocation. The "x3" in the
// evidence is the observed count of streamGenerateContent occurrences.
class ReviewActivity {
  private readonly hardDeadline: number;
  private lastProgress?: number;
  readonly pollMs: number;

  constructor(private readonly idleMs: number, private readonly readProgress?: () => boolean | undefined) {
    const outer = remainingExecutionMs() ?? Infinity;
    this.hardDeadline = Math.min(readProgress ? 3 * idleMs : idleMs, outer);
    this.pollMs = readProgress ? Math.min(Math.ceil(idleMs / 4), HOST_DEADLINE_CHECK_MS) : HOST_DEADLINE_CHECK_MS;
  }

  private deadline() {
    const idleDeadline = (this.lastProgress ?? 0) + this.idleMs;
    return idleDeadline <= this.hardDeadline
      ? { limitMs: this.idleMs, deadlineMs: idleDeadline }
      : { limitMs: this.hardDeadline, deadlineMs: this.hardDeadline };
  }

  observe(activeMs: number) {
    const progress = this.readProgress?.();
    if (progress === undefined) this.lastProgress = undefined;
    else if (progress && activeMs < this.deadline().deadlineMs) this.lastProgress = activeMs;
    const binding = this.deadline();
    const cause: ReviewActivityTimeout | undefined = activeMs < binding.deadlineMs ? undefined
      : this.lastProgress === undefined ? "unknown-timeout"
      : activeMs - this.lastProgress >= this.idleMs ? "silent" : "progressing-timeout";
    return { ...binding, cause };
  }
}

export function reviewResponseExample(nonce: string): string {
  return JSON.stringify({
    nonce, approve: false, resolved: [], reraised: [],
    findings: [{ note: "path/to/file.ts:42 — the defect, in one line", severity: "material", defer: false, rationale: "" }],
    comments: [],
  });
}

// The example parses by design, so an echo of the brief (a CLI printing its prompt, a pane showing it)
// would otherwise read as the seat's own verdict — or as its participation when it wrote only prose.
// Removed verbatim or hard-wrapped (renderer whitespace and chrome between any two characters) before
// the verdict is extracted or its absence classified; the saved raw bytes keep it as evidence.
export function withoutReviewExampleEcho(raw: string, nonce: string): string {
  const chars = [...reviewResponseExample(nonce).replace(/\s+/g, "")];
  return raw.replace(new RegExp(chars.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s│|]*"), "g"), "");
}

function completedReview(raw: string, nonce: string, wrapped = false): boolean {
  if (!nonce) return false;
  const text = withoutReviewExampleEcho(raw, nonce);
  const reply = extractVerdictJson<{ findings?: unknown; approve?: unknown; issues?: unknown }>(
    wrapped ? dewrapPaneVerdict(text, nonce) : text, nonce);
  return !!reply && (Array.isArray(reply.findings) || (typeof reply.approve === "boolean" && Array.isArray(reply.issues)));
}

const MAX_ACTIVITY_LOG_BYTES = 4 * 1024 * 1024;

function ownedLogProgress(path: string, markers: readonly RegExp[]): () => boolean | undefined {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const owned = lstatSync(path);
  let previous = Buffer.alloc(0);
  let completeThrough = 0;
  let invalid = false;
  return () => {
    if (invalid) return undefined;
    let fd: number | undefined;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== owned.dev || stat.ino !== owned.ino || stat.birthtimeMs !== owned.birthtimeMs
        || stat.uid !== owned.uid || stat.nlink !== 1 || stat.size < previous.length || stat.size > MAX_ACTIVITY_LOG_BYTES) {
        invalid = true;
        return undefined;
      }
      if (stat.size === 0) return false;
      const snapshot = Buffer.alloc(stat.size);
      if (readSync(fd, snapshot, 0, snapshot.length, 0) !== snapshot.length) return undefined;
      if (!snapshot.subarray(0, previous.length).equals(previous)) {
        invalid = true;
        return undefined;
      }
      previous = snapshot;
      const end = snapshot.lastIndexOf(10) + 1;
      const fresh = snapshot.toString("utf8", completeThrough, end);
      completeThrough = end;
      return markers.some((marker) => marker.test(fresh));
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

// Queue row 406; D-2187 add.99 and add.100: a codex judge or review seat carries only its checked Vite temp leaf grant
// (codexSeatViteLeaf). A refused leaf or unavailable permission profile is a seat-launch failure.
function seatLaunchCommand(adapter: WorkerAdapter, role: string | undefined, cwd: string, pf: string, model: string,
  effort: Effort | undefined, decode: unknown, launchMode: SeatLaunchMode, timeoutMs: number):
  { command: string; bufferedReview?: true; readProgress?: () => boolean | undefined } {
  const build = () => decode
    ? adapter.headlessCommand(pf, model, effort, "stream")
    : adapter.headlessCommand(pf, model, effort);
  if (role !== "judge" && role !== "review" && role !== "consult") return { command: build() };
  const installedRelease = (seatHealth.getStore() ?? readDoctor(cwd))?.[adapter.id]?.version;
  const bufferedReview = adapter.id === "agy" && role === "review" && !decode;
  const request = { adapter: adapter.id, role, launchMode, installedRelease } as const;
  // The resolver maps a visible agy review onto its headless probe when no pane-specific row exists.
  let profile = resolveSeatPermission({ ...request, ...(decode ? { output: "stream" } : {}) });
  const evidence = profile.state !== "unavailable" && installedRelease && !profile.drift ? profile.agyActivity : undefined;
  let log: string | undefined;
  let markers: RegExp[] = [];
  if (bufferedReview && evidence?.source === "agy --log-file"
    && evidence.invocationIdentity === "one --log-file path per launch"
    && (profile.state === "legacy"
      || (profile.state === "confined" && profile.argv[profile.argv.indexOf("--log-file") + 1] === "@AGYLOG@"))) {
    markers = evidence.progressMarkers.flatMap((marker) => {
      const event = /^([a-zA-Z][a-zA-Z0-9]*)(?: x[1-9][0-9]*)?$/.exec(marker)?.[1];
      return event ? [new RegExp(String.raw`\b${event}\b`)] : [];
    });
    if (markers.length === evidence.progressMarkers.length) {
      log = join(dirname(pf), `agy-${randomBytes(16).toString("hex")}.log`);
      const path = log;
      if (profile.state === "confined") {
        profile = { ...profile, argv: profile.argv.map((arg, index, argv) => arg === "@AGYLOG@" ? path
          : argv[index - 1] === "--print-timeout" ? `${Math.ceil(3 * timeoutMs / 1000) + 1}s` : arg) };
      }
    }
  }
  try {
    // An inactive profile launches agy's released print command; the adapter renders the owned log from the seat context.
    const command = withSeatPermission({ ...request, profile, invocation: {
      cwd, promptFile: pf, ...(log && profile.state === "legacy" ? { activityLog: log } : {}),
    } }, build);
    let readProgress: (() => boolean | undefined) | undefined;
    if (log && command.includes(`--log-file ${shq(log)}`)) {
      try { readProgress = ownedLogProgress(log, markers); } catch { /* no verifiable activity source */ }
    }
    return { command, ...(bufferedReview ? { bufferedReview, readProgress } : {}) };
  } catch (error) {
    if (!(error instanceof SeatLaunchError) && (error instanceof SeatPermissionLaunchError || adapter.id === "codex")) {
      throw new SeatLaunchError(`${adapter.id}:${model}`, error);
    }
    throw error;
  }
}

async function runHeadlessDetailed(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<LlmRunResult> {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-llm-"));
  try {
    const pf = join(dir, "prompt.md");
    writeFileSync(pf, prompt);
    const decode = gateStreamDecoder(adapter, prompt);
    const role = seatRoleFromPrompt(prompt);
    const { command, bufferedReview, readProgress } = seatLaunchCommand(
      adapter, prompt.startsWith("TICKMARKR-CONSULT") ? "consult" : role, cwd, pf, model, effort, decode, "headless", timeoutMs);
    const hardMs = readProgress ? 3 * timeoutMs : timeoutMs;
    let activity: ReviewActivity | undefined;
    let activityTimeout: ReviewActivityTimeout | undefined;
    const nonce = extractPromptNonce(prompt) ?? "";
    // Row 417; D-2187 add.77: a judge/review seat's pipes are teed to a log the fail-fast check reads while it runs.
    const watch = role === "judge" || role === "review" ? new TransportWatch(prompt, adapter.harnessBannerRows) : undefined;
    const log = join(dir, "seat.log");
    if (watch) writeFileSync(log, "");
    const kill = new AbortController();
    let completedLog: string | undefined;
    const ceiling = seatShellCeiling(hardMs, {
      externalClock: true,
      deadline: clock => {
        const binding = activity?.observe(clock.activeMs);
        activityTimeout = binding?.cause;
        return binding ?? { limitMs: hardMs, deadlineMs: hardMs };
      },
      completedInGap: () => {
        if (role !== "review") return false;
        let raw: string;
        try { raw = readFileSync(log, "utf8"); } catch { return false; }
        if (!completedReview(decode ? decode(raw).output : raw, nonce)) return false;
        completedLog = raw;
        return true;
      },
      onReply: () => kill.abort(),
    });
    // The buffered print path can drain its tee in the dispatch pipeline before reporting exit.
    const dispatch = watch ? (bufferedReview ? teePaneSeatCommand : teeSeatCommand)(command, log) : command;
    const r = await (async () => {
      const stopWatch = watch
        ? pollTransport(watch, () => readFileSync(log, "utf8"),
          () => kill.abort(), gateWaitSliceMs(timeoutMs))
        : undefined;
      // Queue row 340 (D-2180): every agent this launches is sealed from the caller's host addressing, including a
      // role-less caller the prompt cannot name a seat for; only a seat role (judge, review, scope) sets its marker.
      const approved = approvedEnvironment.getStore();
      const launch: typeof sh = approved ? (cmd, dir, ms, options) => shell(cmd, dir, ms!, false, options) : sh;
      try { return await launch(dispatch, cwd, hardMs + 30_000, {
        onSpawn: pid => {
          if (bufferedReview) activity = new ReviewActivity(timeoutMs, readProgress);
          ceiling.onSpawn(pid);
        },
        onExit: ceiling.onExit,
        deadlineCheckMs: Math.min(HOST_DEADLINE_CHECK_MS, readProgress ? Math.ceil(timeoutMs / 4) : timeoutMs),
        onDeadlineCheck: (clock, _atCeiling, gap) => ceiling.check(clock, gap),
        ownsLeader: ceiling.ownsLeader, agent: true,
        signal: kill.signal,
        env: approved ? approved() : seatReadEnvironment(),
        ...(role ? { seat: role } : {}),
      }); }
      finally {
        stopWatch?.();
        await ceiling.stop();
      }
    })();
    // The ended reading is the same append-only seat log the live checks read, in its write order — never the
    // pipes concatenated, which reorder an echo split across stdout and stderr (row 417; D-2187 add.77).
    let transport = {};
    if (watch) {
      try { watch.observe(readFileSync(log, "utf8"), true); } catch { /* an unreadable log proves nothing */ }
      transport = { transport: completedLog === undefined && (kill.signal.aborted || watch.reconnectOnly) };
    }
    const timeout = ceiling.timeout ?? r.timeout;
    const timedOut = ceiling.timedOut || r.timedOut === true;
    const termination = completedLog === undefined ? { exitCode: r.code } : {};
    if (decode) {
      const turn = decode(completedLog ?? r.stdout);
      return { output: turn.output, streamRaw: turn.raw, ...(turn.limited ? { limited: true } : {}), seatAuthoredBytes: turn.seatAuthoredBytes,
        ...termination, timedOut, ...(timeout ? { timeout } : {}), ...transport };
    }
    const output = completedLog ?? (r.stdout + "\n" + r.stderr);
    if (bufferedReview && timedOut) activityTimeout ??= "unknown-timeout";
    return { output, ...termination, timedOut, ...(timeout ? { timeout } : {}), ...(activityTimeout ? { activityTimeout } : {}),
      seatAuthoredBytes: Buffer.byteLength(reviewSeatOutput(output, nonce, adapter.harnessBannerRows).trim()), ...transport };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runHeadless(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<string> {
  return (await runHeadlessDetailed(adapter, model, prompt, cwd, timeoutMs, effort)).output;
}

/** `wait`, or the stop of the work it belongs to: a driver that asks its host without a shell has no signal of its own. */
function untilStopped<T>(wait: Promise<T>): Promise<T> {
  const signal = executionSignal();
  if (!signal) return wait;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    wait.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

// v1.1 default path: the same headless CLI call, but dispatched through the driver
// as a visible named agent (herdr pane), with the quote-split completion wrapper.
async function runViaDriverDetailed(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  via: LlmVia,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<LlmRunResult> {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-llm-"));
  let slot: Slot | undefined;
  let accountant: GateCpuAccountant | undefined;
  let forceClose = false;
  const scriptPath = join(dir, "dispatch.sh");
  // Outside the budget: its commands would be refused once the time is up or the work is stopped, and the seat would live on.
  const closeSeat = () => withoutExecutionBudget(async () => {
    if (!slot) return;
    await accountant?.stop();
    // Census before every close, including early launch/liveness failures and an exited script.
    await reapSeatTree({ marker: scriptPath, recorded: accountant?.recorded });
    await via.driver.close(slot);
    slot = undefined;
  });
  try {
    const pf = join(dir, "prompt.md");
    writeFileSync(pf, prompt);
    const decode = gateStreamDecoder(adapter, prompt);
    const streamPath = join(dir, "turn.jsonl");
    if (decode) writeFileSync(streamPath, "");
    const readTurn = () => decode?.(readFileSync(streamPath, "utf8"));
    // OBS-50: bootstrap in a script beside the prompt — pane sees one short bash line + banner, not the raw inline command
    const nonce = extractPromptNonce(prompt) ?? generateVerdictNonce();
    const role = seatRoleFromPrompt(prompt);
    // Row 417; D-2187 add.77: a judge/review seat's pipes are teed to an append-only log the fail-fast check reads.
    const seatLog = join(dir, "seat.log");
    const gateSeat = prompt.startsWith("TICKMARKR-JUDGE") || prompt.startsWith("TICKMARKR-REVIEW");
    const { command: launch, bufferedReview, readProgress } = seatLaunchCommand(
      adapter, prompt.startsWith("TICKMARKR-CONSULT") ? "consult" : role, cwd, pf, model, effort, decode, "pane", timeoutMs);
    let clock: HostClock | undefined;
    let activity: ReviewActivity | undefined;
    let activityTimeout: ReviewActivityTimeout | undefined;
    const seatCommand = decode ? `( ${launch} ) | tee ${shq(streamPath)}` : launch;
    if (gateSeat) writeFileSync(seatLog, "");
    const readSeatLog = () => { try { return readFileSync(seatLog, "utf8"); } catch { return ""; } };
    writeFileSync(scriptPath, [
      "export BASH_SILENCE_DEPRECATION_WARNING=1",
      // D-2174: the pane shell's host may carry an inherited marker; only a judge, review or scope seat names a role.
      seatExchangeEnvironment("review"),
      `unset ${SEAT_MARKER_ENV}`,
      ...(role ? [`export ${SEAT_MARKER_ENV}=${role}`] : []),
      bannerShell(),
      ...(decode ? ["set -o pipefail"] : []),
      // Queue row 439; D-2187 add.176: the seat script seals its own agent, whatever terminal runs it.
      agentEnvShellPrefix(),
      gateSeat ? teePaneSeatCommand(seatCommand, seatLog) : seatCommand,
      gateExitTrailer(nonce),
    ].join("\n"));
    try {
      slot = await via.driver.slot(cwd, rolePaneNameFromPrompt(prompt, via.name), via.label ? { label: via.label } : undefined);
      via.onSlot?.(slot);
      if (bufferedReview) {
        executionSignal()?.throwIfAborted(); // the budget too: a review has its own clock from here
        activity = new ReviewActivity(timeoutMs, readProgress);
        clock = new HostClock();
      }
      throwIfStopped();
      await via.driver.run(slot, paneDispatchCommand(scriptPath));
    } catch (error) {
      forceClose = true; // a half-launched pane is closed, never kept
      throw new SeatLaunchError(`${adapter.id}:${model}`, error);
    }
    if (via.driver.sendKey) {
      // Queue row 342 (D-2180): the shared trust answer (src/run/trust-dialog.ts) on the slot's rendered frame when the
      // driver has one — Claude's dialog is a verified Down → re-read → Enter, never a bare Enter that exits the seat.
      // An answer that is not "answered" (refused, or a submit rejected after dispatch) pages the operator; it never buys
      // a second sequence.
      const seat = slot;
      const sendKey = via.driver.sendKey.bind(via.driver);
      const readFrame = () => (seat.readScreen ? seat.readScreen() : via.driver.read(seat, 400));
      // The seat's startup budget is fixed at launch, BEFORE the first frame read, and never recomputed: a first read
      // that ends at or after it refuses with no Down and no Enter (a slow read never buys a fresh budget).
      const deadline = Date.now() + Math.min(timeoutMs, REVIEW_FIRST_LIVENESS_MS);
      try {
        const frame = await readFrame();
        if (matchesTrustDialog(frame, adapter.trustDialog)) {
          const answer = await answerTrustDialog({
            dialog: adapter.trustDialog, frame, read: readFrame, sendKey: (key) => sendKey(seat, key), deadline,
          });
          if (answer.outcome !== "answered") {
            const left = answer.outcome === "refused" ? "left unanswered" : "answer unconfirmed";
            await via.driver.notify(`tickmarkr: ${seat.name} trust dialog ${left} (${answer.reason}) — answer it in its pane`, { tier: "attention" });
          }
        }
      } catch {
        /* a failed pre-wait read must not replace the verdict wait */
      }
    }
    // nonce-suffixed exit only: a displayed bare "TICKMARKR_EXIT:" or another call's marker must not
    // false-complete — same guard the worker path uses (daemon.ts:330-331).
    const exitPattern = `TICKMARKR_EXIT_${nonce}:\\d`;
    let out: string;
    let timeout: TimeoutObservation | undefined;
    let launchNeverStarted = false;
    let silentAtBeat = false;
    let seatAuthoredBytes = 0;
    let transport: boolean | undefined;
    if (!gateSeat) {
      await untilStopped(via.driver.waitOutput(slot, exitPattern, timeoutMs, { regex: true }));
      out = await via.driver.read(slot, 400);
    } else {
      // Review and judge waits are sliced so the two-leg inactivity policy can observe the pane and
      // the exact dispatch script's process tree between waits. The accountant retains short-lived
      // descendants with the same semantics as daemon workers; llm.ts depends only on stall.ts.
      accountant = gateCpuAccountantFactory(scriptPath, cwd);
      await accountant.start();
      clock ??= new HostClock();
      out = await via.driver.read(slot, 400);
      const reviewing = prompt.startsWith("TICKMARKR-REVIEW");
      // Row 417; D-2187 add.77: the per-dispatch accumulated reading is the seat log; the pane's snapshot forgets.
      const watch = new TransportWatch(prompt, adapter.harnessBannerRows);
      watch.observe(readSeatLog());
      let turn = readTurn();
      seatAuthoredBytes = turn?.seatAuthoredBytes ?? Buffer.byteLength(reviewSeatOutput(out, nonce, adapter.harnessBannerRows));
      let firstLivenessObserved = false;
      let priorSnapshot = normalizeStallSnapshot(out);
      const anchoredAt = Date.now();
      let quietSince = anchoredAt;
      const initialCpu = accountant.read();
      let priorCpuMs = initialCpu.cpu?.ms;
      let priorGaps = initialCpu.gaps;
      let cpuFlatSince = initialCpu.cpu === undefined ? undefined : anchoredAt;
      let gap = clock.check(0);
      const exitMarker = new RegExp(exitPattern);
      while (true) {
        // An exit already visible after an overdue initial read takes precedence over the deadline.
        if (gap && exitMarker.test(out)) break;
        if (gap && reviewing) {
          turn = readTurn();
          const transcript = turn?.output ?? readSeatLog();
          if (completedReview(transcript, nonce)) {
            if (!turn) out = transcript;
            break;
          }
          if (!turn && completedReview(out, nonce, true)) break;
        }
        if (gap) clock.check(0); // Include the time spent reading the sleep record before enforcing the limit.
        const activeMs = clock.activeMs;
        const binding = activity?.observe(activeMs) ?? { limitMs: timeoutMs, deadlineMs: timeoutMs, cause: undefined };
        const remaining = binding.deadlineMs - activeMs;
        if (remaining <= 0) {
          timeout = clock.timeout(binding.limitMs, binding.deadlineMs);
          activityTimeout = binding.cause;
          if (reviewing || decode) forceClose = true;
          break;
        }
        const pollMs = activity?.pollMs ?? (reviewing && !decode ? HOST_DEADLINE_CHECK_MS : GATE_WAIT_SLICE_MS);
        const sliceMs = gateWaitSliceMs(Math.min(remaining, pollMs));
        const matched = await via.driver.waitOutput(slot, exitPattern, sliceMs, { regex: true });
        const raw = await via.driver.read(slot, 400);
        out = raw;
        turn = readTurn();
        gap = clock.check(sliceMs, { completedWait: true });
        seatAuthoredBytes = Math.max(seatAuthoredBytes, turn?.seatAuthoredBytes ?? Buffer.byteLength(reviewSeatOutput(raw, nonce, adapter.harnessBannerRows)));
        if (matched || exitMarker.test(out)) break;
        if (gap) continue;
        watch.observe(readSeatLog());
        if (watch.dead) {
          forceClose = true;
          break;
        }

        const now = Date.now();
        // A binding review deadline takes precedence over the first liveness beat.
        if (activity || clock.activeMs >= timeoutMs) continue;
        // Stream judge/review seats prove launch with init, not a byte floor: a thinking seat can
        // legitimately emit nothing after init until its verdict. Other adapters retain their beat.
        if ((reviewing || decode) && via.driver.interactive && adapter.paneReviewBuffersOutput !== true && !firstLivenessObserved && clock.activeMs >= REVIEW_FIRST_LIVENESS_MS) {
          firstLivenessObserved = true;
          if (turn ? !turn.started : seatAuthoredBytes === 0) {
            launchNeverStarted = true;
            forceClose = true;
            break;
          }
          if (!decode && seatAuthoredBytes < REVIEW_SILENT_BYTE_FLOOR) {
            silentAtBeat = true;
            forceClose = true;
            break;
          }
        }
        // Producing reviews own their full ceiling; inactivity is not a review verdict.
        if (reviewing || decode) continue;
        const snapshot = normalizeStallSnapshot(raw);
        if (snapshot !== priorSnapshot) {
          priorSnapshot = snapshot;
          quietSince = now;
        }

        const observation = accountant.read();
        const cpu = observation.cpu;
        if (observation.gaps !== priorGaps || cpu === undefined) {
          // Missing evidence is a hold-open signal, never guessed inactivity. A later measurable
          // sample starts a fresh complete window rather than inheriting quiet time across the gap.
          priorGaps = observation.gaps;
          priorCpuMs = undefined;
          cpuFlatSince = undefined;
          quietSince = now;
          continue;
        }
        if (priorCpuMs === undefined || cpu.ms !== priorCpuMs) {
          // Any process-tree CPU movement holds the call open and re-arms both clocks. Equality only
          // becomes "flat" after the existing resolution-aware quantum window has elapsed.
          priorCpuMs = cpu.ms;
          cpuFlatSince = now;
          quietSince = now;
          continue;
        }
        const cpuFlatFor = now - (cpuFlatSince ?? now);
        const snapshotQuietFor = now - quietSince;
        if (cpuFlatFor >= harvestCpuFlatWindowMs(cpu.resolutionMs)
          && snapshotQuietFor >= gateInactivityWindowMs) {
          via.onInactivity?.();
          break;
        }
      }
      watch.observe(readSeatLog(), true);
      transport = watch.reconnectOnly;
    }
    const exitCode = Number(new RegExp(`TICKMARKR_EXIT_${nonce}:(\\d+)`).exec(out)?.[1]);
    // Quiesce a killed stream before the final snapshot, including bytes tee wrote during close.
    if (forceClose && slot) {
      await closeSeat();
    }
    const turn = readTurn();
    return {
      output: turn ? turn.output : dewrapPaneVerdict(out, nonce),
      ...(turn ? { streamRaw: turn.raw, ...(turn.limited ? { limited: true } : {}) } : {}),
      ...(Number.isFinite(exitCode) ? { exitCode } : {}),
      timedOut: timeout !== undefined,
      ...(timeout ? { timeout } : {}),
      ...(activityTimeout ? { activityTimeout } : {}),
      launchNeverStarted,
      silentAtBeat,
      seatAuthoredBytes: turn?.seatAuthoredBytes ?? seatAuthoredBytes,
      ...(transport === undefined ? {} : { transport }),
    };
  } catch (error) {
    // Row 360; D-2184 add.19: close an unreadable seat even when kept, before existing no-verdict recovery.
    if (error instanceof HcReadUnavailableError) forceClose = true;
    throw error;
  } finally {
    try {
      await withoutExecutionBudget(async () => accountant?.stop());
      if (slot && (forceClose || !via.keep || stoppedByUser())) await closeSeat();
    } finally {
      // Unconditional and synchronous: a stop/close failure must not leak this call's prompt and script.
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function runViaDriver(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  via: LlmVia,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<string> {
  return (await runViaDriverDetailed(adapter, model, prompt, cwd, via, timeoutMs, effort)).output;
}

// OBS-155: a TUI renders the verdict as a bullet and HARD-wraps it at pane width with a 2-space
// continuation indent, splitting words mid-token — so literal newlines land inside JSON string
// literals and ZERO lines begin with `{`. `--source recent-unwrapped` cannot undo it: the wrap is
// the TUI's own rendering, not a terminal soft wrap (driver.read already requests that source, and
// the captured k3 transcript arrived wrapped anyway). A perfect verdict was therefore scored a
// flake and rescued by a retry on another channel — 70 such judge-retries are on record across
// k3, fable AND sol, so this is a width-dependent flake generator under every pane-mode gate.
//
// Fail-closed by construction, per the overseer's constraints: reconstruction is bounded to the
// brace-delimited region, the rejoined text must PARSE, and it must carry THIS call's nonce.
// Anything else returns the bytes untouched, so an unparseable verdict stays a failure. The
// reconstruction is APPENDED, never substituted: extractJson takes the last balanced object, so
// the good copy wins while the original rendering survives verbatim for the evidence capture.
export function dewrapPaneVerdict(out: string, nonce: string): string {
  if (!out.includes(nonce)) return out;
  // Preserve already-readable responder bytes; only a genuinely wrapped verdict needs reconstruction.
  if (extractVerdictJson<Record<string, unknown>>(out, nonce)) return out;
  const lines = out.split("\n");
  // OBS-209: EVERY brace-start is a candidate, scanned newest-first. findIndex took only the first,
  // so any earlier line beginning with `{` — a quoted snippet, a lone brace in the reviewer's own
  // reasoning — captured the scan, and the real verdict below it was unreachable no matter how far
  // the join extended. Measured on run-20260728-110135 T1: kimi's nonce-bound APPROVAL sat at line
  // 382 behind a bare `{` at line 189, so a passing review was recorded `malformed-verdict` and
  // parked the task. Newest-first matches extractJson, which takes the LAST balanced object.
  const starts: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:[•*-]\s+)?\{/.test(lines[i]!)) starts.push(i);
  }
  for (let si = starts.length - 1; si >= 0; si--) {
    const start = starts[si]!;
    for (let end = start; end < lines.length; end++) {
      const joined = lines
        .slice(start, end + 1)
        .map((line, i) => (i === 0 ? line.replace(/^\s*(?:[•*-]\s+)?/, "") : line.replace(/^\s+/, "")))
        .join("")
        .trimEnd();
      // ponytail: no verdict is a megabyte; abandon a runaway candidate rather than rejoin the
      // whole transcript once per brace-start. Raise the ceiling if a real verdict ever exceeds it.
      if (joined.length > 1_000_000) break;
      if (!joined.endsWith("}")) continue;
      try {
        const parsed: unknown = JSON.parse(joined);
        // the nonce IS the acceptance test — never reconstruct a verdict this call did not ask for
        if (parsed && typeof parsed === "object" && (parsed as { nonce?: unknown }).nonce === nonce) {
          return `${out}\n${joined}`;
        }
      } catch {
        /* not yet a complete object — keep extending within the bounded region */
      }
    }
  }
  return out;
}

export async function runLlmDetailed(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  via?: LlmVia,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<LlmRunResult> {
  const result = await (via
    ? runViaDriverDetailed(adapter, model, prompt, cwd, via, timeoutMs, effort)
    : runHeadlessDetailed(adapter, model, prompt, cwd, timeoutMs, effort));
  llmOutputCapture.getStore()?.push(result.output);
  return result;
}

export async function runLlm(
  adapter: WorkerAdapter,
  model: string,
  prompt: string,
  cwd: string,
  via?: LlmVia,
  timeoutMs = 300000,
  effort?: Effort,
): Promise<string> {
  return (await runLlmDetailed(adapter, model, prompt, cwd, via, timeoutMs, effort)).output;
}

export function extractJson<T>(raw: string): T | null {
  const fenced = [...raw.matchAll(/```json\s*\n([\s\S]*?)```/g)].at(-1);
  if (fenced) {
    try {
      const v = JSON.parse(fenced[1]);
      if (v && typeof v === "object") return v as T;
    } catch {
      /* fall through to bare objects */
    }
  }
  // Find the last balanced {...} object by scanning backwards from the last }
  let pos = raw.length - 1;
  while (pos >= 0) {
    const end = raw.lastIndexOf("}", pos);
    if (end === -1) return null;
    let depth = 1;
    for (let i = end - 1; i >= 0; i--) {
      if (raw[i] === "}") depth++;
      else if (raw[i] === "{") {
        depth--;
        if (depth === 0) {
          try {
            const v = JSON.parse(raw.slice(i, end + 1));
            if (v && typeof v === "object") return v as T;
          } catch {
            /* keep scanning */
          }
          pos = i - 1;
          break;
        }
      }
    }
    if (depth !== 0) return null; // No matching brace found
  }
  return null;
}

/** Fable F3: verdict JSON must echo the call nonce — skip unbound or mismatched objects. */
export function extractVerdictJson<T>(raw: string, nonce: string): T | null {
  const fenced = [...raw.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  for (let fi = fenced.length - 1; fi >= 0; fi--) {
    try {
      const v = JSON.parse(fenced[fi]![1]);
      if (v && typeof v === "object" && v.nonce === nonce) {
        const { nonce: _n, ...rest } = v as { nonce?: string };
        return rest as T;
      }
    } catch {
      /* fall through */
    }
  }
  for (let start = raw.lastIndexOf("{"); start >= 0;) {
    const nextStart = start === 0 ? -1 : raw.lastIndexOf("{", start - 1);
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const char = raw[i]!;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try {
          const v = JSON.parse(raw.slice(start, i + 1));
          if (v && typeof v === "object" && v.nonce === nonce) {
            const { nonce: _n, ...rest } = v as { nonce?: string };
            return rest as T;
          }
        } catch {
          /* keep scanning */
        }
        break;
      }
    }
    start = nextStart;
  }
  return null;
}
