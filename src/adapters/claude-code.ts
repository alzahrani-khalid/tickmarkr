import { applySeatPermission } from "./seat-permissions.js";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TickmarkrConfig } from "../config/config.js";
import type { Effort, Task } from "../graph/schema.js";
import { withoutHostSession } from "../drivers/host-env.js";
import { agentEnv } from "../drivers/agent-env.js";
import { parseWorkerResult } from "./prompt.js";
import { decodeClaudeStream } from "./claude-stream.js";
import { type Assignment, type AuthHealth, type BillingChannel, channelsFromConfig, type ContextUsage, declareInputBox, type Invocation, MODEL_ID_RE, promptArgument, promptFitsArgv, type SessionRef, shq, type TokenUsage, TokenUsageSchema, type TrustDialog, type WorkerAdapter, type WorkerLaunchContext } from "./types.js";
import { throwIfStopped } from "../run/execution-budget.js";

/** Under VITEST, the process environment with no injected settings path names no gateway, so no suite
 *  reaches a real one. The one guard claudeBaseUrl and the cliproxy override share (queue row 392 R6). */
export function vitestProcessInputs(env: NodeJS.ProcessEnv = process.env, settingsPath?: string): boolean {
  return Boolean(process.env.VITEST) && env === process.env && settingsPath === undefined;
}

/** The Claude CLI's base URL and the place it came from: ANTHROPIC_BASE_URL in the environment, else
 *  env.ANTHROPIC_BASE_URL in the user-scope settings file. `vars` is that place, so a caller reads the
 *  credential from where the URL came from. The ONE read claudeGatewayHost and the gateway listing
 *  (cliproxy.ts) share — queue row 392 R6, D-2187 add.11. Explicit inputs let tests avoid the
 *  operator's settings. */
export function claudeBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  settingsPath?: string,
): { baseUrl: string; source: "env" | "claude-settings"; vars: Readonly<Record<string, unknown>> } | undefined {
  if (vitestProcessInputs(env, settingsPath)) return undefined;
  if (env.ANTHROPIC_BASE_URL) return { baseUrl: env.ANTHROPIC_BASE_URL, source: "env", vars: env };
  let vars: unknown;
  try {
    const path = settingsPath ?? join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
    vars = JSON.parse(readFileSync(path, "utf8"))?.env;
  } catch {
    return undefined;
  }
  const baseUrl = (vars as { ANTHROPIC_BASE_URL?: unknown } | null | undefined)?.ANTHROPIC_BASE_URL;
  return typeof baseUrl === "string" ? { baseUrl, source: "claude-settings", vars: vars as Record<string, unknown> } : undefined;
}

/** A base URL's host when it names a gateway: api.anthropic.com and an unparseable URL name none. */
export function gatewayHostOf(baseUrl: string): string | undefined {
  try {
    const host = new URL(baseUrl).hostname;
    return host && host !== "api.anthropic.com" ? host : undefined;
  } catch {
    return undefined;
  }
}

/** User-scope base URL only; explicit inputs let tests avoid the operator's settings. */
export function claudeGatewayHost(
  env: NodeJS.ProcessEnv = process.env,
  settingsPath?: string,
): string | undefined {
  const claude = claudeBaseUrl(env, settingsPath);
  return claude && gatewayHostOf(claude.baseUrl);
}

