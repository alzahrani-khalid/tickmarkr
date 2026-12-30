import { resolveSeatPermission, withSeatPermission, seatExchangeEnvironment, seatReadEnvironment } from "../adapters/seat-permissions.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAdapter } from "../adapters/registry.js";
import { type AuthHealth, configuredEffort, shq, type WorkerAdapter } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import type { Effort } from "../graph/schema.js";
import type { ExecutorDriver, Slot } from "../drivers/types.js";
import { agentEnvShellPrefix } from "../drivers/agent-env.js";
import { bannerShell, paneDispatchCommand } from "../brand.js";
import { dewrapPaneVerdict, extractVerdictJson, gateExitTrailer, gatePaneName, generateVerdictNonce, verdictNonceLine } from "../gates/llm.js";
import type { GateResult } from "../gates/types.js";
import { classifyVerdictCause, type VerdictUnparseableCause } from "../gates/verdict-cause.js";
import { disallowedBy, observedSeat, routingModelProvider } from "../route/preference.js";
import { resolveSeats } from "../route/seat-resolver.js";
import { gitSync, sh } from "./git.js";
import { secretsOf, withoutSecretsOf } from "./local-secrets.js";
import { redactSecrets } from "./redact.js";
import { filterLlmTranscript, readOwnedProcessGroup, reapSeatTree, seatShellCeiling, StallProgressTracker, WorkerTreeCpuAccountant } from "./stall.js";
import { CpuLegReader, livenessTime, readOwnedProcessLiveness, type LivenessTime } from "./process-liveness.js";

export interface ConsultVerdict {
  action: "retry" | "reroute" | "decompose" | "human";
  notes: string;
  // OBS-37a: structured retry guidance — rendered as bullets in worker prompts, never quoted prose.
  reason?: string;
  guidance?: string;
  // OBS-20/873: the consult names the failed adapter; routing resolves its current model to the
  // provider and excludes that backend across adapter aliases, not model-quality misses.
  excludeAdapter?: string;
  excludeProvider?: string;
  adapter?: string;
  model?: string;
  vendor?: string;
  // OBS-1182: the answering seat's launch effort; absent = it ran at the CLI's default.
  effort?: Effort;
  // OBS-1182: every seat actually launched, in order — failed seats included. consult() reports them
  // through opts.onInvocation; the daemon attaches them here so the verdict row journals each one.
  invocations?: ConsultInvocation[];
}

export interface ConsultInvocation {
  adapter: string;
  model: string;
  vendor: string;
  effort?: Effort;
  outcome: "completed" | "failed";
  reason: string;
}

const MAX_RETRY_GUIDANCE_LINES = 10;

function guidanceParts(text: string): string[] {
  return text.split(/\n+/).flatMap((line) => line.split(/(?<=[.!?])\s+/)).map((s) => s.trim()).filter(Boolean);
}

// OBS-37a: retry worker prompts get structured bullets only — never the consult's raw notes prose
// (herdr false-blocked when consult verdict text was echoed verbatim in a cursor worker prompt).
export function renderRetryGuidance(v: ConsultVerdict): string {
  const lines: string[] = [`Action: ${v.action}`];
  if (v.reason) lines.push(`Reason: ${v.reason}`);
  const body = v.guidance ?? (v.reason ? "" : v.notes);
  for (const part of guidanceParts(body)) lines.push(part);
  return lines.slice(0, MAX_RETRY_GUIDANCE_LINES).map((l) => `- ${l}`).join("\n");
}

const LANDED_COMMIT_PREMISE_RE = /\b(?:already\s+committed|is\s+already\s+committed|landed\s+commit|implementation\s+is\s+already)\b/i;
const COMMIT_HASH_RE = /\b[0-9a-f]{7,40}\b/gi;

