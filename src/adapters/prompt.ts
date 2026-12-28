import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderAcceptanceItem, type Task } from "../graph/schema.js";
import { classifyVerdictCause, type VerdictUnparseableCause } from "../gates/verdict-cause.js";
import { CAPACITY_RE, type WorkerProblem, type WorkerResult } from "./types.js";

// v1.87 T5: the scope rule states only what the runtime enforces, and no more. What it enforces:
// `scope.allowDeviations` comes from the operator's config, is snapshotted and frozen when a gate
// round starts (run-gates.ts `allowDeviations`), and is never written back — so a worker has no
// reach into it at all, and the round that judges its work judges against one fixed list. The
// retired "unless the operator's config allowlists that path" advertised an exemption the worker
// could neither invoke nor influence. Nothing here names a capability a worker can invoke mid-run,
// and the allowlist stays exactly as immutable during a run as it was before this text changed.
export function buildTaskPrompt(task: Task, feedback = "", nonce = ""): string {
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
  // Queue row 234 (D-2130 add.1, D-2131): only the worker brief carries the suite;
  // the judge and the review brief keep the shared criterion text byte-equal.
  const criteria = task.acceptance.map((item) =>
    typeof item !== "string" && item.oracle === "test" && item.landing !== undefined
      ? `${renderAcceptanceItem(item)} | suite: ${item.landing}`
      : renderAcceptanceItem(item),
  );
  const suiteNote = task.acceptance.some((item) => typeof item !== "string" && item.oracle === "test" && item.landing !== undefined)
    ? '\n\nFor test criteria with ` | suite: `, the test title is the text before the marker, and the test must pass in the named file.'
    : "";
  return `You are an autonomous coding worker dispatched by tickmarkr into an isolated git worktree.

## Task ${task.id}: ${task.title}
Goal: ${task.goal}

## Acceptance criteria (you will be judged against these, verbatim)
${list(criteria)}${suiteNote}
${task.files.length ? `\n## File scope — touch ONLY paths matching:\n${list(task.files)}\n` : ""}${task.context.length ? `\n## Context (read these first)\n${list(task.context)}\n` : ""}${task.outOfScope?.length ? `\n## Out of scope\nStay within the task’s declared bounds; do not pursue these items:\n${list(task.outOfScope)}\n` : ""}
## Rules
- Work only inside the current directory (your isolated worktree). Never push. Never switch branches.
- Make small atomic git commits as you go (git add + git commit, conventional messages).
- Touch ONLY paths matching the file scope. Out-of-scope edits FAIL the scope gate. The operator's allowlist is fixed when the run starts and nothing you do can change it while your work is judged; declaring a deviation never passes the gate either. If you cannot complete the task without an out-of-scope edit, stop and report ok:false explaining why in "summary". List any out-of-scope paths you did touch, each with a reason, in "deviations" (journaled for the operator's audit).
- No background process may outlive the worker, and no suite may run beside another.
- Do not ask questions; you are unattended. Make the smallest correct change.
${feedback ? `\n## Previous attempt failed gates — fix these specifically\n${feedback}\n` : ""}
If something other than your own work stopped you, first print this line, right before the result line below:
TICKMARKR_PROBLEM_${nonce} {"kind":"environment"|"spec","detail":"<what, and what you tried>"}
"environment" is a missing tool, access or service; "spec" is a task that cannot be met as written. The operator reads it; no gate does.

