// Share saved job choices, not an effective config, an example team or a policy
// grant. Remove a checkout's OWN pool to follow future changes, never make a
// second copy of the current user pool.
import { isDeepStrictEqual } from "node:util";
import { MODEL_ID_RE } from "../adapters/types.js";
import { loadConfigWithMode, type PoolEntry, type TickmarkrConfig, TIER_RANK } from "../config/config.js";
import { SHAPES, type Shape } from "../graph/schema.js";
import { disallowedBy, observedSeat, type PreferenceRole } from "../route/preference.js";
import { applyEdits, type Edit, type Layer, type Texts } from "./edits.js";
import { splitKey } from "./model.js";
import { holds, parsedLayers } from "./needs.js";
import type { ScreenSource } from "./screen.js";
import { jobs } from "./simple.js";

export type Transfer = "share" | "follow" | "access";
const read = (texts: Texts) => loadConfigWithMode("/", { userOverlayText: texts.userText, repoOverlayText: texts.repoText }).cfg;
const checks = ["judge", "review", "consult"] as const;
const judgeKey = (cfg: TickmarkrConfig) => `${cfg.judge.adapter}:${cfg.judge.model}`;
const order = (pool?: PoolEntry) => !pool ? "router default" : `${pool.mode === "ordered" ? "in order" : pool.mode === "complexity" ? "by complexity" : "by cost"}: ${pool.channels.join(" → ")}`;
const hasJudge = (layer: unknown) => ["adapter", "model"].some(field => holds(layer, ["judge", field]));

// Display saved settings, not a simulated assignment. This also works before
// the first model call, or if an approved policy changes the live selection.
export function savedAssignments(src: ScreenSource): string[] {
  const { userText, repoText } = src.inputs;
  const global = read({ userText, repoText: "" }), project = read({ userText, repoText });
  const { user, repo } = parsedLayers(src.inputs);
  const local = src.inherited ? "Main checkout" : "Project";
  const rows: string[] = [];
  const show = (label: string, has: (o: unknown) => boolean, choice: (cfg: TickmarkrConfig) => string) => {
    const here = has(repo), defaultSet = has(user);
    if (!here && !defaultSet) return;
    rows.push(`${label} · ${here ? local : "Your default"}`, choice(project));
    if (here && defaultSet) rows.push(choice(project) === choice(global) ? "Same as your default, but saved separately." : `Your default: ${choice(global)}`);
    rows.push("");
  };
  for (const id of SHAPES) show(jobs[id], o => ["pool", "pin", "prefer"].some(k => holds(o, ["routing", "map", id, k])), cfg => {
    const line = cfg.routing.map[id];
    if (line?.pin) return `Fixed: ${line.pin.via}:${line.pin.model}`;
    if (line?.prefer) return `Preferred: ${line.prefer.join(" → ")}`;
    return order(line?.pool);
  });
  show(jobs.judge, hasJudge, judgeKey);
  for (const id of ["review", "consult"] as const) show(jobs[id], o => holds(o, [id, "prefer"]), cfg => cfg[id].prefer?.join(" → ") || "automatic");
  return ["Saved choices, not an access check. Availability and policy can change who works.",
    `Your defaults: ${src.paths.user}`, `${local}: ${src.inherited ?? src.paths.repo}`, "",
    ...(!rows.length ? ["No manual job choices saved yet."] : rows)];
}

// A prerequisite is reviewed as its own operation. Never import a provider,
// override an existing tier, remove a ban or take a billing claim from a repo.
interface Addition { key: string; level?: string; allow: boolean }
function inspect(src: ScreenSource, from: TickmarkrConfig, to: TickmarkrConfig, role: PreferenceRole, key: string,
  shape: Shape | undefined, canAdd: boolean): string | Addition | undefined {
  const [adapter, model] = splitKey(key);
  if (!MODEL_ID_RE.test(key) || !adapter || !model || !key.includes(":")) return "Only exact adapter:model choices can be shared";
  const origin = from.tiers[adapter], dest = to.tiers[adapter];
  const seat = observedSeat(src.inputs.health, adapter, model);
  // No cached identity should relax a deny when another checkout has no evidence.
  const reasons = [from, to].flatMap(cfg => [seat, { adapter, model }].map(s => disallowedBy(s, cfg.routing, role)));
  if (reasons.some(r => r?.by === "deny")) return `${key} is excluded`;
  const sourceOverride = origin?.modelOverrides?.[model], destOverride = dest?.modelOverrides?.[model];
  if ((sourceOverride?.channel ?? origin?.channel) !== "sub" || (destOverride?.channel ?? dest?.channel) !== "sub"
    || src.inputs.health?.[adapter]?.modelBilling?.[model] === "api") return `${key} is not a subscription choice`;
  if ((sourceOverride?.vendor ?? origin.vendor) !== (destOverride?.vendor ?? dest.vendor)) return `${key} has a different provider`;
  const allow = reasons.slice(2).some(r => r?.by === "allow");
  const level = dest.models[model] ? undefined : origin.models[model];
  if (reasons.slice(0, 2).some(r => r?.by === "allow")) return `${key} is not on the allowed list`;
  const tier = dest.models[model] ?? level;
  if (!tier) return `${key} needs a work level`;
  if (shape && TIER_RANK[tier] < TIER_RANK[to.routing.floors[shape] ?? "cheap"]) return `${key} is below the required level`;
  if (!allow && !level) return;
  if (!canAdd || !shape || !["codex", "claude-code"].includes(adapter) || !MODEL_ID_RE.test(model) || destOverride && !dest.models[model])
    return allow ? `${key} is not on the allowed list` : `${key} needs a work level`;
  return { key, allow, level };
}