// SPEND-01/SPEND-11: claude writes a per-session JSONL to ~/.claude/projects/<slug>/ where slug is the
// realpath'd cwd with every non-alphanumeric char replaced by "-" (verified 114/114 — 36-DIAGNOSIS.md).
// The old `/`-only formula missed the "." in `.tickmarkr/worktrees/…` — ENOENT on every worktree dispatch.
// Each assistant message carries a per-record ISO `timestamp` and message.usage. We read it POST-HOC
// (never the pane, never the trailer) and sum
// tokens for records whose top-level cwd matches this task's worktree AND whose timestamp is at/after
// `sinceMs` (this attempt's dispatch wall-clock, from the daemon). The cursor makes a per-attempt fold
// correct even though this store ACCUMULATES across attempts under a stable slug — without it, folding
// gives 3A+2B+C (checker blocker). Filter PER RECORD by the record's own timestamp, never file mtime.
// FAIL OPEN everywhere: any missing dir / unreadable file / torn line / no match / unparseable
// timestamp ⇒ undefined ⇒ unmetered. A metering read must NEVER throw — it must never fail a task.
// SPEND-06: we sum ONLY the four token counts. message.usage may also carry a costUSD — a NOTIONAL
// list price (0.74 for a two-token sub reply, LIVE-CHECK finding 3); we never read it. Money is
// Phase 18's operator-price × tokens derivation, not a CLI claim.
const MAX_SESSION_FILES = 20; // newest-first; a long-lived project dir can hold many sessions
const MAX_SESSION_BYTES = 8_000_000; // per-file cap; a runaway JSONL cannot make the read unbounded

// OBS-145: these aliases float at the Claude CLI layer, while their tier/pricing decisions were
// made for the dated identities below (claude-code seeds stamped 2026-07-09 — doctor's own lint).
// Updating a stamp is a deliberate benchmark-policy act; doctor only compares against it and never
// edits tiers, pricing, learned scores, or routing. `opus` is deliberately left at 4-8: the OBS-145
// drill probed the alias at claude-opus-4-8 matching its stamp, then captured it re-pointing to
// claude-opus-5 ~30 min later with zero events fired. The 2026-07-24 fit added an EXPLICIT
// claude-opus-5 channel to the repo overlay — it did not re-date this alias's stamps, so the
// alias channel still carries 4-8-dated tier/pricing while serving 5. That warning is true.
export const CLAUDE_ALIAS_IDENTITY_STAMPS = {
  // OBS-871, 2026-09-03: Fable's floating alias now resolves to the 5.1 benchmark identity.
  fable: "claude-fable-5-1",
  opus: "claude-opus-4-8",
  // v2.6.5 T9 (H, PREMISES-v265 P31): the author's live probeClaudeAliasIdentity call on 2026-09-30
  // resolved sonnet to claude-sonnet-5-5. Its sourced price/window and continuity tier basis live in
  // SOURCED_IDENTITY_RECORDS (catalog-remote.ts); this re-stamp re-dates no tier and adopts nothing.
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-4-5-20251001",
} as const;
export type ClaudeAlias = keyof typeof CLAUDE_ALIAS_IDENTITY_STAMPS;
export type ClaudeAliasIdentityProbe = (cwd: string, alias: ClaudeAlias) => string | undefined;

// v1.75 T2 / OBS-137: current Claude Code workspace-trust prompt (2.1.218). The full question
// distinguishes this startup gate from routine agent text.
// Queue row 342 (D-2180): Claude Code 2.1.318 renders the same question with its cursor on "No, exit" — a bare
// Enter EXITS the seat. So for this fingerprint `key` is the SUBMIT key only: src/run/trust-dialog.ts sends Down,
// re-reads the rendered frame and presses Enter only when the captured rows below prove "Yes" is selected.
export const CLAUDE_TRUST_DIALOG: TrustDialog = {
  fingerprint: "Quick safety check: Is this a project you created or one you trust?",
  key: "Enter",
};

// Queue row 342 (D-2180): the option rows and footer, verbatim from OBSERVER's hc screen captures of Claude Code
// 2.1.318 (02-read-dialog before Down, 04-read-after-down after it; tests/fixtures/claude-trust). Leading indents are
// load-bearing and never trimmed; the caret's padding is the only byte a comparison may normalise (U+00A0 → U+0020).
export const CLAUDE_TRUST_OPTION_ROWS = {
  noSelected: [" ❯ No, exit", "   Yes, I trust this folder"],
  yesSelected: ["   No, exit", " ❯ Yes, I trust this folder"],
  footer: " Enter to confirm · Esc to cancel",
} as const;

