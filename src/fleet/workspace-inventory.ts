// Read-only rows for the Models and Updates tabs. Use the same inventory projection as
// `fleet scan --json`, not the smaller set of models eligible for an editor or a run.
import type { Style } from "./draw.js";
import type { FleetModel } from "./model.js";
import type { inventoryView } from "./succession.js";

export type Snapshot = ReturnType<typeof inventoryView>;
type Adapter = Snapshot["adapters"][number];
type Model = Adapter["models"][number];
type Upgrade = Snapshot["succession"][number];
export type Fields = [label: string, text: string][];
export interface Entry {
  label: string; name: string; status: string; tone?: Style;
  // Preview controls are not grants. The command rechecks the exact target and context.
  edit?: string; modelKey?: string; from?: string; listed?: boolean; access?: boolean; challenge?: boolean; detail?: () => Fields;
}

const signal = (m: Model): string => m.retirement === "provider-retired" ? "Provider retired"
  : m.picker?.disabled ? "Disabled by Claude" : m.aliasMoved ? "Alias moved"
  : m.auth === "context-changed" ? "Context changed"
  : m.available === "conflicting" ? "Conflicting evidence"
  : m.available === "hidden" ? "Hidden"
  : m.available === "missing" ? "Missing from list"
  : m.blocked ? "Blocked" : m.drift ? "Identity changed"
  : m.retirement === "scheduled" ? "Retiring" : m.newlyListed ? "New listing" : "";

function check(m: Model): string {
  if (m.auth === "unprobed") return "Not checked";
  if (m.auth === "context-changed") return "Context changed";
  const age = m.probeAge === "fresh" ? "" : m.probeAge === "stale" ? "Stale · " : "No date · ";
  return age + (m.auth === "passed" ? "Passed" : m.auth === "failed" ? "Failed" : "Inconclusive");
}

function modelStatus(a: Adapter, m: Model, fleet: FleetModel): [string, Style] {
  const issue = signal(m);
  if (issue && issue !== "New listing") return [issue, "warn"];
  if (m.picker?.restriction) return ["Restricted", "warn"];
  if (m.picker?.access === "passed" && !m.tier) return ["Access confirmed", "ok"];
  if (a.cli === "absent") return ["CLI not found", "dim"];
  if (!m.tier) return [m.available === "unknown" && m.hints.length && !m.lastListed ? "Hint only" : "Unclassified", "dim"];
  if (fleet.seat(`${a.adapter}:${m.model}`)?.status === "denied") return ["Excluded", "warn"];
  if (m.auth === "unprobed") return [check(m), "dim"];
  if (m.auth !== "passed" || m.probeAge !== "fresh") return [check(m), "warn"];
  return m.routableFor.length ? ["Check passed", "ok"] : ["No role", "warn"];
}

