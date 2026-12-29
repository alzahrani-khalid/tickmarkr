import { AsyncLocalStorage } from "node:async_hooks";
import type { SeatCommandContext } from "./seat-permissions.js";
import { statSync } from "node:fs";
import { z } from "zod";
import type { TickmarkrConfig, Tier } from "../config/config.js";
import type { Effort, Task } from "../graph/schema.js";
import type { VerdictUnparseableCause } from "../gates/verdict-cause.js";

// SPEND-01/06: normalized token counts — the measurable fact. NO cost field, ever: CLIs report
// cost:0 on sub plans and notional list prices on others (LIVE-CHECK finding 3); money is Phase 18's
// derivation (operator price × tokens), never a CLI claim (SPEND-06).
export const TokenUsageSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cacheRead: z.number().int().nonnegative().optional(),
  cacheWrite: z.number().int().nonnegative().optional(),
  reasoning: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

// SPEND-02 accumulation across attempts. The inner ?? 0 is the ONE sanctioned coalesce for usage —
// safe ONLY behind the both-undefined guard (mirrors classify()'s consults ?? 0 precedent): it can
// merge two observed counts, it can never MATERIALIZE a count for an unobserved attempt. Absent+absent
// stays absent; the top-level fold in daemon.ts only calls this when attemptUsage is real.
export function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return b;
  const add = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    input: a.input + b.input, output: a.output + b.output,
    cacheRead: add(a.cacheRead, b.cacheRead), cacheWrite: add(a.cacheWrite, b.cacheWrite),
    reasoning: add(a.reasoning, b.reasoning),
  };
}

// OBS-1182: effort rides beside the seat (absent = the CLI's own default); channelKey and the model id never carry it.
export interface Assignment { adapter: string; model: string; channel: "sub" | "api"; tier: Tier; effort?: Effort }
export interface BillingChannel { adapter: string; vendor: string; model: string; channel: "sub" | "api"; tier: Tier; identity?: string; effort?: Effort; score?: number }
export const MODEL_PROBE_ERRORS = ["EMFILE", "EAGAIN", "ENFILE", "ENOMEM", "ENOSPC"] as const;
export type ModelProbeError = typeof MODEL_PROBE_ERRORS[number];
// Queue rows 353, 362 and 367 R3 (D-2187 condition 2): the probe's typed failure class. Every class stays
// unroutable (authed false); it changes only the record and the word each surface renders for it.
export type ModelProbeFailure = "launch-fault" | "timeout";
export interface ModelAuth { context?: string; authed: boolean; reason?: string; cause?: "unknown-model"; failure?: ModelProbeFailure; probeError?: ModelProbeError; probedAt: string; identity?: string }
/** Rows 353 and 367 R3: the failed verdict's word — a launch fault or a timeout is never rendered as a sign-out. */
export const failedVerdictLabel = (failure: ModelProbeFailure | undefined): string =>
  failure === "launch-fault" ? "launch fault" : failure === "timeout" ? "timed out" : "unauthed";
export interface ModelListingOutcome { status: "succeeded" | "unavailable"; reason?: string }
export interface ModelListing extends ModelListingOutcome { models: string[] }
// v2.6.4 T2 (B1a): a model's retirement notice — a listed row's, or (v2.6.9) a hidden row's dated one —
// copied verbatim from the CLI's own cache, never inferred from a model name. `successor` is the CLI's
// named upgrade target, not a tier claim.
export interface ModelRetirement { retiresAt: string; successor?: string }
// Queue row 502; D-2187 add.363: fetched facts belong to the observed identity, never a floating alias.
export interface ModelFacts { as: string; score?: number; priceIn?: number; priceOut?: number; speed?: number; name?: string }
// A process-local veto, not a probe. Symbols cannot leak into doctor.json when a
// runtime writer persists a readmission or other unrelated verdict.
export const INVENTORY_BLOCKS = Symbol("fleet inventory exclusions");
export interface AuthHealth {
  [INVENTORY_BLOCKS]?: ReadonlySet<string>;
  observation?: { context: string; at: string; previousVersion?: string;
    lastListing?: { models: string[]; at: string }; previousAliases?: Record<string, string> };
  installed: boolean; authed: boolean; version?: string; models: string[]; note?: string;
  // v1.5 MODEL-02: ISO timestamp — additive-optional, pre-v1.5 doctor.json lacks it, readers use ?.
  modelsDetectedAt?: string;
  // Advisory listing evidence. Native empty arrays cannot establish a successful empty list.
  modelListing?: ModelListingOutcome;
  // HYG-05: models this adapter can GENUINELY serve (pi-only in v1.11). Three-valued by channel:
  // model ∈ servable ⇒ authed; model ∉ servable (defined) ⇒ unauthed ⇒ not advertised, map pin ⇒ RoutingError;
  // servable === undefined ⇒ UNKNOWN ⇒ no filtering (fail closed on the CHANNEL, never on the run).
  // Per-provider granularity a tri-state boolean cannot express (D36-C); other four adapters never set it.
  servable?: string[];
  // v1.21: doctor probes only configured models. Missing from old doctor.json is unknown and fails closed
  // for routing unless cfg.routing.allowUnverifiedModels restores legacy compatibility.
  modelAuth?: Record<string, ModelAuth>;
  modelIdentities?: Record<string, string>;
  modelFacts?: Record<string, ModelFacts>;
  // Billing observed by doctor, independent of the configured tier and model vendor.
  modelBilling?: Record<string, BillingChannel["channel"]>;
  // v2.6.4 T2 (B1a): per listed model — null = listed with NO retirement notice (known clean), a record
  // = the CLI's notice; v2.6.9 also records a hidden row's dated notice (never null for a hidden row, D-1526).
  // A missing key is unknown (the CLI's notice was absent or malformed); the whole
  // field missing is unknown too (pre-2.6.4 doctor.json, unreadable cache). Advisory: routing never reads it.
  modelRetirements?: Record<string, ModelRetirement | null>;
  // v2.6.9 (queue row 64, D-1526): ids the CLI's own list marks hidden (codex visibility "hide") — positive
  // evidence it stopped offering them. Routing excludes a configured id found here whatever the listed/configured
  // overlap; MODEL-04's fail-open still covers ids with no such evidence. Missing = unknown (older doctor.json).
  modelsHidden?: string[];
  // v2.6.5 T3 → v2.6.6 T9 (K): Codex record only — doctor's worker-grant probe (codex-commit-check.ts), the
  // closed table below. Absent or outside the table = unknown (pre-2.6.5 doctor.json, stubbed adapter).
  // escape is a BLOCKING security warning in doctor and plan for every Codex role; routing never reads it.
  codexCommit?: CodexCommitStatus;
  // v2.6.5 T10 (A1): the FIRST record of doctor.json only (registry order) — launchservicesd's last
  // readable identity and the one advisory its last change raised (launchservices-check.ts). Absent =
  // unknown. Retained across doctor writes. Advisory: verdicts, retries and routing never read it.
  launchServices?: LaunchServicesRecord;
}
export interface LaunchServicesRecord { pid: number; start: string; advisory?: string }
/** allowed: linked branch commit landed, shared hooks/common root denied · protected: commit denied, controls
 *  readable · escape: a unique hostile member was written · unknown: unreadable or contradictory receipts. */