// OBS-201/262 nudge deliverability: claude-code is the ONLY member of NUDGEABLE_ADAPTERS, and the
// driver's deliverTyped pincer (readiness stable-frame → type → read-back → verified submit) needs a
// declared input box for any delivery whose command is not the adapter's own launch line — which a
// nudge never is. Without this declaration `requireInputBox` was false, readiness fell back to
// "the pane no longer echoes the command", and submission fell through to the positional fallback:
// the rescue that OBS-262 widened the gate for could not be verifiably delivered to the one adapter
// allowed to receive it.
//
// CAPTURED, not guessed (claude 2.1.220, tmux 120x30, 2026-08-03 — the state-to-PIXELS law):
//     ────────────────────────────────────────────  ← full-width rule
//     ❯ You are still assigned this task…       ← caret, NBSP, then the typed turn
//     ────────────────────────────────────────────  ← full-width rule
// Two findings the kimi-shaped guess would have got wrong, and both are fatal on their own:
//   1. claude's editor is NOT a bordered ╭─╮ box — it is one row FENCED BY TWO RULES, so a
//      `│ > ` fingerprint or a border-adjacency walk never fires.
//   2. the caret is padded with U+00A0, not a space. A `"❯ "` fingerprint with an ASCII space
//      matches nothing, ever — the OBS-152 failure mode exactly (six versions of "kimi is broken"
//      were all anchored matchers meeting a TUI that renders differently than assumed).
// `match` means THE EDITOR IS PAINTED and is deliberately true for an empty editor (readiness);
// `emptyMatch` is the stricter "painted AND carrying nothing", which is what proves a submit
// registered. Callers deciding submission must test emptyMatch first — see submissionRegistered.
const CLAUDE_ANSI_SGR_RE = /\u001B\[[0-9;]*m/g;
const CLAUDE_RULE_RE = /^─{8,}$/;
const CLAUDE_CARET_RE = /^❯\u00A0/;
const CLAUDE_CARET_EMPTY_RE = /^❯\u00A0\s*$/;
// A wrapped or multi-line turn grows the editor downward before the closing rule.
// ponytail: a fixed window, not a parser — raise it if a real capture ever shows a taller editor.
const CLAUDE_MAX_EDITOR_ROWS = 8;

function matchesClaudeEditor(paneText: string, empty: boolean): boolean {
  // Trim ASCII margins ONLY: String.trim() eats U+00A0, which would erase the very byte that
  // distinguishes claude's caret padding from an ordinary prompt line.
  const lines = paneText.replace(CLAUDE_ANSI_SGR_RE, "").split("\n").map((l) => l.replace(/^[ \t]+|[ \t]+$/g, ""));
  const caret = empty ? CLAUDE_CARET_EMPTY_RE : CLAUDE_CARET_RE;
  return lines.some((line, i) => {
    if (!caret.test(line)) return false;
    if (i === 0 || !CLAUDE_RULE_RE.test(lines[i - 1])) return false;
    for (let below = i + 1; below < lines.length && below <= i + CLAUDE_MAX_EDITOR_ROWS; below++) {
      if (CLAUDE_RULE_RE.test(lines[below])) return true;
    }
    return false;
  });
}

export const CLAUDE_INPUT_BOX = declareInputBox("claude-code", {
  fingerprint: "❯\u00A0",
  match: (paneText: string) => matchesClaudeEditor(paneText, false),
  emptyMatch: (paneText: string) => matchesClaudeEditor(paneText, true),
  // OBS-342: daemon-built launches carry intent through paneDispatchCommand; their wrapper bytes are
  // never re-parsed here. The first-delivery fact keeps direct driver consumers on the same honest
  // lifecycle: a fresh claude-code worker slot is a shell awaiting its launch, every later delivery
  // is a TUI turn awaiting this box. Both interactive and resume builders share that contract.
  firstDeliveryIsLaunch: true,
  // The 2026-08-03 capture reached a painted editor ~10s after the trust answer on a warm install.
  readinessTimeoutMs: 30_000,
} as Parameters<typeof declareInputBox>[1] & { firstDeliveryIsLaunch: true });

export function claudeSlug(real: string): string {
  return real.replace(/[^A-Za-z0-9]/g, "-");
}

// Shared resolution for context and resume identity: never scan a neighbouring session.
function sessionTranscriptPath(session: SessionRef): string | null {
  const real = realpathSync(session.cwd);
  const sid = session.id.replace(/\.jsonl$/i, "");
  if (!sid || sid.includes("/") || sid.includes("\\") || sid.includes("..")) return null;
  return join(homedir(), ".claude", "projects", claudeSlug(real), `${sid}.jsonl`);
}

// newest-first by mtime, bounded — mtime picks WHICH files to scan, never a record's cursor.
// Shared by collectUsage (spend) and readClaudeAliasIdentity (OBS-145): same store, same bounds.
function newestSessionFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      try {
        return { f, m: statSync(join(dir, f)).mtimeMs };
      } catch {
        return undefined; // a stat failure just drops that file
      }
    })
    .filter((x): x is { f: string; m: number } => x !== undefined)
    .sort((a, b) => b.m - a.m)
    .slice(0, MAX_SESSION_FILES)
    .map((x) => x.f);
}

