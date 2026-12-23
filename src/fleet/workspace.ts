// Interactive sections. Only Team and Settings return editor ids; neither writes anything.
// Drill-down, search and paging never turn a displayed channel into an authorized one.
import { graphemeClusters } from "../tui/cockpit/width.js";
import { ROLE_DENY_ROLES } from "../config/config.js";
import { SHAPES, type Shape } from "../graph/schema.js";
import { caption, clean, clip, divider, fit, type Line, S, shortcuts, type Style, width, windowFrom, wrap } from "./draw.js";
import { keptOut } from "./kept.js";
import { type FleetModel, STALE_DAYS } from "./model.js";
import { flow, judgesOf } from "./one-screen.js";
import type { FleetPolicy } from "./policy-store.js";
import type { PreferenceRole } from "../route/preference.js";
import type { ScreenSource } from "./screen.js";
import { indexInventory, type Fields, type Entry, type Snapshot } from "./workspace-inventory.js";

export interface WorkspaceData {
  inventory?: Snapshot;
  sample?: Pick<ReturnType<typeof import("./policy.js").resolveTeam>, "lines" | "issues">;
  quick?: Record<PreferenceRole, string[]>;
  savedWorkers?: ReadonlyMap<string, string>;
  testable?: ReadonlySet<string>;
  policy: Pick<FleetPolicy, "paid" | "updates" | "preference"> | "unreadable" | null;
}
const tabs = ["Overview", "Models", "Team", "Updates", "Settings"] as const;
type Section = typeof tabs[number];
export interface Panel {
  tab: Exclude<Section, "Overview">; at: number; query: string; typing?: boolean; detail?: number;
}
export function tabBar(active: Section, cols: number): Line {
  const gap = cols < 94 ? " " : "   ";
  const bar = tabs.flatMap((tab, i) => [S(tab === active ? `[${i + 1} ${tab}]` : ` ${i + 1} ${tab} `, tab === active ? "key" : "dim"), S(gap)]);
  const label = cols >= 94 ? "Tab next  ·  ← →" : "Tab →";
  const rest = cols - 4 - bar.reduce((w, seg) => w + width(seg.text), 0);
  return [S("  "), ...bar, S(label.padStart(rest), "dim"), S("  ")];
}

