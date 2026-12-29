import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TickmarkrConfig } from "../config/config.js";
import type { Task } from "../graph/schema.js";
import { withoutHostSession } from "../drivers/host-env.js";
import { agentEnv } from "../drivers/agent-env.js";
import { probeVersion } from "./claude-code.js";
import { parseWorkerResult } from "./prompt.js";
import type { ExecutorDriver, Slot } from "../drivers/types.js";
import { runInteractiveSeed } from "../run/interactive-seed.js";
import { sh, type ShResult } from "../run/git.js";
import { applySeatPermission, type Assignment, type BillingChannel, channelsFromConfig, declareInputBox, type InteractiveSeed, type Invocation, MODEL_ID_RE, promptArgument, shq, type TokenUsage, TokenUsageSchema, type TrustDialog, type WorkerAdapter, type WorkerResult } from "./types.js";

// KIMI-03 → v1.58 T5: the "no harness-readable counter" block (research F-6, 2026-07-17) is
// LIFTED for collectUsage — kimi 0.27.0 writes a wire journal per agent at
// ~/.kimi-code/sessions/<wd>/session_<uuid>/agents/<agent>/wire.jsonl, and ~/.kimi-code/
// workspaces.json maps each wd_* dir to its realpath'd workspace root. Field mapping pinned ONLY
// after live verification of the real store (2026-07-18, 53 wire files / 178 usage rows, zero
// tokens spent):
//   - the canonical row is top-level `{"type":"usage.record","usage":{...},"usageScope":"turn",
//     "time":<epoch ms>}` — 178/178 rows carried scope "turn" and the identical key set
//     {inputOther, output, inputCacheRead, inputCacheCreation};
//   - per-turn DELTA semantics verified arithmetically: each turn's inputCacheRead ≈ prior
//     inputCacheRead + inputOther + output (the grown context re-read from cache — claude's
//     per-message convention), and inputOther/output are non-monotonic per-turn counts, so
//     SUMMING rows is the correct fold (never a cumulative 3A+2B+C trap);
//   - the SAME usage object is echoed inside the step.end loop event
//     (`type:"context.append_loop_event"`, event.usage) — folding anything but usage.record
//     rows double-counts every turn, hence the exact type+scope pin below;
//   - mapping: inputOther→input, output→output, inputCacheRead→cacheRead,
//     inputCacheCreation→cacheWrite (creation observed live only as 0; mapped by name).
// Absent or ambiguous usage resolves to UNMETERED, never an invented count: unknown usageScope,
// non-numeric core fields, torn lines, or no post-cursor row all skip/return undefined — the
// "?? 0" poisoning class stays banned. contextUsage remains absent (resumeUnknownContext below).
const MAX_SESSION_FILES = 20;
const MAX_SESSION_BYTES = 8_000_000;

const CREDENTIALS_PATH = join(homedir(), ".kimi-code", "credentials", "kimi-code.json");

// KIMI-01. Auth verdict from ~/.kimi-code/credentials/kimi-code.json ONLY — flat JSON, never a
// network call. expires_at is epoch SECONDS (not ISO like grok). Non-empty refresh_token dominates
// an expired expires_at (device-code flow auto-refreshes). Missing/unreadable/garbage ⇒ authed:false.
export function kimiAuthed(credentialsText: string, nowMs: number): boolean {
  try {
    const j = JSON.parse(credentialsText) as { refresh_token?: unknown; expires_at?: unknown };
    if (typeof j.refresh_token === "string" && j.refresh_token.length > 0) return true;
    const exp = typeof j.expires_at === "number" ? j.expires_at * 1000 : Number(j.expires_at) * 1000;
    return Number.isFinite(exp) && exp > nowMs;
  } catch {
    return false;
  }
}

// KIMI-04 listModels parse: `kimi provider list --json` models map keys. Fail-open to [].
export function parseKimiModels(raw: string): string[] {
  try {
    const j = JSON.parse(raw) as { models?: Record<string, unknown> };
    if (!j.models || typeof j.models !== "object") return [];
    return Object.keys(j.models).filter((id) => id.length > 0 && MODEL_ID_RE.test(id));
  } catch {
    return [];
  }
}

