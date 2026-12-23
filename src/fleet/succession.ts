import { channelKey } from "../adapters/types.js";
import { SHAPES } from "../graph/schema.js";
import { probePreview } from "./discovery-report.js";
import { clean } from "./draw.js";
import type { Inventory } from "./inventory.js";
import type { FleetModel } from "./model.js";

// Compare only explicit minors. Major-only names can be rolling aliases;
// dates, previews, efforts and unknown suffixes aren't version components.
// Keep *every* provider segment, major, product line and variant in the key.
export function generation(id: string): { family: string; minor: number } | undefined {
  const split = id.lastIndexOf("/") + 1, provider = id.slice(0, split), name = id.slice(split);
  if (id.length > 180 || !/^(?:[a-z0-9][a-z0-9_-]*\/)*$/.test(provider)) return undefined;
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-([1-9]\d{0,2})[.-](0|[1-9]\d{0,2})$/.exec(name);
  if (claude) return { family: `${provider}claude-${claude[1]}-${claude[2]}`, minor: Number(claude[3]) };
  const m = /^(gpt-|gemini-|claude-|glm-|grok-|grok-composer-|composer-|kimi-k|k|qwen)([1-9]\d{0,2})\.(0|[1-9]\d{0,2})([-a-z]*)$/.exec(name);
  if (!m) return undefined;
  const [, product, major, minor, variant] = m;
  switch (product) {
    case "claude-": // version-first Cursor spelling
      if (!/^-(opus|sonnet|haiku|fable|mythos)$/.test(variant)) return undefined;
      return { family: `${provider}claude${variant}-${major}`, minor: Number(minor) };
    case "gpt-": if (variant && !/^-(astra|sol|terra|luna|codex|mini|nano|pro)$/.test(variant)) return undefined; break;
    case "gemini-": if (!/^-(pro|flash|flash-lite)$/.test(variant)) return undefined; break;
    case "glm-": if (variant && variant !== "-flash") return undefined; break;
    case "grok-": case "grok-composer-": case "composer-": if (variant && variant !== "-fast") return undefined; break;
    case "qwen": if (!/^-(coder|plus|max|flash)$/.test(variant)) return undefined; break;
    case "k": if (provider !== "kimi-code/" || variant) return undefined; break;
    default: if (variant) return undefined;
  }
  return { family: `${provider}${product}${major}${variant}`, minor: Number(minor) };
}
export interface Activity {
  pins: { task: string; key: string }[];
  workers?: { run: string; keys: string[] };
}
export function succession(inventory: Inventory, fleet: FleetModel, activity?: Activity, qualified: ReadonlySet<string> = new Set()) {
  const cfg = fleet.cfg;
  return inventory.adapters.flatMap(row => {
    const latest = new Map<string, { id?: string; minor: number }>();
    for (const m of row.models) {
      const g = generation(m.model);
      if (!g || !m.lastListed || (!m.picker && m.auth === "context-changed") || (m.identity && m.identity !== m.model)) continue;
      const top = latest.get(g.family);
      if (!top || g.minor > top.minor) latest.set(g.family, { id: m.model, minor: g.minor });
      // Equivalent spellings at the same rank: don't break ties by file order.
      else if (g.minor === top.minor && top.id !== m.model) delete top.id;
    }
    return row.models.flatMap(from => {
      const gen = (from.picker || from.auth !== "context-changed") && (!from.identity || from.identity === from.model) ? generation(from.model) : undefined;
      const newer = gen && latest.get(gen.family);
      const id = from.successor ?? (gen && newer && newer.minor > gen.minor ? newer.id : undefined);
      if (!id || id === from.model || from.picker?.disabled || (!from.lastListed && !from.tier && !from.successor)) return [];
      const to = row.models.find(m => m.model === id);
      const key = `${row.adapter}:${from.model}`, target = `${row.adapter}:${id}`;
      const pins: string[] = [], affected: string[] = [], preferred: string[] = [];
      for (const shape of SHAPES) {
        const entry = cfg.routing.map[shape];
        const pin = entry?.pin && `${entry.pin.via}:${entry.pin.model}`;
        if (pin === key) pins.push(shape);
        else if (entry?.prefer?.includes(key) || entry?.pool?.channels.includes(key) || fleet.sample().rows[shape].shares.some(s => s.key === key)) affected.push(shape);
        if (pin === target || (!pin && (entry?.prefer?.[0] === target || (entry?.pool?.mode === "ordered" && entry.pool.channels[0] === target)))) preferred.push(shape);
      }
      for (const role of ["judge", "consult"] as const) {
        const seat = `${cfg[role].adapter}:${cfg[role].model}`;
        if (seat === key) pins.push(role);
        if (seat === target) preferred.push(role);
      }
      for (const role of ["consult", "review"] as const) {
        if (cfg[role].prefer?.includes(key) && !pins.includes(role)) affected.push(role);
        if (cfg[role].prefer?.[0] === target && !preferred.includes(role)) preferred.push(role);
      }
      for (const role of ["judge", "review"] as const) {
        const seats = role === "judge" ? fleet.sample().judges : fleet.sample().reviewers;
        if (seats.some(s => s.key === key) && !pins.includes(role) && !affected.includes(role)) affected.push(role);
      }
      for (const p of activity?.pins ?? []) if (p.key === key) pins.push(`task ${p.task}`);
      const available = to?.retirement === "provider-retired" || to?.available === "hidden" || to?.available === "missing" || (!to && row.status === "listed")
        ? "unavailable" : row.age === "fresh" && to?.available === "listed" && (!to.blocked || to.picker && !to.picker.disabled) ? "listed" : "unknown";
      const workers = activity?.workers;
      const usage = workers ? `${workers.keys.includes(key) ? "used" : "no worker use"} in ${workers.run} (latest engagement, this checkout only)` : "unknown";
      const eligible = fleet.pools.worker.some(c => channelKey(c) === key) && from.probeAge === "fresh" && from.auth === "passed";
      const action = available === "unavailable" ? "Successor unavailable; do not switch."
        : available === "unknown" ? "Listing unknown; refresh before verifying."
          : to?.picker?.restriction ? `${to.picker.restriction}. Keep current assignments; review your rules before any check.`
          : to?.picker && !qualified.has(target) ? `Preview one access check in Fleet → See new models. Check effort and role requirements separately. Saved assignments stay put.`
          : qualified.has(target) ? `Worker challenge passed for ${target}; not a routing grant. Check classification, doctor and tkr fleet policy before switching.`
          : `Verify ${target} independently.${!to?.tier ? " Evaluate before classifying; a scoped doctor call requires a configured model." : ""} Only after qualification and approval: make it primary on eligible unpinned lines; ${eligible ? `keep ${key}` : `keep ${key} only if eligible`} on standby outside normal rotation.`;
      return [{ from: key, to: target, basis: from.successor ? "provider successor" : "newer same-family candidate", available,
        preferred, affected, protectedPins: pins, usage, action }];
    });
  });
}