// OBS-58: name prior attempt commits by hash and drop consult premises about landed work that the
// fresh worktree does not satisfy — regenerated against post-recreation state, not inherited verbatim.
export function augmentRetryBrief(
  feedback: string,
  opts: { attempted: string[]; carried: string[]; present: Set<string> },
): string {
  const { attempted, carried, present } = opts;
  const named = [...new Set([...attempted, ...carried])];
  const presentLower = new Set([...present].map((h) => h.toLowerCase()));
  const parts: string[] = [];
  if (named.length > 0) {
    parts.push(
      "## Prior attempt commits (by hash)\n"
      + named.map((h) => `- ${h}${presentLower.has(h.toLowerCase()) ? " — present in this worktree" : " — not in this worktree"}`).join("\n"),
    );
  }
  let body = feedback.trim();
  if (body && LANDED_COMMIT_PREMISE_RE.test(body)) {
    // The path of a kept output file holds digits that name no commit.
    const falseHash = [...body.replace(/Full output: .*$/gm, "").matchAll(COMMIT_HASH_RE)].some((m) => !presentLower.has(m[0].toLowerCase()));
    const falseLanded = carried.length === 0 && attempted.length > 0;
    if (falseHash || falseLanded) {
      body = body
        .split("\n")
        .filter((line) => !LANDED_COMMIT_PREMISE_RE.test(line))
        .join("\n")
        .trim();
      const correction = carried.length > 0
        ? `Prior attempt work is present at: ${carried.join(", ")}.`
        : attempted.length > 0
          ? "Prior attempt commits could not be carried forward onto this worktree — re-land the work or continue from the integration tip."
          : "No prior attempt commits are present in this worktree — implement from the integration tip.";
      body = body ? `${correction}\n\n${body}` : correction;
    }
  }
  if (body) parts.push(body);
  return parts.join("\n\n");
}

export interface Dossier {
  taskId: string;
  trigger: string;
  journalTail: string;
  transcript: string;
  diff: string;
  gates: GateResult[];
}

const ACTIONS = ["retry", "reroute", "decompose", "human"] as const;

function excludedProviderFromDossier(d: Dossier, adapter: string): string | undefined {
  try {
    const events = JSON.parse(d.journalTail) as Array<{ event?: unknown; taskId?: unknown; data?: { assignment?: { adapter?: unknown; model?: unknown } } }>;
    const assignment = [...events].reverse().find((event) =>
      event.event === "task-dispatch"
      && event.taskId === d.taskId
      && event.data?.assignment?.adapter === adapter
      && typeof event.data.assignment.model === "string")?.data?.assignment;
    if (typeof assignment?.model !== "string") return undefined;
    const provider = routingModelProvider(assignment.model);
    return provider === "unknown" ? undefined : provider;
  } catch {
    // Legacy/non-JSON dossier tails retain the adapter exclusion without inventing a provider.
    return undefined;
  }
}

export interface ConsultParseResult {
  verdict: ConsultVerdict | null;
  cause?: VerdictUnparseableCause;
}

export function parseConsultVerdict(out: string, nonce: string): ConsultParseResult {
  const v = extractVerdictJson<ConsultVerdict>(out, nonce);
  if (!v) return { verdict: null, cause: classifyVerdictCause(out, nonce, "action") };
  // A parsed object with an unknown action is a content rejection, not silence. It keeps the existing
  // null result without manufacturing a classifier cause for a state the classifier never saw.
  if (!ACTIONS.includes(v.action)) return { verdict: null };
  // fail-closed exclusion: only a non-empty string survives. Malformed values (number/array/object/
  // empty) are dropped — the verdict stays a normal channel-level reroute/retry/…, never a crash
  // and never silently forced to human. Unknown adapter ids pass through; the daemon treats a
  // zero-match expansion as channel-level reroute.
  const raw = (v as { excludeAdapter?: unknown }).excludeAdapter;
  const excludeAdapter = typeof raw === "string" && raw.length > 0 ? raw : undefined;
  const reason = typeof (v as { reason?: unknown }).reason === "string" ? (v as { reason: string }).reason : undefined;
  const guidance = typeof (v as { guidance?: unknown }).guidance === "string" ? (v as { guidance: string }).guidance : undefined;
  const notes = String((v as { notes?: unknown }).notes ?? guidance ?? reason ?? "");
  return {
    verdict: {
      action: v.action,
      notes,
      ...(reason ? { reason } : {}),
      ...(guidance ? { guidance } : {}),
      ...(excludeAdapter ? { excludeAdapter } : {}),
    },
  };
}