export const belongsToAliasFamily = (identity: string, alias: string): boolean =>
  identity === alias || identity.split(/[^A-Za-z0-9]+/).includes(alias);

// Zero-token first choice: Claude assistant records state the resolved message.model. The newest
// matching family record in this cwd wins. Every failure is advisory/unknown, never an exception.
// Queue row 392 R6 law 3 (D-2187 add.11): behind a confirmed proxy the caller passes `classified` (the
// gateway family table). A proxy may serve a model from another family, which the family match alone can
// never attribute, so a record is attributed by the model the CLI requested ONLY: it is ours when its
// requestedModel names this model and its identity is classified or in this family. A record naming another
// model, or none, is never evidence (an unattributed gemini-3-pro may be fable's), so it can neither answer
// nor supersede an attributed one; with no attributed record the caller asks the stated-identity turn.
// The CLI records the id it sent, so an alias it resolves client-side matches no record and gets the turn.
// Without `classified` the read is exactly as at the base.
export function readClaudeAliasIdentity(cwd: string, alias: string, classified?: (identity: string) => boolean): string | undefined {
  try {
    const real = realpathSync(cwd);
    const dir = join(homedir(), ".claude", "projects", claudeSlug(real));
    let newest: { identity: string; timestamp: number } | undefined;
    for (const f of newestSessionFiles(dir)) {
      let text: string;
      try {
        text = readFileSync(join(dir, f), "utf8").slice(0, MAX_SESSION_BYTES);
      } catch {
        continue;
      }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const rec = raw as { cwd?: unknown; timestamp?: unknown; requestedModel?: unknown; message?: { model?: unknown } };
        if (rec.cwd !== real || typeof rec.message?.model !== "string") continue;
        const identity = rec.message.model;
        const timestamp = Date.parse(String(rec.timestamp));
        const ours = classified
          ? rec.requestedModel === alias && (classified(identity) || belongsToAliasFamily(identity, alias))
          : belongsToAliasFamily(identity, alias);
        if (!MODEL_ID_RE.test(identity) || !ours || !Number.isFinite(timestamp)) continue;
        if (!newest || timestamp > newest.timestamp) newest = { identity, timestamp };
      }
    }
    return newest?.identity;
  } catch {
    return undefined;
  }
}