// KIMI-02 parse: kimi -p text output prefixes thinking/answer lines with `• `. Strip before trailer
// scan so JSON.parse succeeds (research F-4 fixture). Resume line after the trailer is ignored by
// last-valid-trailer-wins in parseWorkerResult.
export function parseKimiResult(raw: string, nonce: string): WorkerResult {
  const stripped = raw.split("\n").map((l) => l.replace(/^[\s]*[•*-]\s+/, "")).join("\n");
  return parseWorkerResult(stripped, nonce);
}

export const KIMI_DOCTOR_TURN_MODEL = "kimi-code/k3";
const KIMI_DOCTOR_TURN_PROMPT = "Reply with exactly OK and nothing else.";
export const KIMI_DOCTOR_TURN_TIMEOUT_MS = 60000;

export interface KimiDoctorTurnResult {
  ok: boolean;
  evidence: string;
  /** Rows 353 and 367 R3 (D-2187 condition 2): a failed turn's raw runner facts — exit code, separate
   *  streams and the timer fact — carried unflattened to the shared probe classifier (registry.ts). */
  runner?: Pick<ShResult, "code" | "stdout" | "stderr" | "timedOut">;
}

// OBS-141: intentionally separate from probe() so plan/run remain free file checks. Only doctor
// calls this one-turn contract probe; its test seam stubs sh and never launches a real agent CLI.
export async function probeKimiDoctorTurn(cwd: string): Promise<KimiDoctorTurnResult> {
  const command = `kimi -p ${shq(KIMI_DOCTOR_TURN_PROMPT)} --model ${shq(KIMI_DOCTOR_TURN_MODEL)} --output-format text`;
  // Queue row 367 (D-2187 add.21 (2)): the turn is an agent child, so it never receives the Artificial Analysis key.
  const r = await sh(command, cwd, KIMI_DOCTOR_TURN_TIMEOUT_MS, { env: agentEnv() });
  const runner = { code: r.code, stdout: r.stdout, stderr: r.stderr, ...(r.timedOut ? { timedOut: true } : {}) };
  if (r.timedOut) {
    return { ok: false, evidence: `turn timed out after ${KIMI_DOCTOR_TURN_TIMEOUT_MS}ms`, runner };
  }
  const output = `${r.stderr}\n${r.stdout}`.trim().replace(/\s+/g, " ");
  if (r.code !== 0) {
    return { ok: false, evidence: output || `turn exited ${r.code}`, runner };
  }
  const returnedOk = r.stdout.split("\n")
    .map((line) => line.replace(/^[\s]*[•*-]\s+/, "").trim())
    .includes("OK");
  return returnedOk
    ? { ok: true, evidence: `model turn returned OK with ${KIMI_DOCTOR_TURN_MODEL}` }
    : { ok: false, evidence: `turn returned no exact OK answer${output ? `: ${output}` : ""}` };
}

// v1.53 T3: session-id capture from the run-output trailer — every `kimi -p` run (fresh or resumed)
// ends with `To resume this session: kimi -r session_<uuid>` (live probe 2026-07-18). Anchored full
// line only: prompt/model prose can contain lookalike text, and the anchored charset keeps a
// captured id shell-safe by construction (shq in resumeCommand is the second layer). Last valid
// line wins — a run may echo stale resume lines mid-transcript.
//
// v1.69 T7: the native TUI cold-start banner also prints `Session: session_<uuid>` at launch.
// Prefer a banner Session line when present so seed-mode captures the id from the launch banner
// itself rather than waiting for a completion-time resume trailer (which the TUI may never emit).
const RESUME_TRAILER_RE = /^\s*To resume this session: kimi -r (session_[0-9a-f-]+)\s*$/;
const BANNER_SESSION_RE = /^Session:\s*(session_[0-9a-f-]+)$/;
const BANNER_MODEL_RE = /^Model:\s*(.+)$/;

