import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { getAdapter } from "../adapters/registry.js";
import { type Assignment, type WorkerAdapter, channelKey } from "../adapters/types.js";
import { loadConfigWithMode } from "../config/config.js";
import { previewSnapshot } from "../fleet/admission.js";
import { checkers, splitKey } from "../fleet/model.js";
import { grant, intersect } from "../fleet/policy.js";
import { hash } from "../fleet/policy-store.js";
import { enabledByShape } from "../gates/satisfaction.js";
import { neverEnds, watches } from "../gates/watches.js";
import { suggest } from "./do-suggestions.js";
import { resolveTestIntent, TEST_INTENT_REMEDY } from "../run/test-intent.js";
import { advise, recovery } from "./commands/route.js";
import { authorIdentity, HUMAN_CHANNEL, parseCriteria } from "./commands/verify.js";
import { checkPaths, cleanHead, committedRange, git, source } from "./do-git.js";
import { type Action, type Checks, readProfile, restrictedTeam } from "./do-model.js";

export interface Input {
  request: string; files: string[]; committed?: boolean; author?: string; base?: string; criteria?: string; noReview?: boolean;
}
export const effects: Record<Action, string> = {
  answer: "One restricted model request. Answer only; no edits or verification.",
  propose: "One restricted model request. Create an unverified editorial review branch; inspect the diff.",
  "edit-verify": "One restricted proposal, then a separate branch and standalone verification. Project checks run local code; approved checkers can retry.",
  verify: "Verify the committed diff. Project checks run local code. No worker or new branch.",
  draft: "One restricted planning request. Return a validated draft only. Review its scope and commands before compiling; no run.",
};