function evidence(a: Adapter, m: Model, fleet: FleetModel, view: Snapshot): Fields {
  const key = `${a.adapter}:${m.model}`, seat = fleet.seat(key);
  const rows: Fields = [
    ["Model", key], ["CLI", `${a.cli ?? "unchecked"} · supports ${a.roles.join(", ") || "no roles"}`],
    ["Listing", [m.available, a.source, a.at && `${a.age} (${a.at})`].filter(Boolean).join(" · ")],
    ["Last check", [check(m), m.probedAt].filter(Boolean).join(" · ")],
    ["Level", m.tier ?? "Unclassified"],
    ["Qualification", m.qualification === "worker-passed" ? "Worker challenge passed; not approval" : "No current worker challenge pass"],
    ["Cached pools", m.routableFor.join(", ") || "None"],
  ];
  if (m.advertised) rows.push(["Catalog alias", `${m.model} → ${m.advertised} (${a.picker?.provider}; not an access check)`]);
  if (m.picker) {
    rows.push(["Claude picker", `${m.picker.section}${m.picker.disabled ? " · disabled" : ""}`]);
    if (m.picker.access) rows.push(["Access only", `${m.picker.access} · ${m.picker.checkedAt}`]);
    if (m.picker.effort) rows.push(["Effort", `Default ${m.picker.effort}. Recheck when upgrading. ${m.picker.levels?.join(", ") ?? ""}`]);
    if (m.picker.maxInput) rows.push(["Input limit", `${m.picker.maxInput} tokens`]);
    if (m.picker.minVersion) rows.push(["Minimum CLI", m.picker.minVersion]);
  }
  if (m.identity && m.identity !== m.model) rows.push(["Identity", m.identity]);
  if (m.hints.length) rows.push(["Hints only", m.hints.join(", ")]);
  if (m.drift) rows.push(["Identity change", `${m.drift.from} → ${m.drift.to}`]);
  if (m.blocked) rows.push(["Inventory", "Blocked by availability or context evidence"]);
  if (m.retiresAt) rows.push(["Retirement", `${m.retirement} · ${m.retiresAt}`]);
  if (m.score !== null) rows.push(["Benchmark", String(m.score)]);
  if (seat) for (const role of a.roles) {
    const rule = seat.denied[role];
    if (rule) rows.push([`${role} rule`, rule.by === "deny" ? `Excluded by ${rule.entry}` : `Outside allow list: ${rule.entry}`]);
  }
  const next = view.succession.find(s => s.from === key);
  if (next) rows.push(["Successor", `${next.to} · ${next.available} (see Updates)`]);
  const action = m.picker?.restriction ?? (canCheck(m) ? "Press c to preview an access check for this model alone." : m.retirement === "provider-retired" ? "Choose another model in Team. Check Updates for a successor."
    : m.auth === "context-changed" ? "Check the active account and endpoint; the old check does not apply."
    : m.available === "conflicting" && view.listingRefresh ? view.listingRefresh
    : m.available === "missing" || m.available === "hidden" || m.blocked ? "Check the provider listing and run tkr fleet scan. Absence alone is not retirement."
    : a.cli === "absent" ? `Install ${a.adapter} or check PATH before running live checks.`
    : m.recovery?.action ?? a.recovery ?? (seat?.status === "denied" ? "Check exclusions in Settings and any allow lists in your configuration."
      : !m.tier && (a.adapter === "codex" || a.adapter === "claude-code") && m.available === "listed" && m.qualification !== "worker-passed"
        ? "Press v to preview a worker challenge before choosing a level."
      : !m.tier ? "Choose a level only with independent evidence. Use l here if available or Settings → e for advanced edits."
      : m.auth !== "passed" || m.probeAge !== "fresh" ? "Check sign-in and preview the scope with r before spending quota."
      : "Inspect assignments in Team. Role rules, task requirements and policy still apply."));
  rows.push(["Next", action]);
  return rows;
}

const canCheck = (m: Model) => !!m.picker && !m.picker.disabled && !m.picker.restriction && !m.blocked && m.available === "listed"
  && m.picker.access !== "passed" && !(m.auth === "passed" && m.probeAge === "fresh") && /^claude-(opus|haiku|sonnet|fable|mythos)-\d+-\d+$/.test(m.model);

function change(s: Upgrade, target: Model | undefined, saved: boolean): Fields {
  const challenge = s.available === "listed" && target?.qualification !== "worker-passed" && /^(codex|claude-code):/.test(s.to);
  const next: Fields = target?.picker?.restriction ? [["Restriction", target.picker.restriction]]
    : target && canCheck(target) ? [["Preview only", "c to check access to this model alone"]] : challenge ? [["Preview only", "v for this worker · tkr fleet qualify --auto --preview for all candidates"]] : [];
  return [[saved ? "Family base" : "Current", s.from], [saved ? "Saved worker" : "Candidate", s.to], ["Evidence", `${s.basis} · ${s.available}`],
    ["Last check", target ? check(target) : "Unknown"], ["Level", target?.tier ?? "Unclassified"],
    ["Qualification", target?.qualification === "worker-passed" ? "Worker challenge passed; not approval" : "No current worker challenge pass"],
    ["Affected", s.affected.join(", ") || "None recorded"], ["Protected pins", s.protectedPins.join(", ") || "None recorded"],
    ["First in config", s.preferred.join(", ") || "None recorded"], ["Worker usage", s.usage],
    ...next, ["Check policy", "tkr fleet policy"], ["Next", saved
      ? "Already saved. Current evidence, pins and availability still decide which worker runs."
      : s.action]];
}

