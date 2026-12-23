// Claude Code's *picker*, not a list of all callable IDs. An omitted version is
// unknown. Never scan the directory, read conversations or use another account.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { TickmarkrConfig } from "../config/config.js";
import { disallowedBy } from "../route/preference.js";
import { readLocalObject } from "./discovery-sources.js";

const uuid = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
const owner = z.object({ oauthAccount: z.object({ accountUuid: uuid, organizationUuid: uuid }) });
const id = z.string().regex(/^claude-[a-z]{2,20}-\d{1,3}(?:-\d{1,8}){0,2}$/);
// Display metadata, not a list of supported invocation flags. One new label
// must not hide the other releases. Keep the grammar bounded and shell-free.
const effort = z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/);
const runtime = z.object({ default_effort: effort.optional(), effort_levels: z.array(effort).max(10).optional(),
  max_input_tokens: z.number().int().positive().optional() });
const row = z.object({ id, section: z.enum(["main", "overflow", "deprecated"]), disabled: z.boolean().optional(),
  runtime: runtime.optional(), min_claude_code_version: z.string().regex(/^\d+\.\d+\.\d+$/).optional() });
// Only advertise an alias whose provider target names the very same family.
// This does not extend admission, access-check or automatic challenge support.
const family = z.string().regex(/^[a-z]{2,20}$/);
const mapping = z.object({ default: id, per_provider: z.record(z.string(), id).optional() });
const schema = z.object({ version: z.literal(2), fetchedAt: z.number().int().positive(), staleAt: z.number().int().positive(),
  catalog: z.object({ surface: z.literal("cc"), config: z.object({ id: z.literal("cc"), models: z.array(row).min(1).max(256),
    provider_alias_targets: z.record(z.string(), mapping).optional() }) }) });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const root = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
function directory(dir: string) {
  const s = lstatSync(dir, { throwIfNoEntry: false });
  return s?.isDirectory() && s.uid === process.getuid?.() && !(s.mode & 0o022);
}

// Match the CLI's v2 namespace, not the newest mtime or just an organization.
// Only the digest is used for evidence binding. Never log either identifier.
function account() {
  const dir = root();
  if (!isAbsolute(dir) || !directory(dir) || (process.env.VITEST && !process.env.CLAUDE_CONFIG_DIR)) return;
  const file = join(process.env.CLAUDE_CONFIG_DIR ? dir : homedir(), ".claude.json");
  const read = owner.safeParse(readLocalObject(file, 8_000_000)?.data);
  if (!read.success) return;
  const { accountUuid, organizationUuid } = read.data.oauthAccount;
  return { file: `${organizationUuid}-${sha(accountUuid).slice(0, 12)}-cc.json`, stamp: sha(`${organizationUuid}:${accountUuid}`) };
}
export function claudeAccountStamp() {
  try { return account()?.stamp; } catch { return; }
}

// When proposing a new explicit version, do not work around the operator's
// exclusion of the short family name. An alias *allow* never admits a new ID.
export function claudeRestriction(cfg: TickmarkrConfig, model: string) {
  const adapter = "claude-code", name = model.split("-")[1];
  const exact = disallowedBy({ adapter, model }, cfg.routing, "worker");
  const familyRule = name && disallowedBy({ adapter, model: name, identity: model }, cfg.routing, "worker");
  if (familyRule && familyRule.by === "deny") return `Excluded by ${familyRule.entry}`;
  if (exact) return exact.by === "deny" ? `Excluded by ${exact.entry}` : "Outside your allowed worker list";
  const tier = cfg.tiers[adapter], option = tier?.modelOverrides?.[model];
  if ((option?.channel ?? tier?.channel) !== "sub" || (option?.vendor ?? tier?.vendor) !== "anthropic") return "Requires an Anthropic subscription profile";
  return undefined;
}

const providers = { CLAUDE_CODE_USE_BEDROCK: "bedrock", CLAUDE_CODE_USE_VERTEX: "vertex", CLAUDE_CODE_USE_FOUNDRY: "foundry",
  CLAUDE_CODE_USE_ANTHROPIC_AWS: "anthropic_aws", CLAUDE_CODE_USE_MANTLE: "mantle" };
function provider(dir: string, proxy: boolean) {
  const path = join(dir, "settings.json");
  const settings = lstatSync(path, { throwIfNoEntry: false }) ? readLocalObject(path, 2_000_000)?.data : {};
  if (!settings || settings.apiKeyHelper) return;
  const vars = z.record(z.string(), z.string()).safeParse(settings.env ?? {});
  if (!vars.success) return;
  const env = { ...vars.data, ...process.env };
  const names = Object.entries(providers).filter(([flag]) => env[flag] && !/^(0|false)$/i.test(env[flag]!)).map(([,name]) => name);
  if (proxy || env.ANTHROPIC_BASE_URL) names.push("gateway");
  if (names.length > 1 || env.CLAUDE_CODE_OAUTH_TOKEN_FD || env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_USE_CUSTOM_PROVIDER) return;
  if (Object.keys(env).some(k => /^(?:ANTHROPIC_DEFAULT_\w+_MODEL|CLAUDE_CODE_\w+_MODEL_OVERRIDE)$/.test(k) && env[k])) return;
  return names[0] ?? "default";
}

export interface ClaudeListing {
  status: "current" | "stale" | "unavailable" | "provider";
  reason?: string;
  at?: string;
  until?: number;
  provider?: string;
  models: Map<string, z.infer<typeof row>>;
  aliases: Map<string, string>;
}
export function claudeCatalog(now: number, proxy = false): ClaudeListing {
  const empty = (reason: string): ClaudeListing => ({ status: "unavailable", reason, models: new Map(), aliases: new Map() });
  const refresh = "Open Claude Code, check /model under the right account, then reopen Fleet.";
  try {
    const active = account(), dir = root();
    if (!active) return empty(`No matching Claude account. ${refresh}`);
    const source = provider(dir, proxy);
    if (!source) return empty("Cannot match the active Claude provider to the signed-in catalog. Check settings and /model.");
    const cache = join(dir, "cache"), folder = join(cache, "model-catalog");
    if (!directory(cache) || !directory(folder)) return empty(refresh);
    const data = schema.safeParse(readLocalObject(join(folder, active.file), 2_000_000)?.data);
    if (!data.success) return empty(`No readable Claude Code catalog. ${refresh}`);
    const { fetchedAt, staleAt, catalog: { config } } = data.data;
    if (fetchedAt > now || staleAt <= fetchedAt || new Set(config.models.map(m => m.id)).size !== config.models.length) return empty(refresh);
    const at = new Date(fetchedAt).toISOString();
    if (staleAt <= now || now - fetchedAt > 86_400_000) return { ...empty(`Claude's model list expired. ${refresh}`), status: "stale", at };
    const models = new Map(config.models.map(m => [m.id, m]));
    const aliases = new Map<string, string>();
    for (const [alias, map] of Object.entries(config.provider_alias_targets ?? {})) {
      const to = source === "default" ? map.default : map.per_provider?.[source];
      if (to && family.safeParse(alias).success && to.startsWith(`claude-${alias}-`)) aliases.set(alias, to);
    }
    // A cross-provider mapping is useful advice, not that endpoint's listing.
    if (source !== "default") return { ...empty("Provider-specific aliases only. Confirm access with that provider."), status: "provider", at, provider: source, aliases };
    return { status: "current", at, until: staleAt, provider: source, models, aliases };
  } catch { return empty(refresh); }
}