// The stated-identity turn's trimmed reply, unfiltered, or undefined on any failure. Vitest never spawns
// a real agent CLI; tests inject the turn instead. Shared with the confirmed-proxy resolver (cliproxy.ts).
export function statedClaudeIdentity(cwd: string, model: string): string | undefined {
  if (process.env.VITEST) return undefined;
  throwIfStopped();
  try {
    const r = spawnSync("claude", [
      "-p",
      "State the exact model identifier serving this request. Reply with only that identifier.",
      "--model", model,
      "--permission-mode", "bypassPermissions",
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--output-format", "text",
    ], { cwd, encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"], env: agentEnv(withoutHostSession()) });
    if (r.error || r.status !== 0) return undefined;
    return (r.stdout || "").trim();
  } catch {
    return undefined;
  }
}

// Store silence earns one minimal stated-identity turn. The output contract is intentionally strict:
// one safe model id from the requested alias family, otherwise unknown/fail-open. Vitest never spawns
// a real agent CLI; tests inject the probe callback at resolveClaudeAliasIdentity instead.
export function probeClaudeAliasIdentity(cwd: string, alias: ClaudeAlias): string | undefined {
  const identity = statedClaudeIdentity(cwd, alias);
  return identity !== undefined && MODEL_ID_RE.test(identity) && belongsToAliasFamily(identity, alias) ? identity : undefined;
}

export function resolveClaudeAliasIdentity(
  cwd: string,
  alias: ClaudeAlias,
  probe: ClaudeAliasIdentityProbe = probeClaudeAliasIdentity,
): string | undefined {
  return readClaudeAliasIdentity(cwd, alias) ?? probe(cwd, alias);
}

export function probeVersion(bin: string): AuthHealth {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10000, env: agentEnv(withoutHostSession()) });
  if (r.error || r.status !== 0) return { installed: false, authed: false, models: [] };
  return {
    installed: true,
    authed: true,
    version: (r.stdout || r.stderr).trim().split("\n")[0],
    models: [],
    note: "auth assumed; verified at dispatch (failover on auth/quota errors)",
  };
}

// OBS-1182: an absent effort renders nothing, so the CLI keeps its own default. Every builder places
// it right after --model's value and before another flag, never before the prompt positional.
const claudeEffortFlag = (effort?: Effort): string => (effort ? ` --effort ${shq(effort)}` : "");

const WORKER_SETTINGS = `'{"promptSuggestionEnabled":false,"remoteControlAtStartup":false}'`;

