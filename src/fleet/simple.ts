// The front door to Fleet. Build the same menu for rendering and input. Entries describe
// intent only: actual reviews, approvals, probes and writes belong to the existing loop.
import { holds, parsedLayers } from "./needs.js";
import { SHAPES } from "../graph/schema.js";
import { clean, clip, divider, fit, type Line, S, shortcuts, windowFrom } from "./draw.js";
import { type FleetModel, splitKey } from "./model.js";
import type { Derived, ScreenSource } from "./screen.js";
import type { Request } from "./action-view.js";

export interface ProjectChoice { folder: string; name: string }
export type Simple = { page: "home" | "jobs" | "updates" | "setup" | "install" | "defaults"; at: number }
  | { page: "projects"; folder: string; names: string[]; at: number }
  | { page: "model"; at: number; from: string; to: string };
export const start = (page: Exclude<Simple["page"], "model" | "projects"> = "home"): Simple => ({ page, at: 0 });
type Intent = Simple | "projects" | "advanced" | "check" | "undo" | "save"
  | { role: Job } | { level: string } | { preview: Request };
interface Choice { name: string; hint: string; intent: Intent }
interface Page { title: string; lines: Line[]; choices: Choice[] }
const row = (s: string, style?: Parameters<typeof S>[1]): Line => [S(`  ${s}`, style)];
const pick = (name: string, hint: string, intent: Intent): Choice => ({ name, hint, intent });
const back = pick("Back to my team", "", start());
const tools = pick("Advanced", "Browse models and settings", "advanced");
const checks = pick("Check model access", "See which calls would use quota", "check");
export const jobs = {
  plan: "Planning", implement: "Coding", tests: "Writing tests", judge: "Checking requirements", review: "Reviewing code",
  spec: "Writing specifications", ui: "Interface design", migration: "Migrations", docs: "Documentation", refactor: "Refactoring", chore: "Maintenance", consult: "Second opinion",
};
type Job = keyof typeof jobs;
const mainJobs: Job[] = ["plan", "implement", "tests", "judge", "review"];

// Keep the real id for every approval. Short names are only for scanning the summary.
export function modelName(key: string): string {
  const [via, id] = splitKey(key);
  const gpt = /^gpt-(\d+(?:\.\d+)?)-(astra|sol|luna|terra)$/.exec(id);
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)-(\d+)$/.exec(id);
  const title = (word: string) => word[0].toUpperCase() + word.slice(1);
  const display = gpt ? `${title(gpt[2])} ${gpt[1]}` : claude ? `${title(claude[1])} ${claude[2]}.${claude[3]}` : id;
  return `${display} · ${via === "claude-code" ? "Claude Code" : via === "codex" ? "Codex" : via}`;
}

