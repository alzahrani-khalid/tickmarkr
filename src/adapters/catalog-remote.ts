import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { executionSignal, throwIfStopped } from "../run/execution-budget.js";

export const MODELS_DEV_CATALOG_URL = "https://models.dev/api.json";
// Queue row 368, D-2185 add.8: the free V2 route is available to every API key.
export const ARTIFICIAL_ANALYSIS_CATALOG_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
// LiveBench ships one dated CSV per question-set release plus the category->task map that defines
// the aggregates. Fetch the deployed site, NEVER raw.githubusercontent.com: same filename, 15 fewer
// models on raw. ponytail: hand-bumped constant; doctor lints its age against the release listing.
export const LIVEBENCH_TABLE_DATE = "2026_06_25";
export const LIVEBENCH_TABLE_URL = `https://livebench.ai/table_${LIVEBENCH_TABLE_DATE}.csv`;
export const LIVEBENCH_CATEGORIES_URL = `https://livebench.ai/categories_${LIVEBENCH_TABLE_DATE}.json`;
export const CATALOG_CACHE_MAX_AGE_MS = 7 * 86_400_000;
export const CATALOG_REFRESH_TIMEOUT_MS = 10_000;
const ARTIFICIAL_ANALYSIS_PAGE_SIZE = 100;
const ARTIFICIAL_ANALYSIS_MAX_PAGES = 100;

export interface CatalogCache {
  schemaVersion: 1;
  fetchedAt: string;
  modelsDev: unknown;
  artificialAnalysis?: unknown;
  // Optional, so schemaVersion stays 1 and validCache still requires only modelsDev.
  liveBench?: unknown;
  legFetchedAt?: Partial<Record<"modelsDev" | "artificialAnalysis" | "liveBench", string>>;
}

export interface CatalogReadResult {
  catalog: CatalogCache;
  source: "cache" | "vendored";
  stale: boolean;
  warning?: string;
  /** v2.6.5 T9: `adapter:model` keys a failed post-discovery refresh left at UNKNOWN coverage, never "uncovered". */
  coverageUnknown?: readonly string[];
}

export interface CatalogModelEvidence {
  modelId: string;
  catalogId: string;
  inputCostPerMtok?: number;
  outputCostPerMtok?: number;
  contextWindow?: number;
  outputWindow?: number;
  features: string[];
  intelligenceIndex?: number;
  intelligenceIndexVersion?: string;
  codingIndex?: number;
  agenticCodingScore?: number;
  codingScore?: number;
  evidenceDate?: string;
}

type CatalogResponse = { ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> };
export type CatalogFetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<CatalogResponse>;

export interface RefreshCatalogOptions {
  repoRoot: string;
  fetcher?: CatalogFetcher;
  artificialAnalysisKey?: string;
  /** Seams for the environment-then-Keychain key lookup (queue row 367 Phase 2). */
  keyLookup?: ArtificialAnalysisKeyLookupOptions;
  timeoutMs?: number;
  now?: () => Date;
}

// Queue row 367 Phase 2; D-2187 add.17 (2), add.18, add.20. The Artificial Analysis key is
// ARTIFICIAL_ANALYSIS_API_KEY from the environment, else (darwin only) the current user's Keychain
// generic password of that service. The Keychain argv carries only the service and account NAMES; the
// value is read from the child's stdout in-process and never reaches argv, output, the cache or an error.
export const ARTIFICIAL_ANALYSIS_KEY_NAME = "ARTIFICIAL_ANALYSIS_API_KEY";
// `security find-generic-password` exits 44 (errSecItemNotFound) for a missing item: absent, not a failed read.
const KEYCHAIN_ITEM_NOT_FOUND_EXIT = 44;

export interface KeychainSpawnResult {
  status: number | null;
  stdout: string;
  signal?: string | null;
  error?: { code?: string };
}
export type KeychainSpawner = (command: "security", args: readonly string[]) => KeychainSpawnResult;
/** ok with no key = no Keychain item; not ok = the read itself failed, with its exit code. */
export type KeychainReadResult = { ok: true; key?: string } | { ok: false; exit: string };
export type KeychainReader = (account: string) => KeychainReadResult;

export interface ArtificialAnalysisKeyLookupOptions {
  platform?: NodeJS.Platform;
  account?: string;
  /** Under the test runner no Keychain read is spawned unless a reader is injected. */
  keychainReader?: KeychainReader;
}
export type ArtificialAnalysisKeyLookup =
  | { ok: true; key: string; source: "environment" | "keychain" | "option" }
  | { ok: false; error: string };

export const artificialAnalysisMissingKeyLine = (account: string): string =>
  `no Artificial Analysis key: ${ARTIFICIAL_ANALYSIS_KEY_NAME} unset and no Keychain item ${ARTIFICIAL_ANALYSIS_KEY_NAME} for ${account} — set it with: security add-generic-password -a "$USER" -s ${ARTIFICIAL_ANALYSIS_KEY_NAME} -w`;
export const artificialAnalysisKeychainFailedLine = (exit: string): string =>
  `no Artificial Analysis key: Keychain read failed (exit ${exit})`;