export type CodexCommitStatus = "allowed" | "protected" | "escape" | "unknown";

export function modelAuthed(health: AuthHealth | undefined, model: string, allowUnverifiedModels = false): boolean {
  const authed = health?.modelAuth?.[model]?.authed;
  return authed === true || (authed === undefined && allowUnverifiedModels);
}
export interface Invocation { command: string }
// OBS-1175: `cause` is the parse boundary's own answer to "was a trailer parsed?" — present on every
// unparsed result, absent on every parsed one. A summary is worker-written text, never that answer.
/** What a worker says stopped it, outside its own work. Its own claim: recorded and shown, never evidence for a gate. */
export interface WorkerProblem { kind: "environment" | "spec" | "unreadable"; detail: string }
export interface WorkerResult { ok: boolean; summary: string; deviations: string[]; raw: string; problem?: WorkerProblem; cause?: VerdictUnparseableCause }

// v1.69 T6: adapters whose real TUI has no argv-seeding surface can still be launched interactively by
// opening the TUI first, waiting for a deterministic readiness marker, and then injecting the task as a
// single submitted turn. `interactiveSeed` is ignored unless `interactiveCommand` is also in play.
export type SeedBannerConfirmResult =
  | { ok: true; sessionId?: string }
  | { ok: false; error: string };

export interface InteractiveSeed {
  launch(model: string): string;
  readinessMatch: string;
  seedLine(promptFile: string): string;
  // v1.71 T2: optional launch-banner model check — runs on the generic dispatch path before seed injection.
  confirmBanner?(banner: string, assignedModel: string): SeedBannerConfirmResult;
}

// v1.23 T1: live tokens-in-context from a CLI's on-disk session store. `tokens` is the LAST turn's
// input-side fill (never a sum over turns). `limit` only when the store states a real window size.
export interface ContextUsage {
  tokens: number;
  limit?: number;
}

// Enough identity to resolve the store without spawning the agent CLI or touching a pane.
// `id` is the CLI session id (claude: herdr agent_session.value = filename stem under projects/<slug>/;
// pi: session file stem under sessions/<slug>/). `cwd` derives the project/session slug.
export interface SessionRef {
  cwd: string;
  id: string;
}

// v1.22 T5: workspace-trust pre-flight. doctor calls trust(repoRoot) when present; absent ⇒ n/a.
// trusted = already present in the CLI's store; seeded = tickmarkr just wrote it; action-required = the
// operator must run `command` once (exact shell line, or a named dialog when no store is seedable).
export type TrustVerdict =
  | { status: "trusted" }
  | { status: "seeded" }
  | { status: "action-required"; command: string };

// v1.22 T5 / OBS-19: for CLIs whose trust cannot be pre-seeded (cursor-agent: per-directory,
// non-persistent from headless --trust), the adapter declares a pane-text fingerprint + keystroke.
// The daemon matches a blocked/idle pane once per slot and auto-answers via driver.sendKey — tickmarkr
// created the worktree from the operator's own repo, so trusting is safe by construction. Any other
// blocked dialog still pages the operator.
// v1.89 T1 / OBS-414: the fingerprint is a VERBATIM CAPTURE of the workspace-trust prompt that CLI
// actually renders. Fixtures must be verbatim captures is this project's law since v1.79; it was
// never applied to fingerprints, and both prior repairs of this contract died on that gap. `kind`
// is absent on a capture so the shipped declarations stay byte-identical.
export interface CapturedTrustDialog {
  kind?: "dialog";
  fingerprint: string;
  key: string; // herdr pane send-keys token, e.g. "Enter"
}

// v1.89 T1 / OBS-414: an adapter that renders NO workspace-trust prompt says so, with a reason a
// reviewer can falsify. Optionality let an adapter opt out of stall protection by silence; a bare
// required capture was worse — it demanded a value where reality had none, and two independent
// workers invented one (prose matching no pane, then a generic tool-permission prompt whose Enter
// approves arbitrary execution). See .planning/RULING-v189-T1-reauthor.md.
export interface NoTrustDialog {
  kind: "none";
  reason: string;
}