// The cache belongs to this one mount. A probe, approval or settings reload gets a new
// workspace. Never project a saved policy or team as the effect of unsaved changes.
function summary(src: ScreenSource, M: FleetModel) {
  const w = src.workspace, inv = w?.inventory, team = w?.sample, sample = M.sample();
  const missing = inv && !inv.adapters.some(a => a.cli && a.cli !== "absent");
  const cached = new Map(inv?.adapters.flatMap(a => a.models.map(m => [`${a.adapter}:${m.model}` as string, { m, cli: a.cli }] as const)));
  const keys = (id: Job): string[] => {
    if (w?.policy === "unreadable" || !M.hasProbe) return [];
    if (id === "consult") return M.consult ? [M.consult] : [];
    if (team) return [...new Set(team.lines.flatMap(l => {
      const key = id === "judge" ? l.judge : id === "review" ? l.reviewer : l.id === id ? l.order[0] : undefined;
      return key ? [key] : [];
    }))];
    if (id === "judge") return sample.judges.map(s => s.key);
    if (id === "review") return sample.reviewers.map(s => s.key);
    return sample.rows[id].shares.map(s => s.key);
  };
  const layers = parsedLayers(src.inputs);
  const authored = (path: string[]) => holds(layers.repo, path) || holds(layers.user, path);
  const configured = (id: Job): string[] => {
    if (id === "judge") return ["model", "adapter"].some(k => authored([id, k])) ? [`${M.cfg.judge.adapter}:${M.cfg.judge.model}`] : [];
    if (id === "consult" || id === "review") return authored([id, "prefer"]) ? M.cfg[id].prefer ?? [] : [];
    const line = M.cfg.routing.map[id];
    if (!line || !["pool", "pin", "prefer"].some(k => authored(["routing", "map", id, k]))) return [];
    return line.pin ? [`${line.pin.via}:${line.pin.model}`] : line.prefer ?? line.pool?.channels ?? [];
  };
  const roles = Object.entries(jobs).map(([k, label]) => {
    const id = k as Job, choices = keys(id), first = choices[0];
    const previous = !first && w?.policy !== "unreadable" ? configured(id).filter(k => k.includes(":")) : [];
    const evidence = cached.get(previous[0]);
    const status = !first && previous.length ? evidence?.cli === "absent" ? "Tool missing" : evidence?.m.auth === "failed" ? "Failed check"
      : evidence?.m.auth === "context-changed" ? "Recheck" : "Saved only"
      : !M.hasProbe ? "Not checked" : !first ? "No match"
      : choices.some(c => cached.get(c)?.cli === "absent") ? "Tool missing"
      : choices.some(c => { const evidence = cached.get(c)?.m;
        return !evidence || evidence.auth !== "passed" || evidence.probeAge !== "fresh" || evidence.blocked || evidence.drift;
      }) ? "Recheck" : "";
    const model = first ? modelName(first) + (choices.length > 1 ? ` or ${choices.length - 1} more` : "")
      : previous.length ? modelName(previous[0]) + (previous.length > 1 ? ` +${previous.length - 1}` : "") : "—";
    return { id, label, model, status, saved: previous.length > 0 };
  });
  const used = new Set(roles.filter(r => (SHAPES as readonly string[]).includes(r.id)).flatMap(r => keys(r.id)));
  const updates = (inv?.succession ?? []).filter(s => s.available === "listed" && w?.savedWorkers?.get(s.from) !== s.to)
    .sort((a, b) => Number(used.has(b.from)) - Number(used.has(a.from)) || b.affected.length - a.affected.length);
  const offer = updates.find(s => {
    const [tool] = splitKey(s.to), entry = cached.get(s.to);
    return (tool === "codex" || tool === "claude-code") && entry && entry.cli === "found" && !entry.m.drift
      && !entry.m.blocked && !M.seat(s.to)?.denied.worker && used.has(s.from) && !used.has(s.to);
  });
  if (offer && updates[0] !== offer) updates.unshift(...updates.splice(updates.indexOf(offer), 1));
  const claude = inv?.adapters.find(a => a.adapter === "claude-code");
  const changed = inv?.adapters.filter(a => a.models.some(m => m.auth === "context-changed")).map(a => a.adapter) ?? [];
  // One card per target. Advanced retains every pair and all of the pins.
  const unique = new Map<string, { from: string; to: string }>();
  for (const s of updates) {
    if (cached.get(s.to)?.m.picker?.section === "overflow" && !s.affected.length && !s.protectedPins.length) continue;
    if (!unique.has(s.to)) unique.set(s.to, s);
  }
  const releases: {from: string; to: string}[] = [];
  for (const m of claude?.models ?? []) {
    if (m.picker?.section !== "main" || m.picker.disabled || m.available !== "listed") continue;
    const to = `claude-code:${m.model}`, pair = unique.get(to);
    if (!pair && (m.tier || w?.savedWorkers && [...w.savedWorkers.values()].includes(to))) continue;
    releases.push(pair ?? { from: "", to });
    unique.delete(to);
  }
  releases.sort((a, b) => Number(!!cached.get(a.to)?.m.picker?.restriction) - Number(!!cached.get(b.to)?.m.picker?.restriction));
  const cards = [...releases, ...unique.values()];
  const hasChoice = (o: unknown) => SHAPES.some(id => ["pool", "pin", "prefer"].some(field => holds(o, ["routing", "map", id, field])))
    || ["adapter", "model"].some(k => holds(o, ["judge", k])) || ["review", "consult"].some(role => holds(o, [role, "prefer"]));
  const scope = hasChoice(layers.repo) ? (src.inherited ? "Main checkout has its own choices" : "Project has its own choices")
    : hasChoice(layers.user) ? "Using your defaults" : "Using built-in choices";
  return { roles, updates: cards, cached, missing, used, team, offer, scope, changed, releases, claude };
}
const snapshots = new WeakMap<ScreenSource, { M: FleetModel; data: ScreenSource["workspace"]; value: ReturnType<typeof summary> }>();
function saved(src: ScreenSource, M: FleetModel) {
  const cached = snapshots.get(src);
  if (cached?.M === M && cached.data === src.workspace) return cached.value;
  const value = summary(src, M);
  snapshots.set(src, { M, data: src.workspace, value });
  return value;
}