const names: Record<Shape, string> = {
  plan: "Planning", spec: "Specification", implement: "Implementation", tests: "Tests", docs: "Documentation",
  migration: "Migration", ui: "Interface", refactor: "Refactoring", chore: "Maintenance",
};
function team(M: FleetModel, view?: Snapshot): Entry[] {
  const sample = M.sample();
  const absent = new Set(view?.adapters.filter(a => a.cli === "absent").map(a => a.adapter));
  const assignment = (edit: string, label: string, keys: string[], warning?: string): Entry => {
    const seats = keys.map(k => M.seat(k));
    const role = edit === "judge" || edit === "consult" || edit === "review" ? edit : "worker";
    const status = !M.hasProbe ? "Not checked" : !keys.length ? "Needs setup"
      : seats.some(s => s && absent.has(s.adapter)) ? "CLI not found"
      : keys.some(k => M.inputs.assume?.includes(k)) ? "Assumed pass"
      : seats.some(s => s?.denied[role]) ? "Excluded"
      : seats.some(s => !s || s.verdict.state === "never") ? "Not checked"
      : seats.some(s => !s?.live[role] || s.verdict.state !== "pass") ? "Unavailable"
      : seats.some(s => (s?.verdict.ageDays ?? 0) > STALE_DAYS) ? "Stale cache"
      : seats.some(s => !Number.isFinite(s?.verdict.ageDays) || (s?.verdict.ageDays ?? 0) < 0) ? "Date unknown"
      : warning ?? "Cached";
    return { edit, label, name: !M.hasProbe ? "—" : keys.join(", ") || "No eligible model",
      status, tone: status === "Cached" ? "dim" : "warn" };
  };
  return [
    ...SHAPES.map(id => {
      const row = sample.rows[id];
      return assignment(id, names[id], row.shares.map(m => m.key), row.unstaffed ? "Partial coverage" : row.under ? "Below level" : M.lowered[id] ? "Lowered level" : undefined);
    }),
    assignment("judge", "Acceptance", judgesOf(M).judges, sample.ownVendor ? "Same vendor" : undefined),
    assignment("review", "Review", sample.reviewers.map(m => m.key), sample.noReviewer ? "Partial coverage" : undefined),
    assignment("consult", "Consultation", M.consult ? [M.consult] : []),
  ];
}
function settings(src: ScreenSource, M: FleetModel): Entry[] {
  const saved = src.workspace, policy = saved?.policy, inventory = saved?.inventory;
  const scope = policy === "unreadable" ? "Unreadable · check tkr fleet policy" : policy ? `${policy.preference} · ${policy.updates}`
    : policy === null ? "Off · standard routing" : "Unknown";
  const counts = new Map<string, number>();
  const { allow, deny } = M.cfg.routing;
  const roleRules: Fields = ROLE_DENY_ROLES.flatMap(role => {
    const policy = deny?.[role];
    return [...(policy?.adapters ?? []), ...(policy?.models ?? [])].map((v): [string, string] => [`${role} deny`, v]);
  });
  return [
    { label: "Routing mode", name: M.mode.mode, status: "Edit mode", edit: "mode" },
    { label: "Saved policy", name: scope, status: "View billing", tone: policy === "unreadable" ? "warn" : "dim", detail: () => [
      ["This checkout", scope], ["Paid API", policy && policy !== "unreadable" ? policy.paid ? "Allowed within the approved roster" : "Subscriptions only"
        : "No confirmed policy limit. Check billing before using an agent."],
      ["View approvals", "tkr fleet policy"], ["Compare teams", "tkr fleet recommend balanced"],
      ["Preview policy", "tkr fleet policy balanced --updates assisted"], ["Approval", "Press g to review a subscription team. Saving edits here never approves policy."],
    ] },
    { label: "Agent CLIs", name: inventory ? `${inventory.adapters.filter(a => a.cli && a.cli !== "absent").length} found on PATH` : "Unknown", status: "View tools", detail: () => [
      ["Discovery", "A CLI on PATH does not prove sign-in or model access."],
      ...(inventory?.adapters ?? []).map((a): [string, string] => [a.adapter, `${a.cli ?? "unknown"} · ${a.models.length} inventory entries · listing ${a.status}`]),
      ...(inventory?.unsupported ?? []).map((bin): [string, string] => [bin, "Unsupported CLI"]),
    ] },
    { label: "Configuration", name: "Project and user files", status: "View paths", detail: () => [
      ["Project", src.paths.repo], ...(src.inherited ? [["Inherited", src.inherited] as [string, string]] : []), ["User", src.paths.user],
      ["Save", "Review with s and inspect file changes with d. User settings may affect other projects."],
    ] },
    { label: "Permissions", name: allow ? "Allow list active" : "No allow list", status: "View rules", detail: () => [
      ["Allow list", allow ? [...(allow.adapters ?? []), ...(allow.models ?? [])].join(", ") || "Empty · allows no models" : "None configured"],
      ["Role exclusions", roleRules.length ? "Configured in YAML · read-only here" : "None configured"], ...roleRules,
      ["Other rules", "See individual exclusions in Settings. Exclusions take priority over the allow list."],
    ] },
    ...keptOut(M).map((rule): Entry => {
      const i = counts.get(rule.list) ?? 0;
      counts.set(rule.list, i + 1);
      return { label: "Exclusion", name: rule.rule, status: rule.workersOnly ? "Workers only" : "All roles", edit: `kept:${rule.list}#${i}` };
    }),
    { label: "+ Exclusion", name: "Block a model or a CLI", status: "Choose", edit: "kept+" },
  ];
}

// Cache for the current model only: a dismissal or a changed source can rebuild
// the saved team, even if its inventory was reused. Keep only the latest filter.
const catalogs = new WeakMap<Snapshot, { base: FleetModel; lists: ReturnType<typeof indexInventory>;
  last?: { tab: string; query: string; matches: Entry[] } }>();