// v1.65 T2: transcript noise (spinner repaints, CR churn, pass-run spam) is squashed at build time —
// the filtered form is what persists to the consults/ artifact AND what the model reads; fail-open.
export function buildDossierPrompt(d: Dossier, nonce: string): string {
  return `TICKMARKR-CONSULT
You are a senior engineering consult for the tickmarkr orchestrator. A worker task hit trouble.
Read the dossier and return a verdict. Be decisive; cost is the lowest priority, quality the highest.

## Task: ${d.taskId} — trigger: ${d.trigger}

## Gate results
${d.gates.map((g) => `- [${g.pass ? "pass" : "FAIL"}] ${g.gate}: ${g.details}`).join("\n") || "(none)"}

## Failure context / diff
${d.diff || "(none)"}

## Worker transcript (tail)
${filterLlmTranscript(d.transcript) || "(none)"}

## Journal (recent events)
${d.journalTail}

Verdict meanings: retry = same assignment with your notes as feedback; reroute = different CLI/model;
decompose = task too big, needs human re-planning; human = a person must look at this.

On reroute only, optional excludeAdapter is the failed adapter id (e.g. "cursor-agent"). Tickmarkr
resolves the adapter's current model to its provider and bans that provider for this task. Use it for
environmental/provider failures ("the CLI is blocked", trust dialog, broken install) — not when a
single model produced bad code. Omit for model-level reroutes so other models remain eligible.

${verdictNonceLine(nonce)}

Respond with ONLY this JSON:
{"nonce": "${nonce}", "action": "retry" | "reroute" | "decompose" | "human", "reason": "why this action", "guidance": "imperative steps for the worker (newline-separated ok)", "excludeAdapter"?: "<adapter-id>"}
`;
}

let consultSeq = 0;

