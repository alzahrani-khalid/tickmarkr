import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { claudeBaseUrl, claudeCode } from "../adapters/claude-code.js";
import { codex } from "../adapters/codex.js";
import { adapterBinary, invalidConfiguredModels, offlineAdapters } from "../adapters/registry.js";
import { seatRoleRefusal } from "../adapters/seat-permissions.js";
import { type AuthHealth, INVENTORY_BLOCKS, type WorkerAdapter } from "../adapters/types.js";
import type { TickmarkrConfig } from "../config/config.js";
import { disallowedBy, observedSeat } from "../route/preference.js";
import { claudeAccountStamp, claudeCatalog, claudeRestriction } from "./claude-catalog.js";
import { freshness, type Inventory } from "./inventory.js";
import { codexObservation, executable, observationContext } from "./observations.js";
import { type Binding, digest } from "./qualification-receipts.js";

// No floating aliases, provider paths, effort suffixes or arbitrary CLI flags.
// The automatic subset is narrower still: same major and exact variant.
const GPT = /^gpt-([1-9]\d{0,2})(?:\.(0|[1-9]\d{0,2}))?(?:-(astra|sol|luna|terra|codex|mini|nano))?$/;
const CLAUDE = /^claude-(?:opus|haiku|sonnet|fable|mythos)-\d+(?:-\d+){0,2}$/;
const timestamp = z.iso.datetime({ offset: true });
const fresh = (at: string | undefined, now: number) => timestamp.safeParse(at).success && freshness(at, now) === "fresh";

export interface Target {
  key: string;
  adapter: WorkerAdapter;
  binding: Binding;
  automatic: boolean;
  successor: boolean;
  needsPaidConsent: boolean;
}

function newer(model: string, configured: string[]) {
  const next = GPT.exec(model);
  if (!next?.[2]) return false;
  return configured.some(id => {
    const old = GPT.exec(id);
    return old && old[1] === next[1] && old[3] === next[3] && Number(old[2] ?? 0) < Number(next[2]);
  });
}

function accountBound(id: string) {
  const env = process.env, openai = id === "codex";
  const home = openai ? env.CODEX_HOME || join(homedir(), ".codex") : env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  if (!isAbsolute(home)) return false;
  if (env.TICKMARKR_FLEET_ACCOUNT?.trim() || (openai ? env.CODEX_API_KEY || env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN)) return true;
  try { return statSync(join(home, openai ? "auth.json" : ".credentials.json")).isFile(); }
  catch { return false; } // opaque accounts need a non-secret operator label
}

/** Evidence paths, NOT grants. A new listed Codex id can be challenged
 * before classification or doctor. A negative or stale probe is not absence. */