const currentAccount = (): string => {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? "";
  }
};

// stdin ignored and a timeout, so a Keychain access dialog can never block a non-interactive path;
// stderr is captured so the not-found notice never reaches the screen.
const spawnSecurity: KeychainSpawner = (command, args) => {
  const r = spawnSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: CATALOG_REFRESH_TIMEOUT_MS });
  return { status: r.status, stdout: r.stdout ?? "", signal: r.signal, ...(r.error ? { error: r.error as NodeJS.ErrnoException } : {}) };
};

/** The production Keychain read: names-only argv, value from stdout, never throws. */
export function readKeychainKey(account: string, spawner: KeychainSpawner = spawnSecurity): KeychainReadResult {
  let r: KeychainSpawnResult;
  try {
    r = spawner("security", ["find-generic-password", "-s", ARTIFICIAL_ANALYSIS_KEY_NAME, "-a", account, "-w"]);
  } catch (error) {
    return { ok: false, exit: String((error as NodeJS.ErrnoException)?.code ?? "spawn error") };
  }
  if (r.error || r.status === null) return { ok: false, exit: String(r.error?.code ?? r.signal ?? "spawn error") };
  if (r.status === KEYCHAIN_ITEM_NOT_FOUND_EXIT) return { ok: true };
  if (r.status !== 0) return { ok: false, exit: String(r.status) };
  const key = r.stdout.trim();
  return key ? { ok: true, key } : { ok: true };
}

/** Environment first, then the darwin Keychain; a miss or a failed read is one typed line, never a throw. */
export function lookupArtificialAnalysisKey(opts: ArtificialAnalysisKeyLookupOptions = {}): ArtificialAnalysisKeyLookup {
  const fromEnv = process.env[ARTIFICIAL_ANALYSIS_KEY_NAME]?.trim();
  if (fromEnv) return { ok: true, key: fromEnv, source: "environment" };
  const account = opts.account ?? currentAccount();
  const read: KeychainReadResult = (opts.platform ?? process.platform) !== "darwin" ? { ok: true }
    : opts.keychainReader ? opts.keychainReader(account)
      : process.env.VITEST ? { ok: true }
        : readKeychainKey(account);
  if (!read.ok) return { ok: false, error: artificialAnalysisKeychainFailedLine(read.exit) };
  return read.key ? { ok: true, key: read.key, source: "keychain" } : { ok: false, error: artificialAnalysisMissingKeyLine(account) };
}

export type CatalogLegName = "models.dev" | "Artificial Analysis" | "LiveBench";
export type CatalogLegStatus = "updated" | "failed" | "skipped";
export interface CatalogLegResult {
  leg: CatalogLegName;
  status: CatalogLegStatus;
  detail: string;
  retry: string;
}

export interface RefreshCatalogResult {
  updated: boolean;
  catalog: CatalogReadResult;
  warning?: string;
  legs: CatalogLegResult[];
}

/**
 * v2.6.5 T9 (H): records persisted from cited sources, never inferred from a model name or an API
 * price. Prices are normal API USD per million tokens — a subscription seat is never billed from them.
 * The tier is CONTINUITY of the shipped alias seeds (config.ts DEFAULT_CONFIG: sonnet=mid,
 * opus=frontier), not a benchmark ruling: doctor prints it as an inference for operator confirmation
 * and the configured (Fleet-confirmed) tier stays the routing authority.
 */
export interface SourcedIdentityRecord {
  identity: string;
  alias: "sonnet" | "opus";
  inputCostPerMtok: number;
  outputCostPerMtok: number;
  contextWindow: number;
  outputWindow: number;
  tier: "mid" | "frontier";
  tierBasis: string;
  sources: readonly string[];
  fetchedAt: string;
}

export const SOURCED_IDENTITY_RECORDS: readonly SourcedIdentityRecord[] = [
  {
    identity: "claude-sonnet-5-5",
    alias: "sonnet",
    inputCostPerMtok: 2,
    outputCostPerMtok: 10,
    contextWindow: 1_000_000,
    outputWindow: 128_000,
    tier: "mid",
    tierBasis: "continuity of the existing sonnet=mid configuration, not derived from the name or price",
    sources: [
      "https://raw.githubusercontent.com/anomalyco/models.dev/dev/providers/anthropic/models/claude-sonnet-5-5.toml",
      "https://raw.githubusercontent.com/anomalyco/models.dev/dev/models/anthropic/claude-sonnet-5-5.toml",
      "https://platform.claude.com/docs/en/models/sonnet-5-5/overview",
    ],
    fetchedAt: "2026-09-30",
  },
  {
    identity: "claude-opus-5-5",
    alias: "opus",
    inputCostPerMtok: 4,
    outputCostPerMtok: 20,
    contextWindow: 1_000_000,
    outputWindow: 128_000,
    tier: "frontier",
    tierBasis: "continuity of the existing opus=frontier configuration, not derived from the name or price",
    sources: [
      "https://raw.githubusercontent.com/anomalyco/models.dev/dev/providers/anthropic/models/claude-opus-5-5.toml",
      "https://raw.githubusercontent.com/anomalyco/models.dev/dev/models/anthropic/claude-opus-5-5.toml",
    ],
    fetchedAt: "2026-09-30",
  },
];