export async function consult(
  d: Dossier,
  cfg: TickmarkrConfig,
  adapters: WorkerAdapter[],
  driver: ExecutorDriver,
  cwd: string,
  runDir: string,
  // T2 ownership contract: runId names the consult pane canonically (tickmarkr:consult:<task>:0:<runId>)
  // via SlotOpts.owned; without it the legacy gatePaneName shape survives (non-daemon callers/tests).
  // v1.54 T1: channels — the daemon's doctor-filtered live channel list; prefer-seat liveness is
  // judged against it only (never rebuilt from config, which would select installed-but-unauthed seats).
  // OBS-1182: onInvocation hears every launched seat — its identity, effort and outcome — failed seats
  // included, so a seat that never produced the verdict still reaches the journal.
  // OBS-1186: health — doctor's cached verdict, the observed identity of the pinned seat (absent ⇒ unknown, conservative).
  opts: { keep?: boolean; onSlot?: (slot: Slot) => void; onInvocation?: (inv: ConsultInvocation) => void; runId?: string; channels?: Array<{ adapter: string; model?: string; vendor?: string; channel?: "sub" | "api"; tier?: string; identity?: string }>; health?: Record<string, AuthHealth> | null; time?: LivenessTime } = {},
): Promise<ConsultVerdict> {
  const n = ++consultSeq;
  const nonce = generateVerdictNonce();
  const dir = join(runDir, "consults");
  mkdirSync(dir, { recursive: true });
  const promptFile = join(dir, `${d.taskId}-${n}.md`);
  // T3 secret redaction: the persisted dossier artifact (transcript/diff/journal tail — also what the
  // consult model reads) is masked at this seam; the in-memory Dossier stays untouched.
  writeFileSync(promptFile, redactSecrets(buildDossierPrompt(d, nonce)));

  // One seat = the WHOLE invoke-and-parse unit, both visibility branches (OBS-69 class: a headless-only
  // failover would leave the production pane path hard-failing on seat one). A null verdict retains
  // the classifier's cause when extraction failed; parsed content rejections deliberately have none.
  const invokeSeat = async (seatAdapter: string, seatModel: string, seatIdx: number, effort: Effort | undefined): Promise<ConsultParseResult> => {
    const adapter = getAdapter(seatAdapter, adapters);
    const launchMode = cfg.visibility.llm === "headless" ? "headless" : "pane";
    const request = { adapter: adapter.id, role: "consult", launchMode, installedRelease: opts.health?.[adapter.id]?.version } as const;
    const command = withSeatPermission({
      ...request, profile: resolveSeatPermission(request),
      invocation: { cwd, promptFile },
    }, () => adapter.headlessCommand(promptFile, seatModel, effort));
    let out: string;
    let cut = false;
    const time = opts.time ?? livenessTime;
    const windowMs = cfg.consult.stallMinutes * 60_000;
    const hardMs = windowMs * 4;
    const cpuReader = new CpuLegReader();
    // Row 364; D-2184 add.44; D-2185 add.3: silence may conclude only on two measurable quiet legs.
    const silent = async (accountant: WorkerTreeCpuAccountant, group: number | undefined, deadline: number) =>
      (await readOwnedProcessLiveness(group, cpuReader.read(accountant.read(), time.now()), deadline - time.now())).state === "silent";
    if (cfg.visibility.llm === "headless") {
      const ceiling = seatShellCeiling(hardMs);
      const stop = new AbortController();
      let group: number | undefined;
      let startedAt = time.now();
      let lastProgressAt = startedAt;
      let done = false;
      let launched!: () => void;
      const launch = new Promise<void>((resolve) => { launched = resolve; });
      const accountant = new WorkerTreeCpuAccountant(promptFile, cwd, () => group);
      const r = await (async () => {
        const pending = sh(command, cwd, hardMs + 30_000, {
          env: seatReadEnvironment(),
          onSpawn: (pid) => { group = pid; startedAt = lastProgressAt = time.now(); ceiling.onSpawn(pid); launched(); },
          onOutput: () => { lastProgressAt = time.now(); },
          ownsLeader: ceiling.ownsLeader, signal: stop.signal, seat: "consult",
        }).finally(() => { done = true; });
        try {
          await Promise.race([launch, pending.then(() => {}, () => {})]);
          if (!done) {
            await accountant.start();
            cpuReader.read(accountant.read(), time.now());
          }
          const deadline = startedAt + hardMs;
          while (!done) {
            if (time.now() >= deadline || (time.now() - lastProgressAt >= windowMs && await silent(accountant, group, deadline))) {
              cut = true;
              stop.abort();
              break;
            }
            const pause = new AbortController();
            const left = windowMs - (time.now() - lastProgressAt);
            try {
              await Promise.race([pending.then(() => {}, () => {}), time.sleep(Math.max(1, Math.min(left > 0 ? left : 30_000, deadline - time.now())), pause.signal)]);
            } finally { pause.abort(); }
          }
          const result = await pending;
          cut ||= ceiling.timedOut || time.now() >= deadline;
          return result;
        } finally {
          stop.abort();
          await pending.catch(() => {});
          await accountant.stop();
          await ceiling.stop();
        }
      })();
      out = r.stdout + r.stderr;
    } else {
      // OBS-1009: the pane runs the HEADLESS command. A seeded interactive session answers on screen
      // but never exits, so the exit trailer after it never runs, the wait runs to the stall cap and
      // the 300-line read is a TUI frame. The headless command exits, the trailer prints, and the
      // pane is harvested through dewrap exactly like a judge or review seat.
      // T8: role-first pane name for fleet visibility (consult · T2); consultSeq stays on the dossier artifact only
      const slot = await driver.slot(cwd, gatePaneName("consult", d.taskId), {
        label: `CONSULT ${d.taskId}`,
        ...(opts.runId ? { owned: { role: "consult" as const, taskId: d.taskId, attempt: 0, runId: opts.runId } } : {}),
      });
      opts.onSlot?.(slot);
      const scriptPath = join(dir, `${d.taskId}-${n}${seatIdx > 0 ? `-s${seatIdx}` : ""}.sh`);
      const groupFile = `${scriptPath}.${nonce}.pgid`;
      const accountant = new WorkerTreeCpuAccountant(scriptPath, cwd, () => readOwnedProcessGroup(groupFile));
      // OBS-50: visible consult panes get the brand banner; headless path above stays banner-free (machine-parsed stdout)
      writeFileSync(scriptPath, [
        "export BASH_SILENCE_DEPRECATION_WARNING=1",
        "export TICKMARKR_SEAT=consult",
        seatExchangeEnvironment("consult"),
        `seat_pgid=$(ps -o pgid= -p $$ 2>/dev/null); daemon_pgid=$(ps -o pgid= -p ${process.pid} 2>/dev/null)`,
        `if [ -n "$seat_pgid" ] && [ -n "$daemon_pgid" ] && [ "$seat_pgid" != "$daemon_pgid" ]; then printf '%s\\n' "$seat_pgid" > ${shq(groupFile)}; fi`,
        bannerShell(),
        // Queue row 439; D-2187 add.176: the consult script seals its own agent, whatever terminal runs it.
        agentEnvShellPrefix(),
        command,
        gateExitTrailer(nonce),
      ].join("\n"));
      try {
        await driver.run(slot, paneDispatchCommand(scriptPath));
        const startedAt = time.now();
        const deadline = startedAt + hardMs;
        let lastProgressAt = startedAt;
        const progress = new StallProgressTracker();
        out = await driver.read(slot, 300);
        progress.observe({ paneText: out, seedSubmitted: true }, time.now());
        await accountant.start();
        cpuReader.read(accountant.read(), time.now());
        // nonce-suffixed exit only: a dossier quoting tickmarkr's own exit literal must not false-complete.
        const pattern = `TICKMARKR_EXIT_${nonce}:\\d`;
        for (;;) {
          if (time.now() >= deadline) { cut = true; break; }
          const left = windowMs - (time.now() - lastProgressAt);
          const matched = await driver.waitOutput(slot, pattern, Math.min(left > 0 ? left : 30_000, deadline - time.now()), { regex: true });
          out = await driver.read(slot, 300);
          if (time.now() >= deadline) { cut = true; break; }
          if (matched || new RegExp(pattern).test(out)) break;
          if (progress.observe({ paneText: out }, time.now())) lastProgressAt = time.now();
          if (time.now() - lastProgressAt >= windowMs && await silent(accountant, readOwnedProcessGroup(groupFile), deadline)) {
            cut = true;
            break;
          }
        }
      } finally {
        await accountant.stop();
        // a failed seat must not leak its pane before the next seat opens under the same name
        if (cut || !opts.keep) {
          // The marker census must precede the pane close, before tools lose their ancestry.
          await reapSeatTree({ marker: scriptPath });
          await driver.close(slot);
        }
      }
    }
    // D-OBS-12 (dossier runs 1-2, 3/3 valid verdicts destroyed): the pane path is a terminal
    // scrape — a single-line ~2000-char verdict soft-wraps in rendering and brace balance dies.
    // Judge/review got dewrapPaneVerdict for exactly this (llm.ts, OBS-209 lineage); the consult
    // seat never did. Headless output is machine-read stdout and needs no reconstruction.
    out = withoutSecretsOf(out, secretsOf(cwd, gitSync)); // v2.60.0: it can read the user's `.env`, and quote it
    const effective = cfg.visibility.llm === "headless" ? out : withoutSecretsOf(dewrapPaneVerdict(out, nonce), secretsOf(cwd, gitSync));
    const parsed: ConsultParseResult = cut ? { verdict: null, cause: "timeout" } : parseConsultVerdict(effective, nonce);
    if (!parsed.verdict) {
      // Q144s / OBS-196 parity: an unparseable verdict persists its raw bytes (pre-dewrap,
      // rendering verbatim) beside the prompt — three human parks carried zero diagnostic
      // payload because this artifact did not exist.
      try {
        writeFileSync(join(dir, `${d.taskId}-${n}${seatIdx > 0 ? `-s${seatIdx}` : ""}-response.txt`), out);
      } catch { /* evidence persistence must never fail the seat walk */ }
    }
    return parsed;
  };

  // Rank only exact live models from the daemon's role-scoped discovery pool.
  const live = (opts.channels ?? []).filter(
    (c): c is typeof c & { model: string } => typeof c.model === "string",
  );
  // Row 367 R1 (D-2187): the seat resolver walks strict consult.prefer order with the explicit pin
  // appended last (Q-b), each seat under its observed identity; v1.87 T2: every seat, the pin included,
  // passes the operator's consult policy with the full deny grammar. Its skips are only reported.
  const { ranked: allowedSeats, pinRefusal } = resolveSeats({
    role: "consult", cfg, pool: live, health: opts.health, pin: { adapter: cfg.consult.adapter, model: cfg.consult.model },
  });
  const seatIdentity = (seat: { adapter: string; model: string }) => {
    let vendor = opts.channels?.find((candidate) =>
      candidate.adapter === seat.adapter && candidate.model === seat.model)?.vendor;
    if (!vendor) {
      try {
        const adapter = getAdapter(seat.adapter, adapters);
        vendor = adapter.channels(cfg).find((channel) => channel.model === seat.model)?.vendor ?? adapter.vendor;
      } catch { /* an unknown adapter still gets explicit unknown provenance */ }
    }
    return { adapter: seat.adapter, model: seat.model, vendor: vendor ?? "unknown" };
  };
  if (!allowedSeats.length) {
    if (pinRefusal) return {
      action: "human",
      notes: `consult pin ${cfg.consult.adapter}:${cfg.consult.model} refused: ${pinRefusal} — failing safe to human`,
    };
    // Only an all-disallowed walk is empty: the pin is always appended, so it names the refusal.
    const d = disallowedBy(observedSeat(opts.health, cfg.consult.adapter, cfg.consult.model), cfg.routing, "consult")!;
    return {
      action: "human",
      notes: `every consult seat is disallowed by routing.${d.by} (${d.entry}) — failing safe to human`,
    };
  }

  for (const [i, seat] of allowedSeats.entries()) {
    // OBS-1182: each seat launches at its own configured effort, never the worker's.
    const effort = configuredEffort(cfg, seat);
    const record = (outcome: ConsultInvocation["outcome"], reason: string) =>
      opts.onInvocation?.({ ...seatIdentity(seat), ...(effort ? { effort } : {}), outcome, reason });
    try {
      const parsed = await invokeSeat(seat.adapter, seat.model, i, effort);
      record(parsed.verdict ? "completed" : "failed", parsed.verdict ? "verdict" : `verdict unparseable${parsed.cause ? ` (${parsed.cause})` : ""}`);
      if (parsed.verdict) {
        const excludeProvider = parsed.verdict.excludeAdapter
          ? excludedProviderFromDossier(d, parsed.verdict.excludeAdapter)
          : undefined;
        return {
          ...parsed.verdict,
          ...(excludeProvider ? {
            excludeProvider,
            notes: `${parsed.verdict.notes} — excluded provider ${excludeProvider}`,
          } : {}),
          ...seatIdentity(seat),
          ...(effort ? { effort } : {}),
        };
      }
    } catch (e) {
      // failed seat (unknown adapter, dead driver/pane, shell error) — fall to the next entry
      record("failed", `seat error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
    }
  }
  return {
    action: "human",
    notes: "consult verdict unparseable — failing safe to human",
  };
}
