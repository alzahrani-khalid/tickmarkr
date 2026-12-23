import { z } from "zod";
import { CLAUDE_ALIAS_IDENTITY_STAMPS } from "../adapters/claude-code.js";
import { adapterBinary, CANDIDATE_CLI_CATALOG, invalidConfiguredModels, offlineAdapters, probeAll, probeScope, readDoctor, PREFERENCE_ROLES } from "../adapters/registry.js";
import { seatRoleRefusal } from "../adapters/seat-permissions.js";
import { type AuthHealth, INVENTORY_BLOCKS, type WorkerAdapter } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import { disallowedBy, observedIdentity, observedSeat } from "../route/preference.js";
import { claudeCatalog, claudeRestriction } from "./claude-catalog.js";
import { capabilities, recovery } from "./discovery-report.js";
import { inventoryId as valid, localMetadata } from "./discovery-sources.js";
import { accessReceiptFor, cliObservation, codexObservation, executable, observationContext } from "./observations.js";

type Health = Record<string, AuthHealth>;
export const STALE_DAYS = 3;
const ids = (v: unknown): string[] => Array.isArray(v) ? v.filter(valid) : [];
const probeTimestamp = z.iso.datetime({ offset: true });
const time = (v: unknown): string | undefined => typeof v === "string" && probeTimestamp.safeParse(v).success && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined;
const version = (v: unknown) => typeof v === "string" ? /\b\d+\.\d+(?:\.\d+)?\b/.exec(v)?.[0] : undefined;
export function freshness(at: string | undefined, now: number) {
  if (!at || !time(at) || Date.parse(at) > now) return "unknown";
  return now - Date.parse(at) > STALE_DAYS * 86_400_000 ? "stale" : "fresh";
}
function listing(models: unknown, timestamp: unknown, now: number) {
  const at = time(timestamp);
  if (at && Date.parse(at) <= now && Array.isArray(models) && models.length && models.every(valid)) return { models: ids(models), at };
  return undefined;
}
const context = (id: string, cli: string | undefined, cfg: TickmarkrConfig) => observationContext(id, cli, id === "claude-code" ? cfg.cliproxy?.baseUrl : undefined);

// Called by doctor only, before its scoped merge. An unselected sibling never
// inherits the selected path's context, timestamp, identity or probe result.
export function stampDoctor(cfg: TickmarkrConfig, adapters: WorkerAdapter[], health: Health, prior: Health | null,
  scope: { adapter: string; model: string }[], now = Date.now()): void {
  for (const a of adapters) {
    const h = health[a.id], bin = adapterBinary(a);
    if (!h || !bin) continue;
    const key = context(a.id, executable(bin), cfg);
    const old = prior?.[a.id], compatible = old?.observation?.context === key;
    const previousAliases: Record<string, string> = {};
    for (const { adapter, model } of scope) {
      if (adapter !== a.id) continue;
      const v = h.modelAuth?.[model];
      if (!v) continue;
      const priorVerdict = old?.modelAuth?.[model];
      if (v.probeError) {
        // The probe runner can copy the old authed bit onto an error. Carry
        // only a bound prior verdict, with its own original clock, or fail closed.
        h.modelAuth![model] = compatible && priorVerdict?.authed && priorVerdict.context === key
          ? { ...priorVerdict, probeError: v.probeError }
          : { authed: false, probeError: v.probeError, probedAt: v.probedAt, context: key };
      } else v.context = key;
      const previous = compatible && observedIdentity(prior, adapter, model);
      if (previous && v.identity && v.identity !== previous) previousAliases[model] = previous;
    }
    // Previously recorded version text is never copied verbatim.
    const priorListing = compatible ? old?.observation?.lastListing : undefined;
    const lastListing = (compatible && old?.modelListing?.status === "succeeded" ? listing(old.models, old.modelsDetectedAt, now) : undefined)
      ?? listing(priorListing?.models, priorListing?.at, now);
    h.observation = { context: key, at: new Date(now).toISOString(), previousVersion: version(old?.version), lastListing, previousAliases };
  }
}

