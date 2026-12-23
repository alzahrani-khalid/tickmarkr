// Never source a login profile, invoke a binary or read credentials on Fleet open.
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";
import { readCodexModelsCache } from "../adapters/codex.js";
import { claudeAccountStamp } from "./claude-catalog.js";
import { inventoryId } from "./discovery-sources.js";


const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const host = () => [hostname(), process.platform, process.arch, process.getuid?.(), homedir()];
const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
function stamp(path: string): string | undefined {
  try {
    const s = statSync(path);
    if (s.isFile()) return digest(realpathSync(path), s.dev, s.ino, s.size, s.ctimeMs, s.mtimeMs);
  } catch { /* absent or unreadable */ }
  return undefined;
}
export function executable(binary: string): string | undefined {
  if (!/^[a-z0-9-]+$/.test(binary)) return undefined;
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    const path = join(dir, binary);
    try {
      accessSync(path, constants.X_OK);
      const id = stamp(path);
      if (id) return id;
    } catch { /* keep looking */ }
  }
  return undefined;
}

// Only stat account stores; never open them. A CLI that keeps auth elsewhere
// still needs the explicit label. Preference/catalog mtimes aren't auth clocks.
function accountStamp(id: string) {
  const home = homedir();
  const auth = (dir: string) => isAbsolute(dir) ? stamp(join(dir, "auth.json")) : undefined;
  switch (id) {
    case "opencode": return auth(join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode"));
    case "pi": return auth(process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"));
    case "kimi": return stamp(join(home, ".kimi-code", "credentials", "kimi-code.json"));
    case "grok": return stamp(join(home, ".grok", "auth.json"));
    case "qwen": return stamp(join(home, ".qwen", "oauth_creds.json"));
    default: return undefined;
  }
}

// A context is an equality check, not an account identifier. The explicit non-secret
// label covers opaque keychain/profile changes that cannot be observed by stat.
export function observationContext(id: string, cli?: string, endpoint?: string): string {
  const home = id === "codex" ? codexHome() : id === "claude-code" ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")
    : id === "freehand" ? process.env.FREEHAND_HOME || join(homedir(), ".freehand") : undefined;
  const env = process.env;
  return digest(host(), id, cli, home, home && ["auth.json", "config.toml", "config.json", "settings.json", ".credentials.json"].map(f => stamp(join(home, f))),
    env.TICKMARKR_FLEET_ACCOUNT, env.TICKMARKR_FLEET_ENDPOINT, endpoint,
    id === "codex" ? [env.OPENAI_BASE_URL, env.OPENAI_ORG_ID, env.CODEX_PROFILE, env.CODEX_ACCOUNT_ID, env.OPENAI_API_KEY, env.CODEX_API_KEY]
      : id === "claude-code" ? [env.ANTHROPIC_BASE_URL, env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN, claudeAccountStamp(),
        env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY, env.CLAUDE_CODE_USE_ANTHROPIC_AWS,
        env.CLAUDE_CODE_USE_MANTLE, env.CLAUDE_CODE_USE_CUSTOM_PROVIDER, env.CLAUDE_CODE_OAUTH_TOKEN_FD] : accountStamp(id));
}

// Codex slugs only. Never copy paths, free text, credential-shaped strings or arbitrary doctor fields.
const model = z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(inventoryId);
const date = z.iso.datetime({ offset: true });
const snapshot = z.strictObject({
  source: z.literal("codex-cache"), at: date, models: z.array(model).min(1).max(5000), hidden: z.array(model),
  retirements: z.record(model, z.strictObject({ retiresAt: date, successor: model.optional() }).nullable()),
  successors: z.record(model, model), clientVersion: z.string().regex(/^\d+(?:\.\d+){1,3}$/).optional(),
}).refine(s => new Set([...s.models, ...s.hidden]).size === s.models.length + s.hidden.length);
const history = z.strictObject({ good: snapshot, seen: z.record(model, z.union([date, z.literal("")])) });
export type Snapshot = z.infer<typeof snapshot>;
const privateDir = () => join(homedir(), ".tickmarkr-fleet-v1");
function privatePath(key: string, write: boolean): string {
  const dir = privateDir();
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077) throw new Error("fleet: expected a private inventory directory (0700)");
  return join(dir, `${key}.json`);
}
function read<T>(key: string, schema: z.ZodType<T>): T | undefined {
  try {
    const path = privatePath(key, false), info = lstatSync(path);
    if (info.isFile() && info.uid === process.getuid?.() && !(info.mode & 0o077) && info.size <= 4_000_000) return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch { /* no trusted observation */ }
  return undefined;
}
function save(key: string, value: unknown): void {
  const path = privatePath(key, true), tmp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export function cliObservation(binary: string, scan: boolean, now: number) {
  const key = digest(host(), "PATH", binary);
  const prior = read(key, z.strictObject({ fingerprint: z.string().nullable(), at: date }));
  const fingerprint = executable(binary) ?? null;
  const changed = prior && prior.fingerprint !== fingerprint;
  if (scan && (!prior || changed)) save(key, { fingerprint, at: new Date(now).toISOString() });
  return { fingerprint, priorAt: prior?.at, state: !fingerprint ? "absent" : !prior ? "found" : !prior.fingerprint ? "new" : changed ? "changed" : "unchanged" };
}

// Only CLI-owned data can enter the shared history. No doctor, overlay or routing
// inputs. With no account evidence the key is checkout-local, never a wildcard.
export function codexObservation(repo: string, cli: string | undefined, scan: boolean, now: number) {
  const home = codexHome(), path = join(home, "models_cache.json");
  const bound = cli && (process.env.TICKMARKR_FLEET_ACCOUNT || stamp(join(home, "auth.json")));
  const key = digest("codex-cache", observationContext("codex", cli), bound ? null : repo);
  const prior = read(key, history);
  let current: Snapshot | undefined, fetched: string | undefined;
  let undated: ReadonlySet<string> | undefined;
  try {
    const s = lstatSync(path);
    if (isAbsolute(home) && s.isFile() && s.size <= 4_000_000) {
      const { complete, fetchedAt, ...cache } = readCodexModelsCache(path);
      if (complete) {
        const at = fetchedAt ?? s.mtime.toISOString();
        if (date.safeParse(at).success && Date.parse(at) <= now) {
          current = snapshot.parse({ ...cache, source: "codex-cache", at });
          fetched = fetchedAt;
        } else {
          // The IDs can be structurally complete but impossible to order. Never
          // publish these as a new good observation or let them win a conflict.
          const valid = snapshot.parse({ ...cache, source: "codex-cache", at: new Date(0).toISOString() });
          undated = new Set(valid.models);
        }
      }
    }
  } catch { /* offline, malformed or incomplete is not a deletion */ }
  if (current && prior && Date.parse(current.at) < Date.parse(prior.good.at)) current = undefined;
  // A profile switch can leave the previous account’s cache in place. Do not
  // re-label identical bytes as a new observation until the CLI refreshes it.
  const ownerKey = digest("source", host(), home);
  const owner = read(ownerKey, z.strictObject({ key: z.string(), cache: z.string() }));
  const cache = digest(current);
  if (current && owner && owner.key !== key && owner.cache === cache) current = undefined;
  const good = current ?? prior?.good;
  const seen = { ...prior?.seen };
  if (current) {
    for (const id of current.models) if (!Object.hasOwn(seen, id)) seen[id] = prior ? current.at : "";
    if (scan && JSON.stringify(prior?.good) !== JSON.stringify(current)) {
      save(ownerKey, { key, cache });
      save(key, { good: current, seen });
    }
  }
  // A file mtime is useful for display but never orders an omission against a probe.
  return { current, fetchedAt: current && fetched, undated, good, seen, previous: prior?.good };
}

// This receipt lives apart from doctor. It never authenticates a routing channel,
// refreshes a sibling's clock, selects a model, or authorizes a paid challenge.
const accessReceipt = z.strictObject({ model, at: date, state: z.enum(["pending", "passed", "inconclusive"]) });
export function accessReceiptFor(context: string, id: string) {
  const key = digest("claude-picker-access-v1", context, id);
  const prior = read(key, accessReceipt);
  return { prior: prior?.model === id ? prior : undefined,
    record: (state: z.infer<typeof accessReceipt>["state"], now: number) => save(key,
      accessReceipt.parse({ model: id, state, at: new Date(now).toISOString() })) };
}
