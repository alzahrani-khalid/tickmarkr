import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "../drivers/agent-env.js";
import { withoutHostSession } from "../drivers/host-env.js";
import type { Effort } from "../graph/schema.js";
import { modelProvider } from "../route/preference.js";
import { parseWorkerResult, type ClassifiedWorkerResult } from "./prompt.js";
import {
  addUsage, applySeatPermission, channelsFromConfig, MODEL_ID_RE, shq, TokenUsageSchema,
  type AuthHealth, type BillingChannel, type TokenUsage, type WorkerAdapter,
} from "./types.js";

export const FREEHAND_VERSION_IDENTITY = /^freehand (\d+\.\d+\.\d+(?:[-+.][0-9A-Za-z.-]+)?)$/;

// FreeHand 0.1.5 writes one JSON object per line, with type first. A
// clipped final result must invalidate an earlier, fully decoded result.
const TERMINAL_ROW = /^\{\s*"type"\s*:\s*"(?:result|session)"/;

function readFreehandResults(raw: string) {
  let sessionSeen = false;
  let unsupportedSchema = false;
  let result: Record<string, unknown> | undefined;

  for (const line of raw.split("\n")) {
    const text = line.trim();
    if (!text.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      if (TERMINAL_ROW.test(text)) return { malformed: "incomplete freehand JSON row" };
      continue;
    }
    if (event === null || typeof event !== "object") continue;
    const row = event as Record<string, unknown>;
    if (row.type === "session") {
      sessionSeen = true;
      unsupportedSchema ||= row.schema !== 1;
    }
    if (row.type === "result") result = row;
  }

  if (unsupportedSchema) return { malformed: "unsupported freehand session schema" };
  return { sessionSeen, result };
}

function finishedStatus(status: unknown): boolean {
  return status === "done" || status === "replied";
}

export function parseFreehandResult(raw: string, nonce: string): ClassifiedWorkerResult {
  const fail = (summary: string, cause: NonNullable<ClassifiedWorkerResult["cause"]>): ClassifiedWorkerResult =>
    ({ ok: false, summary, deviations: [], raw, cause });
  const { malformed, sessionSeen, result } = readFreehandResults(raw);
  if (malformed) return fail(malformed, "malformed-verdict");
  if (!result) return fail("freehand produced no result row", raw.trim() ? "no-verdict" : "empty-output");
  const summary = typeof result.summary === "string" ? result.summary : undefined;
  if (!sessionSeen) return fail(summary ?? "freehand could not start a session", "startup-failure");
  if (!finishedStatus(result.status)) {
    return fail(summary ?? "freehand did not finish", "no-verdict");
  }
  if (summary === undefined) return fail("freehand result has no text summary", "malformed-verdict");
  return { ...parseWorkerResult(summary, nonce), raw };
}

const freehandHome = () => process.env.FREEHAND_HOME || join(homedir(), ".freehand");

interface FreehandSettings { provider?: unknown; api_base?: unknown; api_key_env?: unknown; auth?: unknown }

function readSettings(): FreehandSettings | null {
  return JSON.parse(readFileSync(join(freehandHome(), "config.json"), "utf8"));
}

function chatOptions(): string {
  let config: FreehandSettings | null;
  try {
    config = readSettings();
  } catch {
    throw new Error("freehand openai-chat requires a readable config.json");
  }
  const base = config?.api_base;
  const keyEnv = config?.api_key_env;
  if (typeof base !== "string" || typeof keyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
    throw new Error("freehand openai-chat config requires api_base and an api_key_env variable name");
  }

  // Forbid userinfo and query strings, which can carry credentials. Keep
  // the address out of errors and reject ambiguous HTTP URL spellings.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(base)?.[1];
  const url = URL.canParse(base) ? new URL(base) : undefined;
  if (!url || !authority || authority.includes("@") || url.username || url.password || /[\s\\?#]/.test(base)) {
    throw new Error("freehand api_base must be an HTTP(S) address without credentials, query, or fragment");
  }
  return ` --api-base ${shq(base)} --api-key-env ${shq(keyEnv)}`;
}

// The provider segment selects a service. Only these services establish a
// family reading without an operator declaration.
export function freehandModelVendor(model: string): string | undefined {
  const slash = model.indexOf("/");
  const provider = model.slice(0, slash);
  if (slash < 1 || slash === model.length - 1 ||
      !["openai-responses", "anthropic", "copilot", "openai-chat"].includes(provider)) return undefined;
  return modelProvider(model.slice(slash + 1), "") || undefined;
}

function probeFreehand(): AuthHealth {
  const options = { encoding: "utf8", timeout: 10_000, env: agentEnv(withoutHostSession()) } as const;
  const run = (args: string[], home?: string) => spawnSync("freehand", args, home
    ? { ...options, env: { ...options.env, FREEHAND_HOME: home } }
    : options);
  const identity = run(["--version"]);
  const version = FREEHAND_VERSION_IDENTITY.exec((identity.stdout || identity.stderr || "").trim())?.[1];
  if (identity.error || identity.status !== 0 || !version) return { installed: false, authed: false, models: [] };

  // Read the sign-in marker without recording the account identifier.
  const status = run(["status"]);
  const signedIn = !status.error && status.status === 0 && /^Signed in with ChatGPT(?: as .+)?$/m.test(status.stdout);
  const planAvailable = signedIn && !/^Plan usage is not enabled/m.test(status.stdout);
  const help = run(["--help"]);
  const choices = help.status === 0 && !help.error
    ? /--provider\s+\{([^}]+)\}/.exec(help.stdout)?.[1] : undefined;
  const providers = new Set(choices?.split(",").map((name) => name.trim()).filter((name) => /^[a-z\d][a-z\d._-]*$/i.test(name)));
  let settings: FreehandSettings | null = null;
  try { settings = readSettings(); } catch { /* FreeHand itself reports unusable settings. */ }
  const responsesSettings = (settings?.provider ?? "openai-responses") === "openai-responses" ? settings : null;
  const responsesBase = responsesSettings?.api_base;
  const defaultResponsesBase = !responsesBase ||
    (typeof responsesBase === "string" && responsesBase.replace(/\/+$/, "") === "https://api.openai.com/v1");
  const customKey = responsesSettings?.api_key_env;
  const savedKey = (name: string): string | undefined => {
    try {
      const value = JSON.parse(readFileSync(join(freehandHome(), "auth.json"), "utf8"))?.api_keys?.[name];
      return typeof value === "string" && value ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const customKeyAvailable = typeof customKey === "string" && customKey !== "OPENAI_API_KEY" &&
    (Boolean(options.env[customKey]) || savedKey(customKey) !== undefined);
  const responsesChannel = planAvailable && defaultResponsesBase && !customKeyAvailable &&
    (!responsesSettings?.auth || ["auto", "chatgpt"].includes(String(responsesSettings.auth))) ? "sub" : "api";

  const list = (provider: string) => {
    const args = ["models", "--provider", provider];
    if (provider !== "openai-responses" || !planAvailable || responsesChannel === "sub") return run(args);
    // FreeHand 0.1.5's models command prefers the signed-in token even for a custom API address.
    // Give this API listing the same config and selected API key, in a home with no plan credential.
    let isolated: string | undefined;
    try {
      isolated = mkdtempSync(join(tmpdir(), "tickmarkr-freehand-"));
      const keyName = typeof customKey === "string" && customKey ? customKey : defaultResponsesBase ? "OPENAI_API_KEY" : undefined;
      const key = keyName && savedKey(keyName);
      writeFileSync(join(isolated, "config.json"), JSON.stringify(responsesSettings ?? {}), { mode: 0o600 });
      if (keyName && key) {
        writeFileSync(join(isolated, "auth.json"), JSON.stringify({ api_keys: { [keyName]: key } }), { mode: 0o600 });
      }
      return run(args, isolated);
    } catch {
      return undefined;
    } finally {
      if (isolated) rmSync(isolated, { recursive: true, force: true });
    }
  };

  const models = new Set<string>();
  const modelBilling: NonNullable<AuthHealth["modelBilling"]> = {};
  let listed = false;
  for (const provider of providers) {
    const result = list(provider);
    if (!result || result.error || result.status !== 0) continue;
    if (provider === "openai-chat" &&
        (settings?.provider !== provider || typeof settings.api_base !== "string" || !settings.api_base.trim())) continue;
    listed = true;
    const channel: BillingChannel["channel"] | undefined =
      provider === "openai-responses" ? responsesChannel :
      provider === "copilot" ? "sub" :
      provider === "anthropic" || provider === "openai-chat" ? "api" : undefined;
    for (const line of result.stdout.split("\n")) {
      // FreeHand prints either a slug or a slug followed by two spaces and a display name.
      const slug = /^([^\s]+)(?:\s{2,}\(.*\))?$/.exec(line.trim())?.[1];
      if (!slug || !MODEL_ID_RE.test(slug)) continue;
      const model = `${provider}/${slug}`;
      models.add(model);
      if (channel) modelBilling[model] = channel;
    }
  }

  const health: AuthHealth = {
    installed: true,
    authed: (!status.error && status.status === 0) || models.size > 0,
    version,
    models: [...models],
    modelListing: { status: listed ? "succeeded" : "unavailable" },
    ...(listed ? { modelsDetectedAt: new Date().toISOString() } : {}),
    ...(Object.keys(modelBilling).length ? { modelBilling } : {}),
    ...(status.error || (status.status !== 0 && status.status !== 1) ? { note: "freehand status failed" } : {}),
  };
  return health;
}

function collectFreehandUsage(cwd: string, sinceMs: number): TokenUsage | undefined {
  if (!Number.isFinite(sinceMs)) return undefined;
  try {
    const worktree = realpathSync(cwd);
    const root = join(freehandHome(), "sessions");
    let usage: TokenUsage | undefined;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      let journal: string;
      try {
        const session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
        if (session?.cwd !== worktree) continue;
        journal = readFileSync(join(dir, "log", "journal.jsonl"), "utf8");
      } catch {
        continue;
      }
      // The session summary is cumulative. Journal calls carry individual timestamps
      // and their input includes the separately reported cache reads and writes.
      for (const line of journal.split("\n")) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.kind !== "model_call" || typeof row.ts !== "number" ||
            !Number.isFinite(row.ts) || row.ts * 1000 < sinceMs) continue;
        const parsed = TokenUsageSchema.safeParse({
          input: row.input_tokens, output: row.output_tokens,
          cacheRead: row.cached_tokens, cacheWrite: row.cache_write_tokens,
        });
        if (parsed.success && (parsed.data.input > 0 || parsed.data.output > 0)) {
          const { input, cacheRead, cacheWrite } = parsed.data;
          const uncached = input - (cacheRead ?? 0) - (cacheWrite ?? 0);
          if (uncached >= 0) usage = addUsage(usage, { ...parsed.data, input: uncached });
        }
      }
    }
    return usage;
  } catch {
    return undefined;
  }
}

