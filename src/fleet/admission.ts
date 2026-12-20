import { z } from "zod";
import { readDoctor, rolePools } from "../adapters/registry.js";
import { type AuthHealth, type BillingChannel, channelKey, type WorkerAdapter } from "../adapters/types.js";
import type { ModeResolution, TickmarkrConfig } from "../config/config.js";
import type { Task } from "../graph/schema.js";
import { bindTeam } from "../route/fleet-order.js";
import type { JournalEvent } from "../run/journal.js";
import { inspectFleet, type Inventory } from "./inventory.js";
import { buildFleetModel, checkers, type FleetModel } from "./model.js";
import { outcomeRanker } from "./outcomes.js";
import { freshFleet, grant, intersect, resolveTeam } from "./policy.js";
import { type FleetPolicy, hash, revisions, rosterSchema } from "./policy-store.js";
import { qualifiedKeys } from "./qualification.js";
import { PREFERENCES, subscriptionFilter } from "./recommend.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const body = z.strictObject({ version: z.literal(1), revision: digest, preference: z.enum(PREFERENCES), paid: z.boolean(),
  judge: z.string(), consult: z.string(), roster: rosterSchema, qualified: z.array(z.string()),
  lines: z.array(z.strictObject({ id: z.string(), order: z.array(z.string()).min(1) })).min(1) });
const snapshot = z.strictObject({ team: body, checksum: digest });
type Snapshot = z.infer<typeof snapshot>;
interface Admission {
  pools: FleetModel["pools"];
  snapshot?: Snapshot;
  restrictReview?: (pool: BillingChannel[]) => void;
}
function restore(raw: unknown): Snapshot {
  const parsed = snapshot.safeParse(raw);
  if (!parsed.success || parsed.data.checksum !== hash(parsed.data.team)) throw new Error("fleet: cannot restore malformed run-start snapshot");
  return parsed.data;
}

function newTeam(repo: string, fresh: FleetModel, inventory: Inventory, policy: FleetPolicy, qualified: Set<string>,
  tasks: Task[], purpose: "team" | "direct") {
  const selected = resolveTeam(fresh, inventory, policy, qualified, tasks, outcomeRanker(repo, Date.parse(inventory.asOf)), purpose);
  if (selected.issues.length) throw new Error(`fleet: ${[...selected.issues, ...selected.transitions].join("; ")}. Check tkr fleet policy and doctor.`);
  return selected;
}

// A preview has no run or resume snapshot. Narrow the evidence *before*
// choosing a team: removing an API primary afterwards would lose its standby.
// Direct advice uses the same policy order but asks for a worker alone.
export function previewSnapshot(repo: string, resolved: { cfg: TickmarkrConfig; mode: ModeResolution }, adapters: WorkerAdapter[], allowPaid: boolean) {
  const raw = readDoctor(repo);
  if (!raw) return;
  const now = Date.now();
  const { health, inventory } = inspectFleet(repo, resolved.cfg, adapters, raw, now);
  const fleet = buildFleetModel({ userText: "", repoText: "", health, adapters, now }, resolved);
  const revision = revisions(repo).at(-1);
  const policy = revision?.policy;
  const paid = allowPaid && (policy?.paid ?? true);
  const fresh = freshFleet(fleet, inventory, paid);
  // An apparent subscription contradicted by billing evidence is not an
  // accurate handoff, even in a paid preview.
  if (paid) {
    const subscription = subscriptionFilter(fleet);
    for (const role of Object.keys(fresh.pools) as (keyof FleetModel["pools"])[]) {
      fresh.pools[role] = fresh.pools[role].filter(c => c.channel === "api" || subscription(c));
    }
  }
  return { health, inventory, fleet, fresh, paid, revision };
}

export type PreviewSnapshot = NonNullable<ReturnType<typeof previewSnapshot>>;

