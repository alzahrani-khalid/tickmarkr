// Hints only. An ID in a catalog, preference or usage counter is not an offer
// from the selected account. Never feed these records to doctor or routing.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { MODEL_ID_RE } from "../adapters/types.js";

const SECRET = /(?:^|[/:._=-])(?:sk[-_]|gh[pousr]_|github_pat_|AKIA|ASIA[A-Z0-9]{16}|AIza|xox[baprs]-|eyJ[A-Za-z0-9_-]+\.|api[_-]?key=|token=)/i;
export function inventoryId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 180 && MODEL_ID_RE.test(id) && !SECRET.test(id)
    && !id.split("/").some(s => !s || s === "." || s === ".." || Object.hasOwn(Object.prototype, s));
}

// The additional local sources have a narrower grammar than doctor. No
// expressions, wildcards, URLs, CLI flags or arbitrary string-valued settings.
const segment = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s);
const selector = (s: unknown): s is string => inventoryId(s) && s.split("/").every(segment);
const qualified = (provider: unknown, model: unknown) => segment(provider) && selector(model) ? `${provider}/${model}` : undefined;
const object = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

interface FileSource {
  source: string;
  kind: "catalog" | "history" | "preference";
  dir: string;
  file: string;
  extract: (json: Record<string, unknown>) => unknown[];
}

function catalog(data: Record<string, unknown>) {
  const ids = [];
  for (const [provider, entry] of Object.entries(data)) {
    const p = object(entry);
    if (!p || (p.id !== undefined && p.id !== provider)) continue;
    for (const [id, details] of Object.entries(object(p.models) ?? {})) {
      const model = object(details);
      if (model && (model.id === undefined || model.id === id)) ids.push(qualified(provider, id));
    }
  }
  return ids;
}

// Only user-scope, fixed metadata locations. In particular no project
// overrides, CLI-supplied file names, sign-in stores, logs or conversations.
function sources(adapter: string): FileSource[] {
  const home = homedir(), env = process.env;
  switch (adapter) {
    case "claude-code": return [{
      source: "claude-stats", kind: "history", dir: env.CLAUDE_CONFIG_DIR || join(home, ".claude"), file: "stats-cache.json",
      extract: data => Object.entries(object(data.modelUsage) ?? {}).filter(([, stats]) => object(stats)).map(([id]) => id),
    }];
    case "cursor-agent": return [{
      source: "cursor-preference", kind: "preference", dir: join(home, ".cursor"), file: "cli-config.json",
      extract: data => [object(data.model)?.modelId],
    }];
    case "opencode": return [{
      source: "opencode-catalog", kind: "catalog", dir: join(env.XDG_CACHE_HOME || join(home, ".cache"), "opencode"), file: "models.json",
      extract: catalog,
    }, {
      source: "opencode-selection", kind: "history", dir: join(env.XDG_STATE_HOME || join(home, ".local", "state"), "opencode"), file: "model.json",
      extract: data => [...array(data.recent), ...array(data.favorite)].map(v => qualified(object(v)?.providerID, object(v)?.modelID)),
    }];
    case "pi": return [{
      source: "pi-preference", kind: "preference", dir: env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"), file: "settings.json",
      extract: data => [qualified(data.defaultProvider, data.defaultModel), ...array(data.enabledModels).filter(id => selector(id) && id.includes("/"))],
    }];
    case "qwen": return [{
      source: "qwen-preference", kind: "preference", dir: join(home, ".qwen"), file: "settings.json",
      extract: data => [object(data.model)?.name],
    }];
    case "freehand": return [{
      source: "freehand-preference", kind: "preference", dir: env.FREEHAND_HOME || join(home, ".freehand"), file: "config.json",
      extract: data => [qualified(data.provider, data.model)],
    }];
    default: return [];
  }
}

// The file clock describes the file only, never when a model was used or
// offered. Bound the actual read, including if the file grows after stat.
export function readLocalObject(path: string, limit: number) {
  try {
    if (!lstatSync(path).isFile()) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || s.uid !== process.getuid?.() || s.nlink !== 1 || s.mode & 0o022 || s.size > limit) return;
      const buf = Buffer.alloc(s.size);
      if (readSync(fd, buf, 0, buf.length, 0) !== buf.length || fstatSync(fd).ctimeMs !== s.ctimeMs) return;
      const data = object(JSON.parse(buf.toString("utf8")));
      if (!data) return;
      return { data, mtime: s.mtime };
    } finally { closeSync(fd); }
  } catch { return; } // no raw parse errors or paths
}

function readSource({ source, kind, dir, file, extract }: FileSource, now: number) {
  const empty = { source, kind, models: [] as string[], at: undefined };
  try {
    if (!isAbsolute(dir) || !lstatSync(dir).isDirectory()) return { ...empty, status: "unavailable" };
    const path = join(dir, file);
    const fileData = readLocalObject(path, kind === "catalog" ? 16_000_000 : 1_000_000);
    if (!fileData) return { ...empty, status: "unavailable" };
    const { data, mtime } = fileData;
    const models = [...new Set(extract(data).filter(selector))];
    if (models.length > 5000) return { ...empty, status: "unavailable" };
    return { source, kind, status: models.length ? "observed" : "empty", models, at: mtime.getTime() <= now ? mtime.toISOString() : undefined };
  } catch { return { ...empty, status: "unavailable" }; }
}

export function localMetadata(adapter: string, now: number) {
  return sources(adapter).map(source => readSource(source, now));
}
