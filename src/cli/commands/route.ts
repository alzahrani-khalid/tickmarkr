import { parseArgs } from "node:util";
import { allAdapters } from "../../adapters/registry.js";
import { type Assignment, channelKey, type WorkerAdapter } from "../../adapters/types.js";
import { loadConfigWithMode, TIER_RANK } from "../../config/config.js";
import { previewFleet, previewSnapshot, type PreviewSnapshot } from "../../fleet/admission.js";
import { clean } from "../../fleet/draw.js";
import { checkers, type FleetModel, sampleTask } from "../../fleet/model.js";
import type { Task } from "../../graph/schema.js";
import { type Intake, intake } from "../../route/intake.js";
import { resolvedFloor, route, RoutingError } from "../../route/router.js";
import { loadRoutingProfile } from "../../run/journal.js";

// A partial recipe, never an executable line. Keep paths in option values
// even when they begin with a dash. No proposed worker becomes an author.
function verification(files: string[]) {
  return {
    command: "verify", subject: "merge-base(--base, HEAD)..HEAD",
    scopeArgs: files.map(f => `--files=${f}`),
    required: ["--base", "--criteria", ...(!files.length ? ["--files"] : []), "--author"],
    author: "actual writer: adapter:model, or human only for a human author",
  };
}
const verifyNext = "Use tkr verify on clean committed HEAD with the correct --base, real --criteria, fixed --files scope and --author adapter:model of the actual writer (human only if true). Review may spend tokens.";
export const recovery = "Start with tkr fleet sync (local inventory and probe preview). Check the account and CLI before authorizing scoped doctor calls; they may spend quota.";
const policy = "Check pins, role permissions and tier floors in tkr fleet --json and tkr fleet policy.";
interface Advice {
  worker?: Assignment;
  reason?: string;
  checks?: { judge?: string; reviewer: string };
  blocker?: string;
  next: string;
}