export const sourcedIdentityRecord = (identity: string | undefined): SourcedIdentityRecord | undefined =>
  SOURCED_IDENTITY_RECORDS.find((r) => r.identity === identity);

const VENDORED_CATALOG: CatalogCache = {
  schemaVersion: 1,
  // Package fallback copied from https://models.dev/api.json on 2026-08-05. It is deliberately
  // small: the explicit or seven-day operator-surface refresh owns broad/current coverage.
  fetchedAt: "2026-08-05T20:00:05.000Z",
  modelsDev: {
    anthropic: {
      id: "anthropic",
      models: {
        // SHIP (OBS-871, 2026-09-03): users resolving the current Fable alias need the 5.1 identity even when refresh is unavailable.
        "claude-fable-5-1": { id: "claude-fable-5-1", cost: { input: 10, output: 50 }, limit: { context: 1_000_000, output: 128_000 }, reasoning: true, tool_call: true, structured_output: true, attachment: true },
        "claude-opus-4-8": { id: "claude-opus-4-8", cost: { input: 5, output: 25 }, limit: { context: 1_000_000, output: 128_000 }, reasoning: true, tool_call: true, structured_output: true, attachment: true },
        "claude-sonnet-5": { id: "claude-sonnet-5", cost: { input: 2, output: 10 }, limit: { context: 1_000_000, output: 128_000 }, reasoning: true, tool_call: true, structured_output: true, attachment: true },
        // v2.6.5 T9: the sourced 5-5 records above, so a refresh-less resolution still covers them.
        ...Object.fromEntries(SOURCED_IDENTITY_RECORDS.map((r) => [r.identity, {
          id: r.identity, cost: { input: r.inputCostPerMtok, output: r.outputCostPerMtok }, limit: { context: r.contextWindow, output: r.outputWindow }, reasoning: true, tool_call: true, structured_output: true, attachment: true,
        }])),
        "claude-haiku-4-5-20251001": { id: "claude-haiku-4-5-20251001", cost: { input: 1, output: 5 }, limit: { context: 200_000, output: 64_000 }, reasoning: true, tool_call: true, structured_output: true, attachment: true },
      },
    },
  },
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const nonNegative = (value: unknown): number | undefined => {
  const n = finite(value);
  return n !== undefined && n >= 0 ? n : undefined;
};

const positive = (value: unknown): number | undefined => {
  const n = finite(value);
  return n !== undefined && n > 0 ? n : undefined;
};

const validCache = (value: unknown): value is CatalogCache => {
  const root = record(value);
  return root?.schemaVersion === 1
    && typeof root.fetchedAt === "string"
    && Number.isFinite(Date.parse(root.fetchedAt))
    && validModelsDevCatalog(root.modelsDev);
};

const validModelsDevCatalog = (value: unknown): boolean => {
  const providers = record(value);
  if (!providers || Object.keys(providers).length === 0) return false;
  return Object.values(providers).some((provider) => {
    const models = record(record(provider)?.models);
    return models !== undefined && Object.keys(models).length > 0;
  });
};

const staleAt = (fetchedAt: string | undefined, now: Date): boolean => {
  const age = now.getTime() - Date.parse(fetchedAt ?? "");
  return !Number.isFinite(age) || age > CATALOG_CACHE_MAX_AGE_MS;
};

const legFetchedAt = (catalog: CatalogCache, leg: keyof NonNullable<CatalogCache["legFetchedAt"]>): string =>
  catalog.legFetchedAt?.[leg] ?? catalog.fetchedAt;

const catalogStale = (catalog: CatalogCache, now: Date, source: CatalogReadResult["source"]): boolean =>
  source === "vendored" || staleAt(legFetchedAt(catalog, "modelsDev"), now) || staleAt(legFetchedAt(catalog, "liveBench"), now)
  || (catalog.artificialAnalysis !== undefined && catalog.legFetchedAt?.artificialAnalysis !== undefined
    && staleAt(catalog.legFetchedAt.artificialAnalysis, now));

export const formatCatalogRefreshLegs = (legs: readonly CatalogLegResult[]): string =>
  `catalog refresh: ${legs.map((leg) => `${leg.leg} ${leg.status} (${leg.detail}; ${leg.retry})`).join("; ")}`;

export const catalogCachePath = (repoRoot: string): string => join(repoRoot, ".tickmarkr", "catalog-cache.json");

/**
 * Doctor's catalog seam: one synchronous local read with a vendored fail-open fallback.
 * This function deliberately has no callback, promise, fetch, or adapter dependency.
 */
export function readCachedCatalog(repoRoot: string, opts: { now?: () => Date } = {}): CatalogReadResult {
  const now = (opts.now ?? (() => new Date()))();
  try {
    const parsed: unknown = JSON.parse(readFileSync(catalogCachePath(repoRoot), "utf8"));
    if (!validCache(parsed)) throw new Error("catalog cache schema is invalid");
    return { catalog: parsed, source: "cache", stale: catalogStale(parsed, now, "cache") };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return {
      catalog: VENDORED_CATALOG,
      source: "vendored",
      stale: true,
      ...(!missing ? { warning: error instanceof Error ? error.message : String(error) } : {}),
    };
  }
}

type ModelsDevMatch = { providerKey: string; recordId: string; model: Record<string, unknown>; matchedId: string };

// OBS-1148: a model maker's own models.dev provider keys, in tie-break order. Reseller rows (bothub,
// agentrouter, greenpt …) carry another price or none, and JSON key order moved the pick on a plain
// cache refresh. ponytail: hand-kept list; a maker missing here only loses its tie to key order.
const FIRST_PARTY_PROVIDERS = ["anthropic", "openai", "google", "xai", "zai", "zhipuai", "alibaba", "moonshotai", "deepseek", "mistral"];

// OBS-1147: effort/mode tokens CLIs append to a model id (`-high`, `-thinking`, `-max-effort`) — the
// union of Fleet's own variant set (model-lints.ts) and LiveBench's. NEVER `preview`: a preview is
// its own client-side identity; only a LiveBench row may carry it as residue (OBS-1149).
const EFFORT_MODE_TOKENS = new Set(["max", "xhigh", "high", "medium", "low", "minimal", "none", "thinking", "auto", "effort", "fast"]);

/** Exact canonical id: case and the `.`/`:`/`_` separators only — version digits are never touched. */
const canonicalModelId = (id: string): string => id.trim().toLowerCase().replace(/[.:_]+/g, "-");

/** `c-thinking-high` → [`c-thinking`, `c`]: longest base first, so a real `-thinking` model outranks `c`. */
function effortBases(id: string): string[] {
  const tokens = id.split("-");
  const bases: string[] = [];
  while (tokens.length > 1 && EFFORT_MODE_TOKENS.has(tokens[tokens.length - 1])) {
    tokens.pop();
    bases.push(tokens.join("-"));
  }
  return bases;
}

const codeUnitOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function findModelsDevModel(catalog: CatalogCache, provider: string | undefined, modelId: string): ModelsDevMatch | undefined {
  const providers = Object.entries(record(catalog.modelsDev) ?? {});
  const named = (name: string | undefined): string[] => name
    ? providers.filter(([key, value]) => key === name || record(value)?.id === name).map(([key]) => key)
    : [];
  // Price is provider-specific: a provider-qualified query never borrows an identically named model
  // from another provider, where subscription and metered costs differ materially. The CLI's own
  // namespace (`zai-coding-plan/glm-5.2`, `google/…`) is the most explicit qualification and outranks
  // the tier vendor hint. D-OBS-11 follow-up: a qualifier naming NO catalog provider (kimi's "moonshot"
  // vs "moonshotai"; cursor has none) fails open to the full scan rather than blanket-uncovering the
  // adapter — advisory evidence with a visible models.dev id beats none.
  const slash = modelId.indexOf("/");
  const namespace = slash > 0 ? named(modelId.slice(0, slash)) : [];
  const scope = namespace.length > 0 ? namespace : named(provider);
  // Full id, then (inside its own namespace) the rest, then the bare segment after the last "/"
  // (kimi-code/k3 vs catalog key k3); only after every exact canonical miss, the effort-stripped bases.
  const exact = [...new Set([
    modelId,
    ...(namespace.length > 0 ? [modelId.slice(slash + 1)] : []),
    ...(slash >= 0 ? [modelId.slice(modelId.lastIndexOf("/") + 1)] : []),
  ].map(canonicalModelId))];
  const candidates = [...new Set([...exact, ...exact.flatMap(effortBases)])];
  // One pass, then a total order: candidate, first-party rank, provider key, record key — never JSON key order.
  const firstParty = (key: string): number => {
    const rank = FIRST_PARTY_PROVIDERS.indexOf(key);
    return rank < 0 ? FIRST_PARTY_PROVIDERS.length : rank;
  };
  let best: ModelsDevMatch | undefined;
  let bestCandidate = candidates.length;
  for (const [providerKey, value] of providers) {
    if (scope.length > 0 && !scope.includes(providerKey)) continue;
    for (const [recordId, raw] of Object.entries(record(record(value)?.models) ?? {})) {
      const model = record(raw);
      if (!model) continue;
      const candidate = Math.min(...[recordId, model.id]
        .flatMap((id) => (typeof id === "string" ? [candidates.indexOf(canonicalModelId(id))] : []))
        .filter((i) => i >= 0));
      if (!Number.isFinite(candidate)) continue;
      if (best && (candidate - bestCandidate
        || firstParty(providerKey) - firstParty(best.providerKey)
        || codeUnitOrder(providerKey, best.providerKey)
        || codeUnitOrder(recordId, best.recordId)) >= 0) continue;
      best = { providerKey, recordId, model, matchedId: candidates[candidate] };
      bestCandidate = candidate;
    }
  }
  return best;
}

function artificialAnalysisRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const root = record(value);
  for (const key of ["data", "models", "results"]) {
    if (Array.isArray(root?.[key])) return root[key] as unknown[];
  }
  return [];
}