export function targets(repo: string, cfg: TickmarkrConfig, adapters: WorkerAdapter[], health: Record<string, AuthHealth> | null,
  inventory: Inventory, now: number): Target[] {
  if (!fresh(inventory.asOf, now)) return [];
  const root = realpathSync(repo), s = statSync(root), checkout = digest([root, s.dev, s.ino]);
  const out: Target[] = [];
  for (const row of inventory.adapters) {
    const id = row.adapter;
    if (id !== "codex" && id !== "claude-code") continue;
    const native = id === "codex" ? codex : claudeCode;
    const matches = adapters.filter(a => a.id === id), adapter = matches[0];
    if (matches.length !== 1 || inventory.adapters.filter(a => a.adapter === id).length !== 1) continue;
    if (adapter !== native && !offlineAdapters([adapter]).length) continue; // never execute a declarative drive
    const binary = adapterBinary(adapter);
    if (!binary || binary !== adapterBinary(native) || adapter.vendor !== native.vendor || seatRoleRefusal(id, "worker") || !row.roles.includes("worker")) continue;
    const cli = executable(binary), tier = cfg.tiers[id], h = health?.[id];
    const picker = id === "claude-code" && row.source === "claude-catalog" ? claudeCatalog(now, !!cfg.cliproxy?.baseUrl) : undefined;
    if (picker && (picker.status !== "current" || picker.at !== row.at)) continue;
    if (!tier || !cli || row.cli === "absent" || !(accountBound(id) || (picker && claudeAccountStamp()))) continue;
    const context = observationContext(id, cli, id === "claude-code" ? cfg.cliproxy?.baseUrl : undefined);
    const staleContext = h?.observation && h.observation.context !== context;
    if (h && !(picker && staleContext) && (h.installed !== true || h.authed !== true || staleContext)) continue;
    if (h && [h.modelAuth, h.modelBilling, h.modelIdentities].some(v => v !== undefined && (!v || typeof v !== "object" || Array.isArray(v)))) continue;
    const listed = row.status === "listed" && row.age === "fresh" && fresh(row.at, now);
    if (id === "claude-code" && (cfg.cliproxy?.baseUrl || claudeBaseUrl({ ...process.env }) || (!listed && row.status !== "unsupported" && row.status !== "not-checked"))) continue;
    const local = id === "codex" ? codexObservation(repo, cli, false, now) : undefined;
    if (local) {
      if (!listed || row.source !== "codex-cache" || !local.current || !fresh(local.fetchedAt, now)
        || Date.parse(row.at!) !== Date.parse(local.fetchedAt!)) continue;
      const ids = [...local.current.models, ...local.current.hidden];
      if (new Set(ids).size !== ids.length) continue;
    }
    const current = new Set(local?.current?.models);
    const invalid = new Set(invalidConfiguredModels(cfg, id, h));
    const apiEnv = id === "codex" ? process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL
      : process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
    const configured = Object.keys(tier.models).filter(model => !disallowedBy(observedSeat(health, id, model), cfg.routing, "worker"));
    for (const m of row.models) {
      const model = m.model, key = `${id}:${model}`, known = Object.hasOwn(tier.models, model);
      if (!(id === "codex" ? GPT : CLAUDE).test(model) || m.blocked || m.drift || m.retirement === "provider-retired"
        || (m.retiresAt && !(Date.parse(m.retiresAt) > now)) || (listed && (m.available !== "listed" || !m.lastListed))
        || (local && !current.has(model)) || h?.[INVENTORY_BLOCKS]?.has(model) || h?.modelsHidden?.includes(model)
        || (h?.servable && !h.servable.includes(model)) || disallowedBy(observedSeat(health, id, model), cfg.routing, "worker")) continue;
      const exactCheck = picker && m.picker?.access === "passed" && m.picker.checkedAt && fresh(m.picker.checkedAt, now)
        && picker.models.has(model) && !picker.models.get(model)?.disabled && picker.models.get(model)?.section !== "deprecated";
      if (picker && ((!known && !exactCheck) || (staleContext && !exactCheck) || claudeRestriction(cfg, model))) continue;
      const v = h?.modelAuth?.[model];
      if ([m.identity, v?.identity, h?.modelIdentities?.[model]].some(identity => identity !== undefined && identity !== model)) continue;
      if (v !== undefined) {
        if (invalid.has(model) || !v || v.authed !== true || v.probeError !== undefined || v.failure !== undefined || v.cause !== undefined
          || v.context !== context || !fresh(v.probedAt, now)
          || m.auth !== "passed" || m.probeAge !== "fresh" || !fresh(m.probedAt, now)) continue;
      } else if (!(local || exactCheck) || m.auth !== "unprobed") continue;
      if (!local && !known && !exactCheck) continue;
      const override = tier.modelOverrides?.[model];
      const vendor = override?.vendor ?? tier.vendor, billing = override?.channel ?? tier.channel;
      const observed = h?.modelBilling?.[model];
      if (!vendor || vendor !== native.vendor || (observed !== undefined && observed !== billing)) continue;
      const needsPaidConsent = billing === "api" || !!apiEnv;
      const successor = !!local && newer(model, configured);
      const binding: Binding = { checkout, adapter: id, model, identity: model, vendor, billing, executable: cli,
        context: digest([context, id === "claude-code" ? process.env.CLAUDE_CODE_OAUTH_TOKEN : undefined]), effort: override?.effort ?? null };
      out.push({ key, adapter, binding, successor, automatic: !needsPaidConsent && (known || successor) && (!picker || !!v), needsPaidConsent });
    }
  }
  return out.sort((a, b) => Number(b.successor) - Number(a.successor) || b.key.localeCompare(a.key, "en", { numeric: true }));
}
