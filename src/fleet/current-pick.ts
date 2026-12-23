import { discoverChannels, INIT_DOCTOR_REUSE_MS } from "../adapters/registry.js";
import { channelKey, type WorkerAdapter } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import { disallowedBy, type PreferenceRole } from "../route/preference.js";
import type { inspectFleet } from "./inventory.js";

// A postcondition on the actual pick, never a second router. In particular a
// judge pin can be selected outside the role pool. A listing cannot admit it.
export function currentPick(family: string, pick: { adapter: string; model: string }, role: PreferenceRole,
  cfg: TickmarkrConfig, adapters: WorkerAdapter[], inspection: ReturnType<typeof inspectFleet>) {
  const { inventory, health } = inspection;
  const [adapter, alias] = family.split(":");
  const row = inventory.adapters.find(a => a.adapter === adapter);
  const identity = row?.models.find(m => m.model === alias)?.advertised;
  const target = row?.models.find(m => m.model === identity);
  if (adapter !== "claude-code" || row?.picker?.status !== "current" || !identity || !target?.picker ||
      target.available !== "listed" || target.picker.disabled || target.blocked) {
    return `No current, enabled target for ${family}. Check Claude Code /model and tickmarkr fleet sync.`;
  }
  if (pick.adapter !== adapter || (pick.model !== identity && pick.model !== alias)) {
    return `${family} currently points to ${identity}, but Fleet picked ${channelKey(pick)}. Review ${role} preferences and pins; nothing changed.`;
  }
  const selected = row.models.find(m => m.model === pick.model);
  const h = health[adapter];
  const verdict = h?.modelAuth?.[pick.model];
  const contrary = [verdict?.identity, h?.modelIdentities?.[pick.model], selected?.identity]
    .some(id => id !== undefined && id !== identity);
  // Cache age also includes unrelated probes. Check this model's own clock,
  // account/CLI context and observed identity. No legacy unbound positives.
  if (row.cli === "absent" || !verdict?.context || verdict.failure || verdict.cause || contrary ||
      selected?.blocked || selected?.auth !== "passed" || selected.probeAge !== "fresh" ||
      !selected.probedAt || Date.parse(inventory.asOf) - Date.parse(selected.probedAt) >= INIT_DOCTOR_REUSE_MS ||
      (pick.model === alias && verdict.identity !== identity)) {
    return `No fresh matching doctor check for ${channelKey(pick)} → ${identity}. Preview tickmarkr doctor --probe-preflight --model ${channelKey(pick)}.`;
  }
  if (disallowedBy({ adapter, model: alias, identity }, cfg.routing, role)?.by === "deny" ||
      !discoverChannels(cfg, adapters, health, role).some(c => channelKey(c) === channelKey(pick))) {
    return `${channelKey(pick)} is not eligible for ${role}. Check role and vendor restrictions.`;
  }
  return { family, identity, catalogAt: row.picker.at, probedAt: selected.probedAt,
    defaultEffort: target.picker.effort, effortLevels: target.picker.levels };
}