function kimiBannerLines(banner: string): string[] {
  // The live TUI renders banner fields as indented rows inside `│ ... │`. Strip only that
  // per-line margin/chrome, following prompt.ts's pane-text precedent; preserve field content.
  return banner.split("\n")
    .map((line) => line.replace(/^[\s│|]+/, "").replace(/[\s│|]+$/, ""));
}

function kimiBannerPrintedModel(banner: string): string | undefined {
  for (const line of kimiBannerLines(banner)) {
    const printedModel = BANNER_MODEL_RE.exec(line)?.[1]?.trim();
    if (printedModel) return printedModel;
  }
  return undefined;
}

export function kimiSessionId(output: string): string | undefined {
  let id: string | undefined;
  for (const line of kimiBannerLines(output)) {
    const banner = BANNER_SESSION_RE.exec(line);
    if (banner) {
      id = banner[1];
      continue;
    }
    const m = RESUME_TRAILER_RE.exec(line);
    if (m) id = m[1];
  }
  return id;
}

// v1.69 T7: the cold-start banner prints the model alias and session id. Parse them from the
// banner text already captured for the readiness match — no new probe, no extra dispatch. Kimi
// may print a display name, the full config key, or its legacy suffix. Resolve only names with a
// known channel mapping: inventing `kimi-code/<future display>` would turn unknown into mismatch.
const KIMI_BANNER_MODEL_CHANNELS = new Map<string, string>([
  ["K3", "kimi-code/k3"],
  ["k3", "kimi-code/k3"],
  ["kimi-code/k3", "kimi-code/k3"],
  ["K2.7 Coding", "kimi-code/kimi-for-coding"],
  ["kimi-for-coding", "kimi-code/kimi-for-coding"],
  ["kimi-code/kimi-for-coding", "kimi-code/kimi-for-coding"],
  ["K2.7 Coding Highspeed", "kimi-code/kimi-for-coding-highspeed"],
  ["kimi-for-coding-highspeed", "kimi-code/kimi-for-coding-highspeed"],
  ["kimi-code/kimi-for-coding-highspeed", "kimi-code/kimi-for-coding-highspeed"],
]);

export function kimiBannerModel(banner: string): string | undefined {
  const printedModel = kimiBannerPrintedModel(banner);
  return printedModel === undefined ? undefined : KIMI_BANNER_MODEL_CHANNELS.get(printedModel);
}

export function kimiBannerSessionId(banner: string): string | undefined {
  for (const line of kimiBannerLines(banner)) {
    const sessionId = BANNER_SESSION_RE.exec(line)?.[1];
    if (sessionId) return sessionId;
  }
  return undefined;
}

export type KimiBannerConfirm =
  | { ok: true; status: "confirmed"; sessionId?: string }
  | { status: "unknown"; printedModel?: string; sessionId?: string }
  | { ok: false; status: "mismatch"; error: string };

// Fail closed on a mapped-model mismatch. Unknown/missing names remain non-blocking for forward
// compatibility, but carry an explicit unknown status rather than masquerading as confirmation.
export function confirmKimiSeedBanner(banner: string, assignedModel: string): KimiBannerConfirm {
  const sessionId = kimiBannerSessionId(banner);
  const printedModel = kimiBannerPrintedModel(banner);
  const saw = kimiBannerModel(banner);
  if (printedModel === undefined || saw === undefined) {
    return {
      status: "unknown",
      ...(printedModel === undefined ? {} : { printedModel }),
      ...(sessionId === undefined ? {} : { sessionId }),
    };
  }
  if (saw !== assignedModel) {
    return { ok: false, status: "mismatch", error: `model mismatch: expected ${assignedModel}, saw ${saw}` };
  }
  return { ok: true, status: "confirmed", ...(sessionId === undefined ? {} : { sessionId }) };
}

export interface KimiInteractiveSeedResult {
  output: string;
  seedFailed: boolean;
  seedError?: string;
  // Session id from the launch banner itself — not from the attempt's completion text.
  sessionId?: string;
}