When finished, end your final message with exactly one line (no code fence):
TICKMARKR_RESULT_${nonce} {"ok":true|false,"summary":"<one sentence>","deviations":["<path or reason>"]}
`;
}

export function writePrompt(dir: string, task: Task, attempt: number, feedback = "", nonce = ""): string {
  const prompts = join(dir, "prompts");
  const p = join(prompts, `${task.id}-a${attempt}.md`);
  mkdirSync(prompts, { recursive: true });
  if (existsSync(p)) {
    let engagement = 0;
    let archive = join(prompts, `${task.id}-a${attempt}-engagement-${engagement}.md`);
    while (existsSync(archive)) archive = join(prompts, `${task.id}-a${attempt}-engagement-${++engagement}.md`);
    copyFileSync(p, archive);
  }
  writeFileSync(p, buildTaskPrompt(task, feedback, nonce));
  return p;
}

// v1.2 interactive completion anchor: matches a real trailer in any key order — even hard-wrapped
// across lines by a TUI renderer ([\s\S] bridges newlines between tokens) — but never the template
// line above, whose literal `true|false` is not a bool followed by , or }. v1.4: the run-tagged nonce
// anchors it so displayed source/diffs (which can't know the nonce) can never premature-harvest.
export function trailerPattern(nonce: string): string {
  return `TICKMARKR_RESULT_${nonce} \\{[\\s\\S]{0,120}?"ok":\\s*(true|false)\\s*[,}]`;
}

function trailerTokenPositions(raw: string, nonce: string): number[] {
  const token = `TICKMARKR_RESULT_${nonce}`;
  const positions: number[] = [];
  for (let i = raw.indexOf(token); i !== -1; i = raw.indexOf(token, i + 1)) positions.push(i);
  return positions;
}

// The worker protocol binds participation in the nonce-bearing TICKMARKR_RESULT token outside its
// JSON object, while judge/review/consult bind it inside the object. Parsing has already rejected every
// candidate by the time this runs, so canonicalize that token with the `ok` key this boundary requests;
// the shared classifier still owns the resulting cause and callers cannot infer one from token count.
function workerVerdictWitness(raw: string, nonce: string, positions: readonly number[]): string {
  if (positions.length === 0) return raw;
  return `{"nonce":${JSON.stringify(nonce)},"ok":false,`;
}

// v1.65 T1: the parse boundary's own no-trailer sentinel summaries — display text only. OBS-1175:
// classifiers key on the parser's `cause`, never on these: a PARSED trailer may carry either string
// as its own summary, and it is still the worker speaking.
export const NO_TRAILER_SUMMARY = "worker produced no TICKMARKR_RESULT trailer";
export const UNPARSEABLE_TRAILER_SUMMARY = "unparseable TICKMARKR_RESULT trailer";

export type ClassifiedWorkerResult = WorkerResult & { cause?: VerdictUnparseableCause };

// OBS-1062: every interactive TUI echoes the brief into the pane, and the brief carries the trailer
// TEMPLATE above — so the nonce token is on screen before the worker has said anything. A token
// whose object opens with the template's literal `"ok":true|false` (not a bool) is the brief being
// displayed, never the worker speaking; it must not count as trailer participation, or the daemon
// reaps the attempt as malformed at its first poll (v2.5.7 run …115246, both workers at 34 s).
const TEMPLATE_BODY = '{"ok":true|false';
// Bounded to THIS occurrence (review finding, Leg 0a R2): the `{` must sit before the next nonce
// token, or a malformed worker token followed by a later template redraw would be erased as echo.
function isTemplateEcho(raw: string, at: number, end: number): boolean {
  const open = raw.indexOf("{", at);
  if (open === -1 || open >= end) return false;
  const joined = raw
    .slice(open, open + 64)
    .split("\n")
    .map((l) => l.replace(/^[\s│|]+/, "").replace(/[\s│|]+$/, ""))
    .join("");
  return joined.startsWith(TEMPLATE_BODY);
}

// WORKER-PROBLEM-REPORT (2.41.0): what stopped a worker is a line of its own before the result, so whatever is wrong with
// it, wrapped, damaged or huge, the result is read as if it were not there. The prompt shows the two lines in the same
// order, so its own problem line always has its own result line behind it and is never a worker's.
const problemToken = (nonce: string): string => `TICKMARKR_PROBLEM_${nonce}`;
const resultToken = (nonce: string): string => `TICKMARKR_RESULT_${nonce}`;
const PROBLEM_CHARS = 1_000;

/** A report's object, also when an event stream carries it escaped inside its own strings. */
function reportJson(said: string): { kind?: unknown; detail?: unknown } | undefined {
  try { return JSON.parse(said) as object; } catch { /* escaped, unbalanced or damaged */ }
  if (!said.startsWith("{\\")) return undefined;
  try { return reportJson(JSON.parse(`"${said}"`) as string); } catch { return undefined; }
}

/**
 * The report whose token is at `from`, and where it ends: behind its closing brace, or, when it is damaged, at the result
 * or the end of its line. One in another shape is kept as unreadable: a worker that tried to say something is heard.
 */
function reportAt(raw: string, nonce: string, from: number): { problem?: WorkerProblem; end: number } {
  const start = from + problemToken(nonce).length;
  const result = raw.indexOf(resultToken(nonce), start);
  let text = raw.slice(start, Math.min(result === -1 ? raw.length : result, start + 4 * PROBLEM_CHARS));
  // Inside an event stream the report ends at the latest with the string that carries it: the rest of a report cut in two
  // is in another event, and what stands between them is not the worker's.
  const string = /^[^{]*\{(?=\\)(?:[^"\\]|\\[\s\S])*(?=")/.exec(text)?.[0].length;
  if (string !== undefined) text = text.slice(0, string);
  // A terminal may have wrapped it, borders and all.
  const joined = (said: string): string => said.split("\n").map((l) => l.replace(/^[\s│|]+/, "").replace(/[\s│|]+$/, "")).join("");
  // One printable line: the detail reaches the operator's terminal, and a control character there is not text.
  const printable = (said: string): string => said.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, PROBLEM_CHARS);
  const other = (said: string): { problem?: WorkerProblem } => {
    const detail = printable(joined(said));
    return detail ? { problem: { kind: "unreadable", detail } } : {};
  };
  const open = text.indexOf("{");
  for (let end = open === -1 ? -1 : text.indexOf("}", open); end !== -1; end = text.indexOf("}", end + 1)) {
    const said = reportJson(joined(text.slice(open, end + 1)));
    if (!said) continue; // not yet balanced, or damaged
    const { kind, detail } = said;
    return { end: start + end + 1, ...((kind === "environment" || kind === "spec") && typeof detail === "string" && detail.trim()
      ? { problem: { kind, detail: printable(detail) } } : other(text.slice(0, end + 1))) };
  }
  const line = raw.indexOf("\n", start);
  return { ...other(text), end: string !== undefined ? start + string : result !== -1 ? result : line !== -1 ? line : raw.length };
}

/** The report printed right before the result at `at`, if there is one. */
function problemBefore(raw: string, nonce: string, at: number): WorkerProblem | undefined {
  const from = raw.lastIndexOf(problemToken(nonce), at);
  return from === -1 || raw.lastIndexOf(resultToken(nonce), at - 1) > from ? undefined : reportAt(raw, nonce, from).problem;
}

/**
 * `text` without any problem report in it. What a worker tells the operator is no sign of how its model or CLI died, and
 * what the CLI printed beside it still is.
 */
export function withoutProblemReport(text: string, nonce: string): string {
  let out = "", at = 0;
  for (let from = text.indexOf(problemToken(nonce)); from !== -1; from = text.indexOf(problemToken(nonce), at)) {
    out += text.slice(at, from);
    at = reportAt(text, nonce, from).end;
  }
  return out + text.slice(at);
}

export function parseWorkerResult(raw: string, nonce: string): ClassifiedWorkerResult {
  const fail = (summary: string, cause: VerdictUnparseableCause): ClassifiedWorkerResult =>
    ({ ok: false, summary, deviations: [], raw, cause });
  const all = trailerTokenPositions(raw, nonce);
  const positions = all.filter((at, i) => !isTemplateEcho(raw, at, all[i + 1] ?? raw.length));
  // TUIs echo the prompt template, redraw lines, and HARD-wrap the JSON with per-line margins
  // (cursor does; recent-unwrapped can't rejoin hard newlines). Scan occurrences backward — last
  // parseable wins — joining wrapped lines, stripping margin/box chrome, and growing the candidate
  // one closing brace at a time (summaries may themselves contain `}`).
  for (let idx = positions.length - 1; idx >= 0; idx--) {
    const at = positions[idx];
    const open = raw.indexOf("{", at);
    if (open !== -1) {
      const joined = raw
        .slice(open, open + 2000)
        .split("\n")
        .map((l) => l.replace(/^[\s│|]+/, "").replace(/[\s│|]+$/, ""))
        .join("");
      for (let end = joined.indexOf("}"); end !== -1; end = joined.indexOf("}", end + 1)) {
        try {
          const j = JSON.parse(joined.slice(0, end + 1));
          const problem = problemBefore(raw, nonce, at);
          return {
            ok: j.ok === true,
            summary: String(j.summary ?? ""),
            deviations: Array.isArray(j.deviations) ? j.deviations.map(String) : [],
            ...(problem ? { problem } : {}),
            raw,
          };
        } catch {
          /* not yet balanced, or template/garbage — grow the candidate or scan back */
        }
      }
    }
  }
  const cause = classifyVerdictCause(workerVerdictWitness(raw, nonce, positions), nonce, "ok");
  return fail(cause === "malformed-verdict" ? UNPARSEABLE_TRAILER_SUMMARY : NO_TRAILER_SUMMARY, cause);
}

// v1.65 T1: typed dead-channel reasons — CLI-reported terminal failures meaning this channel was
// never going to answer (OBS-57 unreliable serving, v1.44 T2 outage, v1.45 T3 crawl). Classified
// HERE, at the worker-result parsing boundary, from the dead worker's own output; the daemon
// consumes the type and fails over exactly like quota — free reroute, no escalation-ladder step,
// channel excluded for the run. "timeout" is the CLI reporting its own request/connection timeout;
// the harness stall reap is NOT a dead channel (OBS-82: mid-work hangs recover via consult).
export type DeadChannelReason = "auth-required" | "setup-required" | "provider-outage" | "timeout";

// Signatures anchor distinctive CLI-error phrasing — never bare fragments or bare status-code
// numbers (the quota classifier's Pitfall-3 lesson): these run only over no-trailer output, but a stalled
// worker's harvested pane can still contain ordinary work text. E1: the recorded refresh failure
// ("access token could not be refreshed") is auth-required — classified, never re-probed or relaunched.
const AUTH_RE = /not logged in|please (?:log ?in|sign in)|please run [^\n]{0,30}log ?in|authentication[ _](?:required|failed|error)|invalid (?:api key|credentials)|api key (?:is )?(?:not set|missing|invalid|required)|credentials? (?:have )?expired|401 unauthorized|access token could not be refreshed/i;
// FreeHand's credential preflight and HTTP 401 summaries. The 401 forms include the request host.
const FREEHAND_AUTH_RE = /^(?:Not signed in\. One of these sets Freehand up:|Not signed in with ChatGPT(?:\. Run `freehand login`\.|; run `freehand login`)|Not signed in with GitHub Copilot\. Run `freehand login copilot`\.|Not signed in to Google Cloud\. Run `gcloud auth application-default login`\.|No Anthropic API key\. Save one with `freehand login anthropic`, or set [A-Za-z_][A-Za-z0-9_]*\.|No (?:OpenAI|Anthropic) API key is saved\.|GitHub Copilot sign-in was not accepted\. Run `freehand login copilot` to sign in again\.)(?=\r?$)|^(?:[\w.:[\]-]+|the service) (?:did not accept the (?:ChatGPT sign-in|API key)|asked for an API key and none was sent) \(HTTP 401\):/im;
const SETUP_RE = /command not found|not recognized as an internal or external command|spawn \S+ ENOENT|missing required config|workspace trust (?:required|not granted)/i;
const OUTAGE_RE = /unable to reach the model provider|cannot reach the model provider|model provider.{0,40}(?:unavailable|unreachable)|service (?:is )?temporarily unavailable|upstream connect error|overloaded_error/i;
const TIMEOUT_RE = /\bETIMEDOUT\b|request timed out|connection timed out|deadline exceeded|timed out waiting for/i;

// OBS-1161: transient capacity is the fourth classification beside quota and the typed dead-channel
// reasons, and it obeys the same boundary rule: a parsed trailer — ok:true OR ok:false — is the worker
// speaking, so a verdict that QUOTES the capacity phrase stays ordinary work evidence. The caller
// hands in the chrome-filtered banner rows as `raw`, exactly as it does for classifyDeadChannel.
export function classifyTransientCapacity(result: WorkerResult): RegExpExecArray | null {
  return unparsed(result) ? CAPACITY_RE.exec(result.raw) : null;
}

export function classifyDeadChannel(result: WorkerResult): DeadChannelReason | undefined {
  // A parsed trailer — ok:true OR ok:false — is the worker speaking: genuine work outcomes walk
  // the normal gate/ladder path even when their transcript mentions auth/outage/timeout text.
  if (!unparsed(result)) return undefined;
  if (AUTH_RE.test(result.raw) || FREEHAND_AUTH_RE.test(result.raw)) return "auth-required";
  if (SETUP_RE.test(result.raw)) return "setup-required";
  if (OUTAGE_RE.test(result.raw)) return "provider-outage";
  if (TIMEOUT_RE.test(result.raw)) return "timeout";
  return undefined;
}

// OBS-1175: the one "no trailer was parsed" test every classifier here shares.
function unparsed(result: WorkerResult): boolean {
  return !result.ok && result.cause !== undefined;
}

// OBS-1169: a CLI that died in its own bootstrap (codex: "account/read failed during TUI bootstrap …
// (code -32603)") never read the brief. Known bootstrap phrasing only — evidence solely inside the
// startup prefix the daemon's StartupFailureDetector owns (before any tool frame or input box, in an
// unsaturated read, inside the startup window); the same words in a worker's tool output are work.
export const BOOTSTRAP_FAILURE_RE = /\b[\w/-]+ failed during TUI bootstrap\b/i;