const samples = new WeakMap<FleetModel, { view?: Snapshot; rows: Entry[] }>();
function entries(src: ScreenSource, base: FleetModel, M: FleetModel, p: Panel): Entry[] {
  const view = src.workspace?.inventory;
  if (p.tab === "Team") {
    const sample = samples.get(M);
    if (sample && sample.view === view) return sample.rows;
    const rows = team(M, view);
    samples.set(M, { view, rows });
    return rows;
  }
  if (p.tab === "Settings") return settings(src, M);
  if (!view) return [];
  let catalog = catalogs.get(view);
  if (catalog?.base !== base) { catalog = { base, lists: indexInventory(base, view, src.workspace?.savedWorkers) }; catalogs.set(view, catalog); }
  const list = catalog.lists[p.tab], query = p.query.trim().toLowerCase();
  if (!query) return list;
  if (catalog.last?.tab === p.tab && catalog.last.query === query) return catalog.last.matches;
  const matches = list.filter(e => `${e.label}:${e.name} ${e.status}`.toLowerCase().includes(query));
  catalog.last = { tab: p.tab, query, matches };
  return matches;
}
const titles: Record<Panel["tab"], string> = {
  Models: "Saved inventory · a listing is not a passed check",
  Team: "Sample before policy · choose a role to edit",
  Updates: "Affected roles first · browsing never switches models",
  Settings: "Routing and exclusions · policy approvals are separate",
};
const headings: Record<Panel["tab"], string[]> = {
  Models: ["CLI", "Model", "Evidence"], Team: ["Role", "Sample assignments", "Status"],
  Updates: ["CLI", "Model or candidate", "Change"], Settings: ["Setting", "Selection", "Scope / action"],
};
const searchable = (p: Panel) => p.tab === "Models" || p.tab === "Updates";
const step = (key: string, rows: number) => key === "up" || key === "k" ? -1 : key === "down" || key === "j" ? 1
  : key === "pgup" ? -(rows - 7) : key === "pgdown" ? rows - 7 : 0;
const clamp = (i: number, count: number) => Math.max(0, Math.min(count - 1, i));
function detailRows(src: ScreenSource, entry: Entry, cols: number): Line[] {
  const fields: Fields = entry.detail?.() ?? [];
  if (entry.modelKey && src.doctorTargets) {
    const included = src.doctorTargets.includes(entry.modelKey);
    fields.splice(4, 0, ["Default checks", included ? "Included · r previews the whole list" : "Not included in the default scope (r)"]);
  }
  return fields.flatMap(([k, v]) => flow([S(`  ${fit(k, 17)}`, "accent"), S(v)], cols, 19));
}

// Only the selected row supplies the inspector. The same fields are available
// via Enter on compact screens; the preview never doubles as a second editor.
function inspector(M: FleetModel, tab: Panel["tab"], row: Entry, cols: number, room: number): Line[] {
  const fields = row.detail?.() ?? [];
  const lines: Line[] = [];
  const add = (value: string, style?: Style) => {
    for (const t of wrap(clean(value), cols)) lines.push([S(t, style)]);
  };
  const field = (key: string, value: string) => {
    lines.push([]);
    add(key, "dim");
    add(value);
  };
  const title = row.modelKey ?? row.label;
  add(title, "bold");
  add(row.status, row.tone);
  if (tab === "Team") {
    const shape = SHAPES.find(id => id === row.edit);
    field("Sample before policy", row.name);
    if (shape) field("Minimum capability", M.cfg.routing.floors[shape] ?? "No additional floor");
    const reason = row.edit === "judge" ? "Checks the change against acceptance criteria."
      : row.edit === "review" ? "Checks the work independently of its author."
      : row.edit === "consult" ? "Helps when a task stalls or checks disagree."
      : "Actual assignments depend on the task, availability and saved policy.";
    field("How this works", reason);
  } else if (tab === "Settings") {
    if (row.edit) field("Selection", row.name);
    for (const [key, value] of fields.slice(0, 4)) field(key, value);
    if (row.edit === "mode") field("Routing", "Sets the default capability required for each kind of work. Explicit overrides still apply.");
    else if (row.edit) field("Scope", "Exclusions take precedence over allowed models. Review changes before saving.");
  } else {
    const successor = fields.some(([k]) => k === "Candidate" || k === "Saved worker");
    const priority = successor ? ["Current", "Family base", "Affected", "Protected pins", "Qualification", "Last check"]
      : ["Level", "Last check", "Cached pools", "Successor", "Qualification"];
    for (const key of priority) {
      const value = fields.find(([k]) => k === key)?.[1];
      if (value && value !== "None recorded") field(key, key === "Last check" ? value.replace(/T(\d\d:\d\d):\d\d\.\d{3}Z$/, " $1 UTC") : value);
    }
  }
  const action = tab === "Team" ? "Enter choose  ·  e advanced" : row.edit ? "Enter edit" : "Enter full details";
  const body = lines.slice(0, room - 2);
  if (lines.length > body.length && body.length) body[body.length - 1] = [S("…", "dim")];
  while (body.length < room - 1) body.push([]);
  return [[S("Selected", "dim")], ...body, [S(action, "accent")]];
}