const KIMI_HELP_TIMEOUT_MS = 10_000;

function kimiHasNeverAskOption(help: string): boolean {
  let inOptions = false;
  for (const line of help.split(/\r?\n/)) {
    if (line === "Options:") { inOptions = true; continue; }
    if (inOptions && /^[^\s].*:$/.test(line)) break;
    if (inOptions && /^  --auto[ \t]{2,}Start in Never Ask mode\b/.test(line)) return true;
  }
  return false;
}

const kimiTuiLaunch = (model: string) => {
  let neverAsk = false;
  try {
    const help = spawnSync("kimi", ["--help"], {
      encoding: "utf8", timeout: KIMI_HELP_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"], env: agentEnv(withoutHostSession()),
    });
    neverAsk = !help.error && help.status === 0 && kimiHasNeverAskOption(help.stdout);
  } catch { /* unreadable help keeps the existing launch form */ }
  return `kimi ${neverAsk ? "--auto" : "-y"} -m ${shq(model)}`;
};

const KIMI_ANSI_SGR_RE = /\u001B\[[0-9;]*m/g;
const KIMI_EDITOR_TOP_RE = /^╭─+╮$/;
const KIMI_EDITOR_INPUT_RE = /^│ > .*│$/;
const KIMI_EDITOR_EMPTY_RE = /^│ > +│$/;
// OBS-181: any interior row of the box. An editor carrying a prompt renders one or more blank
// continuation rows beneath it, so the bottom border is not always the very next line.
const KIMI_EDITOR_ROW_RE = /^│.*│$/;
const KIMI_EDITOR_BOTTOM_RE = /^╰─+╯$/;

function matchesKimiEditorBox(paneText: string, empty: boolean): boolean {
  // OBS-152: kimi renders its whole TUI indented one column, so `^`-anchored row matches never fire
  // on a LIVE editor box — probe 6 timed out readiness against a frame whose box was fully painted
  // and interactive. Trim per line: the left margin is chrome, and what actually distinguishes the
  // editor from the welcome panel (also a bordered box) is the border adjacency asserted below.
  //
  // `match` means THE EDITOR BOX IS PAINTED (readiness), and is deliberately true for an empty box.
  // `emptyMatch` is the stricter "painted AND carrying nothing". Callers deciding submission must
  // therefore test emptyMatch FIRST — see HerdrDriver.submissionRegistered.
  //
  // OBS-181: the adjacency used to demand the bottom border on the line directly below the prompt.
  // A wedged worker pane rendered FOUR rows — top, prompt, a blank continuation row, bottom — so
  // NEITHER matcher fired, and the driver's submission check fell through to a fallback that always
  // answers "delivered". Walk the interior to the border instead of assuming a three-row box.
  const lines = paneText.replace(KIMI_ANSI_SGR_RE, "").split("\n").map((line) => line.trim());
  const input = empty ? KIMI_EDITOR_EMPTY_RE : KIMI_EDITOR_INPUT_RE;
  return lines.some((line, index) => {
    if (!input.test(line)) return false;
    if (index === 0 || !KIMI_EDITOR_TOP_RE.test(lines[index - 1])) return false;
    let below = index + 1;
    while (below < lines.length && KIMI_EDITOR_ROW_RE.test(lines[below])) below++;
    return below < lines.length && KIMI_EDITOR_BOTTOM_RE.test(lines[below]);
  });
}

// v1.75 T1 / OBS-136: Kimi's actual editor is a three-line bordered box whose content row starts
// `│ > `. The welcome panel separately contains "Send /help..." and is only launch-liveness
// evidence (OBS-142), so it must never satisfy this declaration. The adapter owns the full matcher,
// empty-state matcher, launch distinction, and bounded cold-start window; the driver stays generic.
export const KIMI_INPUT_BOX = declareInputBox("kimi", {
  fingerprint: "│ > ",
  match: (paneText: string) => matchesKimiEditorBox(paneText, false),
  emptyMatch: (paneText: string) => matchesKimiEditorBox(paneText, true),
  launchCommand: (command: string) => {
    const match = /^kimi (?:--auto|-y) -m '([^']+)'$/.exec(command);
    return match !== null && MODEL_ID_RE.test(match[1]);
  },
  readinessTimeoutMs: 15_000,
});

