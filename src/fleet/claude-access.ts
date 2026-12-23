// A picker check is a separate, consented operation, never part of a sweep.
// No user-supplied command, checkout contents, system prompts or tool grants.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import { claudeCode } from "../adapters/claude-code.js";
import { offlineAdapters, readDoctor } from "../adapters/registry.js";
import { shq, type WorkerAdapter } from "../adapters/types.js";
import { loadConfigWithMode } from "../config/config.js";
import { stateDirName } from "../graph/graph.js";
import { claudeCatalog, claudeRestriction } from "./claude-catalog.js";
import { accessReceiptFor, executable, observationContext } from "./observations.js";
import { digest } from "./qualification-receipts.js";
import { readCommand, TIMEOUT_MS } from "./qualification-runner.js";

const response = z.object({ type: z.literal("result"), subtype: z.literal("success"), is_error: z.literal(false),
  result: z.string(), num_turns: z.literal(1), model: z.string().optional(),
  modelUsage: z.record(z.string(), z.object({ outputTokens: z.int().positive() })) });

// Require the CLI's actual usage attribution, not a model's claim about its own name.
export function exactAnswer(stdout: string, expected: string, nonce: string) {
  try {
    const raw = JSON.parse(stdout);
    // The CLI emits one compact record. Reject duplicate keys or alternate spellings.
    if (JSON.stringify(raw) !== stdout.trim()) return false;
    const r = response.parse(raw);
    return r.result.trim() === nonce && (r.model === undefined || r.model === expected)
      && Object.keys(r.modelUsage).length === 1 && Object.hasOwn(r.modelUsage, expected);
  } catch { return false; }
}

function resolveTarget(repo: string, adapters: WorkerAdapter[], key: string, now: number) {
  const [id, model, ...rest] = key.split(":");
  const installed = adapters.filter(a => a.id === "claude-code");
  if (id !== "claude-code" || rest.length || !/^claude-(?:opus|sonnet|haiku|fable|mythos)-\d{1,3}-\d{1,3}$/.test(model)
    || installed.length !== 1 || installed[0].hardcodedFlags?.binary !== "claude" || installed[0].vendor !== "anthropic"
    || (installed[0] !== claudeCode && !offlineAdapters(installed).length)) throw new Error("Select one exact Claude Code version.");
  const { cfg } = loadConfigWithMode(repo);
  const cli = executable("claude"), catalog = claudeCatalog(now, !!cfg.cliproxy?.baseUrl);
  const row = catalog.models.get(model);
  if (!cli || !row || row.disabled || row.section === "deprecated" || catalog.status !== "current")
    throw new Error(catalog.reason ?? "This model is not enabled in Claude Code's current picker. Check /model and reopen Fleet.");
  const restriction = claudeRestriction(cfg, model);
  if (restriction) throw new Error(restriction);
  const raw = readDoctor(repo), h = raw?.[id];
  if ((!raw && existsSync(join(repo, stateDirName(repo), "doctor.json"))) || h?.modelBilling?.[model] === "api"
    || h?.modelsHidden?.includes(model) || (h?.servable && !h.servable.includes(model)) || h?.modelRetirements?.[model]
    || [h?.modelIdentities?.[model], h?.modelAuth?.[model]?.identity].some(v => v !== undefined && v !== model))
    throw new Error("Conflicting billing, identity or availability. Review the saved checks first.");
  const context = observationContext(id, cli, cfg.cliproxy?.baseUrl);
  const stamp = digest([realpathSync(repo), context, row, catalog.at, catalog.until, cfg, h?.modelAuth?.[model]]);
  return { stamp, model, ...accessReceiptFor(context, model) };
}

export function previewAccess(repo: string, adapters: WorkerAdapter[], key: string, now: number) {
  const { prior, stamp } = resolveTarget(repo, adapters, key, now);
  if (prior?.state === "pending" && now - Date.parse(prior.at) <= TIMEOUT_MS) throw new Error("This model already has a pending access check.");
  return digest([stamp, prior]);
}

export async function checkAccess(repo: string, adapters: WorkerAdapter[], key: string, token: string, clock: () => number) {
  const now = clock(), target = resolveTarget(repo, adapters, key, now);
  if (token !== digest([target.stamp, target.prior]) || (process.env.VITEST && !offlineAdapters(adapters.filter(a => a.id === "claude-code")).length))
    throw new Error("Access check changed. Preview again.");
  const base = realpathSync(tmpdir()), root = realpathSync(repo);
  if (base === root || base.startsWith(root + sep)) throw new Error("Choose a temporary directory outside your checkout.");
  const cwd = mkdtempSync(join(base, "tickmarkr-access-"));
  let passed = false;
  try {
    const nonce = randomBytes(12).toString("hex"), path = join(cwd, "check");
    writeFileSync(path, `Reply with just this code, without using tools: ${nonce}`, { mode: 0o600 });
    target.record("pending", now);
    const args = ["claude", "-p", "", "--model", target.model, "--tools", "", "--permission-mode", "dontAsk",
      "--disable-slash-commands", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}', "--settings", '{"disableAllHooks":true,"promptSuggestionEnabled":false}',
      "--max-turns", "1", "--output-format", "json"];
    const result = await readCommand(`${args.map(shq).join(" ")} < ${shq(path)}`, cwd, TIMEOUT_MS, 64 * 1024);
    const end = clock();
    passed = typeof result !== "string" && result.validUtf8 && exactAnswer(result.stdout, target.model, nonce)
      && end >= now && end - now < TIMEOUT_MS && resolveTarget(repo, adapters, key, end).stamp === target.stamp;
    return passed;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    target.record(passed ? "passed" : "inconclusive", now);
  }
}