/** Keep the end of a long filter, including the input caret, in view. */
function findTitle(p: Panel, available: number): string {
  const text = `${p.query}${p.typing ? "_" : ""}`;
  if (width(text) <= available - 6) return `Find: ${text}`;
  let remaining = available - 7, tail = "";
  for (const c of graphemeClusters(text).reverse()) {
    remaining -= width(c);
    if (remaining < 0) break;
    tail = c + tail;
  }
  return `Find: …${tail}`;
}

/** Measure the selected row against the same projection as Enter. Never
 * format offscreen models. Changing the width changes no indices or keys. */
export function panelFrame(src: ScreenSource, base: FleetModel, M: FleetModel, p: Panel, cols: number, rows: number,
  { pending, refused, msg }: { pending: number; refused?: string; msg: string }): Line[] {
  const list = entries(src, base, M, p), at = clamp(p.at, list.length), row = list[at];
  const detail = p.detail !== undefined && row?.detail;
  const pos = row ? `${at + 1} / ${list.length}` : "0 results";
  const title = detail ? `${row.label}  ·  ${row.status}` : p.typing || p.query ? findTitle(p, cols - pos.length - 5) : titles[p.tab];
  const out: Line[] = [tabBar(p.tab, cols), caption(title, pos, cols, p.typing ? "accent" : "bold"), divider(cols)];
  let hints: string[], advice = "";
  if (detail) {
    const body = detailRows(src, row, cols), room = rows - 5, top = clamp(p.detail!, body.length - room + 1);
    out.push(...body.slice(top, top + room));
    hints = [...(body.length > room ? ["↑↓ scroll"] : []), ...(row.access ? ["c check access"] : []), ...(row.challenge ? ["v qualify"] : []),
      ...(row.listed ? ["l level"] : []), ...(row.listed && row.from ? ["p upgrade"] : []), "Esc back", "r checks", "q quit"];
    if (body.length > room) advice = `${top + 1}–${top + room} of ${body.length} lines · PgUp / PgDn to scroll`;
  } else {
    const room = rows - 6, first = windowFrom(at, list.length, room);
    const side = cols >= 104 && row ? Math.min(54, Math.floor(cols * 0.31)) : 0;
    const left = side ? cols - side - 5 : cols;
    const labelCols = searchable(p) ? 13 : 17;
    const statusCols = p.tab === "Team" ? 17 : 21;
    const nameCols = left - labelCols - statusCols - 4;
    const table = (label: string, name: string, status: string, tone?: Style, picked = false): Line => [
      S(picked ? "▸ " : "  ", "accent"), S(fit(clean(label), labelCols), picked ? "bold" : "dim"),
      S(fit(clean(name), nameCols), picked ? "accent" : undefined), S("  "), S(fit(clean(status), statusCols), tone),
    ].map(s => picked ? { ...s, selected: true } : s);
    const [label, name, status] = headings[p.tab];
    const grid: Line[] = [table(label, name, status).map(s => ({ ...s, style: "dim" }))];
    for (let i = first; i < Math.min(list.length, first + room); i++) {
      const e = list[i];
      // A compact count is clearer than half of a second id. The inspector
      // keeps the full sample; it is not the configured fallback order.
      const sample = side && p.tab === "Team" && width(e.name) > nameCols ? e.name.split(", ") : [];
      grid.push(table(e.label, sample.length > 1 ? `${sample[0]} +${sample.length - 1}` : e.name, e.status, e.tone, i === at));
    }
    if (side) {
      const peek = inspector(M, p.tab, row, side, room);
      for (const [i, line] of peek.entries()) out.push([...(grid[i] ?? [S(" ".repeat(left))]), S(" │  ", "dim"), ...line]);
    } else out.push(...grid);
    if (!row) out.push([], [S(p.query ? "  No matches. Esc clears the search." : p.tab === "Updates"
      ? "  No changes recorded. Run tkr fleet scan to check local listings." : "  No inventory yet. Run tkr fleet scan; no model calls.", "bold")]);
    if (p.tab === "Team") advice = !M.hasProbe ? "Press r to preview live checks before choosing models."
      : src.workspace?.policy ? "Use tkr fleet policy to check the approved order." : "Cached sample, not a live check. Enter opens a role.";
    else if (!side && row) advice = row.modelKey ?? row.name;
    hints = p.tab === "Team" ? ["↑↓ move", "Enter choose", "e advanced", "g setup", "Esc back", "s review", "q quit"]
      : p.tab === "Settings" ? ["↑↓ move", "Enter open", "e advanced editor", "Esc back", "s review", "q quit"]
      : p.typing ? ["Type to filter", "↑↓ move", ...(row ? ["Enter inspect"] : []), "Esc clear", "Tab next tab"]
      : ["↑↓ move", ...(row ? ["Enter open"] : []), "/ find", p.query ? "Esc clear" : "Esc overview", "r preview checks", "? help", "q quit"];
  }
  while (out.length < rows - 2) out.push([]);
  const unsaved = p.typing ? `${pending} not saved · Esc leaves search` : `${pending} not saved · s review · u undo`;
  const note = refused ? (p.typing ? "Cannot save · Esc leaves search" : "Cannot save · s shows why · u undo · showing saved data")
    : msg && pending && msg.includes("pending changes first") ? msg
    : pending ? `${unsaved} · ${searchable(p) ? "showing saved data" : "preview only"}` : msg || advice;
  out.push([S(`  ${note}`, refused ? "fail" : msg || pending ? "warn" : "dim")], shortcuts(hints));
  return out.map(line => clip(line, cols));
}

