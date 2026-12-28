import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { readDoctor } from "../adapters/registry.js";
import type { WorkerAdapter } from "../adapters/types.js";
import { loadConfigWithMode } from "../config/config.js";
import { stateDirName } from "../graph/graph.js";
import { inspectFleet, type Inventory } from "./inventory.js";
import { executionSignal } from "../run/execution-budget.js";
import type { FleetModel } from "./model.js";
import { currentReceipt, digest, MAX_LAUNCHES, saveReceipt } from "./qualification-receipts.js";
import { challenge, type Outcome, TIMEOUT_MS } from "./qualification-runner.js";
import { targets, type Target } from "./qualification-targets.js";

/** Capability evidence only. This can include an unclassified, unprobed
 * successor. Never union these keys into a role pool or a doctor's grants. */
export function workerEvidence(repo: string, fleet: FleetModel, inventory: Inventory, now: number) {
  try {
    const candidates = fleet.inputs.assume?.length ? [] : targets(repo, fleet.cfg, fleet.inputs.adapters, fleet.health, inventory, now);
    const passed = new Set<string>(), testable = new Set<string>();
    for (const t of candidates) {
      const proof = currentReceipt(t.binding, now);
      if (Array.isArray(proof?.outcome)) passed.add(t.key);
      else if (t.binding.billing === "sub" && !t.needsPaidConsent && proof?.outcome !== "pending") testable.add(t.key);
    }
    return { passed, testable };
  } catch { return { passed: new Set<string>(), testable: new Set<string>() }; }
}

export function qualifiedKeys(repo: string, fleet: FleetModel, inventory: Inventory, now: number): Set<string> {
  return workerEvidence(repo, fleet, inventory, now).passed;
}

const USAGE = `tkr fleet qualify (--model adapter:model [--model ...] | --auto) (--preview | --budget N) [--allow-paid] [--timeout-ms N] [--json]
--budget authorizes 1-${MAX_LAUNCHES} headless launches, not tokens or money. --auto is subscription only. --allow-paid requires exact targets.`;

function options(argv: string[]) {
  const { values: v, tokens } = parseArgs({ args: argv, tokens: true, options: {
    model: { type: "string", multiple: true }, auto: { type: "boolean" }, budget: { type: "string" },
    "allow-paid": { type: "boolean" }, "timeout-ms": { type: "string" }, preview: { type: "boolean" }, json: { type: "boolean" },
  } });
  const flags = tokens.filter(t => t.kind === "option" && t.name !== "model").map(t => t.rawName);
  const models = v.model ?? [], paid = !!v["allow-paid"];
  if (new Set(flags).size !== flags.length || new Set(models).size !== models.length || tokens.some(t => t.kind !== "option")
    || models.some(key => !/^(codex|claude-code):[a-z0-9][a-z0-9.-]{0,119}$/.test(key))
    || (v.auto && models.length) || (paid && !models.length) || (v.budget !== undefined && (v.preview || (!models.length && !v.auto)))) throw new Error();
  const positive = (s: string, max: number) => {
    if (!/^[1-9]\d*$/.test(s) || Number(s) > max) throw new Error();
    return Number(s);
  };
  const budget = v.budget === undefined ? 0 : positive(v.budget, MAX_LAUNCHES);
  const timeoutMs = v["timeout-ms"] === undefined ? TIMEOUT_MS : positive(v["timeout-ms"], TIMEOUT_MS);
  return { models, budget, timeoutMs, paid, json: v.json };
}

// No routingEvidence fallback: even a missing doctor never authorizes a probe.
function candidates(repo: string, adapters: WorkerAdapter[], now: number) {
  const { cfg } = loadConfigWithMode(repo), raw = readDoctor(repo);
  if (!raw && existsSync(join(repo, stateDirName(repo), "doctor.json"))) throw new Error("unreadable doctor");
  const { inventory, health } = inspectFleet(repo, cfg, adapters, raw, now);
  return targets(repo, cfg, adapters, health, inventory, now);
}

// Bind the one-launch TUI review to the exact binary, account, identity,
// checkout, vendor, billing and effort. Never persist or display the binding.
export function reviewChallenge(repo: string, adapters: WorkerAdapter[], key: string, now = Date.now()) {
  const target = candidates(repo, adapters, now).find(t => t.key === key);
  if (!target) throw new Error("Not eligible. Check supported model ID, CLI sign-in, account, fresh evidence and worker permissions.");
  if (target.needsPaidConsent || target.binding.billing !== "sub") throw new Error("API billing detected. Fleet quick actions are subscriptions only.");
  const prior = currentReceipt(target.binding, now);
  return { stamp: digest(target.binding), prior: prior && digest(prior), timeoutMs: TIMEOUT_MS, effort: target.binding.effort,
    passed: Array.isArray(prior?.outcome), pending: prior?.outcome === "pending" && now - prior.at <= prior.timeoutMs };
}