export type TrustDialog = CapturedTrustDialog | NoTrustDialog;

export const TRUST_DIALOG_BLANK_MESSAGE =
  "trust-dialog fingerprint must be verbatim bytes captured from a workspace-trust prompt — a blank or whitespace-only fingerprint matches every pane";
// v1.89 T1 / OBS-414 round 3 — THE EVIDENCE. The word "trust" is not evidence of a capture: codex's
// real recorded gate is "Do you trust the contents of this directory?" and the handwritten prose
// "Do you trust this command?" is one word away, so no regex separates them — only the record does.
// Round 2 accepted the prose, and the daemon presses Enter on a match, which is auto-approval of an
// arbitrary tool call. So a fingerprint must be an ENUMERATED capture (APPROVED_TRUST_FINGERPRINTS
// below), and every pane here is VERBATIM, quoted from the record named beside it — the panes are the
// evidence each approved entry is checked against, never the acceptance rule themselves.
//
// Cost of the posture, stated plainly: an operator adding a CLI through the YAML drive contract
// cannot declare a trust dialog whose capture is not enumerated here — they declare {kind:"none",
// reason} and page a human, or contribute the capture. That is deliberate. The alternative is a stall
// protection that any plausible sentence can turn into a permission auto-approver.

// v1.75 T2 / OBS-137, claude-code 2.1.218 startup gate.
export const CLAUDE_TRUST_PANE = [
  "Accessing workspace:",
  "/tmp/untrusted-project",
  "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team).",
  "Yes, I trust this folder",
].join("\n");

// v1.75 T2 / OBS-137, codex 0.144.6 startup gate.
export const CODEX_TRUST_PANE = [
  "Do you trust the contents of this directory?",
  "Working with untrusted contents comes with higher risk of prompt injection.",
  "Trusting the directory allows project-local config, hooks, and exec policies to load.",
  "› 1. Yes, continue",
  "Press enter to continue",
].join("\n");

// v1.22 T5 / OBS-19, cursor-agent's per-worktree dialog.
export const CURSOR_TRUST_PANE = "Workspace Trust Required\nTrust this folder?";

// Queue row 215 (D-2118 add.1, D-2125): quoted from the recorded Grok Build 1.0.62 modal in
// tests/fixtures/grok-trust/grok-1.0.62.screen.txt; 1.0.67 renders these same modal rows centered.
export const GROK_TRUST_PANE = [
  "Do you trust the contents of this directory?",
  "/Users/…/repo",
  "Grok Build may run or modify contents in this directory,",
  "posing security risks.",
  "Yes, proceed                 y",
  "No, quit                     n",
].join("\n");

// Queue row 198, kimi 2.2.0's folder-trust modal on a fresh task worktree (run 1394 T3, read off the
// Orca screen before its one Enter). The worktree path is shortened as above; every other row is as
// rendered. 2.2.0 renamed the selected option, so the 0.29.0 fingerprint below never matched it and the
// seat sat on this modal for 21 minutes.
export const KIMI_TRUST_PANE = [
  "Trust this folder?",
  "↑↓ navigate · Enter select · Esc exit",
  "/Users/…/.tickmarkr/worktrees.noindex/tickmarkr-run-20261017-122301-…1394--T3",
  "No project integrations or instructions to activate.",
  "Trust is remembered for this folder, including future project config changes.",
  "Tool approvals follow your permission settings.",
  " ❯ Trust and continue",
  "   Exit",
].join("\n");

// OBS-358, live pane wW:p2TB of run-20260805-121252 — the dialog that cost 30 minutes — quoted from
// the record holding all five lines, .overseer/REPAIR-v186/GATE-T28-1.md (OBSERVATIONS.md abridges
// it to the first three). "← highlighted" is the observer's annotation of the selected row, kept
// exactly as recorded rather than tidied away. kimi 0.29.0; superseded by the 2.2.0 capture above.
export const KIMI_TRUST_PANE_029 = [
  "Trust this folder?",
  "  /Users/…/.tickmarkr/worktrees.noindex/tickmarkr-run-20260805-121252--T29",
  "❯ Trust this folder     ← highlighted",
  "    Enable project MCP servers. Remembered for this folder.",
  "  Don't trust",
].join("\n");

// OBS-406, live pane wW:p32A of run-20260806-121758-…214 T5 — the same gate in its MCP-trust
// wording, which is why kimi's fingerprint is the cursor+option row both headings share.
export const KIMI_MCP_TRUST_PANE = [
  "Kimi Code loads project-level MCP servers (.mcp.json, .kimi-code/mcp.json) only in trusted folders.",
  " ❯ Trust this folder      /      Don't trust",
].join("\n");

export const RECORDED_TRUST_PANES: readonly string[] = [
  CLAUDE_TRUST_PANE, CODEX_TRUST_PANE, CURSOR_TRUST_PANE, KIMI_TRUST_PANE, KIMI_TRUST_PANE_029, KIMI_MCP_TRUST_PANE,
  GROK_TRUST_PANE,
];