export const freehand: WorkerAdapter = {
  id: "freehand",
  vendor: "mixed",
  probeCwd: "neutral",
  probe: async () => probeFreehand(),
  probeListsModels: true,
  channels: (cfg) => channelsFromConfig("freehand", cfg, freehandModelVendor),
  collectUsage: collectFreehandUsage,
  hardcodedFlags: { binary: "freehand", flags: ["--provider", "--model", "--effort", "--api-base", "--api-key-env", "-p", "--json"] },
  headlessCommand: (promptFile: string, model: string, effort?: Effort) =>
    applySeatPermission("freehand", promptFile, model, effort, () => {
      const slash = model.indexOf("/");
      if (!model || slash === 0 || slash === model.length - 1) throw new Error("freehand model must be <provider>/<model>");
      // An operator-declared bare id uses FreeHand's configured provider.
      let provider = model.slice(0, slash);
      if (slash < 0) {
        let configured: unknown;
        try { configured = readSettings()?.provider; } catch { /* FreeHand supplies its default. */ }
        provider = typeof configured === "string" && configured ? configured : "openai-responses";
      }
      const modelId = model.slice(slash + 1);
      return `freehand --provider ${shq(provider)} --model ${shq(modelId)}` +
        (effort ? ` --effort ${shq(effort)}` : "") +
        (provider === "openai-chat" ? chatOptions() : "") +
        ` -p '-' --json < ${shq(promptFile)}`;
    }),
  interactiveCommand: () => null,
  invoke(_task, _cwd, assignment, { promptFile }) {
    return { command: this.headlessCommand(promptFile, assignment.model, assignment.effort) };
  },
  parse: parseFreehandResult,
  failureText(raw) {
    const { result } = readFreehandResults(raw);
    return result && !finishedStatus(result.status) && typeof result.summary === "string" ? result.summary : "";
  },
  workerBriefLine: "- Before you start, read AGENTS.md and CLAUDE.md in the root of this worktree, whichever exist; this CLI does not load them here.",
  trustDialog: {
    kind: "none",
    reason: "FreeHand 0.1.5 headless mode skips project instructions and skills in untrusted folders without prompting",
  },
};