type Result = string | { out: string; code: number };
export async function qualificationCommand(argv: string[], repo: string, adapters: WorkerAdapter[], now?: number, expectedBinding?: string): Promise<Result> {
  if (argv.length === 1 && argv[0] === "--help") return USAGE;
  let args: ReturnType<typeof options>;
  try { args = options(argv); } catch { return { out: USAGE, code: 2 }; }
  const { models, budget, timeoutMs, paid, json } = args, automatic = !models.length;
  const clock = () => now ?? Date.now();
  const results: { key: string; billing: string; status: string }[] = [];
  let launches = 0, error = false;
  try {
    const snapshot = () => candidates(repo, adapters, clock());
    const initial = snapshot();
    // Validate the entire requested set before spending on even one entry.
    const selected = automatic ? initial.filter(t => t.automatic) : models.map(key => initial.find(t => t.key === key));
    if (expectedBinding !== undefined && (automatic || paid || budget !== 1 || selected.length !== 1 || !selected[0]
      || digest(selected[0].binding) !== expectedBinding)) return { code: 1, out: "Context changed. No launch. Preview again." };
    if (selected.some(t => !t || (budget && t.needsPaidConsent && !paid))) {
      const help = models.some(m => m.startsWith("claude-code:")) ? " For a new Claude version, open tkr fleet → See new models → Check access first." : "";
      return { code: 2, out: "No launches. Check exact supported IDs, CLI/account binding, fresh listing/probe, worker exclusions and --allow-paid for API paths." + help };
    }
    const unchanged = (target: Target) => snapshot().some(t => t.key === target.key && (!automatic || t.automatic)
      && t.needsPaidConsent === target.needsPaidConsent && digest(t.binding) === digest(target.binding));
    for (const target of selected) {
      if (!target) continue;
      const { key, binding } = target;
      const report = (status: string) => results.push({ key, billing: binding.billing, status });
      const prior = currentReceipt(binding, clock());
      if (prior && Array.isArray(prior.outcome)) { report("cached pass"); continue; }
      if (!budget) { report(target.needsPaidConsent ? "requires --allow-paid" : !prior ? "not tested" : prior.outcome === "pending" ? "started earlier, no result" : "previous failure"); continue; }
      if (prior && (automatic || (prior.outcome === "pending" && clock() - prior.at <= prior.timeoutMs))) {
        report(`cached ${prior.outcome}`); error = true; continue;
      }
      if (launches >= budget) { report("deferred: budget"); error = true; continue; }
      if (!unchanged(target)) { report("context changed"); error = true; break; }
      const attempt = { binding, at: clock(), budget, launch: launches + 1, timeoutMs };
      saveReceipt({ ...attempt, elapsedMs: 0, outcome: "pending" });
      // Reserve before building the command. Launch faults consume a slot too.
      launches++;
      const start = performance.now();
      let outcome: Outcome;
      try { outcome = await challenge(repo, target.adapter, binding.model, binding.effort ?? undefined, timeoutMs); }
      catch { outcome = "failed"; }
      executionSignal()?.throwIfAborted(); // a stopped challenge says nothing of the model
      const elapsedMs = Math.floor(performance.now() - start);
      if (elapsedMs >= timeoutMs) outcome = "timeout";
      const stable = clock() >= attempt.at && unchanged(target);
      if (!stable) outcome = "failed";
      saveReceipt({ ...attempt, elapsedMs, outcome });
      report(!stable ? "context changed" : typeof outcome === "string" ? outcome : "passed");
      if (typeof outcome === "string") error = true;
      if (!stable) break;
    }
  } catch {
    return { code: 1, out: `Stopped after ${launches} launch slot(s). Check fleet evidence, configuration and private receipt storage.` };
  }
  const out = json ? JSON.stringify({ preview: !budget, automatic, budget, launches, timeoutMs, results }) : [
    `${budget ? "Worker qualification" : "Preview only"}: ${launches}/${budget} launch slots used. No grants or tier changes.`,
    ...results.map(r => `${r.key} (${r.billing}): ${r.status}`),
    ...(!results.length ? ["No eligible paths. Check fleet scan, CLI/account binding and fresh evidence."] : []),
    ...(!budget ? [USAGE] : []),
  ].join("\n");
  return error ? { out, code: 1 } : out;
}