const canonicalCatalogIdentity = (identity: string): string =>
  identity.trim().toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/(?:19|20)\d{6}$/, "");

function artificialAnalysisIndex(
  value: unknown,
  identities: string[],
  provider?: string,
): { index: number; version?: string; codingIndex?: number } | undefined {
  const root = record(value);
  const wanted = identities.map(canonicalCatalogIdentity).filter(Boolean);
  for (const raw of artificialAnalysisRows(value)) {
    const row = record(raw);
    if (!row) continue;
    const nestedModel = record(row.model);
    const creator = record(row.model_creator) ?? record(row.creator);
    const creatorIds = [row.provider, creator?.id, creator?.slug, creator?.name]
      .filter((candidate): candidate is string => typeof candidate === "string")
      .map(canonicalCatalogIdentity);
    if (provider && creatorIds.length > 0 && !creatorIds.includes(canonicalCatalogIdentity(provider))) continue;
    const ids = [row.id, row.model_id, row.slug, row.name, nestedModel?.id, nestedModel?.slug, nestedModel?.name]
      .filter((candidate): candidate is string => typeof candidate === "string")
      .map(canonicalCatalogIdentity);
    if (!ids.some((identity) => wanted.includes(identity))) continue;
    const evaluations = record(row.evaluations);
    for (const candidate of [
      evaluations?.artificial_analysis_intelligence_index,
      evaluations?.intelligence_index,
      row.artificial_analysis_intelligence_index,
      row.intelligence_index,
    ]) {
      const n = nonNegative(candidate);
      if (n !== undefined) {
        const version = root?.intelligence_index_version;
        const coding = [
          evaluations?.artificial_analysis_coding_index,
          row.artificial_analysis_coding_index,
        ].map(nonNegative).find((value) => value !== undefined);
        return {
          index: n,
          ...((typeof version === "string" || typeof version === "number") ? { version: String(version) } : {}),
          ...(coding !== undefined ? { codingIndex: coding } : {}),
        };
      }
    }
  }
  return undefined;
}

