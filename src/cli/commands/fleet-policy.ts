import { existsSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { readDoctor } from "../../adapters/registry.js";
import type { WorkerAdapter } from "../../adapters/types.js";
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
  let view: ReturnType<typeof resolveTeam> | undefined;
  let scope = "standard routing", suggested: string[] = [];
  if (setting || policy) {
    const graph = existsSync(graphPath(repo)) ? loadGraph(repo) : undefined;
    scope = graph ? "compiled tasks" : "sample by shape";
    const resolved = resolveRunMode(repo, { spec: graph?.mode });
    const { health, inventory } = inspectFleet(repo, resolved.cfg, adapters, readDoctor(repo), now);
    const fleet = buildFleetModel({ adapters, health, now, userText: "", repoText: "" }, resolved);
    const paid = setting ? !!values["allow-paid"] : policy!.paid;
    const eligible = freshFleet(fleet, inventory, paid);
    const qualified = qualifiedKeys(repo, fleet, inventory, now);
    if (setting) policy = propose(eligible, { preference: action as Preference, paid, updates: updates.parse(values.updates ?? "assisted") }, values.latest ?? [], qualified, current ?? undefined);
    if (!policy) return error(usage);
    view = resolveTeam(eligible, inventory, policy, qualified, graph?.tasks, outcomeRanker(repo, now));
    if (!action && policy.updates === "assisted") {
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
  const token = action && !issues.length ? id.slice(0, 16) : undefined;
  const saved = values.confirm !== undefined;
  if (saved) {
    if (!token || token !== values.confirm) return error("Fleet review is stale, invalid or blocked. Preview again. Nothing changed.");
    commitPolicy(repo, last?.id, { id, at: new Date(now).toISOString(), action: kind, policy });
  }
  const out = values.json ? JSON.stringify({ ...result, token, saved, active: saved ? !!policy : !!current }, null, 2) : [
    `Adaptive fleet · ${scope}`, `${action ? `${result.previous} → ` : ""}${result.policy}`, ...changes,
    ...result.families.map(f => `${f.anchor}: primary ${f.primary}${f.standby ? ` · standby ${f.standby}` : ""}`),
    ...result.lines.map(l => `${l.id}: ${l.order.join(" → ") || "gap"} · judge ${l.judge ?? "gap"} · review ${l.reviewer ?? "gap"}`),
    ...result.transitions.filter(t => !t.includes(": family primary")), ...suggested, ...issues.map(s => `Blocked: ${s}`),
    ...(saved ? ["Saved for new runs only. See tkr fleet policy history."] : token ? [`Preview only. Repeat with --confirm ${token} to save.`] : []),
  ].map(clean).join("\n");
  return issues.length ? error(out) : out;
}