// v1.89 T1 / OBS-414 round 4 — EXACT, not "leading bytes of a recorded line". Round 3 accepted any
// prefix of a captured line, and every prefix of a trust prompt is also a substring of unrelated
// panes: `{fingerprint: "Trust"}` passed, then matched a tool-permission pane reading
// "Trust this command?" and handed the daemon an Enter to press on it — the auto-approval defect,
// reopened by the check meant to close it. `"Trust this folder"` (kimi's row minus its cursor glyph)
// passed the same way, and that exact string is the one OBS-406 measured producing 258 false wakes
// in 25 minutes on supervisor panes with the words on screen as prose.
//
// So the approved fingerprints are ENUMERATED, one per shipped capture, each the distinctive bytes
// of its own pane and nothing shorter. Kimi's carries the selection cursor because a live modal
// renders one and prose never does. Membership is exact; the corpus check below it keeps a list
// entry from drifting away from the pane it claims to quote.
export const APPROVED_TRUST_FINGERPRINTS: readonly string[] = [
  "Quick safety check: Is this a project you created or one you trust?", // claude-code 2.1.218, OBS-137
  "Do you trust the contents of this directory?", // codex 0.144.6, OBS-137
  "Workspace Trust Required", // cursor-agent, OBS-19
  "❯ Trust this folder", // kimi 0.29.0, OBS-358 + OBS-406 — the cursor glyph is load-bearing
  "❯ Trust and continue", // kimi 2.2.0, queue row 198 — the same gate with its option renamed
  "Grok Build may run or modify contents in this directory", // queue row 215, D-2125
];

const isApprovedFingerprint = (fingerprint: string): boolean =>
  APPROVED_TRUST_FINGERPRINTS.includes(fingerprint)
  && RECORDED_TRUST_PANES.some((pane) => pane.includes(fingerprint));

export const TRUST_DIALOG_UNRECORDED_MESSAGE =
  "trust-dialog fingerprint is not one of the approved workspace-trust captures — it must be exactly an entry of APPROVED_TRUST_FINGERPRINTS in src/adapters/types.ts (each the distinctive bytes of a recorded pane), not a prefix of one, a substring of one, or a sentence describing the prompt; declare {kind: none, reason} if the CLI renders none";

// The two variants, exported as one tuple so every schema that embeds a trust declaration (the
// drive contract in catalog.ts) is built from these bytes rather than restating them.
export const TRUST_DIALOG_VARIANTS = [
  z.object({
    kind: z.literal("dialog").optional(),
    // superRefine, not chained refine(): one failure yields ONE diagnosis, so the operator reads the
    // reason their declaration was refused instead of every rule it happened to trip.
    fingerprint: z.string().superRefine((fingerprint, ctx) => {
      const message = fingerprint.trim().length === 0 ? TRUST_DIALOG_BLANK_MESSAGE
        : isApprovedFingerprint(fingerprint) ? undefined
        : TRUST_DIALOG_UNRECORDED_MESSAGE;
      if (message) ctx.addIssue({ code: "custom", message });
    }),
    key: z.string().min(1),
  }).strict(),
  z.object({
    kind: z.literal("none"),
    reason: z.string().refine((r) => r.trim().length > 0, "a no-dialog declaration must state a falsifiable reason"),
  }).strict(),
] as const;

export const TrustDialogSchema = z.union(TRUST_DIALOG_VARIANTS);

// The discrimination lives HERE, at the keypress boundary every caller crosses: a no-dialog
// declaration never matches, so sendKey is unreachable for it without editing this function. The
// blank guard is the same fail-closed posture one layer below the schema.
export function matchesTrustDialog(paneText: string, dialog: TrustDialog): dialog is CapturedTrustDialog {
  if (dialog.kind === "none") return false;
  return dialog.fingerprint.trim().length > 0 && paneText.includes(dialog.fingerprint);
}

// v1.75 T1 / OBS-136: an adapter whose steady-state TUI presents a bordered input box declares
// one distinctive pane-text fingerprint. The herdr driver associates declarations with worker
// slots by the existing adapter-bearing dispatch name before that name is canonicalized.
// v1.77 / OBS-142: launchCommand identifies the adapter-owned bootstrap command that necessarily
// precedes the box; that command settles on a clean shell line, while every other delivery waits
// for the declared box itself. readinessTimeoutMs bounds that evidence loop per adapter.
// v1.85 T5 / OBS-140: typed delivery is licensed by DECLARED states, never by transcript shape.
// `match` is the box painted, `emptyMatch` the box carrying nothing, `occupiedMatch` the box still
// holding a prompt. An adapter may pin `occupiedMatch` directly, or leave it derived from the other
// two — but an adapter that declares neither cannot acknowledge a submission and is refused.
// OBS-620: prompt glyphs are adapter facts, just like the input-box matchers below. Keep the shipped
// set in one shell-readable table: the overseer receipt cannot import TypeScript, but it reads these
// exact declarations from src/ in a checkout or dist/ in an installed package. A newly shipped
// adapter therefore has one visible place where omission can be enumerated and refused.
export const ADAPTER_PROMPT_GLYPHS = {
  "claude-code": "❯",
  "codex": "›",
  "cursor-agent": ">",
  "opencode": ">",
  "pi": ">",
  "grok": ">",
  "kimi": ">",
  "qwen": ">",
  "freehand": ">",
  "omp": ">",
  "agy": ">",
  "prime-agent": ">",
  // Test-only, but declared so a fake interactive slot exercises the same fail-closed contract.
  "fake": ">",
} as const;

export type PromptGlyph = (typeof ADAPTER_PROMPT_GLYPHS)[keyof typeof ADAPTER_PROMPT_GLYPHS];

export function declaredPromptGlyphForAdapter(adapterId: string): PromptGlyph | undefined {
  return (ADAPTER_PROMPT_GLYPHS as Readonly<Record<string, PromptGlyph>>)[adapterId];
}

export interface InputBox {
  promptGlyph?: PromptGlyph;
  fingerprint: string;
  match?(paneText: string): boolean;
  emptyMatch?(paneText: string): boolean;
  occupiedMatch?(paneText: string): boolean;
  launchCommand?(command: string): boolean;
  readinessTimeoutMs?: number;
}

