// The terminal owns only a review and its fingerprint. Re-read the current
// checkout for every action, even if the previous frame was shown moments ago.
import { resolve } from "node:path";
import type { WorkerAdapter } from "../../adapters/types.js";
import { globalConfigDir } from "../../config/config.js";
import type { Approval, Request, Review } from "../../fleet/action-view.js";
import { jobs, modelName } from "../../fleet/simple.js";
import { clean } from "../../fleet/draw.js";
import { hash, revisions } from "../../fleet/policy-store.js";
import { qualificationCommand, reviewChallenge } from "../../fleet/qualification.js";
import type { ScreenSource } from "../../fleet/screen.js";
import { checkAccess, previewAccess } from "../../fleet/claude-access.js";
import { savedAssignments } from "../../fleet/defaults.js";
import { defaultsReview } from "./fleet-defaults.js";
import { teamDecision } from "./fleet-policy.js";

interface Context { guided?: boolean; repo: string; src: ScreenSource; adapters: WorkerAdapter[]; now?: number }
const stamp = (src: ScreenSource, request: Request, token: string) => hash([request, token, src.paths, src.inherited, src.inputs.userText, src.inputs.repoText]);
const stale = "Review expired or changed. Preview again. Nothing was approved.";
const checks = "Check sign-in and levels in Models. Press r on Overview to preview live checks.";
const blocked = (reason: string): Review => ({ title: "Action unavailable", blocked: true, body: [reason, "", checks] });

// Keep every task id and exact fallback order visible, without repeating the
// same team for each shape. Never group two different independent checks.
function assignmentLines(lines: ReturnType<typeof teamDecision>["result"]["lines"]) {
  const groups = new Map<string, { ids: string[]; line: typeof lines[number] }>();
  for (const line of lines) {
    const key = JSON.stringify([line.order, line.judge, line.reviewer]);
    const group = groups.get(key);
    if (group) group.ids.push(line.id);
    else groups.set(key, { ids: [line.id], line });
  }
  return [...groups.values()].flatMap(({ ids, line }) => [
    `${ids.join(", ")}: ${line.order.join(" → ") || "no eligible worker"}`,
    `Judge: ${line.judge ?? "gap"} · Review: ${line.reviewer ?? "gap"}`,
  ]);
}

// A guided review groups identical work, but never hides an affected task,
// backup, permission or exception. The signed decision is the same as Advanced.
function proposedTeam(result: ReturnType<typeof teamDecision>["result"], upgrade: boolean): string[] {
  const groups = new Map<string, string[]>();
  const add = (title: string, id: string) => groups.set(title, [...(groups.get(title) ?? []), id]);
  for (const line of result.lines) {
    const label = result.scope === "sample by shape" && Object.hasOwn(jobs, line.id) ? jobs[line.id as keyof typeof jobs] : line.id;
    add(line.order.join(" → ") || "No eligible worker", label);
    add(`Checks requirements: ${line.judge ?? "missing"}`, label);
    add(`Reviews code: ${line.reviewer ?? "missing"}`, label);
  }
  const permissions = new Map<string, string[]>();
  for (const entry of result.changes) {
    const parts = /^([+-]) (worker|review|judge|consult) (.+) \(sub\)$/.exec(entry);
    if (!parts) { permissions.set(entry, []); continue; }
    const what = parts[1] === "+" ? "Allow" : "Remove";
    const role = parts[2] === "judge" ? "checking requirements" : parts[2] === "review" ? "reviewing" : parts[2] === "consult" ? "second opinions" : "coding";
    const id = `${what} ${parts[3]}`;
    permissions.set(id, [...(permissions.get(id) ?? []), role]);
  }
  const ready = !result.issues.length;
  return [
    ...(ready ? [] : ["! This team cannot cover all the work. Nothing can be saved.", ...result.issues.map(issue => `! ${issue}`), "Check model access or review fixed choices in Advanced.", ""]),
    ...(upgrade ? result.families.map(f => `First choice: ${f.primary} · Backup: ${f.standby ?? "none"}`) : []),
    ...(result.previous === result.policy ? [`Rules stay the same: ${result.policy}`] : [`Before: ${result.previous}`, `After: ${result.policy}`]),
    `Only new work in this checkout. ${result.scope === "sample by shape" ? "Example jobs" : "Compiled tasks"}. Fixed choices stay in place.`,
    "", "Who does what (first choice → backups)",
    ...[...groups].map(([title, labels]) => labels.length === result.lines.length ? `All: ${title}` : `${labels.join(", ")}: ${title}`),
    ...(permissions.size ? ["", "Permission changes for these subscriptions", ...[...permissions].map(([id, roles]) => roles.length ? `${id}: ${roles.join(", ")}` : id)] : []),
    ...result.transitions.filter(t => !t.includes(": family primary")),
    "", "Undo later: tkr fleet policy rollback (preview first).",
  ];
}