/**
 * LiveBench ships the table as CSV and the category->task map as JSON. Every aggregate is derived
 * from that map, never from a task-column list written here: a category reshuffle upstream must
 * re-score us, not silently mis-score us.
 */
function parseLiveBenchTable(csv: string): Record<string, unknown>[] {
  const lines = csv.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = lines.shift()?.split(",").map((cell) => cell.trim());
  if (header?.[0] !== "model") return [];
  return lines.flatMap((line) => {
    const cells = line.split(",").map((cell) => cell.trim());
    const model = cells[0];
    if (!model) return [];
    const row: Record<string, unknown> = { model };
    header.forEach((column, i) => {
      const score = i > 0 && cells[i] !== "" ? finite(Number(cells[i])) : undefined;
      if (score !== undefined) row[column] = score;
    });
    // A scoreless row (truncated payload, blank cells) carries no evidence — it is not a fleet member.
    return Object.keys(row).length > 1 ? [row] : [];
  });
}

/**
 * A probe is usable only if it can actually score the two categories we read: both must be arrays
 * naming at least one task column the table really scored. Otherwise throw — an unusable probe must
 * never overwrite the cached section (a truncated table plus `{}` categories is a failed fetch).
 */
function assertUsableLiveBench(rows: Record<string, unknown>[], categories: Record<string, unknown>): void {
  const scored = new Set(rows.flatMap((row) => Object.keys(row).filter((key) => key !== "model")));
  for (const name of ["Agentic Coding", "Coding"]) {
    const tasks = categories[name];
    if (!Array.isArray(tasks) || !tasks.some((task) => typeof task === "string" && scored.has(task))) {
      throw new Error(`LiveBench categories name no scored "${name}" task`);
    }
  }
}

// LiveBench splits one model across reasoning-effort rows (`-max-effort`, `-xhigh`,
// `-thinking-auto-medium-effort`); the highest effort is the model at its best. Rank by
// hyphen-delimited token so `xhigh` never reads as `high`.
const LIVEBENCH_EFFORT_RANK: Record<string, number> = { max: 5, xhigh: 4, high: 3, medium: 2, low: 1 };

// OBS-1149: LiveBench benchmarks some models only as their preview (`gemini-3.1-pro-preview-high`),
// so on THIS side `preview` is residue too. Every residue token must be a word: `.2` never is.
const isLiveBenchVariant = (residue: string): boolean =>
  residue.startsWith("-") && residue.slice(1).split("-").every((token) => token === "preview" || EFFORT_MODE_TOKENS.has(token));

/** A GA row always outranks a preview row of the same model; effort ranks within each. */
const liveBenchEffortRank = (residue: string): number => {
  const tokens = residue.split("-");
  return (tokens.includes("preview") ? 0 : 10) + tokens.reduce((rank, token) => Math.max(rank, LIVEBENCH_EFFORT_RANK[token] ?? 0), 0);
};

const liveBenchCategoryMean = (row: Record<string, unknown>, tasks: unknown): number | undefined => {
  const scores = (Array.isArray(tasks) ? tasks : [])
    .map((task) => (typeof task === "string" ? finite(row[task]) : undefined))
    .filter((score): score is number => score !== undefined);
  return scores.length > 0 ? scores.reduce((sum, score) => sum + score, 0) / scores.length : undefined;
};