export function inventoryView(inventory: Inventory, fleet: FleetModel, activity?: Activity, qualified: ReadonlySet<string> = new Set()) {
  const roles = new Map<string, string[]>();
  for (const [role, seats] of Object.entries(fleet.pools)) for (const seat of seats) {
    const k = channelKey(seat);
    roles.set(k, [...(roles.get(k) ?? []), role]);
  }
  const steps: string[] = [];
  const fresh = inventory.adapters.some(row => row.models.some(m => m.auth === "passed" && m.probeAge === "fresh" && !m.blocked));
  if (!fresh && !inventory.probes.length) steps.push("Check CLI installation, model configuration and the expected account before probing.");
  if (inventory.probes.length) steps.push("Check account and billing. Only authorize needed doctor probes if you accept the cost.");
  if (fresh) steps.push("Compare eligible teams with tkr fleet recommend balanced. Preview successor challenges with tkr fleet qualify --auto --preview (no grants).");
  steps.push("Inspect tkr fleet policy before changes. Preview the actual request with tkr do --preview; no policy enrollment required.");
  return { ...inventory, steps, adapters: inventory.adapters.map(row => ({ ...row, models: row.models.map(m => ({ ...m,
    qualification: qualified.has(`${row.adapter}:${m.model}`) ? "worker-passed" : m.qualification,
    routableFor: roles.get(`${row.adapter}:${m.model}`) ?? [] })) })), succession: succession(inventory, fleet, activity, qualified),
    next: inventory.listingRefresh ?? "tkr fleet scan", probeCommand: probePreview(inventory.probes) };
}
export function inventoryText(view: ReturnType<typeof inventoryView>, full: boolean): string {
  const lines = ["INVENTORY · local checks only · tkr fleet scan for details · tkr fleet sync for probe preview"];
  for (const binary of view.unsupported) lines.push(`${binary}: found on PATH, unsupported — no adapter`);
  for (const row of view.adapters) {
    if (!full && row.cli === "absent" && !row.at && !row.checkedAt && !row.models.some(m => m.probedAt || m.hints.length)) continue;
    const version = [row.previousVersion, row.cliVersion].filter(Boolean).join(" → ");
    const cache = row.cacheClientVersion ? ` · cache client ${row.priorClientVersion && row.priorClientVersion !== row.cacheClientVersion ? `${row.priorClientVersion} → ` : ""}${row.cacheClientVersion}` : "";
    lines.push(`${row.adapter}: PATH ${row.cli ?? "unchecked"}${version ? ` · doctor ${version}` : ""}${cache} · listing ${row.status}${row.at ? ` · last good ${row.source} ${row.at} (${row.age})` : ""}${row.roles.length === 1 ? " · worker only" : ""}`);
    if (row.picker?.reason) lines.push(`  ${row.picker.reason}`);
    if (row.recovery) lines.push(`  ${row.recovery}`);
    if (full) {
      const c = row.capabilities;
      lines.push(`  Offline listing: ${c.offlineListing ?? "none"} · prior doctor fallback · doctor listing: ${c.doctorListing ? "supported" : "unsupported"} · scoped probe: ${c.scopedProbe ? "supported" : "unsupported"} · roles: ${row.roles.join("/")}`);
      for (const s of row.metadata) lines.push(`  ${s.source} (${s.kind}): ${s.status} · ${s.count} hints${s.at ? ` · file ${s.at} (${s.age})` : ""}`);
    } else {
      const hints = row.models.filter(m => !m.lastListed && m.hints.length);
      if (hints.length) lines.push(`  Model hints (not listings): ${hints.slice(0, 5).map(m => m.model).join(", ")}${hints.length > 5 ? ` and ${hints.length - 5} more` : ""} · tkr fleet scan for details`);
    }
    for (const m of row.models) {
      if (!full && !m.advertised && m.qualification !== "worker-passed" && !m.recovery && !m.newlyListed && !m.drift && m.available !== "missing" && m.available !== "conflicting" && !m.blocked && !m.retiresAt && !(m.lastListed && (!m.tier || m.auth === "unprobed"))) continue;
      lines.push(`  ${m.model}: ${m.newlyListed ? "new · " : ""}${m.available}${m.hints.length ? ` · hint: ${m.hints.join(", ")}` : ""}${m.available === "conflicting" ? " (stale listing omits a newer direct positive)" : ""}${m.available === "unknown" && m.lastListed ? " (previously listed)" : ""} · ${m.auth}${m.probedAt ? ` ${m.probeAge} (${m.probedAt})` : ""} · ${m.tier ?? "unclassified"}${m.qualification === "worker-passed" ? " · worker challenge passed (not a grant)" : ""} · ${m.score ?? "no score"} · ${m.routableFor.join("/") || "not routed"}${m.drift ? ` · alias drift ${m.drift.from} → ${m.drift.to}` : ""}${m.retiresAt ? ` · ${m.retirement} ${m.retiresAt}` : m.retirement === "none recorded" ? " · no retirement recorded" : ""}`);
      if (m.advertised) lines.push(`    ${m.model} → ${m.advertised} (${row.picker?.provider} catalog, not an access check)${m.aliasMoved ? "; differs from last check" : ""}`);
      if (m.picker) lines.push(`    Claude Code: ${m.picker.section}${m.picker.disabled ? " · disabled" : ""}${m.picker.restriction ? " · " + m.picker.restriction : ""}${m.picker.effort ? " · default effort " + m.picker.effort : ""}`);
      if (m.recovery) lines.push(`    ${m.recovery.kind} signal from doctor: ${m.recovery.action}${m.recovery.probeCommand ? ` After approval (may spend): ${m.recovery.probeCommand}` : ""}`);
    }
  }
  for (const s of view.succession) {
    lines.push(`${s.from} → ${s.to}: ${s.basis} (${s.available}); usage: ${s.usage}.`,
      `  Affected lines: ${s.affected.join(", ") || "none"}; pins unchanged: ${s.protectedPins.join(", ") || "none"}; successor already preferred: ${s.preferred.join(", ") || "none"}.`, `  ${s.action}`);
  }
  if (view.listingRefresh) lines.push(view.listingRefresh);
  if (full) lines.push(view.probeCommand ? `Preview only · ${view.probes.length} paths. To authorize spending (doctor may retry): ${view.probeCommand}` : "No targeted probes suggested.");
  if (full) lines.push(...view.steps.map(step => `Next: ${step}`));
  return lines.map(clean).join("\n");
}