const inputBoxes = new Map<string, InputBox>();

export function declareInputBox(
  adapterId: string,
  inputBox: Omit<InputBox, "promptGlyph"> & { promptGlyph?: PromptGlyph },
): InputBox {
  const promptGlyph = inputBox.promptGlyph ?? declaredPromptGlyphForAdapter(adapterId);
  // The shipped-adapter registry is audited separately against ADAPTER_PROMPT_GLYPHS. Keep this
  // declaration helper open to synthetic and extension adapters: Herdr's input-state tests register
  // those at module load, and prompt glyphs are not part of its typed-delivery decision.
  const declared: InputBox = promptGlyph === undefined ? inputBox : { ...inputBox, promptGlyph };
  inputBoxes.set(adapterId, declared);
  return declared;
}

export function declaredInputBoxForWorkerName(workerName: string): InputBox | undefined {
  const adapterId = /^.+-worker-(.+)-a\d+-.+$/.exec(workerName)?.[1];
  return adapterId === undefined ? undefined : inputBoxes.get(adapterId);
}

export function declaredPromptGlyphForWorkerName(workerName: string): PromptGlyph | undefined {
  const adapterId = /^.+-worker-(.+)-a\d+-.+$/.exec(workerName)?.[1];
  return adapterId === undefined ? undefined : declaredPromptGlyphForAdapter(adapterId);
}

export function matchesInputBox(paneText: string, inputBox: InputBox): boolean {
  return inputBox.match?.(paneText) ?? paneText.includes(inputBox.fingerprint);
}

export function matchesEmptyInputBox(paneText: string, inputBox: InputBox): boolean {
  return inputBox.emptyMatch?.(paneText) === true;
}

// The OCCUPIED state: the adapter's own pin when it has one, else painted-and-not-empty, which two
// adapter declarations decide between them. Either way the answer comes from the adapter, never from
// where the prompt happens to sit in the transcript.
export function matchesOccupiedInputBox(paneText: string, inputBox: InputBox): boolean {
  if (inputBox.occupiedMatch) return inputBox.occupiedMatch(paneText) === true;
  return matchesInputBox(paneText, inputBox) && !matchesEmptyInputBox(paneText, inputBox);
}

// v1.85 T5: which input-state declarations a typed delivery needs and this adapter has not made.
// Empty is always required (it is the only positive submission evidence); occupied needs either its
// own matcher or the `match` that derives it. A non-empty result is a fail-closed refusal, named.
export function missingInputStateDeclarations(inputBox: InputBox | undefined): string[] {
  if (!inputBox) return ["inputBox"];
  const missing: string[] = [];
  if (!inputBox.emptyMatch) missing.push("emptyMatch");
  if (!inputBox.occupiedMatch && !inputBox.match) missing.push("occupiedMatch");
  return missing;
}

// Adapter-owned painted activity; match the frame, never normalized stall text.
export interface BusyFrameMarker {
  name: string;
  match(paneText: string): boolean;
}

// OBS-957 capture retained under fixtures/opencode (the captured UI identifies as omp).
// Anchor activity glyphs to chrome/tool rows so a quoted spinner in a summary is harmless.
export const OPENCODE_BUSY_FRAME_MARKERS: readonly BusyFrameMarker[] = [
  { name: "unchecked TODO", match: (text: string) => /(?:^|\n)[^\n]*[├└]─[^\n]*☐/.test(text) || /(?:^|\n)\s*[-*] \[ \]/.test(text) },
  { name: "in-flight tool", match: (text: string) => /(?:^|\n)\s*⎋ [^\n]+/.test(text) },
  { name: "spinner", match: (text: string) => /(?:^|\n)(?:[╭│][─ ]*|\s*)[⠁-⣿](?:\s|$)/.test(text) },
];

export class SettledTrailerTracker {
  private idleSamples = 0;
  readonly busyMarkersSeen = new Set<string>();
  settled = false;
  constructor(private readonly markers: readonly BusyFrameMarker[]) {}

  sample(paneText: string, trailer: boolean): boolean {
    const busy = this.markers.filter((marker) => marker.match(paneText));
    if (trailer) for (const marker of busy) this.busyMarkersSeen.add(marker.name);
    this.idleSamples = trailer && busy.length === 0 ? this.idleSamples + 1 : 0;
    this.settled = this.idleSamples >= 2;
    return this.settled;
  }
}

export const seatCommandContext = new AsyncLocalStorage<{
  context: SeatCommandContext;
  render: (model: string, effort: Effort | undefined, released: (context?: SeatCommandContext) => string,
    sessionId?: string) => string;
}>();

/** Apply the dispatcher's profile only when this builder owns the selected adapter and prompt. */
export function applySeatPermission(adapter: string, promptFile: string | undefined, model: string, effort: Effort | undefined,
  released: (context?: SeatCommandContext) => string, sessionId?: string): string {
  const seat = seatCommandContext.getStore();
  if (seat?.context.adapter !== adapter || (promptFile && seat.context.invocation.promptFile !== promptFile)) return released();
  return seat.render(model, effort, released, sessionId);
}

export interface FocusedVerifyLaunch { dir: string; token: string }

/** Queue row 2 item a (D-2112, D-2114): context owned by the task dispatcher. */
export interface WorkerLaunchContext {
  /** Size of the base brief when previewing a launch without writing a prompt file. */
  promptBytes?: number;
  cwd: string;
  branch: string;
  repoRoot: string;
  focusedVerify?: FocusedVerifyLaunch;
}