export function panelEntry(src: ScreenSource, base: FleetModel, M: FleetModel, panel: Panel) {
  const list = entries(src, base, M, panel);
  return list[clamp(panel.at, list.length)];
}
type Navigation = { panel?: Panel; edit?: string };
/** A query consumes every printable key, including digits, q and the save/probe shortcuts. */
export function navigate(src: ScreenSource, base: FleetModel, M: FleetModel, p: Panel | undefined, key: string, cols: number, rows: number): Navigation | undefined {
  if (p?.typing && (key === "backspace" || [...key].length === 1)) {
    const query = key === "backspace" ? [...p.query].slice(0, -1).join("") : p.query + clean(key);
    return { panel: { ...p, query: query.slice(0, 256), at: 0 } };
  }
  if (p && key === "esc") {
    if (p.detail !== undefined) return { panel: { ...p, detail: undefined } };
    return { panel: p.typing || p.query ? { tab: p.tab, at: 0, query: "" } : undefined };
  }
  if (key === "/" && !p?.typing && p?.detail === undefined) {
    return { panel: { tab: p?.tab === "Updates" ? "Updates" : "Models", query: p?.query ?? "", at: 0, typing: true } };
  }
  if (key === "tab" || key === "right" || key === "left" || /^[1-5]$/.test(key)) {
    const i = tabs.indexOf(p?.tab ?? "Overview"), dir = key === "left" ? -1 : 1;
    const tab = tabs[Number(key) - 1] ?? tabs[(i + tabs.length + dir) % tabs.length];
    return { panel: tab === "Overview" ? undefined : { tab, at: 0, query: "" } };
  }
  if (!p) return;
  const by = step(key, rows);
  if (!by && key !== "enter") return;
  const list = entries(src, base, M, p), at = clamp(p.at, list.length), entry = list[at];
  if (p.detail !== undefined && entry?.detail) {
    const count = detailRows(src, entry, cols).length - (rows - 5) + 1;
    return { panel: { ...p, detail: clamp(clamp(p.detail, count) + by, count) } };
  }
  if (by) return { panel: { ...p, at: clamp(at + by, list.length) } };
  if (entry?.edit) return { panel: p, edit: entry.edit };
  return { panel: entry?.detail ? { ...p, typing: false, detail: 0 } : p };
}