export async function fleetAction(ctx: Context, request: Request, approval?: Approval): Promise<Review> {
  const { repo, src, adapters } = ctx, now = ctx.now ?? Date.now();
  if (resolve(src.paths.user) !== resolve(globalConfigDir(), "config.yaml")) return blocked("Use the default user config for policy and challenge actions. Custom --global-dir selections are not approval contexts.");
  if (approval && (now >= approval.expires || approval.expires - now > 300_000)) return blocked(stale);
  const review = (token: string): Approval => ({ request, stamp: stamp(src, request, token), expires: now + 300_000 });
  try {
    if (request.kind === "saved-assignments") return { title: "Saved job choices", body: savedAssignments(src) };
    if (request.kind === "defaults") return defaultsReview(repo, src, request, now, approval);
    if (request.kind === "access") {
      const { key } = request;
      const token = previewAccess(repo, adapters, key, now), expected = review(token);
      if (!approval) return { title: "Check access to this version?", guided: true, approval: expected, body: [modelName(key), key, "",
        "One Claude Code launch using your subscription. May use quota even if it fails. No retry or fallback.",
        "A short reply outside your project, no tools. Only a matching model ID counts.",
        "Records an access result, not a coding test or permission to use the model. Your team stays unchanged."] };
      if (approval.stamp !== expected.stamp) return blocked(stale);
      const ok = await checkAccess(repo, adapters, key, token, () => ctx.now ?? Date.now());
      return { title: ok ? "Access confirmed" : "Access not confirmed", blocked: !ok, guided: true, body: [key,
        ok ? "Claude Code reported the exact model. A coding test is a separate decision." : "No matching response or the check changed. Verify /model in Claude Code before retrying.",
        "No settings or job assignments changed."] };
    }
    if (request.kind === "challenge") {
      const { key } = request, target = reviewChallenge(repo, adapters, key, now);
      if (target.passed) return { title: "Worker challenge already passed", body: [key, "Current evidence reused. No launch or change to permissions."] };
      if (target.pending) return blocked("A challenge is already pending for this model. Check again later.");
      const policy = revisions(repo).at(-1);
      const expected = review(hash([target.stamp, target.prior, policy?.id]));
      if (!approval && ctx.guided) return { title: "Run a small coding test?", approval: expected, body: [
        modelName(key), key, "", "One test uses your subscription, even if it fails. No paid API calls.",
        `Time limit: ${target.timeoutMs / 1000} seconds. Effort: ${target.effort ?? "default"}.`,
        "It runs outside your project and records the result locally.",
        "It does not change permissions or assign the model to a job.",
        ...(policy?.policy?.updates === "automatic" ? ["! Your existing automatic updates may use this result on the next run."] : []),
      ] };
      if (!approval) return { title: "Review one worker challenge", approval: expected, body: [key, "",
        `Subscription · at most 1 launch · ${target.timeoutMs / 1000}s timeout · effort ${target.effort ?? "default"}`,
        "! Uses model quota. A failure or timeout consumes the attempt too.", "",
        "An isolated coding challenge records evidence in private local storage.",
        "It does not change levels, sign-in, permissions or policy.",
        ...(policy?.policy?.updates === "automatic" ? ["! A previous automatic policy may use this result on the next run."] : []),
      ] };
      if (approval.stamp !== expected.stamp) return blocked(stale);
      const result = await qualificationCommand(["--model", key, "--budget", "1"], repo, adapters, ctx.now, target.stamp);
      const ok = typeof result === "string";
      if (ctx.guided) return { title: ok ? "Coding test passed" : "Coding test did not pass", blocked: !ok, body: [key, "",
        ...(ok ? ["No settings were changed. This test alone does not approve the model.", "Continue to see what is still needed."] : [result.out, "Check sign-in and permissions in Advanced before trying again."]),
      ] };
      return { title: ok ? "Worker challenge passed" : "Worker challenge not passed", blocked: !ok,
        body: [...(ok ? result : result.out).split("\n"), "", ok ? "Check level and sign-in in Models. Approve any upgrade separately in Updates." : checks] };
    }
    const { result, token, confirm } = teamDecision(repo, adapters, now, request);
    if (approval) {
      if (!token || approval.stamp !== review(token).stamp || !confirm(token)) return blocked(stale);
      if (ctx.guided) return { title: "Team saved", body: [result.policy, "Only new work here will use this choice.",
        ...result.families.map(f => `${f.primary} first · ${f.standby ?? "no"} backup`), "", "To undo, preview tkr fleet policy rollback."] };
      return { title: "Team policy saved", body: [result.policy, "New decisions only. Running assignments were not changed.",
        ...result.families.map(f => `${f.primary} · standby ${f.standby ?? "none"}`), "Inspect: tkr fleet policy history", "Undo: tkr fleet policy rollback (preview before confirming)"] };
    }
    const unchanged = !token && !result.issues.length;
    if (ctx.guided) return { title: unchanged ? "This team is already saved" : request.kind === "upgrade" ? "Use the newer model?" : "Your suggested team",
      body: [...(unchanged ? ["No changes needed."] : request.kind === "upgrade" ? [`${modelName(request.from)} → ${modelName(request.to)}`] : []), ...proposedTeam(result, request.kind === "upgrade")],
      blocked: !!result.issues.length, ...(token ? { approval: review(token) } : {}) };
    const body = [
      ...(unchanged ? ["This preference is already saved. No change needed."] : []),
      ...(request.kind === "upgrade" ? [`Worker: ${request.from} → ${request.to}`] : []),
      ...(unchanged ? [`Current: ${result.policy}`] : [`Before: ${result.previous}`, `After: ${result.policy}`]),
      `Scope: ${result.scope} · this checkout · new runs only`,
      ...result.families.map(f => `Primary ${f.primary} · standby ${f.standby ?? "none"}`),
      ...(result.issues.length ? ["", "! Not ready. No policy can be saved.",
        ...(result.issues.some(s => s.includes("protected pin")) ? ["Review protected choices in Team → e. A policy will not replace pins."] : []),
        checks, ...result.issues.map(s => `! ${s}`)] : []),
      "", "Assignments in order · explicit pins stay in place",
      ...assignmentLines(result.lines),
      "", `Role permission changes (${result.changes.length})`, ...result.changes,
      ...result.transitions.filter(s => !s.includes(": family primary")),
      ...(token ? ["", "Subscription paths only. Approval changes future routing. No model calls.", "You can preview a rollback with tkr fleet policy rollback."] : []),
    ];
    return { title: unchanged ? "Saved team" : request.kind === "upgrade" ? "Review worker upgrade" : "Review recommended team", body, blocked: result.issues.length > 0,
      ...(token ? { approval: review(token) } : {}) };
  } catch (e) {
    const reason = clean(e instanceof Error ? e.message : "Unable to review current evidence.");
    return request.kind === "defaults" ? { title: "Team settings not saved", blocked: true, body: [reason] } : blocked(reason);
  }
}