/** One captured stream snapshot, decoded only by the adapter's streamTurn implementation. */
export interface StreamTurn {
  output: string;
  raw: string;
  started: boolean;
  seatAuthoredBytes: number;
  /** The turn ended because the account's allowance was refused: `output` is the limit's own line. */
  limited?: boolean;
}

export interface WorkerAdapter {
  id: string;
  vendor: string;
  // OBS-31: probe-only cwd — "neutral" runs model probes from a fresh empty temp dir (scan-heavy
  // CLIs whose auth is global); absent or "repo" keeps today's repo-root behavior.
  probeCwd?: "repo" | "neutral";
  // v1.52 T4 / OBS-72: per-adapter model-probe concurrency cap; absent = registry default.
  // codex declares 1 — concurrent codex exec in one repo self-contends and fails healthy models.
  probeConcurrency?: number;
  probe(): Promise<AuthHealth>;
  channels(cfg: TickmarkrConfig): BillingChannel[];
  /** Extract the CLI's failure text from raw output. An empty string means no failure text. */
  failureText?(raw: string): string;
  /** A single optional line in the worker harness contract. */
  workerBriefLine?: string;
  // OBS-1182: `effort` absent = the CLI's own default; adapters that support effort render it.
  headlessCommand(promptFile: string, model: string, effort?: Effort, output?: "stream"): string;
  // llm.ts opts judge/review calls into streaming; workers and consults retain the text command.
  streamTurn?(raw: string): StreamTurn;
  // Adapter-owned launch notices are emitted by the CLI, not by the review seat. Each entry is one
  // complete recorded terminal row, in render order. The seat-byte grammar treats only this closed
  // list as harness at the banner boundary: each row at most once, in list order, skipping allowed
  // (and, as the last row, a partial paint of a row it could still accept).
  harnessBannerRows?: readonly string[];
  // Queue row 294: the pane review runs headlessCommand, so a CLI whose print mode buffers its whole output until it exits,
  // or writes nothing while it reasons, has written zero seat-authored bytes until its verdict, alive or dead. No streaming
  // adapter declares this; a declarer is not re-routed at the first-liveness beat, and the review ceiling bounds it instead
  // (a dead launch costs that ceiling). Declared only on a measured silence past the beat (D-2180).
  paneReviewBuffersOutput?: boolean;
  // v1.2: launch the CLI's real interactive TUI with the prompt injected; null = adapter can't → print fallback
  interactiveCommand(promptFile: string, model: string, effort?: Effort, ctx?: WorkerLaunchContext): string | null;
  // v1.69 T6: launch the real TUI without a prompt, wait for readiness, then inject one seed turn.
  // When present, the daemon uses this instead of the single-command interactiveCommand path.
  interactiveSeed?: InteractiveSeed;
  // v1.29 T1: same-session retry capability; absent means the CLI has no solid resume semantics.
  resumeCommand?(sessionId: string, promptFile: string, model: string, effort?: Effort): string;
  // v1.53 T3: capture the CLI's own session id from a completed attempt's output (kimi ends every
  // -p run with `To resume this session: kimi -r session_<uuid>`, live probe 2026-07-18). Pure
  // string scan, last valid line wins; undefined = no capture → the daemon keeps its slot-name id.
  sessionIdFrom?(output: string): string | undefined;
  // v1.53 T3: opt-in to resume when the prior attempt's context fill is UNKNOWN — only for adapters
  // with no readable context surface (kimi: no token counter in its session store, KIMI-03). Loosens
  // ONLY the contextTokens-known requirement at the daemon retry seam: a KNOWN over-threshold
  // context still dispatches fresh, and the escalation ladder bounds the resume chain.
  resumeUnknownContext?: boolean;
  invoke(task: Task, cwd: string, a: Assignment, ctx: { promptFile: string; branch?: string; repoRoot?: string; focusedVerify?: FocusedVerifyLaunch }): Invocation;
  parse(output: string, nonce: string): WorkerResult;
  // v1.5 MODEL-01: non-interactive model-list surface; absent = adapter can't list (claude-code#12612).
  // Called ONLY by `tickmarkr doctor` — never probe/plan/run/daemon (zero-token tests, no dispatch blocking).
  // Fails OPEN to [] — deliberate inversion of the gates' fail-closed posture: detection is advisory,
  // a broken list surface must never fail an otherwise-healthy doctor.
  listModels?(): Promise<string[]>;
  // The auth probe snapshots the listing and its account evidence together.
  probeListsModels?: true;
  // Declarative runner only: it sees the command's exit status, so it can attest an empty list.
  listModelsResult?(): Promise<ModelListing>;
  // v1.5 MODEL-05: cache-backed adapters (codex) know when the knowledge was actually FETCHED, not
  // when doctor last ran. Returning that lets doctor stamp modelsDetectedAt with the real cache age so
  // the 30-day staleness lint can fire on an ancient cache. undefined = no honest source → doctor uses now.
  listModelsFetchedAt?(): string | undefined;
  // v2.6.4 T2 (B1a): cache-backed adapters that also carry the CLI's retirement notices (codex). Called
  // ONLY by doctor, beside listModels. undefined = no readable source → doctor.json records unknown.
  listModelsRetirements?(): Record<string, ModelRetirement | null> | undefined;
  // v2.6.9 (D-1526): the ids the same source marks hidden. Called ONLY by doctor, beside listModels.
  // undefined = no readable source → doctor.json records unknown.
  listModelsHidden?(): string[] | undefined;
  // SPEND-01: harness-emitted structured usage ONLY, read POST-HOC from the CLI's own cwd-keyed store
  // (session JSONL / structured artifact the harness wrote). NEVER the pane transcript (driver.read —
  // v1.4 self-reference class) and NEVER the parsed trailer (TEL-01 best-liar class).
  // `sinceMs` is this attempt's dispatch wall-clock: return ONLY usage recorded at/after it, filtered
  // PER RECORD by the record's own timestamp (never file mtime). This attempt-scoped cursor makes a
  // per-attempt fold correct even for a store that ACCUMULATES across attempts (claude keeps every
  // session under a stable cwd-slug); a cursor-less cumulative reader folded per attempt double-counts
  // (3A+2B+C). Valid for BOTH worker modes — an interactive TUI writes the same store. Fails OPEN to
  // undefined ⇒ unmetered, never 0 ("?? 0" is the recorded poisoning bug as economics). Real adapters
  // gain this in 17-03 (claude only); the other four ship without it ⇒ honestly unmetered.
  collectUsage?(cwd: string, sinceMs: number): TokenUsage | undefined;
  // v1.23 T1: tokens currently in context for a live session, read ONLY from the CLI's on-disk session
  // store (fs only — no agent-CLI spawn, no pane scrape, no network). Returns null when unknowable —
  // missing/unreadable store, no usage lines, or adapter has no knowable store (codex/cursor/opencode/
  // fake). Callers MUST treat null as unknown: never as 0, never as over-threshold (telemetry
  // fail-open — opposite of gates). claude/pi implement; others omit or return null.
  contextUsage?(session: SessionRef): ContextUsage | null;
  // OBS-1120: readable byte extent of this exact session's own transcript. Missing/unreadable
  // is null, never zero. Growth can confirm a resume only against a readable pre-launch baseline.
  readSessionTranscript?(session: SessionRef): { bytes: number } | null;
  // v1.22 T5: optional trust check-and-seed. doctor only. Absent = n/a (adapter has no trust concept,
  // or already bypasses via a CLI flag like pi --approve). Side-effecting when it seeds a writable store.
  trust?(repoRoot: string): TrustVerdict;
  // v1.22 T5 / OBS-19 → v1.89 T1 / OBS-414: REQUIRED trust-dialog declaration for runtime
  // auto-answer (see TrustDialog). Required-but-honest: a captured dialog, or {kind:"none", reason}.
  // The `?` here was the silent opt-out that cost run …215 thirty minutes on kimi's folder-trust
  // prompt — an omission has no line to object to at review.
  trustDialog: TrustDialog;
  // v1.75 T1 / OBS-136: optional steady-state TUI input-box declaration. The herdr delivery
  // readiness/clear guards consult only this adapter-owned contract, never a driver fingerprint.
  inputBox?: InputBox;
  busyFrameMarkers?: readonly BusyFrameMarker[];
  // v1.65 T3: the CLI flags this adapter's command strings hardcode, checked by doctor against
  // `<binary> --help` (flagDriftWarnings). Advisory only — a drift warning never changes channel
  // availability, routing, or dispatch; only doctor reads this.
  hardcodedFlags?: { binary: string; flags: string[] };
}