export const claudeCode: WorkerAdapter = {
  id: "claude-code",
  vendor: "anthropic",
  probeCwd: "neutral",
  probe: async () => probeVersion("claude"),
  channels: (cfg: TickmarkrConfig): BillingChannel[] => channelsFromConfig("claude-code", cfg),
  // v1.65 T3: every flag the command builders below hardcode — doctor checks `claude --help` still
  // lists each (all present on claude 2.x, verified 2026-07-22). Advisory only, never routing.
  hardcodedFlags: { binary: "claude", flags: ["-p", "--model", "--permission-mode", "--strict-mcp-config", "--mcp-config", "--output-format", "-r", "--prompt-suggestions", "--settings", "--effort", "--verbose", "--no-session-persistence"] },
  // --strict-mcp-config --mcp-config '{"mcpServers":{}}': pin the MCP surface to empty so fresh-worktree
  // workers/gates don't load project .mcp.json servers (herdr scrapes dialogs as idle — v1.4 incident,
  // memory tickmarkr-worker-mcp-dialog-stall). Live-verified 2026-07-10 on claude 2.1.205 (operator check):
  // headless (-p) fully suppressed — exit 0, no dialog. Interactive TUI STILL shows the project
  // MCP-enable dialog (project trust/enablement, not config loading); Esc dismisses it, and tickmarkr's
  // blocked/idle paging surfaces the pane to the operator (same path as cursor's trust dialog).
  // Gotchas (both bit the 2026-07-10 live check): bare '{}' is REJECTED ("mcpServers: expected record"),
  // and --mcp-config is VARIADIC — a positional after it is eaten as a config-file path, so another
  // flag must always follow the value, never the prompt.
  // The empty -p argument selects print mode while stdin carries the prompt, keeping its nonce out
  // of process argv. The redirect path is shell-quoted independently from the model.
  // Row 609: the stream form is a judge's or reviewer's turn, which is never resumed and whose whole stream is kept with
  // the run, so Claude keeps no copy of it. The text form is also a worker's: its usage is read from the session file.
  headlessCommand: (promptFile: string, model: string, effort?: Effort, output?: "stream") =>
    applySeatPermission("claude-code", promptFile, model, effort, () =>
      `claude -p '' --model ${shq(model)}${claudeEffortFlag(effort)} --permission-mode bypassPermissions --strict-mcp-config --mcp-config '{"mcpServers":{}}' --output-format ${output === "stream" ? "stream-json --verbose --no-session-persistence" : "text"} < ${shq(promptFile)}`),
  streamTurn: decodeClaudeStream,
  // HYG-03 / OBS-137: the residual first-entry dialog is workspace trust, not MCP config loading.
  // Claude's only store is global last-writer-wins ~/.claude.json, so tickmarkr still does not seed it;
  // the daemon safely answers only the exact adapter-declared dialog once per slot.
  //
  // v2.1.3 T7 --prompt-suggestions false: claude paints a PREDICTED next prompt into the editor after
  // a turn. On a pane it is pixel-identical to a seat's own unsubmitted draft, so every occupancy
  // reader downstream — the input-box occupiedMatch above, the stall watchdog that sweeps for a
  // parked turn — reads the vendor's ghost text as work in progress and waits out its window on a
  // worker that is idle. Suppressed at the SOURCE instead: the two builders that seed a real terminal
  // are exactly these (interactive, resume); the -p builder has no editor to paint into and is out of
  // scope. Live-checked against claude 2.1.246: the flag parses and `false` is an allowed choice
  // ("Allowed choices are true, false, 1, 0, yes, no, on, off").
  // Placement is NOT free: --mcp-config above is variadic and eats the next positional (2026-07-10
  // live check ate the prompt), and --prompt-suggestions takes an OPTIONAL value — appended directly
  // before the prompt it would swallow it the same way. So the setting's value is always followed by
  // another flag, never by the prompt positional.
  // Remote Control is OFF for workers: a user's remoteControlAtStartup otherwise registers every pane
  // worker as a Remote Control session and a local peer, an input channel tickmarkr never records (607 of
  // 607 interactive workers on one host, 2026-10-05). --settings outranks the user setting (live-checked
  // against claude 2.1.289: the banner's /rc marker is gone with the key, present without it). The -p form
  // never registers.
  // OBS-931: the same ONE-argv-string hazard as codex (OBS-930) — over promptArgvCeiling() the TUI
  // launch would E2BIG on Linux, so it returns null → worker-mode-fallback → the headless form.
  // resumeCommand keeps the shape: its contract returns a string (composer delivery is 2.4.3 work).
  interactiveCommand: (promptFile: string, model: string, effort?: Effort, ctx?: WorkerLaunchContext) =>
    promptFitsArgv(promptFile, undefined, ctx?.promptBytes)
      ? applySeatPermission("claude-code", promptFile, model, effort, () => `claude --model ${shq(model)}${claudeEffortFlag(effort)} --strict-mcp-config --mcp-config '{"mcpServers":{}}' --settings ${WORKER_SETTINGS} --prompt-suggestions false --permission-mode bypassPermissions "$(cat ${shq(promptFile)})"`)
      : null,
  trustDialog: CLAUDE_TRUST_DIALOG,
  inputBox: CLAUDE_INPUT_BOX,
  // A resumed attempt lands in the same painted editor, so it carries the same ghost-text suppression
  // and the same value-then-flag placement.
  resumeCommand: (sessionId: string, promptFile: string, model: string, effort?: Effort) =>
    applySeatPermission("claude-code", promptFile, model, effort, () =>
      `claude -r ${shq(sessionId)} --model ${shq(model)}${claudeEffortFlag(effort)} --strict-mcp-config --mcp-config '{"mcpServers":{}}' --settings ${WORKER_SETTINGS} --prompt-suggestions false --permission-mode bypassPermissions ${promptArgument(promptFile)}`, sessionId),
  invoke(task: Task, _cwd: string, a: Assignment, ctx: { promptFile: string }): Invocation {
    return { command: this.headlessCommand(ctx.promptFile, a.model, a.effort) };
  },
  parse: parseWorkerResult,
  collectUsage(cwd: string, sinceMs: number): TokenUsage | undefined {
    try {
      const real = realpathSync(cwd); // resolve symlinks (darwin /tmp → /private/tmp)
      const slug = claudeSlug(real);
      const dir = join(homedir(), ".claude", "projects", slug);
      let input = 0, output = 0, kept = false;
      let cacheRead: number | undefined, cacheWrite: number | undefined;
      const seen = new Set<string>(); // message.id is globally unique across session files in one call
      for (const f of newestSessionFiles(dir)) {
        let text: string;
        try {
          text = readFileSync(join(dir, f), "utf8").slice(0, MAX_SESSION_BYTES);
        } catch {
          continue; // unreadable file ⇒ skip
        }
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let recRaw: unknown;
          try {
            recRaw = JSON.parse(line); // torn final line / garbage ⇒ dropped
          } catch {
            continue;
          }
          const rec = recRaw as { cwd?: unknown; timestamp?: unknown; message?: { id?: unknown; usage?: unknown } };
          if (rec.cwd !== real) continue;
          const u = rec.message?.usage;
          if (!u || typeof u !== "object") continue;
          const ts = Date.parse(String(rec.timestamp));
          if (!Number.isFinite(ts) || ts < sinceMs) continue; // absent/unparseable/pre-cursor ⇒ skip
          // claude splits one assistant response across N records (one per content block), each
          // repeating the FULL message.usage; dedup after the cursor so a pre-sinceMs id cannot poison seen.
          const id = rec.message?.id;
          if (typeof id === "string") { if (seen.has(id)) continue; seen.add(id); }
          const uu = u as Record<string, unknown>;
          const n = (k: string) => (typeof uu[k] === "number" ? (uu[k] as number) : 0);
          input += n("input_tokens");
          output += n("output_tokens");
          if ("cache_read_input_tokens" in uu) cacheRead = (cacheRead ?? 0) + n("cache_read_input_tokens");
          if ("cache_creation_input_tokens" in uu) cacheWrite = (cacheWrite ?? 0) + n("cache_creation_input_tokens");
          kept = true;
        }
      }
      if (!kept) return undefined; // nothing matched ⇒ unmetered, never {input:0,…}
      const out: TokenUsage = { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
      const p = TokenUsageSchema.safeParse(out);
      return p.success ? p.data : undefined;
    } catch {
      return undefined; // missing dir / any throw ⇒ fail open
    }
  },
  readSessionTranscript(session: SessionRef): { bytes: number } | null {
    try {
      const file = sessionTranscriptPath(session);
      return file ? { bytes: readFileSync(file).byteLength } : null;
    } catch {
      return null;
    }
  },
  // v1.23 T1: last-turn context fill from ~/.claude/projects/<slug>/<sessionId>.jsonl ONLY.
  // tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens of the LAST
  // assistant usage record (not a sum over turns — ctx-watch.sh class; overseer wake signal).
  // Disk read only: no claude spawn, no pane, no network. null = unknown.
  contextUsage(session: SessionRef): ContextUsage | null {
    try {
      const file = sessionTranscriptPath(session);
      if (!file) return null;
      let text: string;
      try {
        text = readFileSync(file, "utf8").slice(0, MAX_SESSION_BYTES);
      } catch {
        return null;
      }
      let last: number | undefined;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let recRaw: unknown;
        try {
          recRaw = JSON.parse(line);
        } catch {
          continue;
        }
        const rec = recRaw as { message?: { usage?: unknown } };
        const u = rec.message?.usage;
        if (!u || typeof u !== "object") continue;
        const uu = u as Record<string, unknown>;
        const n = (k: string) => (typeof uu[k] === "number" ? (uu[k] as number) : 0);
        // last turn wins — overwrite, never accumulate (the sum-over-turns bug this API exists to avoid)
        last = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
      }
      if (last === undefined) return null;
      return { tokens: last };
    } catch {
      return null;
    }
  },
};
