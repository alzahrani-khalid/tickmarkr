import { applySeatPermission } from "./seat-permissions.js";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkedAuthority } from "../run/git-trust.js";
import type { TickmarkrConfig } from "../config/config.js";
import type { Effort, Task } from "../graph/schema.js";
import { probeVersion } from "./claude-code.js";
import { parseWorkerResult } from "./prompt.js";
import { type Assignment, type BillingChannel, channelsFromConfig, declareInputBox, type FocusedVerifyLaunch, type Invocation, MODEL_ID_RE, type ModelRetirement, promptFitsArgv, shq, type TokenUsage, TokenUsageSchema, type TrustDialog, type TrustVerdict, type WorkerAdapter, type WorkerLaunchContext } from "./types.js";

// SPEND-07: codex writes per-session JSONL to ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl — date-partitioned,
// NOT cwd-keyed. session_meta.payload.cwd is FILE-SCOPED (one codex exec per cwd). token_count events carry
// per-turn DELTAS in payload.info.last_token_usage; we read POST-HOC (never the pane, never the trailer).
// last_token_usage is the per-turn DELTA; total_token_usage is the session cumulative — reading it is the
// 3A+2B+C trap (arithmetic-verified 29-RESEARCH.md). Filter PER RECORD by top-level ISO timestamp >= sinceMs
// (this attempt's dispatch wall-clock). reasoning_output_tokens ⊂ output_tokens — omit reasoning entirely;
// report.ts total() cross-sums reasoning and populating it double-counts (claude reference impl also omits it).
// FAIL OPEN everywhere: missing dir / torn line / info:null / bad timestamp / cwd mismatch ⇒ undefined.
const MAX_SESSION_FILES = 20;
const MAX_SESSION_BYTES = 8_000_000;
const DAY_MS = 86_400_000;

function codexSessionDayDirs(sessions: string, sinceMs: number): string[] {
  const out: string[] = [];
  let years: string[];
  try {
    years = readdirSync(sessions);
  } catch {
    return [];
  }
  for (const y of years) {
    if (!/^\d{4}$/.test(y)) continue;
    const yPath = join(sessions, y);
    let months: string[];
    try { months = readdirSync(yPath); } catch { continue; }
    for (const m of months) {
      if (!/^\d{2}$/.test(m)) continue;
      const mPath = join(yPath, m);
      let days: string[];
      try { days = readdirSync(mPath); } catch { continue; }
      for (const d of days) {
        if (!/^\d{2}$/.test(d)) continue;
        if (Date.UTC(Number(y), Number(m) - 1, Number(d)) + 2 * DAY_MS > sinceMs) out.push(join(y, m, d));
      }
    }
  }
  return out;
}

// v1.5 MODEL-01: codex has NO list subcommand (verified 2026-07-10 — `codex models` errors); its
// own ~/.codex/models_cache.json is a timestamped JSON cache. File read, zero subprocess/network.
// Fails OPEN to { models: [] } on missing/corrupt cache. Version drift observed (installed CLI
// 0.143.0 vs cache client_version 0.144.0, 2026-07-10) — hence the defensive try/catch and no shape
// assumptions. CODEX_HOME is codex's own relocation env. fetchedAt is the honest codex knowledge age.
// v2.6.4 T2 (B1a): each entry's `upgrade` is the CLI's own retirement notice; its successor is whatever
// that notice names — never a fixed id in this file. A listed row with upgrade: null records known clean;
// a malformed or absent `upgrade` records nothing, so that id stays unknown. v2.6.9 (queue row 64): the CLI
// HIDES a model before it retires it (0.162.0, 2026-10-08: gpt-5.5 visibility "hide" with a dated
// upgrade), so a valid dated notice is read from hidden rows too; a hidden row still never lists, and a
// hidden row without a dated notice records nothing (delisted is not known clean). `hidden` names every
// visibility "hide" row (D-1526: routing evidence). An unreadable cache returns neither (unknown, never clean).
export function readCodexModelsCache(path?: string): { clientVersion?: string; successors?: Record<string, string>; complete?: boolean; models: string[]; fetchedAt?: string; retirements?: Record<string, ModelRetirement | null>; hidden?: string[] } {
  const p = path ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");
  try {
    const d = JSON.parse(readFileSync(p, "utf8"));
    const rows = (d.models ?? [])
      .filter((m: any) => typeof m?.slug === "string" && m.slug.length > 0 && MODEL_ID_RE.test(m.slug));
    const listed = rows.filter((m: any) => m.visibility === "list");
    const successors: Record<string, string> = {};
    const retirements: Record<string, ModelRetirement | null> = {};
    for (const m of rows) {
      if (typeof m.upgrade?.model === "string" && MODEL_ID_RE.test(m.upgrade.model)) successors[m.slug] = m.upgrade.model;
      const notice = codexRetirement(m.upgrade);
      if (notice === undefined || (notice === null && m.visibility !== "list")) continue;
      retirements[m.slug] = notice;
    }
    const hidden = rows.filter((m: any) => m.visibility === "hide").map((m: any) => m.slug as string);
    const complete = rows.length === d.models.length && rows.every((m: any) => m.visibility === "list" || m.visibility === "hide");
    return { complete, successors, ...(typeof d.client_version === "string" ? { clientVersion: d.client_version } : {}), models: listed.map((m: any) => m.slug as string), fetchedAt: typeof d.fetched_at === "string" ? d.fetched_at : undefined, retirements, hidden };
  } catch {
    return { models: [] };
  }
}