export function prepare(repo: string, input: Input, adapters: WorkerAdapter[]) {
  const { request, noReview } = input;
  let revision: string | undefined, paths: string[] | undefined;
  const { decision, files, criteria: criteriaPath, suggestions } = suggest(input, () => {
    revision ??= cleanHead(repo);
    return paths ??= git(repo, "ls-tree", "-r", "-z", "--name-only", revision).split("\0").filter(Boolean);
  });
  if (decision.workflow === "clarify") throw new Error(decision.grounds);
  const action: Action = decision.workflow === "orchestrate" ? "draft" : decision.workflow === "direct"
    ? decision.readOnly ? "answer" : "propose" : decision.workflow;
  const checking = action === "edit-verify" || action === "verify";
  const editing = action === "edit-verify" || action === "propose";
  if (action !== "verify" && (input.author !== undefined || input.base !== undefined || noReview)) {
    throw new Error("--base, --author and --no-review are only for committed work. New work uses its real author and HEAD.");
  }
  const missing = [action === "verify" && !input.base?.trim() && "--base <ref>",
    action === "verify" && !input.author?.trim() && "--author <adapter:model|human>",
    (editing || checking) && !files.length && "--files <path>", checking && !criteriaPath && "--criteria <file>"].filter(Boolean);
  if (missing.length) {
    const guidance = checking && !criteriaPath ? " Which behavior should pass? Supply trusted command: or test: lines, or a judge: criterion for independent assessment." : "";
    throw new Error(`${action}: provide ${missing.join(" ")}.${guidance} See tkr do --help.`);
  }
  if (action === "verify" && input.author !== "human" && !/^[^:\s]+:\S+$/.test(input.author!)) throw new Error("Supply --author adapter:model, or human for a human commit.");
  if (!checking && input.criteria !== undefined) throw new Error("This workflow does not run --criteria. Use tkr verify for committed changes.");
  checkPaths(files);
  const head = revision ?? cleanHead(repo);
  const base = input.base ? git(repo, "rev-parse", "--verify", "--end-of-options", `${input.base}^{commit}`) : head;
  const mergeBase = action === "verify" ? committedRange(repo, base, head, files, input.author!) : head;
  if (editing) for (const file of files) {
    if (/(^|\/)(?:package(?:-lock)?\.json|[^/]*\.lock|[^/]*\.config\.[^/]+|[Mm]akefile)$/i.test(file)) throw new Error("Changes to project execution settings need a reviewed spec.");
    source(repo, head, file);
  }
  const path = criteriaPath && resolve(repo, criteriaPath);
  let criteria: string | undefined;
  if (path) {
    const s = lstatSync(path);
    if (!s.isFile() || s.size > 64 * 1024 || (editing && files.some(f => resolve(repo, f) === realpathSync(path)))) throw new Error("Use a separate regular criteria file up to 64 KiB.");
    criteria = input.criteria === undefined ? source(repo, head, criteriaPath!)
      : new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    if (criteria.includes("\0")) throw new Error("Expected text criteria.");
  }
  const items = parseCriteria(criteria ?? "");
  if (checking && !items.length) throw new Error("No acceptance checks found in --criteria.");
  const judge = items.some(i => typeof i === "string" || i.oracle === "judge");
  if (noReview && (judge || input.author !== "human")) throw new Error("--no-review is only for human commits with command/test criteria; agent changes require review.");
  const resolved = loadConfigWithMode(repo), { cfg } = resolved;
  if (checking) for (const gate of ["acceptance", "review"] as const) {
    if (gate === "review" && noReview) continue;
    if (!enabledByShape(cfg, "implement", gate)) {
      throw new Error(`This action requires ${gate}, disabled by gates.byShape.implement. Review project policy before proceeding.`);
    }
  }
  const test = checking ? resolveTestIntent(repo, cfg) : undefined;
  if (test && !test.intent) throw new Error(TEST_INTENT_REMEDY);
  const waiting = test?.commands.test === undefined ? undefined : watches(test.commands.test, repo);
  if (waiting) throw new Error(neverEnds(waiting));
  const config = hash(cfg);
  let selection: string | undefined, worker: Assignment | undefined, checks: Checks | undefined;
  const snapshot = noReview ? undefined : previewSnapshot(repo, resolved, adapters, false);
  if (!noReview && !snapshot) {
    const local = input.author === "human" && !judge ? " For genuinely human commits with local criteria only, --no-review skips review and gives no review credit." : "";
    throw new Error(`No readable doctor cache. ${recovery}${local}`);
  }
  if (action !== "verify" && snapshot) {
    // A high-impact change needs a planner now, not a provisional implementer.
    const task = decision.workflow === "orchestrate" ? { ...decision, workflow: "direct" as const, shape: "spec" as const, readOnly: true } : decision;
    const advice = advise(task, request, files, repo, adapters, false, { snapshot, restrict: restrictedTeam, needsJudge: judge });
    if (!advice.worker) throw new Error(`${advice.blocker ?? "No eligible worker."} ${advice.next}`);
    selection = advice.reason;
    worker = advice.worker;
    if (editing && checking && !advice.checks) throw new Error("No eligible checks.");
    checks = advice.checks;
  }
  const author = editing && worker ? channelKey(worker) : input.author;
  const grants: string[] = [];
  if (snapshot) {
    const { fresh, revision: policy, fleet: model, health } = snapshot;
    if (policy) grants.push(hash(policy));
    const team = policy?.policy ? intersect(fresh, policy.policy.roster) : fresh;
    if (action === "verify") {
      const writer = author === "human" ? HUMAN_CHANNEL : authorIdentity(author!, cfg, adapters, health, model.authorChannels);
      const seats = checkers({ ...restrictedTeam(team), authorChannels: [writer, ...team.authorChannels] }, writer, { shape: "implement" });
      if (!seats.reviewer || (judge && (!seats.judge || !seats.independent))) throw new Error("No independent verification team for the actual author. Inspect tkr fleet policy.");
      checks = { reviewer: seats.reviewer, ...(judge ? { judge: seats.judge! } : {}) };
      grants.push(hash(writer));
    }
    function bind(key: string, role: "worker" | "judge" | "review") {
      // Worker succession was resolved by advise(); new qualified successors
      // need not be in the original roster. Checker grants never expand.
      const seat = (role === "worker" ? fresh : team).pools[role].find(c => channelKey(c) === key);
      if (!seat || seat.channel !== "sub") throw new Error(`No current subscription evidence for ${key}. Check tkr fleet sync.`);
      const adapter = getAdapter(splitKey(key)[0], adapters);
      readProfile(adapter, role === "worker" ? "consult" : role);
      grants.push(grant(fresh, seat).stamp);
    }
    if (worker) bind(channelKey(worker), "worker");
    if (checks?.judge) bind(checks.judge, "judge");
    if (checks) bind(checks.reviewer, "review");
  }
  const plan = { action, workflow: decision.workflow, grounds: decision.grounds, effect: effects[action], request, files, head, base, mergeBase,
    worker, selection, author, checks, usesModelQuota: !!(worker || checks), commands: test?.commands, testIntent: test?.intent, criteria: criteriaPath, acceptance: checking ? items : undefined, suggestions, reviewOmitted: !!noReview,
    oracles: checking ? items.flatMap(i => typeof i === "string" || i.oracle === "judge" ? []
      : [i.oracle === "command" ? `command: ${i.command}` : `test: ${i.test}`]) : undefined };

  const key = hash(["do-v1", repo, plan, input, criteria, config, grants]);
  return { plan, key, criteria, config };
}

export type Plan = ReturnType<typeof prepare>["plan"];