/** LiveBench treats spaces, dots, and punctuation as the same word boundary. */
const liveBenchIdentity = (value: string): string =>
  value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function liveBenchIndex(
  value: unknown,
  identities: string[],
): { agenticCodingScore?: number; codingScore?: number; tableDate?: string } | undefined {
  const root = record(value);
  if (!root || !Array.isArray(root.rows)) return undefined;
  const wanted = identities.map(liveBenchIdentity).filter(Boolean);
  let best: { row: Record<string, unknown>; identity: number; rank: number } | undefined;
  for (const raw of root.rows) {
    const row = record(raw);
    const model = typeof row?.model === "string" ? liveBenchIdentity(row.model) : undefined;
    if (!row || !model) continue;
    // Bare startsWith is a false-positive machine: `glm-5` would claim `glm-5.2`. The residue after
    // the fleet id must be empty or an effort suffix.
    const residues = wanted.map((identity) => model.startsWith(identity) ? model.slice(identity.length) : undefined);
    const identity = residues.findIndex((rest) => rest === "" || isLiveBenchVariant(rest ?? ""));
    if (identity < 0) continue;
    // Identities are listed most-specific first (the client's `gpt-5.6-high` before its stripped base
    // `gpt-5.6`): a row reached through an earlier identity always beats one reached only through a
    // later one, so a client's exact `-high` row is never outranked by a sibling `-low` row whose
    // residue happens to carry an effort token. Effort rank only orders rows of the SAME identity.
    const rank = liveBenchEffortRank(residues[identity] ?? "");
    if (!best || identity < best.identity || (identity === best.identity && rank > best.rank)) best = { row, identity, rank };
  }
  if (!best) return undefined;
  const categories = record(root.categories);
  const agenticCodingScore = liveBenchCategoryMean(best.row, categories?.["Agentic Coding"]);
  const codingScore = liveBenchCategoryMean(best.row, categories?.["Coding"]);
  return {
    ...(agenticCodingScore !== undefined ? { agenticCodingScore } : {}),
    ...(codingScore !== undefined ? { codingScore } : {}),
    ...(typeof root.tableDate === "string" ? { tableDate: root.tableDate } : {}),
  };
}

/** Resolve the alias identity first; the floating alias is only a fallback when identity is unknown. */
export function resolveCatalogModel(
  catalog: CatalogCache,
  query: { provider?: string; model: string; resolvedModel?: string },
): CatalogModelEvidence | undefined {
  const modelId = query.resolvedModel ?? query.model;
  const match = findModelsDevModel(catalog, query.provider, modelId);
  if (!match) return undefined;
  const { model } = match;
  const catalogId = `${match.providerKey}/${match.recordId}`;
  const cost = record(model.cost);
  const limit = record(model.limit);
  // LiveBench spells rows with the vendor-prefixed model name (`k3` is `kimi-k3` there), so
  // models.dev `name` bridges a fleet id that is only the bare suffix. `family` must NEVER join
  // this list: it is a LINEAGE label many models share — real models.dev has `glm` on every GLM and
  // `gpt` on gpt-4o — so through it glm-5 would claim glm-5.2's row and an unbenchmarked gpt-4o
  // would inherit a gpt-5.6 row's scores and evidenceDate. `name` is per-model; `family` is not.
  const identities = [
    modelId,
    query.model,
    ...[modelId, query.model].flatMap((identity) => identity.includes("/") ? [identity.slice(identity.lastIndexOf("/") + 1)] : []),
    // OBS-1147/1082: the exact base an effort variant resolved to (`gemini-3-pro-high` → `gemini-3-pro`).
    match.matchedId,
    ...(typeof model.name === "string" ? [model.name] : []),
  ];
  const intelligence = artificialAnalysisIndex(catalog.artificialAnalysis, [
    modelId,
    match.matchedId,
    ...(typeof model.name === "string" ? [model.name] : []),
  ], query.provider);
  const liveBench = liveBenchIndex(catalog.liveBench, identities);
  const features = [
    ["reasoning", model.reasoning],
    ["tool-call", model.tool_call],
    ["structured-output", model.structured_output],
    ["attachment", model.attachment],
    ["open-weights", model.open_weights],
  ].filter((entry) => entry[1] === true).map((entry) => entry[0] as string);
  return {
    modelId,
    catalogId,
    ...(nonNegative(cost?.input) !== undefined ? { inputCostPerMtok: nonNegative(cost?.input) } : {}),
    ...(nonNegative(cost?.output) !== undefined ? { outputCostPerMtok: nonNegative(cost?.output) } : {}),
    ...(positive(limit?.context) !== undefined ? { contextWindow: positive(limit?.context) } : {}),
    ...(positive(limit?.output) !== undefined ? { outputWindow: positive(limit?.output) } : {}),
    features,
    ...(intelligence !== undefined ? {
      intelligenceIndex: intelligence.index,
      ...(intelligence.version ? { intelligenceIndexVersion: intelligence.version } : {}),
      ...(intelligence.codingIndex !== undefined ? { codingIndex: intelligence.codingIndex } : {}),
    } : {}),
    ...(liveBench !== undefined ? {
      ...(liveBench.agenticCodingScore !== undefined ? { agenticCodingScore: liveBench.agenticCodingScore } : {}),
      ...(liveBench.codingScore !== undefined ? { codingScore: liveBench.codingScore } : {}),
      ...(liveBench.tableDate !== undefined ? { evidenceDate: liveBench.tableDate } : {}),
    } : {}),
  };
}