// Shared launch-then-seed surface (T6) + banner confirm (T7/T2). One definition so the adapter
// property and the daemon's generic runInteractiveSeed path cannot drift.
const KIMI_SEED: InteractiveSeed = {
  // v1.76 T2 / OBS-141: 0.29.0 resolves only the full config.toml model key on the first turn.
  launch: (model) => applySeatPermission("kimi", undefined, model, undefined, () => kimiTuiLaunch(model)),
  readinessMatch: "Send /help for help information.",
  seedLine: (promptFile: string) => `Read ${promptFile} and do exactly what it says.`,
  confirmBanner: (banner, assignedModel) => {
    const confirmation = confirmKimiSeedBanner(banner, assignedModel);
    // The generic seed contract is binary: unknown display names remain admissible while the
    // Kimi-specific result above truthfully keeps them distinct from a confirmed identity.
    return confirmation.status === "unknown"
      ? { ok: true, status: confirmation.status, sessionId: confirmation.sessionId }
      : confirmation;
  },
};

// v1.89 T1 / OBS-414: the dialog that cost run …215 thirty minutes. Kimi records trust PER FOLDER
// (~/.kimi-code/workspaces.json), and tickmarkr recreates a worktree on every attempt, so every kimi
// dispatch after the first meets a brand-new path and a brand-new prompt. Neither `-y/--yolo` (tool
// calls) nor `--auto` (agent questions) covers it: the gate is raised before the agent loop.
//
// VERBATIM CAPTURES, read off live panes — never composed (v1.79 law). Each is quoted from the
// record that holds the FULLEST transcription of it, named here so a reviewer reads the same bytes:
//   OBS-358, pane wW:p2TB, run-20260805-121252 (.overseer/REPAIR-v186/GATE-T28-1.md — five lines;
//   .planning/OBSERVATIONS.md abridges the same capture to its first three):
//     Trust this folder?
//       /Users/…/.tickmarkr/worktrees.noindex/tickmarkr-run-20260805-121252--T29
//     ❯ Trust this folder     ← highlighted        ("← highlighted" is the observer's annotation)
//         Enable project MCP servers. Remembered for this folder.
//       Don't trust
//   OBS-406, pane wW:p32A, run-20260806-121758-…214 T5:
//     Kimi Code loads project-level MCP servers (.mcp.json, .kimi-code/mcp.json) only in trusted folders.
//      ❯ Trust this folder      /      Don't trust
//
// The fingerprint carries the SELECTION CURSOR, and that is the load-bearing half: OBS-406's own
// cursor-less watcher matched bare `Trust this folder` and produced 258 false wakes in 25 minutes —
// every one of them a supervisor pane with the words on screen as prose. A live modal renders a
// cursor glyph; prose never does. Enter accepts the highlighted "Trust this folder" option, and the
// two captures above are the reason the cursor+label pair is the fingerprint rather than either
// prompt's heading: the same gate ships two different headings.
// Queue row 198: kimi 2.2.0 renders that gate as one modal whose selected option is "Trust and continue"
// (KIMI_TRUST_PANE in types.ts), so the 0.29.0 pair above no longer appears and the seat waited out its
// readiness budget on an unanswered modal. The declaration follows the installed kimi, which updates
// itself; a kimi older than 2.2.0 renders the 0.29.0 option, which this declaration no longer answers.
export const KIMI_TRUST_DIALOG: TrustDialog = {
  fingerprint: "❯ Trust and continue",
  key: "Enter",
};