// One snapshot per decision, never cached across an approval or a recheck.
export function previewFleet(repo: string, snapshot: PreviewSnapshot, task: Task, direct: boolean) {
  const { fleet, fresh, paid, revision, inventory } = snapshot;
  const policy = revision?.policy;
  if (!policy) return { fleet: fresh, paid };
  const now = Date.parse(inventory.asOf);
  const selected = newTeam(repo, fresh, inventory, policy, qualifiedKeys(repo, fleet, inventory, now), [task], direct ? "direct" : "team");
  bindTeam(fleet.cfg, selected.lines);
  return { fleet: selected.team, paid, preference: policy.preference, transitions: selected.transitions };
}

// The only activation boundary. A fresh plan/daemon may resolve a new team;
// a resume uses its first admission, never the current policy file or scores.
// No policy means the ordinary production discovery path, including old runs.
export function admitFleet(repo: string, resolved: { cfg: TickmarkrConfig; mode: ModeResolution }, adapters: WorkerAdapter[],
  health: Record<string, AuthHealth>, inventory: Inventory, tasks: Task[], resume?: readonly JournalEvent[]): Admission {
  const { cfg } = resolved;
  const recorded = resume?.find(e => e.event === "run-start")?.data.adaptiveFleet;
  const frozen = recorded === undefined ? undefined : restore(recorded);
  if (resume?.some(e => e.event === "run-resume" && e.data.adaptiveFleet !== undefined
    && restore(e.data.adaptiveFleet).checksum !== frozen?.checksum)) throw new Error("fleet: inconsistent frozen team in run history");
  const latest = resume ? undefined : revisions(repo).at(-1);
  const policy = latest?.policy;
  if (!frozen && !policy) return { pools: rolePools(cfg, adapters, health) };
  const now = Date.parse(inventory.asOf);
  const fleet = buildFleetModel({ userText: "", repoText: "", adapters, health, now }, resolved);
  const eligible = freshFleet(fleet, inventory, frozen?.team.paid ?? policy!.paid);
  const qualified = qualifiedKeys(repo, fleet, inventory, now);
  let current: Snapshot, team: FleetModel;
  if (frozen) {
    current = frozen;
    team = intersect(eligible, frozen.team.roster);
    team.pools.worker = team.pools.worker.filter(c => !frozen.team.qualified.includes(channelKey(c)) || qualified.has(channelKey(c)));
    for (const role of ["judge", "consult"] as const) {
      const pin = frozen.team[role];
      if (pin !== channelKey(cfg[role]) || !team.pools[role].some(c => channelKey(c) === pin)) throw new Error(`fleet: frozen ${role} pin changed or unavailable`);
    }
  } else {
    const selected = newTeam(repo, eligible, inventory, policy!, qualified, tasks, "team");
    team = selected.team;
    const data = body.parse({ version: 1, revision: latest!.id, preference: policy!.preference, paid: policy!.paid,
      judge: channelKey(cfg.judge), consult: channelKey(cfg.consult), roster: selected.roster,
      qualified: selected.promotions.filter(p => p.primary !== p.anchor).map(p => p.primary),
      lines: selected.lines.map(({ id, order }) => ({ id, order })) });
    current = { team: data, checksum: hash(data) };
  }
  const approved = new Map(current.team.lines.map(l => [l.id, l.order]));
  const lines = tasks.map(task => {
    const allowed = approved.get(task.id);
    if (!allowed) throw new Error(`fleet: ${task.id} is not in the frozen task set`);
    const order = frozen ? allowed.filter(key => {
      const c = team.pools.worker.find(w => channelKey(w) === key);
      if (!c) return false;
      const { independent, reviewer, judge } = checkers(team, c, task);
      return independent && reviewer && team.pools.judge.some(j => channelKey(j) === judge);
    }) : allowed;
    return { id: task.id, order };
  });
  bindTeam(cfg, lines);
  const live = new Set(lines.flatMap(l => l.order));
  team.pools.worker = team.pools.worker.filter(c => live.has(channelKey(c)));
  // A scoped reviewer re-probe may refresh auth, never add an unapproved path.
  const reviewers = new Set(team.pools.review.map(c => grant(team, c).stamp));
  const restrictReview = (pool: BillingChannel[]) => {
    pool.splice(0, pool.length, ...pool.filter(c => reviewers.has(grant(team, c).stamp)));
  };
  return { pools: team.pools, snapshot: current, restrictReview };
}