function compare(src: ScreenSource, M: FleetModel, page: Extract<Simple, {page: "model"}>): Page {
  const { from, to } = page;
  const { cached, used } = saved(src, M);
  const target = cached.get(to), m = target?.m, [via] = splitKey(to);
  const inventory = src.workspace?.inventory;
  const pair = inventory?.succession.find(s => s.from === from && s.to === to);
  const choices: Choice[] = [];
  const lines = !from ? [row(`${to} · Claude Code listing`, "bold")] : [row(`Compare with ${modelName(from)}`, "bold"),
    row(used.has(from) ? "The older model appears in your team preview." : "This comparison does not mean the older model is being used.", "dim"), []];
  const tested = m?.qualification === "worker-passed";
  const excluded = M.seat(to)?.denied.worker;
  if (m?.picker) {
    const { picker } = m, older = cached.get(from)?.m.picker;
    const alias = inventory?.adapters.find(a => a.adapter === via)?.models.find(a => a.advertised === m.model);
    const count = pair ? pair.affected.length + pair.protectedPins.length : 0;
    if (pair) lines.splice(0, lines.length, row(`${modelName(from).split(" ·")[0]} → ${modelName(to).split(" ·")[0]}   ${m.model}`, "bold"),
      row(`${count ? `${count} job choices include the older version` : "No affected jobs recorded"}${pair.protectedPins.length ? ` · fixed: ${pair.protectedPins.map(k => jobs[k as Job] ?? k).join(", ")}` : ""}.`));
    if (alias) lines.push(row(`Claude lists ${alias.model} → ${alias.advertised}. No automatic switch.`, "dim"));
    if (picker.effort) lines.push(row(`Default effort: ${picker.effort}. Check effort again for the new version.`));
    if (picker.maxInput && older?.maxInput !== picker.maxInput) lines.push(row(`Input limit: ${picker.maxInput} tokens.`));
    if (picker.minVersion) lines.push(row(`Needs Claude Code ${picker.minVersion} or later.`));
  }
  if (m?.picker?.restriction) lines.push(row(`${m.picker.restriction}. Review your settings first.`, "warn"));
  else if (src.workspace?.savedWorkers?.get(from) === to) lines.push(row("You already approved this model. Assignment still depends on availability.", "ok"));
  else if (!m || (from ? pair?.available : m.available) !== "listed" || m.blocked || m.drift || target?.cli === "absent")
    lines.push(row("This listing is no longer current. Check the tool and sign-in first.", "warn"));
  else if (excluded) lines.push(row("Your settings exclude the newer model from coding work.", "warn"));
  else if (via !== "codex" && via !== "claude-code") lines.push(row("This tool doesn't support a coding test here. No switch is available."));
  else if (m.picker && !tested && m.picker.access !== "passed" && !(m.auth === "passed" && m.probeAge === "fresh")) {
    lines.push(row(m.picker.access === "inconclusive" ? "Access was not confirmed. Review before retrying." : "Listed by Claude. Access has not been verified.", "warn"));
    choices.push(pick("Check access", "One model · preview only", { preview: { kind: "access", key: to } }));
  } else if (!tested) {
    lines.push(row("Would you like to try a small coding task with this model?", "bold"),
      row("It uses your subscription. A test alone will not change your settings."));
    choices.push(pick("Preview the test", "No call yet", { preview: { kind: "challenge", key: to } }));
  } else if (!m.tier) {
    lines.push(row("Coding test passed. Choose what work you trust it to handle."));
    choices.push(pick("Choose its work level", "Review the change before saving", { level: to }));
  } else if (m.auth !== "passed" || m.probeAge !== "fresh") {
    lines.push(row("Coding test passed. We still need a recent sign-in check.", "warn"));
    if (src.doctorTargets?.includes(to)) choices.push(checks);
    else lines.push(row("The standard check skips this model. Inspect its details in Advanced."));
  } else if (!from || M.seat(from)?.denied.worker) {
    lines.push(row(!from ? "Coding test passed. Choose a job to review an assignment." : "Your rules exclude the older model. It cannot be a backup.", "warn"));
    choices.push(pick("Choose a job", "Keep your exclusions", start("jobs")));
  } else {
    lines.push(row("Coding test passed. Review who would change before you decide."));
    choices.push(pick("Compare teams", "No change yet", { preview: { kind: "upgrade", from, to } }));
  }
  if (pair?.protectedPins.length && !m?.picker) lines.push(row("Fixed assignments will stay in place.", "dim"));
  return { title: modelName(to), lines, choices: [...choices, pick("Not now", "Keep the team as it is", start()), tools] };
}
const recommendations: Choice[] = [
  pick("Balanced", "A mix of quality and cost", { preview: { kind: "setup", preference: "balanced" } }),
  pick("Quality first", "Prefer more capable models", { preview: { kind: "setup", preference: "quality" } }),
  pick("Lower cost", "Prefer less expensive options", { preview: { kind: "setup", preference: "economy" } }),
  pick("More work at once", "Spread tasks across available tools", { preview: { kind: "setup", preference: "throughput" } }),
];
function menu(src: ScreenSource, d: Derived, page: Simple, cols: number): Page {
  const M = d.base!, { roles, updates, missing, team, offer, releases, changed, claude, cached } = saved(src, M);
  const pending = d.said.length + d.changed.length;
  if (pending) {
    const uncovered = d.full?.sample().noSeat ?? [];
    const lost = uncovered.filter(id => !M.sample().rows[id].unstaffed);
    return { title: "Unsaved changes", lines: [row("Your saved team has not changed."), [],
      ...(d.refused ? [row("Fleet cannot save this draft. Review it to see why.", "fail")]
        : lost.length ? [row(`This draft leaves work uncovered: ${lost.map(k => jobs[k]).join(", ")}.`, "fail")]
        : uncovered.length ? [row(`Still without a model: ${uncovered.map(k => jobs[k]).join(", ")}.`, "warn")]
        : [row("Review the effect before you save.")]), row("Finish this draft before testing models or changing the team.", "dim")],
      choices: [pick("Review my changes", "Nothing saved yet", "save"), pick("Undo the last change", "Only the unsaved edit", "undo"), tools] };
  }
  if (page.page === "projects") return { title: "Nearby projects", lines: [
    row(page.folder, "dim"), row("Other main checkouts with their own settings. No worktrees or nested folders."),
    row(page.names.length ? "Select one to review. Nothing changes until you confirm." : "No other eligible projects found here.", "bold"),
  ], choices: [
    ...page.names.map(name => pick(name, "Review using my defaults", { preview: { kind: "defaults", direction: "follow", project: { folder: page.folder, name } } })),
    pick("Back", "Team across projects", start("defaults")),
  ] };
  if (page.page === "defaults") return { title: "Team across projects", lines: [
    row(saved(src, M).scope, "bold"), row("Your defaults apply on this computer. A project's own choices take priority."),
    row("Review before saving. Fixed choices and exclusions stay in place.", "dim"),
  ], choices: [
    pick("Make this my default team", "Share saved job choices", { preview: { kind: "defaults", direction: "share" } }),
    pick("Use my defaults here", "Follow future changes", { preview: { kind: "defaults", direction: "follow" } }),
    pick("See saved job choices", "Compare this project with your defaults", { preview: { kind: "saved-assignments" } }),
    pick("Review nearby projects", "Choose one project at a time", "projects"), back,
  ] };
  if (page.page === "model") return compare(src, M, page);
  if (page.page === "install") return { title: "Connect a coding tool", lines: [row("1. Install Codex or Claude Code and sign in."), [],
    row("2. Reopen Fleet and choose Check model access."), [], row("3. For independent review, sign in to a second vendor too.")], choices: [back, tools] };
  if (page.page === "setup") return { title: "What matters most?", lines: [row("We'll suggest a team using your checked subscriptions."),
    row("Previewing is free. Your choices stay unchanged until you approve.", "dim")], choices: [...recommendations, back] };
  if (page.page === "jobs") return { title: "Choose a job", lines: [row("Select a job to see which models can do it. No changes yet.")],
    choices: [...roles.map(r => pick(r.label, r.model === "—" ? r.status : r.model, { role: r.id })), back] };
  if (page.page === "updates") return { title: "New models", lines: [row("Select a model to see if you can use it. Nothing switches here.")],
    choices: [...updates.map(({from, to}) => pick(modelName(to), cached.get(to)?.m.picker?.restriction ?? (from ? `Compare with ${modelName(from).split(" · ")[0]}` : "Listed by Claude"), { page: "model", at: 0, from, to })), back] };
  const stale = roles.some(r => mainJobs.includes(r.id) && (r.status === "Recheck" || r.status === "Tool missing"));
  const noAccess = !M.hasProbe || !src.workspace?.quick?.worker.length || stale;
  const lines: Line[] = [];
  const showingSaved = roles.some(r => r.saved && mainJobs.includes(r.id));
  if ((missing || !M.hasProbe) && !showingSaved) {
    lines.push(row(missing ? "No supported coding tools found." : "Let's find out which models you can use.", "bold"), [],
      row(missing ? "Sign in to a coding tool before choosing a team." : "Checking access can use quota. You decide before anything runs."));
  } else if (src.workspace?.policy === "unreadable") lines.push(row("Could not read your saved team. Check Advanced before making changes.", "fail"));
  else {
    lines.push(row(showingSaved ? "Your team · saved choices are not live checks" : "Who would do the work?", "bold"));
    for (const r of roles.filter(r => mainJobs.includes(r.id))) lines.push([S(`  ${fit(r.label, 24)}`, "dim"), S(fit(clean(r.model), cols - 42), "bold"), S(` ${r.status}`, "warn")]);
    if (showingSaved && changed.length) lines.push(row(`Recheck ${changed.join(", ")}: account, settings or CLI changed. Team kept.`, "warn"));
    else if (showingSaved) lines.push(row("Saved preferences only. Check access before relying on them.", "dim"));
    else lines.push(row(stale ? "Some checks are old or missing. Check access before choosing a team."
      : "Examples from saved checks. The actual task can change the choice.", stale ? "warn" : "dim"));
    if (!showingSaved && (team?.issues.length || (!team && (M.sample().noSeat.length || M.sample().noReviewer || M.sample().ownVendor))))
      lines.push(row("Some tasks lack a suitable worker or independent check.", "warn"));
  }
  const choices: Choice[] = [];
  if (missing) choices.push(pick("Show me how to start", "", start("install")));
  else {
    // Only suggest a trial for a followed, currently selected family with an
    // eligible subscription target. Re-read that eligibility again on review.
    const trial = !noAccess && offer && src.workspace?.savedWorkers?.get(offer.from) === offer.from
      && src.workspace.testable?.has(offer.to) ? offer : undefined;
    if (releases.length) {
      const names = releases.slice(0, 2).map(r => modelName(r.to).split(" ·")[0]);
      choices.push(pick("See new models", names.join(" · ") + (releases.length > 2 ? ` +${releases.length - 2}` : ""), start("updates")));
    } else if (claude?.picker?.status === "stale") lines.push(row("Claude list expired. Open /model in Claude Code, then reopen Fleet.", "warn"));
    if (noAccess) choices.push(checks);
    if (trial) choices.push(pick(`Try ${modelName(trial.to)}`, "Preview only · no call yet",
      { page: "model", at: 0, from: trial.from, to: trial.to }));
    if (M.hasProbe && src.workspace?.policy !== "unreadable") {
      choices.push(pick("Recommend a team", "Compare options", start("setup")),
        pick("Choose who does each job", "Pick a model yourself", start("jobs")));
    }
    if (updates.length && !releases.length) choices.push(pick("See new models", offer && !trial ? `Including ${modelName(offer.to)}` : "Compare versions", start("updates")));
    if (!noAccess) choices.push(checks);
  }
  choices.push(pick("Team across projects", saved(src, M).scope, start("defaults")), tools);
  return { title: "Your AI team", lines, choices };
}