// v1.69 T7 / v1.71 T2: thin wrapper over the daemon's generic dispatch path for kimi-only tests.
export async function runKimiInteractiveSeed(opts: {
  driver: Pick<ExecutorDriver, "run" | "waitOutput" | "read">;
  slot: Slot;
  assignment: Assignment;
  promptFile: string;
  taskTimeoutMinutes: number;
}): Promise<KimiInteractiveSeedResult> {
  const r = await runInteractiveSeed({ ...opts, adapter: kimi });
  return { output: r.output, seedFailed: r.seedFailed, seedError: r.seedError, sessionId: r.sessionId };
}

export const kimi: WorkerAdapter = {
  id: "kimi",
  vendor: "moonshot",
  probeCwd: "neutral",
  probe: async () => {
    const h = probeVersion("kimi");
    if (!h.installed) return h;
    let authed = false;
    try {
      authed = kimiAuthed(readFileSync(CREDENTIALS_PATH, "utf8"), Date.now());
    } catch { /* missing/unreadable ⇒ truthfully unauthed */ }
    return authed
      ? { ...h, note: "auth verified via ~/.kimi-code/credentials/kimi-code.json (free, no network)" }
      : { ...h, authed: false, note: "no valid ~/.kimi-code/credentials/kimi-code.json (kimi login to fix)" };
  },
  channels: (cfg: TickmarkrConfig): BillingChannel[] => channelsFromConfig("kimi", cfg),
  // v1.65 T3: every flag the command builders below hardcode (-S is resumeCommand's) — verified in
  // `kimi --help` 2026-07-22.
  hardcodedFlags: { binary: "kimi", flags: ["-p", "--model", "--output-format", "-S"] },
  // The seed's readiness wait answers this declaration once per slot before the banner appears
  // (src/run/interactive-seed.ts awaitReadiness); the daemon's post-seed trust loop is the second
  // consumer. Queue row 198: a declaration whose fingerprint the installed kimi no longer renders is
  // never answered, and the seat waits out its readiness budget on the modal (row 199).
  trustDialog: KIMI_TRUST_DIALOG,
  // KIMI-02 headless. -p prompt mode + explicit model, NO permission flag: kimi 0.26.0 rejects
  // -p combined with -y/--auto at argument parse time ("Cannot combine --prompt with --yolo",
  // OBS-67 — doctor probes all failed on it), and prompt mode is already non-interactive with
  // tool actions auto-approved (live-verified 2026-07-17: unattended file write succeeded).
  headlessCommand: (promptFile: string, model: string) =>
    applySeatPermission("kimi", promptFile, model, undefined, () =>
      `kimi -p ${promptArgument(promptFile)} --model ${shq(model)} --output-format text`),
  // kimi 0.26.0 has NO TUI argv-seeding surface: a positional prompt parses as a subcommand
  // ("unknown command '…'", live-verified 2026-07-17, OBS-67) and -p is non-interactive-only.
  // null → the daemon's print fallback (types.ts:101) keeps kimi workers visible without a TUI.
  interactiveCommand: () => null,
  // v1.69 T6/T7: launch the real TUI, wait for the cold-start readiness marker, then submit the
  // prompt as one user turn. Banner model/session confirmation runs on the daemon's generic
  // runInteractiveSeed path via confirmBanner on KIMI_SEED (not a separate dispatch helper).
  interactiveSeed: KIMI_SEED,
  inputBox: KIMI_INPUT_BOX,
  // v1.53 T3 resume — live-probed 2026-07-18: `-p` + `-S <id>` compose cleanly (no OBS-67-class
  // flag rejection) and the resumed session carries prior conversation state. `-S <id>` is the
  // deterministic form; `-c` rejected as primary — cwd-keyed, nondeterministic under worktree
  // recreation (probe finding 4). Never bare `-S` (it launches the interactive session picker).
  resumeCommand: (sessionId: string, promptFile: string, model: string) =>
    applySeatPermission("kimi", promptFile, model, undefined, () =>
      `kimi -S ${shq(sessionId)} -p ${promptArgument(promptFile)} --model ${shq(model)} --output-format text`, sessionId),
  sessionIdFrom: kimiSessionId,
  // KIMI-03: no contextUsage surface exists, so a known-context requirement would leave resume
  // dead code — declare the unknown-context opt-in the daemon retry seam enforces.
  resumeUnknownContext: true,
  invoke(task: Task, _cwd: string, a: Assignment, ctx: { promptFile: string }): Invocation {
    return { command: this.headlessCommand(ctx.promptFile, a.model) };
  },
  parse: parseKimiResult,
  collectUsage(cwd: string, sinceMs: number): TokenUsage | undefined {
    try {
      const real = realpathSync(cwd);
      const home = join(homedir(), ".kimi-code");
      const ws = JSON.parse(readFileSync(join(home, "workspaces.json"), "utf8")) as {
        workspaces?: Record<string, { root?: unknown }>;
      };
      // a recreated workspace gets a new wd_* hash for the same root — fold every match
      const wdDirs = Object.entries(ws.workspaces ?? {})
        .filter(([, v]) => v && typeof v === "object" && (v as { root?: unknown }).root === real)
        .map(([k]) => k);
      // newest-first by mtime, bounded — mtime picks WHICH files to scan, never a record's cursor
      const files: { path: string; m: number }[] = [];
      for (const wd of wdDirs) {
        const wdPath = join(home, "sessions", wd);
        let sessions: string[];
        try { sessions = readdirSync(wdPath); } catch { continue; }
        for (const s of sessions) {
          if (!s.startsWith("session_")) continue;
          const agentsPath = join(wdPath, s, "agents");
          let agents: string[];
          try { agents = readdirSync(agentsPath); } catch { continue; }
          for (const a of agents) {
            const p = join(agentsPath, a, "wire.jsonl");
            try { files.push({ path: p, m: statSync(p).mtimeMs }); } catch { continue; }
          }
        }
      }
      files.sort((a, b) => b.m - a.m);

      let input = 0, output = 0, kept = false;
      let cacheRead: number | undefined, cacheWrite: number | undefined;
      for (const { path: fp } of files.slice(0, MAX_SESSION_FILES)) {
        let text: string;
        try { text = readFileSync(fp, "utf8").slice(0, MAX_SESSION_BYTES); } catch { continue; }
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let recRaw: unknown;
          try { recRaw = JSON.parse(line); } catch { continue; }
          const rec = recRaw as { type?: unknown; usageScope?: unknown; time?: unknown; usage?: unknown };
          // exact type+scope pin: the step.end loop event ECHOES the same usage (double-count),
          // and any scope other than the live-verified "turn" has unknown fold semantics — skip
          if (rec.type !== "usage.record" || rec.usageScope !== "turn") continue;
          if (typeof rec.time !== "number" || !Number.isFinite(rec.time) || rec.time < sinceMs) continue;
          const u = rec.usage;
          if (!u || typeof u !== "object") continue;
          const uu = u as Record<string, unknown>;
          // ambiguous row (core fields missing/non-numeric) resolves to unmetered, never 0
          if (typeof uu.inputOther !== "number" || typeof uu.output !== "number") continue;
          input += uu.inputOther;
          output += uu.output;
          if (typeof uu.inputCacheRead === "number") cacheRead = (cacheRead ?? 0) + uu.inputCacheRead;
          if (typeof uu.inputCacheCreation === "number") cacheWrite = (cacheWrite ?? 0) + uu.inputCacheCreation;
          kept = true;
        }
      }
      if (!kept) return undefined; // nothing matched ⇒ unmetered, never {input:0,…}
      const out: TokenUsage = { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
      const p = TokenUsageSchema.safeParse(out);
      return p.success ? p.data : undefined;
    } catch {
      return undefined; // missing home/workspaces.json / any throw ⇒ fail open
    }
  },
  listModels: async () => {
    const r = await sh("kimi provider list --json", process.cwd(), 15000, { env: agentEnv() }) // queue row 439 (D-2187 add.176);
    return r.code !== 0 ? [] : parseKimiModels(r.stdout || "");
  },
};