export function planDefaults(src: ScreenSource, intent: Transfer) {
  const share = intent !== "follow", layer: Layer = share ? "user" : "repo";
  const { userText, repoText } = src.inputs;
  if (!share && src.inherited) return { direction: intent, layer, changes: [], exceptions: ["This worktree reads its main checkout. Open Fleet there to change shared settings.", src.inherited], texts: { userText, repoText } };
  const global = read({ userText, repoText: "" }), project = read({ userText, repoText });
  const { user, repo } = parsedLayers(src.inputs);
  const from = share ? project : global, to = share ? global : project;
  const changes: string[] = [], exceptions: string[] = [], edits: Edit[] = [];
  const additions = new Map<string, Addition>();
  const add = (path: string[], value: unknown, label: string) => edits.push({ layer, path, value, label });
  const check = (label: string, ids: string[], role: PreferenceRole, shape?: Shape) => {
    const results = ids.map(key => {
      const [adapter, model] = splitKey(key);
      return inspect(src, from, to, role, key, shape, share && (!holds(user, ["tiers", adapter, "models", model]) || !!global.tiers[adapter]?.models[model]));
    });
    const issues = results.filter((r): r is string => typeof r === "string");
    if (issues.length) { exceptions.push(`${label}: ${issues.join("; ")}`); return false; }
    for (const r of results) if (r && typeof r !== "string") additions.set(r.key, r);
    return true;
  };
  for (const id of SHAPES) {
    const path = ["routing", "map", id], label = jobs[id];
    // A built-in pin (including the seeded planning model) is not an operator pin.
    if ([user, repo].some(o => ["pin", "prefer"].some(k => holds(o, [...path, k])))) {
      exceptions.push(`${label}: fixed model or custom preference`); continue;
    }
    const pool = from.routing.map[id]?.pool, prior = to.routing.map[id]?.pool;
    const hasLocal = holds(repo, [...path, "pool"]), hasSaved = holds(user, [...path, "pool"]);
    if (!hasLocal && (share || !hasSaved)) continue;
    if (!pool || (!share && !hasSaved) || (hasLocal && !project.routing.map[id]?.pool)) {
      exceptions.push(`${label}: no matching saved choices`); continue;
    }
    if (!check(label, pool.channels, "worker", id) || !hasLocal || (share && isDeepStrictEqual(prior, pool))) continue;
    if (share) add(path, { pool }, label);
    else add([...path, "pool"], undefined, label);
    changes.push(`${label}: ${isDeepStrictEqual(prior, pool) ? "same choices; follow future changes" : `${order(prior)} ⇒ ${order(pool)}`}`);
  }
  for (const id of checks) {
    const path = id === "judge" ? [id] : [id, "prefer"], label = jobs[id];
    const has = (doc: unknown) => id === "judge" ? hasJudge(doc) : holds(doc, path);
    if (!has(repo) && (share || !has(user))) continue;
    if (!share && !has(user)) { exceptions.push(`${label}: no saved user choice`); continue; }
    const before = id === "judge" ? [judgeKey(to)] : to[id].prefer;
    const after = id === "judge" ? [judgeKey(from)] : from[id].prefer;
    if (!after?.length) { exceptions.push(`${label}: no choices to share`); continue; }
    if (!check(label, after, id) || !has(repo) || (share && isDeepStrictEqual(before, after))) continue;
    if (id === "judge" && !share) {
      for (const key of ["adapter", "model"]) if (holds(repo, [id, key])) add([id, key], undefined, label);
    } else add(path, share ? id === "judge" ? from.judge : after : undefined, label);
    changes.push(`${label}: ${isDeepStrictEqual(before, after) ? "same choices; follow future changes" : `${before?.join(" → ") || "automatic"} ⇒ ${after.join(" → ")}`}`);
  }
  if (additions.size || intent === "access") {
    // No job assignments are written in this review. A second preview must
    // actually see the updated user settings before it can offer the transfer.
    changes.length = edits.length = 0;
    const allow: string[] = [];
    for (const { key, level, allow: missing } of additions.values()) {
      const [adapter, model] = splitKey(key);
      if (level) add(["tiers", adapter, "models", model], level, key);
      if (missing) allow.push(key);
      changes.push(`${key}: ${[level && `set project level ${level} in your user settings`, missing && "add this model to the allowed list"].filter(Boolean).join("; ")}`);
    }
    if (allow.length) add(["routing", "allow", "models"], [...(global.routing.allow?.models ?? []), ...allow], "Additional models");
    const texts = applyEdits({ userText, repoText }, edits);
    const target = read({ userText: texts.userText, repoText: "" });
    for (const { key } of additions.values()) {
      const [adapter, model] = splitKey(key);
      if (!target.tiers[adapter]?.models[model] || disallowedBy({ adapter, model }, target.routing)) throw new Error(`Cannot enable ${key}. Nothing saved.`);
    }
    return { direction: "access" as const, layer, changes, exceptions, texts };
  }
  const texts = applyEdits({ userText, repoText }, edits);
  if (texts.touched.length) {
    const result = read(share ? { userText: texts.userText, repoText: "" } : texts);
    for (const { path: [root, , shape] } of edits) {
      const matches = root === "routing" ? isDeepStrictEqual(result.routing.map[shape]?.pool, from.routing.map[shape]?.pool)
        : root === "judge" ? judgeKey(result) === judgeKey(from)
        : root === "review" || root === "consult" ? isDeepStrictEqual(result[root].prefer, from[root].prefer) : false;
      if (!matches) throw new Error("Settings would not take effect as shown. No changes made.");
    }
  }
  return { direction: intent, layer, changes: texts.touched.length ? changes : [], exceptions, texts };
}