export function channelsFromConfig(
  adapterId: string, cfg: TickmarkrConfig, readVendor?: (model: string) => string | undefined,
): BillingChannel[] {
  const e = cfg.tiers[adapterId];
  if (!e) return [];
  return Object.entries(e.models).flatMap(([model, tier]) => {
    const override = e.modelOverrides?.[model];
    const vendor = override?.vendor ?? (readVendor ? readVendor(model) : e.vendor);
    // Parsed configs guarantee this only occurs for invalid data, but direct callers must fail closed
    // too: an undeclared vendor is not review diversity and provider prefixes are never provenance.
    if (!vendor?.trim()) return [];
    return [{
      adapter: adapterId,
      vendor,
      model,
      channel: override?.channel ?? e.channel,
      tier,
      ...(override?.effort ? { effort: override.effort } : {}),
    }];
  });
}

// OBS-1182: a config-declared seat's launch effort (judge, consult pin) — the same modelOverrides
// read channelsFromConfig makes for routed channels. Absent = the CLI's own default.
export function configuredEffort(cfg: TickmarkrConfig, seat: { adapter: string; model: string }): Effort | undefined {
  return cfg.tiers[seat.adapter]?.modelOverrides?.[seat.model]?.effort;
}

export function channelKey(c: { adapter: string; model: string }): string {
  return `${c.adapter}:${c.model}`;
}

export function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

// OBS-930 (Linux) / OBS-931: a TUI launch inlines the prompt file as ONE argv string — "$(cat prompt)"
// as the last positional. Linux caps a single argv string at MAX_ARG_STRLEN = PAGE_SIZE × 32 =
// 131072 bytes (E2BIG: CI run 33979013874, ubuntu, `codex: Argument list too long` on a 140 KB
// prompt); darwin enforces only the 1 MB total ARG_MAX, which is why the macOS export proof passed.
// A real worker prompt is 60–150 KB (OBS-889 measured 149,417 bytes), so on a Linux host the launch
// fails in production, not only in the test. Ceilings are named BY PLATFORM — never a probe of the
// running kernel at dispatch time:
//   linux  120_000 — the cap is per STRING and every flag is its own argv entry, so only the prompt
//                    counts against it; "$(cat …)" strips nothing but trailing newlines, so the
//                    file's byte size IS the string's. 131072 − 120000 leaves ~11 KB of headroom.
//   others 900_000 — under the 1 MB total that darwin/BSD enforce across argv + envp.
// Over the ceiling the adapter returns null: the daemon journals worker-mode-fallback
// {reason:"adapter"} and runs the headless form in the visible pane — the pre-OBS-930 behaviour,
// now only for oversized prompts. An unreadable file is "not proven oversized" and keeps the TUI
// rendering: the daemon writes the prompt before it builds the launch, a missing file fails the
// same way in either form, and docs-truth renders the command against a placeholder path.
// OBS-931 (2.4.3): the real fix is prompt delivery through the composer for large prompts.
export const PROMPT_ARGV_CEILING_LINUX = 120_000;
export const PROMPT_ARGV_CEILING_DEFAULT = 900_000;