// The index is tied to a saved fleet, not to a query, cursor, or hypothetical staged team.
// Retain ids and facts; format long explanations only when the operator opens a row.
export function indexInventory(fleet: FleetModel, view: Snapshot, savedWorkers?: ReadonlyMap<string, string>) {
  const models: Entry[] = [], updates: { rank: number; entry: Entry }[] = [];
  const byKey = new Map<string, Model>();
  const canChallenge = (key: string) => /^(codex|claude-code):[a-z0-9][a-z0-9.-]{0,119}$/.test(key);
  const groups = new Map(view.adapters.map(a => [a, a.models.filter(m => m.auth === "context-changed")]));
  for (const a of view.adapters) for (const m of a.models) {
    const key = `${a.adapter}:${m.model}`;
    byKey.set(key, m);
    const [status, tone] = modelStatus(a, m, fleet);
    const safe = !m.picker?.restriction && !m.blocked && !m.drift && m.retirement !== "provider-retired";
    const listed = safe && m.available === "listed";
    // Some CLIs have no listing API. A current direct check can still justify
    // a challenge preview, but not a new listing, classification or upgrade.
    const checked = safe && m.available === "unknown" && !!m.tier && m.auth === "passed" && m.probeAge === "fresh";
    const challenge = (listed || checked) && a.roles.includes("worker") && canChallenge(key);
    const row: Entry = { label: a.adapter, name: m.model, modelKey: key, listed, access: canCheck(m), challenge: challenge && !canCheck(m), status, tone, detail: () => evidence(a, m, fleet, view) };
    models.push(row);
    const notice = signal(m);
    if (notice === "Context changed" && groups.get(a)!.length > 1) continue;
    if (notice) updates.push({ rank: m.tier ? 1 : notice === "New listing" ? 2 : 4, entry: { ...row, status: notice, tone: "warn" } });
  }
  for (const [a, changed] of groups) {
    if (changed.length < 2) continue;
    updates.push({ rank: 1, entry: { label: a.adapter, name: `${changed.length} checks need refreshing`, status: "Context changed", tone: "warn",
      detail: () => [["What changed", "The CLI, account or settings changed. Saved choices remain; previous access checks no longer apply."],
        ["Models", changed.map(m => m.model).join(", ")], ["Next", "Check model access on the home screen to preview suggested calls."]] } });
  }
  for (const s of view.succession) {
    const [adapter, ...parts] = s.from.split(":");
    const relevant = s.affected.length || s.protectedPins.length;
    const target = byKey.get(s.to);
    const saved = savedWorkers?.get(s.from) === s.to;
    const listed = s.available === "listed" && !!target && !target.picker?.restriction && !target.blocked && !target.drift;
    updates.push({ rank: relevant ? 0 : byKey.get(s.from)?.tier ? 1 : 3, entry: {
      label: adapter, modelKey: s.to, from: saved ? undefined : s.from, listed, access: target && canCheck(target), challenge: listed && !canCheck(target!) && canChallenge(s.to), name: `${parts.join(":")} → ${s.to.slice(adapter.length + 1)}`, status: saved && listed ? "Saved worker" : `Upgrade · ${s.available}`,
      tone: s.available === "listed" ? "accent" : "dim", detail: () => change(s, target, saved),
    } });
  }
  // Surface configured paths first, without re-ranking the router or hiding unconfigured ids.
  const rank = (e: Entry) => {
    const m = byKey.get(`${e.label}:${e.name}`)!;
    return m.routableFor.length ? 0 : m.tier ? 1 : m.newlyListed ? 2 : 3;
  };
  models.sort((a, b) => rank(a) - rank(b));
  return { Models: models, Updates: updates.sort((a, b) => a.rank - b.rank).map(u => u.entry) };
}