// Execution may only narrow the approved team. Plain route has no transport
// restriction and must plan for a judge because it has no criteria file.
export function advise(decision: Intake, request: string, files: string[], repo: string, adapters: WorkerAdapter[] | undefined, allowPaid: boolean,
  execution?: { snapshot: PreviewSnapshot; restrict: (fleet: FleetModel) => FleetModel; needsJudge: boolean }): Advice {
  if (!("shape" in decision)) {
    return decision.workflow === "clarify" ? { next: "Rephrase the task with the missing detail." } : { next: verifyNext };
  }
  const direct = decision.workflow === "direct";
  const next = direct ? decision.readOnly ? "Ask the selected model for an answer only, without edits." : "Make the prose correction directly and inspect the diff."
    : decision.workflow === "edit-verify" ? `Agree on scope and criteria before editing. ${verifyNext}`
    : "Preliminary worker only. Scope a spec with acceptance per task; tkr start can draft it (separate planning roles, may spend tokens). Inspect final per-task assignments with tkr plan before running.";
  let excludedForChecks = false, evidence = "", restriction = "";
  try {
    const snapshot = execution?.snapshot ?? previewSnapshot(repo, loadConfigWithMode(repo), adapters ?? allAdapters(), allowPaid);
    if (!snapshot) return { blocker: "No readable doctor cache.", next: recovery };
    const { inventory, fleet: { cfg } } = snapshot;
    // A fleet simulation only. Never turn the request into an acceptance
    // criterion, load a graph, or persist a task or a team.
    const task: Task = { ...sampleTask(decision.shape, 0), id: "intake", title: request, goal: request, files,
      complexity: decision.complexity, ...(decision.complexity >= 8 ? { routingHints: { floor: "frontier" } } : {}) };
    const rows = inventory.adapters.flatMap(a => a.models);
    if (rows.some(m => m.auth === "context-changed")) evidence = "Model context changed. ";
    else if (rows.some(m => m.probeAge === "stale" && m.auth === "passed")) evidence = "Stale model evidence. ";
    else if (rows.some(m => m.available === "missing" || m.available === "hidden")) evidence = "Some listed choices are missing or hidden. ";
    const { fleet: approved, preference, transitions } = previewFleet(repo, snapshot, task, direct);
    const fleet = execution ? execution.restrict(approved) : approved;
    const needsJudge = execution?.needsJudge ?? true;
    const floor = resolvedFloor(task, cfg)?.tier ?? "cheap";
    const workers = fleet.pools.worker.filter(c => TIER_RANK[c.tier] >= TIER_RANK[floor]);
    if (execution) {
      const excluded = approved.pools.worker.filter(c => !fleet.pools.worker.includes(c) && TIER_RANK[c.tier] >= TIER_RANK[floor]);
      if (excluded.length) restriction = `No restricted read profile for ${excluded.map(channelKey).join(", ")}. `;
    }
    if (!workers.length) {
      return { blocker: `${restriction || evidence}No eligible ${decision.shape} worker at ${floor} or higher${allowPaid ? "" : " on subscriptions"}.`,
        next: restriction ? "Use tkr route for a manual handoff or configure a supported subscription." : evidence || inventory.probes.length ? recovery : policy };
    }
    const profile = loadRoutingProfile(repo, cfg);
    const excluded = new Set<string>();
    while (excluded.size < workers.length) {
      const pick = route(task, cfg, workers, profile, undefined, excluded, { noExplore: true }, [task]);
      const key = channelKey(pick.assignment);
      const author = workers.find(c => channelKey(c) === key);
      if (!author || excluded.has(key)) throw new Error("No eligible worker.");
      const advice = { worker: pick.assignment, reason: [preference, pick.provenance, restriction.trim(), ...(transitions ?? []),
        execution && !direct && !needsJudge ? "local criteria require review but no judge" : ""].filter(Boolean).join(": "), next };
      if (direct) return advice;
      // Standalone verify builds an implement task, even for a docs or
      // tests worker. Its reviewer may therefore need a higher floor.
      const checkTask = decision.workflow === "edit-verify" ? { shape: "implement" as const } : task;
      const { independent, judge, reviewer } = checkers(fleet, author, checkTask);
      if (reviewer && fleet.pools.review.some(c => channelKey(c) === reviewer)) {
        if (!needsJudge) return { ...advice, checks: { reviewer } };
        if (independent && judge && fleet.pools.judge.some(c => channelKey(c) === judge)) return { ...advice, checks: { judge, reviewer } };
      }
      excludedForChecks = true;
      excluded.add(key);
      if (cfg.routing.map[task.shape]?.pin) break;
    }
    return { blocker: needsJudge ? "An independent judge and reviewer are required." : "An independent reviewer is required.",
      next: execution ? `Check restricted read profiles (Codex or Claude Code) for the required checking roles. ${policy}` : policy };
  } catch (error) {
    const blocker = excludedForChecks && error instanceof RoutingError ? "No eligible worker retains independent checks."
      : error instanceof RoutingError || error instanceof Error && error.message.startsWith("fleet:")
        ? error.message : "Cannot read configuration or fleet evidence.";
    return { blocker: `${restriction || evidence}${blocker}`, next: evidence && !restriction ? recovery : policy };
  }
}

export async function routeCommand(argv: string[], repo = process.cwd(), adapters?: WorkerAdapter[]) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    files: { type: "string", multiple: true }, committed: { type: "boolean" }, "allow-paid": { type: "boolean" }, json: { type: "boolean" },
  } });
  const request = positionals.join(" ").trim(), files = values.files ?? [];
  const decision: Intake = files.some(f => !f.trim())
    ? { workflow: "clarify", grounds: "Each --files needs a non-empty path or glob." }
    : intake(request, files, values.committed);
  const advice = advise(decision, request, files, repo, adapters, !!values["allow-paid"]);
  const status = decision.workflow === "clarify" ? "clarify" : advice.blocker ? "blocked" : "advice";
  const { worker, checks, reason, next, blocker } = advice;
  const recipe = decision.workflow === "edit-verify" || decision.workflow === "verify" ? verification(files) : undefined;
  const out = values.json ? JSON.stringify({ status, request, files, ...decision, ...advice, verification: recipe }) : [
    `${decision.workflow} · ${decision.grounds}`, "shape" in decision && `${decision.shape} · complexity ${decision.complexity}/10`,
    worker && `Worker: ${channelKey(worker)} · ${worker.tier} · ${worker.channel}${worker.effort ? ` · effort ${worker.effort}` : ""}`,
    reason && `Why: ${reason}`, checks && `Independent of worker: judge ${checks.judge} · review ${checks.reviewer}`,
    recipe && (files.length ? `Verify scope: ${JSON.stringify(files)}` : "Scope needed: agree on allowed paths, not just the changed files."),
    blocker && `Blocked: ${blocker}`, `Next: ${next}`, "Advice only. Nothing dispatched or verified.",
  ].filter((line): line is string => typeof line === "string").map(clean).join("\n");
  return { out, code: status === "advice" ? 0 : 2 };
}