export function promptArgvCeiling(platform: string = process.platform): number {
  return platform === "linux" ? PROMPT_ARGV_CEILING_LINUX : PROMPT_ARGV_CEILING_DEFAULT;
}

export function promptFitsArgv(promptFile: string, platform: string = process.platform, promptBytes?: number): boolean {
  let bytes: number;
  try {
    bytes = promptBytes ?? statSync(promptFile).size;
  } catch {
    return true;
  }
  return bytes <= promptArgvCeiling(platform);
}

/** v2.58.0: what an agent gets in place of a prompt that is too long for a command line. Each of them can read a file, and none of the ways past the command line is known by all of them. */
export const promptPointer = (path: string): string =>
  `Your task is in the file ${path}. It is too long for a command line. Read all of it first, from its first line to its last, in as many steps as that takes. Then do what it says, as if its text stood here.`;

/** The prompt as one argument of a shell command. */
export const promptArgument = (promptFile: string, platform?: string): string =>
  promptFitsArgv(promptFile, platform) ? `"$(cat ${shq(promptFile)})"` : shq(promptPointer(promptFile));

// Quota exhaustion is detected from CLI errors, never predicted (spec §4).
// ZAI coding-plan exhaustion text: "Insufficient balance or no resource package. Please recharge."
// Anchor the distinctive full phrase, not the two-word "insufficient balance" fragment — that fires
// on ordinary billing/wallet task output the harness edits (research Pitfall 3, 2026-07-10).
// OBS-1161: transient provider capacity ("Selected model is at capacity") is NOT quota — the seat
// comes back within minutes, so it takes bounded same-seat backoff before a same-floor failover and
// never permanent demotion. Kept apart from quotaSignal so permanent quota policy stays untouched, and
// anchored on the full phrase (the Pitfall-3 lesson: a bare "capacity" fires on ordinary work text).
// A banner is the CLI speaking, so the phrase must OPEN its row — after at most an error glyph
// (codex paints "■ Selected model is at capacity. …") or an "error:" label. Anything else in front —
// a `>` quote, a quotation mark, a sentence — is the transcript QUOTING it: work evidence, never capacity.
// ponytail: row-start grammar, not per-adapter fixtures — the ceiling is a worker whose own output
// opens a row with the bare phrase inside the banner tail; widen the glyph set only from a captured frame.
export const CAPACITY_RE = /^[ \t■⚠✗✘×!]*(?:(?:stream )?error:[ \t]*)?(?:(?:selected |the )?model is (?:currently |temporarily )?at capacity|(?:provider|service|server) is (?:currently )?at capacity)/im;

// Queue row 106 (D-1597): a bare 429 is never a quota signal. Every bare 429 in the captured corpus was a line number
// or a count — `429:` in a diff listing failed a pinned codex worker over 41 985 bytes before EOF (OBS-926) — and the
// one real 429 banner also carries a phrase and a labelled status. Quota is a PHRASE, or a 429 the output LABELS.
export const QUOTA_PHRASE_RE = /rate.?limit|quota|usage limit|out of credits|insufficient credit|insufficient balance or no resource|too many requests/i;
// A whole-token status label (row 20, D-1581): no letter of any script, combining mark, digit or underscore before it;
// compound labels enumerated. Its \p{} classes need the "u" flag, kept on the regexes that use it — under "iu" case
// folding maps ſ → s and K → k, so it never reaches the phrases above (D-1582). Shared with the model probe.
export const STATUS_LABEL =
  String.raw`(?<![\p{L}\p{M}\p{N}_])(?:http[_-]?status(?:[_-]?code)?|error[_-]?code|HTTP(?:\/\d(?:\.\d)?)?|status(?:[\s_-]*code)?|code|error)["']?\s*[:=]?\s*["']?`;
export const LABELLED_429_RE = new RegExp(String.raw`${STATUS_LABEL}\b429\b(?![.,]\d)`, "iu");
export type QuotaSignal = RegExpExecArray & { readonly source: string };
/**
 * The LEFTMOST quota signal in `text` — a phrase or a labelled 429 — with the source of the regex that matched (the
 * quota-banner record names it, so a false positive stays legible from the record alone), or null. A phrase and a
 * label never start at the same index (phrase initials r q u o i t, label initials h e s c); a tie would go to the phrase.
 */
export function quotaSignal(text: string): QuotaSignal | null {
  const phrase = QUOTA_PHRASE_RE.exec(text), label = LABELLED_429_RE.exec(text);
  const [match, re] = phrase && (!label || phrase.index <= label.index) ? [phrase, QUOTA_PHRASE_RE] : label ? [label, LABELLED_429_RE] : [null, null];
  return match && re ? Object.assign(match, { source: re.source }) : null;
}

// v1.5 MODEL-01: charset gate for detected model ids (research Pitfall 4, verified 2026-07-10).
// Ids come from CLI stdout / another program's JSON (models_cache.json) and are echoed into
// operator-facing lint text and persisted to doctor.json — defense-in-depth for MODEL-05 (config
// suggestions that could reach a shell). Covers observed ids incl. zai-coding-plan/glm-5.2,
// gpt-5.6-sol, composer-2.5, gpt-5.3-codex; non-conforming (ANSI/control/shell-metachar) ids dropped.
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/:[\]=,-]*$/;