export function simpleFrame(src: ScreenSource, d: Derived, page: Simple, cols: number, rows: number, message: string, project: string): Line[] {
  const { title, lines, choices } = menu(src, d, page, cols);
  const out: Line[] = [[S("  FLEET   ", "head"), S(title, "bold"), S(`     ${project}`, "dim")], divider(cols), ...lines, []];
  const at = Math.min(page.at, choices.length - 1), room = rows - out.length - 3;
  const first = windowFrom(at, choices.length, room);
  const count = choices.length > room ? ` · ${at + 1} of ${choices.length}` : "";
  for (const [i, opt] of choices.slice(first, first + room).entries()) {
    const active = at === first + i;
    out.push([S(active ? "▸ " : "  ", "accent"), S(fit(clean(opt.name), Math.min(40, cols - 44)), active ? "key" : undefined), S(`   ${opt.hint}`, "dim")]);
  }
  while (out.length < rows - 3) out.push([]);
  const hint = message || (page.page === "home" && !d.said.length && !d.changed.length ? "Browsing is free. You confirm before spending quota or saving." : "");
  out.push(row(hint, message ? "warn" : "dim"), divider(cols), shortcuts(["↑↓ choose", "Enter open", ...(page.page !== "home" ? ["Esc back"] : []), `q quit${count}`]));
  return out.map(line => clip(line, cols));
}

export function simpleKey(src: ScreenSource, d: Derived, page: Simple, key: string): Intent | undefined {
  const { choices } = menu(src, d, page, 80);
  const at = Math.min(page.at, choices.length - 1);
  if (key === "up" || key === "k") return { ...page, at: Math.max(0, at - 1) };
  if (key === "down" || key === "j") return { ...page, at: Math.min(choices.length - 1, at + 1) };
  if (key === "enter") return choices[at]?.intent;
  if (key === "esc") return start(page.page === "model" ? "updates" : page.page === "projects" ? "defaults" : "home");
  return undefined;
}