const catalogSourceLabel = (url: string): string =>
  url.startsWith(MODELS_DEV_CATALOG_URL) ? "models.dev"
    : url.startsWith(LIVEBENCH_TABLE_URL) || url.startsWith(LIVEBENCH_CATEGORIES_URL) ? "LiveBench"
      : "Artificial Analysis";

async function fetchCatalog<T>(
  fetcher: CatalogFetcher,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  read: (response: CatalogResponse) => Promise<T>,
): Promise<T> {
  throwIfStopped();
  const controller = new AbortController();
  const stop = executionSignal();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`catalog request timed out after ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    const request = (async () => {
      const response = await fetcher(url, { ...init, signal: stop ? AbortSignal.any([controller.signal, stop]) : controller.signal });
      if (!response.ok) {
        const source = catalogSourceLabel(url);
        let detail = "";
        if (source === "Artificial Analysis" && (response.status === 410 || response.status === 403)) {
          const body = record(await response.json().catch(() => undefined));
          const cause = [body?.error, body?.message]
            .filter((value): value is string => typeof value === "string")
            .join(": ");
          const apiKey = new Headers(init.headers).get("x-api-key");
          detail = (apiKey ? cause.replaceAll(apiKey, "[redacted]") : cause)
            .replace(/\s+/g, " ").trim().slice(0, 500);
        }
        throw new Error(`${source} HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
      }
      return read(response);
    })();
    return await Promise.race([request, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function writeCatalogCache(repoRoot: string, catalog: CatalogCache): void {
  const path = catalogCachePath(repoRoot);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(catalog, null, 2) + "\n");
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

async function fetchArtificialAnalysis(
  fetcher: CatalogFetcher,
  apiKey: string,
  timeoutMs: number,
): Promise<unknown> {
  const rows: unknown[] = [];
  let first: Record<string, unknown> | undefined;
  let lastPagination: Record<string, unknown> | undefined;
  let intelligenceIndexVersion: string | number | undefined;
  for (let page = 1; page <= ARTIFICIAL_ANALYSIS_MAX_PAGES; page++) {
    const url = `${ARTIFICIAL_ANALYSIS_CATALOG_URL}?page=${page}&page_size=${ARTIFICIAL_ANALYSIS_PAGE_SIZE}`;
    const value = await fetchCatalog(fetcher, url, { headers: { "x-api-key": apiKey } }, timeoutMs, (r) => r.json());
    const root = record(value);
    if (!root || !Array.isArray(root.data)) throw new Error("Artificial Analysis catalog schema is invalid");
    first ??= root;
    if (typeof root.intelligence_index_version === "string" || typeof root.intelligence_index_version === "number") {
      intelligenceIndexVersion ??= root.intelligence_index_version;
    }
    rows.push(...root.data);
    lastPagination = record(root.pagination);
    if (lastPagination?.has_more !== true) {
      return {
        ...first,
        ...(intelligenceIndexVersion !== undefined ? { intelligence_index_version: intelligenceIndexVersion } : {}),
        data: rows,
        ...(lastPagination ? { pagination: { ...lastPagination, has_more: false } } : {}),
      };
    }
  }
  throw new Error(`Artificial Analysis catalog exceeds ${ARTIFICIAL_ANALYSIS_MAX_PAGES} pages`);
}

/** Keyless leg: one CSV plus the category map. Both URLs are pinned to the deployed livebench.ai. */
async function fetchLiveBench(fetcher: CatalogFetcher, timeoutMs: number): Promise<unknown> {
  const csv = await fetchCatalog(fetcher, LIVEBENCH_TABLE_URL, {}, timeoutMs, (r) => r.text());
  const categories = record(await fetchCatalog(fetcher, LIVEBENCH_CATEGORIES_URL, {}, timeoutMs, (r) => r.json()));
  if (!categories) throw new Error("LiveBench categories schema is invalid");
  const rows = parseLiveBenchTable(csv);
  // Orca import #3, write site: an empty probe is a failed probe, never an empty fleet.
  if (rows.length === 0) throw new Error("LiveBench table parsed to zero rows");
  assertUsableLiveBench(rows, categories);
  return { tableDate: LIVEBENCH_TABLE_DATE, categories, rows };
}

/** Shared refresh path for the explicit command and the seven-day doctor/fleet guard. */
export async function refreshCatalogCommand(opts: RefreshCatalogOptions): Promise<RefreshCatalogResult> {
  const now = opts.now ?? (() => new Date());
  const current = readCachedCatalog(opts.repoRoot, { now });
  const fetcher = opts.fetcher ?? globalThis.fetch.bind(globalThis) as CatalogFetcher;
  const timeoutMs = opts.timeoutMs ?? CATALOG_REFRESH_TIMEOUT_MS;
  const warnings: string[] = [];
  const legs: CatalogLegResult[] = [];
  const stamp = now().toISOString();
  const legAt: CatalogCache["legFetchedAt"] = {
    modelsDev: legFetchedAt(current.catalog, "modelsDev"),
    liveBench: legFetchedAt(current.catalog, "liveBench"),
    ...(current.catalog.artificialAnalysis !== undefined ? { artificialAnalysis: legFetchedAt(current.catalog, "artificialAnalysis") } : {}),
  };

  let modelsDev: unknown = current.catalog.modelsDev;
  let modelsDevUpdated = false;
  try {
    // v2.6.9 (queue row 97): validate before the payload replaces the spine — an invalid payload left in
    // modelsDev would be written beside an updated sibling leg and make the whole cache unreadable.
    const fetched = await fetchCatalog(fetcher, MODELS_DEV_CATALOG_URL, {}, timeoutMs, (r) => r.json());
    if (!validModelsDevCatalog(fetched)) throw new Error("models.dev catalog schema is invalid");
    modelsDev = fetched;
    modelsDevUpdated = true;
    legAt.modelsDev = stamp;
    legs.push({ leg: "models.dev", status: "updated", detail: "fetched", retry: "next retry after this leg is stale" });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(`models.dev refresh failed: ${detail}`);
    legs.push({ leg: "models.dev", status: "failed", detail, retry: "retry next refresh because this leg kept its prior age" });
  }

  let artificialAnalysis = current.catalog.artificialAnalysis;
  let artificialAnalysisUpdated = false;
  // An explicit option is the key of record (an empty one means none); otherwise the row 367 lookup.
  const keyLookup: ArtificialAnalysisKeyLookup = opts.artificialAnalysisKey === undefined
    ? lookupArtificialAnalysisKey(opts.keyLookup)
    : opts.artificialAnalysisKey
      ? { ok: true, key: opts.artificialAnalysisKey, source: "option" }
      : { ok: false, error: artificialAnalysisMissingKeyLine(opts.keyLookup?.account ?? currentAccount()) };
  if (keyLookup.ok) {
    const apiKey = keyLookup.key;
    try {
      artificialAnalysis = await fetchArtificialAnalysis(fetcher, apiKey, timeoutMs);
      artificialAnalysisUpdated = true;
      legAt.artificialAnalysis = stamp;
      legs.push({ leg: "Artificial Analysis", status: "updated", detail: "fetched", retry: "next retry after this leg is stale" });
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, "[redacted]");
      warnings.push(`Artificial Analysis refresh failed: ${detail}`);
      legs.push({ leg: "Artificial Analysis", status: "failed", detail, retry: "retry next refresh because this leg kept its prior age" });
    }
  } else {
    delete legAt.artificialAnalysis;
    legs.push({ leg: "Artificial Analysis", status: "skipped", detail: keyLookup.error, retry: "retry when ARTIFICIAL_ANALYSIS_API_KEY is set" });
  }

  let liveBench = current.catalog.liveBench;
  let liveBenchUpdated = false;
  try {
    liveBench = await fetchLiveBench(fetcher, timeoutMs);
    liveBenchUpdated = true;
    legAt.liveBench = stamp;
    legs.push({ leg: "LiveBench", status: "updated", detail: `table ${LIVEBENCH_TABLE_DATE}`, retry: "next retry after this leg is stale" });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warnings.push(`LiveBench refresh failed: ${detail}`);
    legs.push({ leg: "LiveBench", status: "failed", detail, retry: "retry next refresh because this leg kept its prior age" });
  }

  throwIfStopped(); // each source above failed on its own
  const updated = modelsDevUpdated || artificialAnalysisUpdated || liveBenchUpdated;
  // models.dev is the cache spine: do not write a cache that would make the vendored fallback look
  // fetched. Independent legs may only merge onto models.dev fetched now or already held in cache.
  if (!updated || (!modelsDevUpdated && current.source !== "cache")) {
    const reportedLegs = !modelsDevUpdated && current.source !== "cache"
      ? legs.map((leg) => leg.status === "updated"
        ? {
            ...leg,
            status: "failed" as const,
            detail: "fetched but discarded — models.dev spine unavailable",
            retry: "retry next refresh",
          }
        : leg)
      : legs;
    return { updated: false, catalog: current, legs: reportedLegs, ...(warnings.length ? { warning: warnings.join("; ") } : {}) };
  }
  const catalog: CatalogCache = {
    schemaVersion: 1,
    fetchedAt: legAt.modelsDev ?? current.catalog.fetchedAt,
    modelsDev,
    ...(artificialAnalysis !== undefined ? { artificialAnalysis } : {}),
    ...(liveBench !== undefined ? { liveBench } : {}),
    legFetchedAt: legAt,
  };
  writeCatalogCache(opts.repoRoot, catalog);
  return {
    updated,
    catalog: readCachedCatalog(opts.repoRoot, { now }),
    legs,
    ...(warnings.length ? { warning: warnings.join("; ") } : {}),
  };
}
