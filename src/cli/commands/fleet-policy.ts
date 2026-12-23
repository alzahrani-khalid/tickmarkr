import { existsSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { readDoctor } from "../../adapters/registry.js";
import type { WorkerAdapter } from "../../adapters/types.js";
import type { TeamRequest } from "../../fleet/action-view.js";
import { clean } from "../../fleet/draw.js";
import { inspectFleet } from "../../fleet/inventory.js";
import { buildFleetModel, ROLES } from "../../fleet/model.js";
import { outcomeRanker } from "../../fleet/outcomes.js";
import { freshFleet, propose, resolveTeam } from "../../fleet/policy.js";
import { commitPolicy, type FleetPolicy, hash, revisions, type Revisions, updates } from "../../fleet/policy-store.js";
import { qualifiedKeys } from "../../fleet/qualification.js";
import { PREFERENCES, type Preference } from "../../fleet/recommend.js";
import { graphPath, loadGraph } from "../../graph/graph.js";
import { resolveRunMode } from "../../run/daemon.js";

const usage = `tkr fleet policy [quality|balanced|economy|throughput] [--updates manual|assisted|automatic] [--latest adapter:model ...] [--allow-paid]
tkr fleet policy history | rollback [revision] | disable
Preview first. Repeat the same arguments with --confirm TOKEN to save. --json prints the same review.`;
const describe = (p?: FleetPolicy | null) => !p ? "off (standard routing)" : [p.preference, p.paid ? "paid paths allowed" : "subscriptions only", p.updates,
  ...p.follow.map(f => `latest qualified from ${f.anchor.key}`)].join(" · ");

export function fleetPolicy(argv: string[], repo: string, adapters: WorkerAdapter[], now = Date.now()) {
  const error = (out: string) => ({ out, code: 1 });
  if (argv.length === 1 && argv[0] === "--help") return usage;
  const { values, positionals, tokens } = parseArgs({ args: argv, tokens: true, allowPositionals: true, options: {
    "allow-paid": { type: "boolean" }, updates: { type: "string" }, latest: { type: "string", multiple: true },
    confirm: { type: "string" }, json: { type: "boolean" },
  } });
  const flags = tokens.filter(t => t.kind === "option" && t.name !== "latest").map(t => t.rawName);
  const [action, revision] = positionals;
  const setting = action !== undefined && PREFERENCES.includes(action as Preference);
  if (new Set(flags).size !== flags.length || positionals.length > (action === "rollback" ? 2 : 1)
    || (!setting && (values.latest || values.updates !== undefined || values["allow-paid"] || (action !== undefined && !["rollback", "history", "disable"].includes(action))))
    || (values.confirm !== undefined && (!action || action === "history")) || !updates.safeParse(values.updates ?? "assisted").success) return error(usage);
  const past = revisions(repo), last = past.at(-1), current = last?.policy ?? null;
  if (action === "history") {
    const history = [...past].reverse().map(r => ({ revision: r.id.slice(0, 16), at: r.at, action: r.action, policy: describe(r.policy) }));
    return values.json ? JSON.stringify(history, null, 2) : history.map(r => `${r.revision} ${r.at} ${r.action}: ${r.policy}`).join("\n") || "No approved policies in this checkout.";
  }
  if (!action && !current) return values.json ? '{"active":false}' : `Adaptive fleet is off. Preview with tkr fleet policy balanced.\n${usage}`;
  let policy = current;
  let kind: Revisions[number]["action"] = "approve";
  if (action === "rollback") {
    const entry = revision ? past.find(r => r.id.slice(0, 16) === revision) : past.at(-2);
    if (revision && (!entry || entry === last) || !last) return error("Choose an earlier revision from tkr fleet policy history.");
    policy = entry?.policy ?? null;
    kind = "rollback";
  } else if (action === "disable") {
    policy = null;
    kind = "disable";
  }
  const { result, token, confirm } = reviewPolicy(repo, adapters, now, past, { policy, kind, action: !!action,
    setting: setting ? { preference: action as Preference, paid: !!values["allow-paid"], updates: updates.parse(values.updates ?? "assisted"), latest: values.latest ?? [] } : undefined });
  const { issues, changes, suggested, scope } = result;
  const saved = values.confirm !== undefined;
  if (saved && !confirm(values.confirm!)) return error("Fleet review is stale, invalid or blocked. Preview again. Nothing changed.");
  const out = values.json ? JSON.stringify({ ...result, token, saved, active: saved ? !!setting || !!policy : !!current }, null, 2) : [
    `Adaptive fleet · ${scope}`, `${action ? `${result.previous} → ` : ""}${result.policy}`, ...changes,
    ...result.families.map(f => `${f.anchor}: primary ${f.primary}${f.standby ? ` · standby ${f.standby}` : ""}`),
    ...result.lines.map(l => `${l.id}: ${l.order.join(" → ") || "gap"} · judge ${l.judge ?? "gap"} · review ${l.reviewer ?? "gap"}`),
    ...result.transitions.filter(t => !t.includes(": family primary")), ...suggested, ...issues.map(s => `Blocked: ${s}`),
    ...(saved ? ["Saved for new runs only. See tkr fleet policy history."] : token ? [`Preview only. Repeat with --confirm ${token} to save.`] : []),
  ].map(clean).join("\n");
  return issues.length ? error(out) : out;
}

// Both interfaces use the very same plan, approval fingerprint, blocker check and private writer.
// Rebuild it on confirmation; a preview object is never retained by the terminal.
export function teamDecision(repo: string, adapters: WorkerAdapter[], now: number, quick: TeamRequest) {
  const past = revisions(repo);
  return reviewPolicy(repo, adapters, now, past, { action: true, policy: past.at(-1)?.policy ?? null, kind: "approve", quick });
}

function reviewPolicy(repo: string, adapters: WorkerAdapter[], now: number, past: Revisions, spec: {
  action: boolean; policy: FleetPolicy | null; kind: Revisions[number]["action"]; quick?: TeamRequest;
  setting?: Pick<FleetPolicy, "preference" | "paid" | "updates"> & { latest: string[] };
}) {
  const last = past.at(-1), current = last?.policy ?? null;
  let policy = spec.policy;
  const { kind, setting } = spec;
  let view: ReturnType<typeof resolveTeam> | undefined;
  let scope = "standard routing", suggested: string[] = [];
  if (spec.quick || setting || policy) {
    const graph = existsSync(graphPath(repo)) ? loadGraph(repo) : undefined;
    scope = graph ? "compiled tasks" : "sample by shape";
    const resolved = resolveRunMode(repo, { spec: graph?.mode });
    const { health, inventory } = inspectFleet(repo, resolved.cfg, adapters, readDoctor(repo), now);
    const fleet = buildFleetModel({ adapters, health, now, userText: "", repoText: "" }, resolved);
    const paid = spec.quick ? false : setting ? setting.paid : policy!.paid;
    const eligible = freshFleet(fleet, inventory, paid);
    const qualified = qualifiedKeys(repo, fleet, inventory, now);
    if (setting) {
      const { latest, ...choices } = setting;
      policy = propose(eligible, choices, latest, qualified, current ?? undefined);
    }
    if (spec.quick) {
      const q = spec.quick;
      if (current?.paid) throw new Error("Paid paths enabled. Use tkr fleet policy to review this policy explicitly.");
      const options = { paid: false, updates: current?.updates ?? "assisted", preference: current?.preference ?? "balanced" } as const;
      if (q.kind === "setup") {
        // Reordering an existing team must not grant a new role or promote another family.
        policy = current ? { ...current, preference: q.preference }
          : propose(eligible, { ...options, preference: q.preference }, [], qualified);
      } else {
        if (options.updates === "automatic") throw new Error("Automatic policy active. Inspect tkr fleet policy before changing succession.");
        const family = current?.follow.find(f => f.anchor.key === q.from || f.primary.key === q.from);
        const from = family?.anchor.key ?? q.from;
        const prior = current?.roster.worker.find(s => s.key === q.from);
        const initial = propose(eligible, options, [from], qualified, current ?? undefined);
        const pair = initial.follow[0];
        if (pair.primary.key !== q.to || pair.primary.key === pair.anchor.key) {
          throw new Error("Not the latest eligible qualified worker. Check level, fresh sign-in, exclusions, billing and worker challenge.");
        }
        if (!current) {
          // First policy: review the full subscription roster, but do not add the
          // successor to other roles as a side effect of a worker approval.
          policy = initial;
          for (const role of ["judge", "review", "consult"] as const) policy.roster[role] = policy.roster[role].filter(s => s.key !== q.to);
        } else {
          const source = initial.roster.worker.find(s => s.key === q.from);
          if (!prior || source?.stamp !== prior.stamp || (family && family.anchor.stamp !== pair.anchor.stamp))
            throw new Error("Incumbent is not an approved current worker. Refresh evidence and review tkr fleet policy.");
          if (family?.primary.stamp === pair.primary.stamp) throw new Error("This successor is already approved.");
          policy = { ...current, follow: [...current.follow.filter(f => f !== family), pair], roster: { ...current.roster,
            worker: [...current.roster.worker.filter(s => s.key !== q.to), pair.primary] } };
          // A different spelling of the incumbent must not register a family twice.
          propose(eligible, options, policy.follow.map(f => f.anchor.key), qualified, current);
        }
      }
    }
    if (!policy) throw new Error("No policy to preview.");
    view = resolveTeam(eligible, inventory, policy, qualified, graph?.tasks, outcomeRanker(repo, now));
    if (!spec.action && policy.updates === "assisted") {
      const approved = policy.follow;
      const next = propose(eligible, policy, approved.map(f => f.anchor.key), qualified, policy);
      suggested = next.follow.flatMap(({ primary }, i) => primary.key !== next.follow[i].anchor.key && primary.key !== approved[i].primary.key
        ? [`${next.follow[i].anchor.key} → ${primary.key}: preview tkr fleet policy ${next.preference} --updates assisted${paid ? " --allow-paid" : ""}${next.follow.map(f => ` --latest ${f.anchor.key}`).join("")}`] : []);
    }
  }
  const changes = ROLES.flatMap(role => {
    const before = current?.roster[role] ?? [], after = policy?.roster[role] ?? [];
    return [...before.filter(s => !after.some(c => c.stamp === s.stamp)).map(s => `- ${role} ${s.key} (${s.billing})`),
      ...after.filter(s => !before.some(c => c.stamp === s.stamp)).map(s => `+ ${role} ${s.key} (${s.billing})`)];
  });
  const issues = view?.issues ?? [];
  const result = { previous: describe(current), policy: describe(policy), scope, active: !!current, changes, issues, suggested, transitions: view?.transitions ?? [],
    lines: view?.lines ?? [], families: view?.promotions.map(({ anchor, primary, standby }) => ({ anchor, primary, standby })) ?? [] };
  const id = hash([realpathSync(repo), last?.id, kind, policy, result, view?.roster]);
  const unchanged = spec.quick?.kind === "setup" && current?.preference === spec.quick.preference;
  const token = spec.action && !unchanged && !issues.length ? id.slice(0, 16) : undefined;
  return { result, token, confirm(value: string) {
    if (!token || token !== value) return false;
    commitPolicy(repo, last?.id, { id, at: new Date(now).toISOString(), action: kind, policy });
    return true;
  } };
}