export function inspectFleet(repo: string, cfg: TickmarkrConfig, adapters: WorkerAdapter[], raw: Health | null, now = Date.now(), scan = false) {
  const health = { ...raw };
  const scope = new Set(probeScope(cfg, {}, raw).map(c => `${c.adapter}:${c.model}`));
  const probes: string[] = [];
  const rows = adapters.map(a => {
    const adapter = a.id, bin = adapterBinary(a);
    const cli = bin ? cliObservation(bin, scan, now) : undefined;
    const h = raw?.[adapter];
    const key = context(adapter, cli?.fingerprint ?? undefined, cfg);
    const changed = !!h?.observation && h.observation.context !== key;
    const local = adapter === "codex" ? codexObservation(repo, cli?.fingerprint ?? undefined, scan, now) : undefined;
    const doctor = !changed && (!h?.modelListing || h.modelListing.status === "succeeded") ? listing(h?.models, h?.modelsDetectedAt, now) : undefined;
    const prior = !changed ? h?.observation?.lastListing : undefined;
    const previous = listing(prior?.models, prior?.at, now);
    const doctorGood = doctor ?? previous;
    const metadata = localMetadata(adapter, now);
    const contract = capabilities(a, metadata.map(s => s.source));
    const catalog = adapter === "claude-code" && bin === "claude" ? claudeCatalog(now, !!cfg.cliproxy?.baseUrl) : undefined;
    const picker = catalog?.status === "current" ? catalog : undefined;
    const cache = local?.good;
    const useCache = cache && (!doctorGood || Date.parse(cache.at) >= Date.parse(doctorGood.at));
    const lastGood = useCache ? cache : doctorGood;
    const status = picker ? "listed" : local ? local.current && useCache ? "listed" : "failed"
      : changed ? "context-changed" : doctor ? "listed" : h?.modelListing || h?.modelsDetectedAt || previous ? "failed"
        : contract.doctorListing || adapter === "freehand" ? "not-checked" : "unsupported";
    const listed = new Set(ids(lastGood?.models));
    // A Claude picker is not a complete list. It has its own clock. Do not
    // turn omissions into absences, or carry older positives onto this clock.
    if (picker) {
      listed.clear();
      for (const [model, item] of picker.models) if (!item.disabled && item.section !== "deprecated") listed.add(model);
    }
    const baseline = useCache ? doctorGood : previous;
    const before = new Set(ids(baseline?.models));
    const known = new Set([...ids(doctorGood?.models), ...before, ...Object.keys(local?.seen ?? {})]);
    const hidden = new Set(ids(useCache ? cache.hidden : !changed ? h?.modelsHidden : undefined));
    if (picker) for (const item of picker.models.values()) if (!listed.has(item.id)) hidden.add(item.id);
    const configured = cfg.tiers[adapter]?.models ?? {};
    const paths = new Set([...listed, ...hidden, ...known, ...Object.keys(configured), ...Object.keys(h?.modelAuth ?? {})]);
    // Merge for display only, after computing every authoritative set. Neither
    // a hint nor its absence can create a listing, conflict, veto or probe.
    const hints = new Map<string, string[]>();
    const hint = (source: string, models: string[]) => {
      for (const id of new Set(models)) hints.set(id, [...(hints.get(id) ?? []), source]);
    };
    if (!changed && !doctor) hint("doctor-undated-or-partial", ids(h?.models));
    if (!changed) hint("doctor-servable", ids(h?.servable));
    for (const s of metadata) hint(s.source, s.models);
    const all = new Set([...paths, ...hints.keys(), ...(catalog?.aliases.keys() ?? [])]);
    const cliVersion = version(h?.version), previousVersion = version(h?.observation?.previousVersion);
    const source = picker ? "claude-catalog" : useCache ? "codex-cache" : lastGood ? "doctor" : undefined;
    const at = time(picker?.at ?? lastGood?.at), age = freshness(at, now);
    const veto = new Set(h?.[INVENTORY_BLOCKS]);
    // A path rejected by the display grammar must not bypass a context veto.
    for (const id of Object.keys(configured)) if (!valid(id) && (changed || (h?.modelAuth?.[id]?.context && h.modelAuth[id].context !== key))) veto.add(id);
    const doctorExcluded = new Set(invalidConfiguredModels(cfg, adapter, h));
    const currentNotices = contract.providerNotices && status === "listed" && age === "fresh" && (useCache ? !!local?.fetchedAt : !!doctor);
    const providers = new Set([...listed].map(id => id.split("/")[0]));
    const models = [...all].filter(valid).map(model => {
      const verdict = h?.modelAuth?.[model], probedAt = time(verdict?.probedAt);
      const mismatch = changed || (!!verdict?.context && verdict.context !== key);
      const entry = picker?.models.get(model), advertised = catalog?.aliases.get(model);
      const restricted = entry ? claudeRestriction(cfg, model) : undefined;
      const auth = mismatch && verdict ? "context-changed" : !verdict ? "unprobed" : verdict.probeError ? "inconclusive" : verdict.authed === true ? "passed" : "failed";
      const probeAge = mismatch ? "unknown" : freshness(probedAt, now);
      const inList = listed.has(model);
      // FreeHand may have succeeded for one provider and failed for another.
      const namespace = adapter !== "freehand" || providers.has(model.split("/")[0]);
      const listing = !paths.has(model) || status !== "listed" ? "unknown" : inList ? "listed" : hidden.has(model) ? "hidden" : namespace && !picker ? "missing" : "unknown";
      const cacheNotice = useCache && Object.hasOwn(cache.retirements, model);
      const notice = cacheNotice ? cache.retirements[model] : !changed ? h?.modelRetirements?.[model] : undefined;
      const noticeAt = time(notice?.retiresAt);
      // Keep a prior safety veto without presenting stale, contradictory or
      // partial evidence as a current provider declaration.
      const current = currentNotices && !mismatch && inList !== hidden.has(model);
      const reliable = current && (!useCache || cacheNotice);
      const retiresAt = reliable ? noticeAt : undefined;
      const successor = current ? useCache ? cache.successors[model] : notice?.successor : undefined;
      const retired = !!noticeAt && Date.parse(noticeAt) <= now;
      const identity = observedIdentity(raw, adapter, model);
      const was = h?.observation?.previousAliases?.[model] ?? (adapter === "claude-code" ? CLAUDE_ALIAS_IDENTITY_STAMPS[model as keyof typeof CLAUDE_ALIAS_IDENTITY_STAMPS] : undefined);
      const moved = advertised && valid(identity) && identity !== advertised;
      // An advertised target is not a new observed identity. Keep the previous
      // doctor's historical drift separate from current release information.
      const drift = !advertised && valid(was) && valid(identity) && was !== identity ? { from: was, to: identity } : undefined;
      const path = `${adapter}:${model}`;
      const aliasBlocked = picker && advertised && (!listed.has(advertised) || PREFERENCE_ROLES.every(role =>
        !!disallowedBy({ adapter, model, identity: advertised }, cfg.routing, role)));
      const relevant = !aliasBlocked && /^[a-z0-9-]+$/.test(adapter) && scope.has(path) && PREFERENCE_ROLES.some(role => {
        if (seatRoleRefusal(adapter, role) || disallowedBy(observedSeat(raw, adapter, model), cfg.routing, role)) return false;
        if (advertised && disallowedBy({ adapter, model, identity: advertised }, cfg.routing, role)) return false;
        if (entry && disallowedBy({ adapter, model: model.split("-")[1], identity: model }, cfg.routing, role)?.by === "deny") return false;
        return true;
      });
      // A stale Codex omission cannot countermand a strictly newer direct success.
      // Withhold only this inventory veto; never add to the doctor's list or role pools.
      const conflict = listing === "missing" && useCache && age === "stale" && local?.fetchedAt && probedAt
        && probeTimestamp.safeParse(verdict?.probedAt).success && Date.parse(local.fetchedAt) < Date.parse(probedAt)
        && probeAge === "fresh" && auth === "passed" && !verdict?.failure && !verdict?.cause && (!identity || identity === model)
        && !retired && Object.hasOwn(configured, model) && h?.installed && h.authed && !doctorExcluded.has(model)
        && (!h.servable || h.servable.includes(model));
      const available = conflict ? "conflicting" : listing;
      // Do not resurrect a previously excluded seat simply because a later
      // listing failed. Retain only a dated, pre-existing absence, not a new one.
      const retainedAbsence = status === "failed" && !!lastGood && !inList && namespace
        && (useCache || (!!probedAt && !!at && Date.parse(at) >= Date.parse(probedAt)));
      const undatedOmission = !lastGood && !!local?.undated && !local.undated.has(model);
      const unavailable = available === "hidden" || available === "missing" || retainedAbsence || undatedOmission;
      // One role's exclusion must not become a global veto. A catalog also
      // cannot revive a previously configured channel in a changed context.
      const obsolete = mismatch && (!entry || !!verdict || Object.hasOwn(configured, model));
      const aliasConflict = !!aliasBlocked || !!(advertised && (moved || verdict?.authed && !identity));
      const unavailablePath = unavailable && (known.has(model) || hidden.has(model) || verdict?.authed === true);
      const blocked = aliasConflict || veto.has(model) || (paths.has(model) && (obsolete || retired || unavailablePath));
      if (blocked) veto.add(model);
      if (mismatch && verdict) {
        const current = health[adapter];
        health[adapter] = { ...current, modelAuth: { ...current.modelAuth, [model]: { authed: false, probedAt: probedAt ?? "", reason: "context changed" } } };
      }
      if (relevant && !retired && !unavailable && (cli?.fingerprint || h?.installed) &&
          (probeAge !== "fresh" || auth === "unprobed" || auth === "inconclusive" || drift || moved || (advertised && !identity) || (cli?.state === "changed" && !verdict?.context))) probes.push(path);
      const fact = mismatch || !paths.has(model) ? undefined : h?.modelFacts?.[model];
      const canRetry = contract.scopedProbe && relevant && !blocked && !unavailable && !doctorExcluded.has(model) && !!(cli?.fingerprint || h?.installed);
      const retry = mismatch ? undefined : recovery(verdict, path, canRetry);
      const firstSeen = time(local?.seen[model]);
      const check = entry && inList ? accessReceiptFor(key, model).prior : undefined;
      const access = check && freshness(check.at, now) === "fresh" && (!probedAt || Date.parse(probedAt) < Date.parse(check.at)) ? check.state : undefined;
      return { model, available,
        ...(entry && { picker: { section: entry.section, disabled: !inList, restriction: restricted, access, checkedAt: check?.at,
          effort: entry.runtime?.default_effort, levels: entry.runtime?.effort_levels,
          maxInput: entry.runtime?.max_input_tokens, minVersion: entry.min_claude_code_version } }),
        ...(advertised && { advertised, aliasMoved: !mismatch && !!moved }), hints: hints.get(model) ?? [], recovery: retry, lastListed: inList, firstSeen, newlyListed: !picker && status === "listed" && inList && (!!firstSeen && now - Date.parse(firstSeen) <= 30 * 86_400_000 || (!!baseline && !before.has(model))),
        auth, authSource: verdict ? "doctor" : undefined, probedAt, probeAge, identity: !mismatch && valid(identity) ? identity : undefined, drift: mismatch ? undefined : drift, blocked,
        tier: configured[model] ?? null, score: fact?.as === (identity ?? model) && Number.isFinite(fact?.score) ? fact.score : null,
        qualification: "unknown", usage: "unknown", retirement: retiresAt ? retired ? "provider-retired" : "scheduled" : reliable && notice === null ? "none recorded" : "unknown",
        retiresAt, successor: valid(successor) ? successor : undefined };
    });
    if (h && veto.size) health[adapter] = { ...health[adapter], [INVENTORY_BLOCKS]: veto };
    return { adapter, ...(catalog && { picker: { status: catalog.status, reason: catalog.reason, at: catalog.at, provider: catalog.provider } }),
      capabilities: contract, metadata: metadata.map(({ models, ...s }) => ({ ...s, age: freshness(s.at, now), count: models.length })),
      cli: cli?.state, cliSource: "PATH", lastCliChangeAt: cli?.priorAt,
      recovery: !changed && h?.installed && h.authed === false ? "Check this CLI's account and provider access before any scoped doctor retry." : undefined,
      adapterAuth: changed || !h ? "unknown" : h.authed ? "reported" : "not authenticated", cliVersion, previousVersion: cliVersion !== previousVersion ? previousVersion : undefined,
      cacheClientVersion: cache?.clientVersion, priorClientVersion: local?.previous?.clientVersion, checkedAt: time(h?.observation?.at),
      roles: PREFERENCE_ROLES.filter(role => !seatRoleRefusal(adapter, role)), status, source, at, age, models };
  });
  const unsupported = CANDIDATE_CLI_CATALOG.filter(b => !adapters.some(a => adapterBinary(a) === b) && executable(b));
  const listingRefresh = rows.some(a => a.models.some(m => m.available === "conflicting"))
    ? "Open Codex online with the same account and endpoint, check /model, then run tkr fleet scan once models_cache.json fetched_at advances."
    : undefined;
  return { health, inventory: { asOf: new Date(now).toISOString(), adapters: rows, unsupported, probes, listingRefresh } };
}
export type Inventory = ReturnType<typeof inspectFleet>["inventory"];

export async function routingEvidence(repo: string, cfg: TickmarkrConfig, adapters: WorkerAdapter[]) {
  const cached = readDoctor(repo);
  const raw = cached ?? await probeAll(offlineAdapters(adapters).filter(a => !adapterBinary(a)));
  return { cached, ...inspectFleet(repo, cfg, adapters, raw) };
}