function codexRetirement(upgrade: unknown): ModelRetirement | null | undefined {
  if (upgrade === null) return null;
  const u = upgrade as { retirement_at?: unknown; model?: unknown } | undefined;
  if (typeof u?.retirement_at !== "string" || !Number.isFinite(Date.parse(u.retirement_at))) return undefined;
  if (u.model === undefined) return { retiresAt: u.retirement_at };
  // the successor id comes from an external file and is rendered in lints — same charset gate as slugs
  return typeof u.model === "string" && MODEL_ID_RE.test(u.model) ? { retiresAt: u.retirement_at, successor: u.model } : undefined;
}

// Queue row 2 item a (D-2112, D-2114): tickmarkr renders literal roots from the checked authority,
// never a launch-shell git lookup. The worker's common dir must be the run repository's trusted one.
// Closed table: gitdir only when distinct, common objects, and the assigned branch's ref/reflog leaf
// only while its HEAD still names that branch. Ordinary checkouts omit gitdir; packed-refs stays denied.
// Any refusal, absent context or forbidden byte yields []; permitted bytes survive TOML and shq exactly.
// Queue row 151: sibling refs inside the assigned leaf remain writable.
export function renderCodexGitGrant(ctx?: Partial<WorkerLaunchContext>): string {
  let roots: string[] = [];
  try {
    if (!ctx?.cwd || !ctx.branch || !ctx.repoRoot) throw new Error("missing launch context");
    const authority = checkedAuthority(ctx.cwd);
    const run = checkedAuthority(ctx.repoRoot);
    if (!authority || !run || authority.common !== run.common) throw new Error("foreign git authority");
    const { gitdir, common } = authority;
    roots = [...(gitdir === common ? [] : [gitdir]), `${common}/objects`];
    const head = readFileSync(join(gitdir, "HEAD"), "utf8");
    if (head === `ref: refs/heads/${ctx.branch}\n` || head === `ref: refs/heads/${ctx.branch}`) {
      const ref = `refs/heads/${ctx.branch}`;
      const leaf = ref.slice(0, ref.lastIndexOf("/"));
      roots.push(`${common}/${leaf}`, `${common}/logs/${leaf}`);
    }
    if (roots.some(root => /[\x00-\x1f\x7f"\\]/.test(root))) roots = [];
  } catch { roots = []; }
  // The daemon provisions this leaf independently of Git authority.
  const exchange = ctx?.focusedVerify?.dir;
  if (exchange && isAbsolute(exchange) && !/[\x00-\x1f\x7f]/.test(exchange)) roots.push(exchange);
  return `-c ${shq(`sandbox_workspace_write.writable_roots=[${roots.map(root => JSON.stringify(root)).join(",")}]`)}`;
}

// Codex filters inherited variables with names containing TOKEN from its tool shells.
function focusedVerifyShellFlags(exchange?: FocusedVerifyLaunch): string {
  if (!exchange) return "";
  return Object.entries({
    TICKMARKR_FOCUSED_VERIFY_DIR: exchange.dir,
    TICKMARKR_FOCUSED_VERIFY_TOKEN: exchange.token,
  }).map(([key, value]) => ` -c ${shq(`shell_environment_policy.set.${key}=${JSON.stringify(value)}`)}`).join("");
}

// OBS-125: codex 0.144.x gates enabled hooks behind PER-PROJECT-PATH hook trust — a NEW gate distinct
// from the directory trust seedCodexTrust seeds. Every worker runs in a fresh ephemeral worktree, an
// untrusted project, so codex re-prompts "Hooks need review" and the interactive worker stalls forever
// (run-20260722/23 incidents). This flag runs the operator's OWN already-trusted hooks — including the
// ~/.codex/hooks.json herdr-agent-state hook herdr relies on for agent detection, so the hooks can't
// just be disabled — WITHOUT requiring persisted per-path trust for this invocation. It KEEPS the
// -s/--sandbox workspace-write sandbox (deliberately NOT --dangerously-bypass-approvals-and-sandbox,
// which would drop the sandbox). Listed by `codex --help` and `codex exec --help` (verified 2026-07-23).
const CODEX_HOOK_TRUST = "--dangerously-bypass-hook-trust";
// Queue row 340 (D-2180): `codex --help` (captured with hc 0.1.17) documents --no-daemon as "Run without the shared
// background server, even if it is already running"; hc's manual requires it so a worker's tools stay in its own
// terminal's process tree instead of a shared app-server. Shipped unconditionally on BOTH existing forms on every host.
// It is a ROOT option, absent from `codex exec --help`: `codex exec … --no-daemon` exits 2 with "unexpected argument
// '--no-daemon' found" (codex-cli 0.166.0, 2.20.1 hotfix, D-2183), so the headless form carries it BEFORE `exec`, and the
// TUI form immediately after CODEX_HOOK_TRUST. tests/fixtures/codex-help holds both captured help texts; every flag of
// each form must appear in the help of the command that parses it. No help probe and no fallback: a CLI too old for it
// fails its launch visibly, and doctor's advisory flag-drift row names it (hardcodedFlags below).
export const CODEX_NO_DAEMON = "--no-daemon";
// OBS-1182: config override, not a flag — codex has no --effort. Absent renders nothing (CLI default);
// placed before --model so --model's value stays the last flag before the prompt, as it always was.
const codexEffortFlag = (effort?: Effort): string => (effort ? ` -c ${shq(`model_reasoning_effort=${effort}`)}` : "");

// v1.75 T2 / OBS-137: current Codex workspace-trust prompt (0.144.6). The exact heading
// is distinct from normal agent output; Enter accepts the selected "Yes, continue" option.
export const CODEX_TRUST_DIALOG: TrustDialog = {
  fingerprint: "Do you trust the contents of this directory?",
  key: "Enter",
};

// OBS-930 / OBS-136: the codex TUI's composer, CAPTURED (codex 0.153.4, herdr pane read, 2026-09-05
// 15:48Z — tests/fixtures/codex-input-box, provenance in its README), never guessed:
//     (background row)
//     › Ask Codex to do anything        ← U+203A, ASCII space, then the DIM placeholder (empty) or the draft
//     (background row)
//     gpt-5.6-luna medium · /private/tmp/tkr-obs930-smoke   ← footer: <model> <effort> · <cwd>
// Two facts a fingerprint alone would get wrong: (1) a submitted turn is echoed into the transcript
// with the SAME caret (`› You are a smoke test.`), and so is the trust dialog's cursor (`› 1. Yes,
// continue`) — only the composer is followed by the footer row, so the footer is the anchor, exactly
// as claude's editor is anchored by its rules; (2) an EMPTY composer paints its placeholder as text,
// so "empty" is a closed allowlist of captured placeholders (0.153.4 above; 0.144.5's
// `Run /review on my current changes` from tests/fixtures/codex-mcp-spinner). An unknown placeholder
// reads as occupied and a submit onto it fails closed by name (OBS-140) — a fixture-capture chore,
// never a drive-by widening. `match` is THE COMPOSER IS PAINTED (true while empty, true mid-turn);
// `emptyMatch` is painted AND carrying nothing — the only positive evidence a submit registered.
const CODEX_ANSI_SGR_RE = /\u001B\[[0-9;]*m/g;
const CODEX_CARET_RE = /^› /;
const CODEX_PLACEHOLDER_RE = /^› (?:Ask Codex to do anything|Run \/review on my current changes)$/;
const CODEX_FOOTER_RE = /^\S+(?: \S+)? · \S/;
// A wrapped or multi-line draft grows the composer downward before the footer.
// ponytail: a fixed window, not a parser — raise it if a real capture ever shows a taller composer.
const CODEX_MAX_COMPOSER_ROWS = 8;

function matchesCodexComposer(paneText: string, empty: boolean): boolean {
  const lines = paneText.replace(CODEX_ANSI_SGR_RE, "").split("\n").map((l) => l.trim());
  const caret = empty ? CODEX_PLACEHOLDER_RE : CODEX_CARET_RE;
  return lines.some((line, i) => {
    if (!caret.test(line)) return false;
    for (let below = i + 1; below < lines.length && below <= i + CODEX_MAX_COMPOSER_ROWS; below++) {
      if (CODEX_FOOTER_RE.test(lines[below]!)) return true;
      // only the composer's own rows may sit between the caret row and the footer: the background
      // rows (blank in a text read) and a draft's continuation rows — never another caret row
      if (lines[below] !== "" && CODEX_CARET_RE.test(lines[below]!)) return false;
    }
    return false;
  });
}

export const CODEX_INPUT_BOX = declareInputBox("codex", {
  fingerprint: "› ",
  match: (paneText: string) => matchesCodexComposer(paneText, false),
  emptyMatch: (paneText: string) => matchesCodexComposer(paneText, true),
  // As for claude (OBS-342): a fresh codex worker slot is a shell awaiting its launch line; every
  // later delivery is a TUI turn awaiting this composer.
  firstDeliveryIsLaunch: true,
  // The 2026-09-05 capture painted the composer ~10 s after the trust answer with MCP suppressed;
  // claude's bound, kept for the same cold-start reasons.
  readinessTimeoutMs: 30_000,
} as Parameters<typeof declareInputBox>[1] & { firstDeliveryIsLaunch: true });

// v1.22 T5 / OBS-16: codex keys trust on absolute path under [projects."<root>"] trust_level="trusted"
// in ~/.codex/config.toml (CODEX_HOME relocates the dir). Worktrees inherit parent-project trust when
// the REPO ROOT is trusted — seed the root once, cover every future worktree. Idempotent: a second
// call that finds the entry returns trusted without rewriting. configPath is the test seam.
export function seedCodexTrust(repoRoot: string, configPath?: string): TrustVerdict {
  let root: string;
  try {
    root = realpathSync(repoRoot);
  } catch {
    root = repoRoot;
  }
  const cfgPath = configPath ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  // TOML quoted-key form matches codex's own writer: [projects."/abs/path"]
  const header = `[projects.${JSON.stringify(root)}]`;
  const entry = `${header}\ntrust_level = "trusted"\n`;
  let text = "";
  try {
    text = readFileSync(cfgPath, "utf8");
  } catch {
    /* missing file — seed creates it */
  }
  if (hasCodexTrustedProject(text, root)) return { status: "trusted" };
  // exact one-time operator command if the write fails (readonly home, sandbox, etc.)
  const once = `mkdir -p ${shq(dirname(cfgPath))} && printf '\\n[projects.%s]\\ntrust_level = "trusted"\\n' ${shq(JSON.stringify(root))} >> ${shq(cfgPath)}`;
  try {
    mkdirSync(dirname(cfgPath), { recursive: true });
    const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
    writeFileSync(cfgPath, `${base}\n${entry}`, { mode: 0o600 });
    return { status: "seeded" };
  } catch {
    return { status: "action-required", command: once };
  }
}

// Match [projects."/path"] or [projects.'/path'] then trust_level = "trusted" before the next section.
export function hasCodexTrustedProject(text: string, root: string): boolean {
  const esc = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    String.raw`\[projects\.(?:"${esc}"|'${esc}')\][^\[]*?trust_level\s*=\s*"trusted"`,
    "s",
  );
  return re.test(text);
}

// v1.57 T1 / OBS-82: first key segment after `mcp_servers.` — bare, "basic", or 'literal' TOML
// keys; sub-tables ([mcp_servers.x.env]) dedupe to their server name. Fails OPEN to [] on a
// missing/unreadable config (fresh install has none — base flags must still work).
export function codexConfigMcpServerNames(configPath?: string): string[] {
  const p = configPath ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
  let text: string;
  try {
    text = readFileSync(p, "utf8");
  } catch {
    return [];
  }
  const names = new Set<string>();
  for (const m of text.matchAll(/^[ \t]*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/gm)) {
    names.add((m[1] ?? m[2] ?? m[3]) as string);
  }
  return [...names];
}

// OBS-24 → OBS-82: -c 'mcp_servers={}' was codex's analog of claude's --strict-mcp-config, but
// codex ≥0.144 MERGES the empty inline table with config instead of replacing it (live probe
// 2026-07-18, codex-cli 0.144.5: `mcp list` identical with and without the override) — so a down
// operator-global MCP server wedges startup indefinitely again (OBS-82: 45m spinner). No global
// MCP kill switch exists (`codex features list` has nothing MCP-shaped), and plugin-bundled
// servers (~/.codex/plugins/cache) never appear under [mcp_servers.*], so suppression is
// two-pronged: --disable plugins kills plugin loading (incl. the OBS-82 sites-design-picker),
// per-name enabled=false overrides kill every server named in $CODEX_HOME/config.toml. The empty
// table stays for older codex (replace semantics there; harmless no-op under merge). The LIVE
// test in real-adapters.test.ts runs this exact builder against the real `codex mcp list`
// surface and asserts zero enabled servers — executable proof, not a comment claim. Scanned
// names reach the shell line ONLY through shq — config values flow into shells.
export function codexMcpSuppressionFlags(configPath?: string): string {
  const flags = ["--disable plugins", `-c 'mcp_servers={}'`];
  for (const name of codexConfigMcpServerNames(configPath)) {
    const key = /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
    flags.push(`-c ${shq(`mcp_servers.${key}.enabled=false`)}`);
  }
  return flags.join(" ");
}

// Queue row 2 (D-2112): non-worker seats omit the grant; workers carry the rendered argument.
const codexExec = (promptFile: string, model: string, effort: Effort | undefined, grant: string): string =>
  `codex ${CODEX_NO_DAEMON} exec --sandbox workspace-write ${CODEX_HOOK_TRUST} ${codexMcpSuppressionFlags()}${grant}${codexEffortFlag(effort)} --model ${shq(model)} - < ${shq(promptFile)}`;

// Queue row 406; D-2187 add.99 and add.100: a judge or review seat that starts the task's suite needs Vite's
// config-bundle temp folder writable, and the worktree's node_modules is the provisioned link into the main checkout.
// The grant is exactly ONE root: the `.vite-temp` leaf directly under the RESOLVED dependency root, created before
// launch. A pre-existing leaf that is a symlink, not a directory, or resolves anywhere but that exact path throws
// (the caller's seat-launch failure) — never a fallback to the dependency root or the link target. A worktree with no
// dependency directory keeps the base grantless launch. Residual (add.100 M8): the seat may write or remove other
// generated config modules in that shared temp folder; no installed package and no git metadata becomes writable.
export function codexSeatViteLeaf(cwd: string): string | undefined {
  let deps: string;
  try {
    deps = realpathSync(join(cwd, "node_modules"));
    if (!statSync(deps).isDirectory()) return undefined;
  } catch { return undefined; }
  const leaf = join(deps, ".vite-temp");
  try { mkdirSync(leaf); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(leaf);
  if (st.isSymbolicLink() || !st.isDirectory() || realpathSync(leaf) !== leaf || /[\x00-\x1f\x7f"\\]/.test(leaf)) {
    throw new Error(`refusing the seat's Vite temp grant: ${leaf} is not a real directory directly under ${deps}`);
  }
  return leaf;
}

/** Row 406: the judge/review seat launch — the headless seat form plus only the checked leaf grant. */
export const codexSeatCommand = (promptFile: string, model: string, effort: Effort | undefined, cwd: string): string => {
  const leaf = codexSeatViteLeaf(cwd);
  return codexExec(promptFile, model, effort, leaf ? ` -c ${shq(`sandbox_workspace_write.writable_roots=["${leaf}"]`)}` : "");
};

/** Runtime options shared with the released launch, without replacing the probed sandbox mode. */
export function codexProfileOptions(requirement: "W" | "R", context: Partial<WorkerLaunchContext> & { cwd: string }): string {
  const mcp = codexMcpSuppressionFlags();
  if (requirement === "W") {
    return `${mcp} ${renderCodexGitGrant(context)}${focusedVerifyShellFlags(context.focusedVerify)}`.trim();
  }
  const leaf = codexSeatViteLeaf(context.cwd);
  return [mcp, ...(leaf ? [`-c ${shq(`sandbox_workspace_write.writable_roots=["${leaf}"]`)}`] : [])].filter(Boolean).join(" ");
}

export const codex: WorkerAdapter = {
  id: "codex",
  vendor: "openai",
  // OBS-72: codex probes self-contend in one repo (v1.33.5: 4 concurrent → all 4 timed out;
  // 2026-07-18: gpt-5.5 lost the concurrent pair every doctor sweep) — probe one model at a time.
  probeConcurrency: 1,
  probe: async () => probeVersion("codex"),
  channels: (cfg: TickmarkrConfig): BillingChannel[] => channelsFromConfig("codex", cfg),
  // v1.65 T3: every flag the command builder below hardcodes (incl. codexMcpSuppressionFlags' -c/
  // --disable and renderCodexGitGrant's -c) — all listed by top-level `codex --help`, verified 2026-07-22.
  hardcodedFlags: { binary: "codex", flags: ["--sandbox", "-a", "-s", "--model", "-c", "--disable", "--dangerously-bypass-hook-trust", CODEX_NO_DAEMON] },
  // --sandbox workspace-write is the autonomous sandbox mode (codex v0.144.1+)
  // MCP suppression built per dispatch (config can change between runs) — see codexMcpSuppressionFlags.
  // CODEX_HOOK_TRUST (OBS-125) clears the per-worktree "Hooks need review" gate while keeping the sandbox.
  // v2.6.7 T4 (D-1046): grantless — judge, review, consult and probe-model seats read the checkout and
  // never commit, so they get no writable git metadata. Workers launch through invoke() below.
  headlessCommand: (promptFile: string, model: string, effort?: Effort) =>
    applySeatPermission("codex", promptFile, model, effort, (seat) =>
      seat && (seat.role === "judge" || seat.role === "review")
        ? codexSeatCommand(promptFile, model, effort, seat.invocation.cwd)
        : codexExec(promptFile, model, effort, "")),
  // OBS-930: the visible pane runs the REAL TUI. Codex's TUI takes its prompt only as the [PROMPT]
  // positional (`codex --help`, 0.153.4 — no file/stdin form), so the launch inlines the file exactly
  // as the claude adapter does: the prompt is the LAST positional and every flag value is followed by
  // a flag, never by the prompt. The argv hazard that once forbade this (OBS-889: `countLiveSuites`
  // matched a suite word 140 KB into a finished worker's argv) is closed on the counter side — the
  // census reads a command's first four tokens only — and those four never carry a suite word here.
  // Same sandbox, hook trust, MCP suppression and worker grant as invoke()'s headless worker form; `-a never` is the TUI's
  // autonomous approval policy (exec has no approvals to configure).
  // OBS-930 (Linux): the inlined prompt is ONE argv string and Linux caps one at 131072 bytes, so a
  // prompt over promptArgvCeiling() returns null → worker-mode-fallback → the headless form (types.ts).
  interactiveCommand: (promptFile: string, model: string, effort?: Effort, ctx?: WorkerLaunchContext) =>
    promptFitsArgv(promptFile, undefined, ctx?.promptBytes)
      ? applySeatPermission("codex", promptFile, model, effort, () => `codex -a never -s workspace-write ${CODEX_HOOK_TRUST} ${CODEX_NO_DAEMON} ${codexMcpSuppressionFlags()} ${renderCodexGitGrant(ctx)}${focusedVerifyShellFlags(ctx?.focusedVerify)}${codexEffortFlag(effort)} --model ${shq(model)} "$(cat ${shq(promptFile)})"`)
      : null,
  invoke(task: Task, cwd: string, a: Assignment, ctx: { promptFile: string; branch?: string; repoRoot?: string; focusedVerify?: FocusedVerifyLaunch }): Invocation {
    return { command: applySeatPermission("codex", ctx.promptFile, a.model, a.effort, () =>
      codexExec(ctx.promptFile, a.model, a.effort, ` ${renderCodexGitGrant({ ...ctx, cwd })}${focusedVerifyShellFlags(ctx.focusedVerify)}`)) };
  },
  parse: parseWorkerResult,
  // v1.22 T5: seed [projects."<repoRoot>"] trust_level="trusted" so fresh worktrees never stall on
  // "Do you trust this directory?" (OBS-16). doctor-only side effect.
  trust: (repoRoot: string) => seedCodexTrust(repoRoot),
  trustDialog: CODEX_TRUST_DIALOG,
  inputBox: CODEX_INPUT_BOX,
  // v1.5 MODEL-01: file read only (no `codex models` subcommand exists, verified 2026-07-10).
  // Already fails OPEN to [] internally — advisory detection, unlike gates' fail-closed.
  listModels: async () => readCodexModelsCache().models,
  // v1.5 MODEL-05: codex reads an offline cache, so "now" would re-stamp an ancient cache fresh and the
  // 30-day staleness lint could never fire. Surface the cache's own fetched_at so doctor stamps the real age.
  listModelsFetchedAt: () => readCodexModelsCache().fetchedAt,
  // v2.6.4 T2 (B1a): the cache's per-model retirement notices, persisted beside models in doctor.json.
  listModelsRetirements: () => readCodexModelsCache().retirements,
  // v2.6.9 (D-1526): the ids the cache marks hidden, persisted beside models as routing evidence.
  listModelsHidden: () => readCodexModelsCache().hidden,
  collectUsage(cwd: string, sinceMs: number): TokenUsage | undefined {
    try {
      const real = realpathSync(cwd);
      const sessions = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
      const dayDirs = codexSessionDayDirs(sessions, sinceMs);
      const files: { path: string; m: number }[] = [];
      for (const dayDir of dayDirs) {
        const fullDay = join(sessions, dayDir);
        let names: string[];
        try {
          names = readdirSync(fullDay);
        } catch {
          continue;
        }
        for (const f of names) {
          if (!f.endsWith(".jsonl")) continue;
          const p = join(fullDay, f);
          try {
            files.push({ path: p, m: statSync(p).mtimeMs });
          } catch {
            continue;
          }
        }
      }
      files.sort((a, b) => b.m - a.m);
      const bounded = files.slice(0, MAX_SESSION_FILES);

      let input = 0, output = 0, kept = false;
      let cacheRead: number | undefined;
      for (const { path: fp } of bounded) {
        let text: string;
        try {
          text = readFileSync(fp, "utf8").slice(0, MAX_SESSION_BYTES);
        } catch {
          continue;
        }
        const lines = text.split("\n");
        let fileCwd: string | undefined;
        for (const line of lines) {
          if (!line.trim()) continue;
          let recRaw: unknown;
          try {
            recRaw = JSON.parse(line);
          } catch {
            continue;
          }
          const rec = recRaw as { type?: unknown; payload?: Record<string, unknown> };
          if (rec.type === "session_meta") {
            const pcwd = (rec.payload as { cwd?: unknown } | undefined)?.cwd;
            fileCwd = typeof pcwd === "string" ? pcwd : undefined;
            break;
          }
        }
        if (fileCwd !== real) continue;
        for (const line of lines) {
          if (!line.trim()) continue;
          let recRaw: unknown;
          try {
            recRaw = JSON.parse(line);
          } catch {
            continue;
          }
          const rec = recRaw as { type?: unknown; timestamp?: unknown; payload?: Record<string, unknown> };
          if (rec.type === "session_meta") continue;
          if (rec.type !== "event_msg") continue;
          const payload = rec.payload;
          if (!payload || payload.type !== "token_count") continue;
          const info = payload.info;
          if (!info || typeof info !== "object") continue;
          const ts = Date.parse(String(rec.timestamp));
          if (!Number.isFinite(ts) || ts < sinceMs) continue;
          const last = (info as { last_token_usage?: unknown }).last_token_usage;
          if (!last || typeof last !== "object") continue;
          const u = last as Record<string, unknown>;
          const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
          const inTok = n("input_tokens"), cached = n("cached_input_tokens");
          input += Math.max(0, inTok - cached);
          output += n("output_tokens");
          if (cached > 0) cacheRead = (cacheRead ?? 0) + cached;
          kept = true;
        }
      }
      if (!kept) return undefined;
      const out: TokenUsage = { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}) };
      const p = TokenUsageSchema.safeParse(out);
      return p.success ? p.data : undefined;
    } catch {
      return undefined;
    }
  },
};
