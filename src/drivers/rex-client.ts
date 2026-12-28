import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";
import { HC_OUTPUT_CAP, HcError, HcReadUnavailableError, SEAT_GONE, spawnHc, type HcExecutor, type HcRaw } from "./hc-client.js";

// Queue row 391 — the ONE seam to the `rex` CLI. Every call is argv (no shell, no login profile), starts with
// --autostart=false so tickmarkr never creates a Rex server, and is bounded by a deadline and an output cap (spawnHc).
// Only the fields read here are validated; unknown extra fields are allowed. A failed call is never replayed here.

export const REX_FAMILIES = ["whoami", "window-new", "split", "block-inspect", "block-rename", "block-close", "block-focus"] as const;
export type RexFamily = (typeof REX_FAMILIES)[number];

/** The oldest Rex API this client was checked against, and the newest. A newer Rex is admitted while its answers still
 * parse: Rex moved seven revisions in three weeks with every response used here unchanged. */
export const REX_MIN_API_REVISION = 24;
export const REX_TESTED_API_REVISION = 31;
export const REX_CALL_TIMEOUT_MS = 15_000;
const DIAG_CAP = 2_048;
/** rex exits 3 when a named target does not exist (read on 1.0.1). */
const EXIT_NOT_FOUND = 3;

/** An HcError, so the daemon's host-CLI infra park (queue row 460) and the gates' unreadable handling cover Rex too. */
export class RexError extends HcError {
  constructor(family: RexFamily, reason: string, diagnostics: HcError["diagnostics"], kind?: string) {
    super(family, reason, diagnostics, kind);
    this.name = "RexError";
  }
}
/** A seat's output could not be read: no text, no verdict. */
export class RexReadUnavailableError extends HcReadUnavailableError {
  constructor(reason: string, kind?: string) {
    super(reason, { op: "read seat log", exit: null, signal: null, timedOut: false, stdout: "", stderr: "" }, "read", kind);
    this.name = "RexReadUnavailableError";
  }
}
/** The seat's processes are gone and it never wrote its last line: its tab was closed, or something killed it. */
export const seatGone = (owner: string): RexReadUnavailableError =>
  new RexReadUnavailableError(`${owner}: its Rex tab was closed or its process was killed before the command finished`, SEAT_GONE);
/** A refusal tickmarkr makes itself, with no rex call behind it. */
export const rexRefusal = (family: RexFamily, reason: string): RexError =>
  new RexError(family, reason, { op: `rex ${family}`, exit: null, signal: null, timedOut: false, stdout: "", stderr: "" });

const id = z.string().min(1);
const Whoami = z.object({
  rex_version: id, api_revision: z.number().int().nonnegative(),
  session_id: id.optional(), window_id: id.optional(), block_id: id.optional(),
});
const Created = z.object({ block_ids: z.array(id).length(1), window_id: id.optional() });
const Inspected = z.object({
  session_id: id, block: z.object({ block_id: id, label: z.string(), window_id: id.optional() }),
});

export interface RexWhoami { rexVersion: string; apiRevision: number; sessionId?: string; windowId?: string; blockId?: string }
export interface RexReceipt { blockId: string; windowId?: string }
export interface RexBlock { blockId: string; sessionId: string; label: string }
export interface RexClientOpts {
  bin: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  outputCap?: number;
  /** TEST-ONLY: answers a call in-process; absent, or answering undefined, the binary is spawned. */
  executor?: HcExecutor;
}

const clip = (s: string): string => (s.length > DIAG_CAP ? `${s.slice(0, DIAG_CAP)}…[${s.length - DIAG_CAP} more bytes]` : s);
const firstLine = (s: string): string => s.trim().split("\n")[0] ?? "";

export class RexClient {
  constructor(private readonly o: RexClientOpts) {}

  private async call(family: RexFamily, args: string[]): Promise<HcRaw> {
    const argv = ["--autostart=false", ...args];
    const bounds = { env: this.o.env ?? process.env, timeoutMs: this.o.timeoutMs ?? REX_CALL_TIMEOUT_MS, outputCap: this.o.outputCap ?? HC_OUTPUT_CAP };
    const r = await (this.o.executor?.(this.o.bin, argv, bounds) ?? spawnHc(this.o.bin, argv, bounds));
    if (r.exit === 0 && !r.timedOut && !r.capped && !r.spawnError) return r;
    const why = r.spawnError ? `rex could not be started (${firstLine(r.spawnError)})`
      : r.timedOut ? "rex timed out" : r.capped ? "rex answered more than the output cap"
        : firstLine(r.stderr).replace(/^Error: /, "") || `rex exited ${r.exit ?? r.signal ?? "abnormally"}`;
    throw new RexError(family, why, this.diagnostics(args, r), r.exit === EXIT_NOT_FOUND ? "not_found" : undefined);
  }

  /** The operation names its verb only: a seat's payload never lands in a journal row or an error. */
  private diagnostics(args: string[], r: HcRaw): HcError["diagnostics"] {
    return { op: `rex ${args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ")}`, exit: r.exit, signal: r.signal, timedOut: r.timedOut,
      stdout: clip(r.stdout), stderr: clip(r.stderr) };
  }

  private async json<T>(family: RexFamily, args: string[], shape: z.ZodType<T>): Promise<T> {
    const r = await this.call(family, args);
    let body: unknown;
    try { body = JSON.parse(r.stdout); } catch { throw new RexError(family, "the answer is not JSON", this.diagnostics(args, r)); }
    const parsed = shape.safeParse(body);
    if (parsed.success) return parsed.data;
    const issue = parsed.error.issues[0];
    throw new RexError(family, `the answer has an unexpected shape (${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"})`, this.diagnostics(args, r));
  }

  async whoami(): Promise<RexWhoami> {
    const w = await this.json("whoami", ["whoami", "--json"], Whoami);
    return { rexVersion: w.rex_version, apiRevision: w.api_revision,
      ...(w.session_id ? { sessionId: w.session_id } : {}), ...(w.window_id ? { windowId: w.window_id } : {}), ...(w.block_id ? { blockId: w.block_id } : {}) };
  }

  /** One new tab, named at birth, that never takes the user's focus. `argv` starts directly, through no shell of Rex's. */
  async windowNew(o: { session: string; label: string; cwd: string; argv: string[] }): Promise<RexReceipt> {
    const r = await this.json("window-new", ["window", "new", "-s", o.session, o.label, "--focus=false", "--shell=none", "--cwd", o.cwd, "--json", "--", ...o.argv], Created);
    return { blockId: r.block_ids[0]!, ...(r.window_id ? { windowId: r.window_id } : {}) };
  }

  /** One unfocused pane to the right of `anchor`. */
  async split(o: { anchor: string; ratio: number; label: string; cwd: string; argv: string[] }): Promise<RexReceipt> {
    const r = await this.json("split", ["split", "-s", o.anchor, "-b", o.anchor, "--split=right", "--ratio", String(o.ratio), "--focus=false",
      "--label", o.label, "--shell=none", "--cwd", o.cwd, "--json", "--", ...o.argv], Created);
    return { blockId: r.block_ids[0]!, ...(r.window_id ? { windowId: r.window_id } : {}) };
  }

  // Rex accepts a full block id wherever a session goes and uses the session holding it, so a pane the user moved to
  // another tab or session is still found.
  /** The block, or undefined when Rex says it does not exist. */
  async inspect(blockId: string): Promise<RexBlock | undefined> {
    try {
      const r = await this.json("block-inspect", ["block", "inspect", "-s", blockId, blockId, "--json"], Inspected);
      if (r.block.block_id !== blockId) throw rexRefusal("block-inspect", `asked for ${blockId}, answered ${r.block.block_id}`);
      return { blockId, sessionId: r.session_id, label: r.block.label };
    } catch (e) {
      if (e instanceof RexError && e.kind === "not_found") return undefined;
      throw e;
    }
  }
  async rename(blockId: string, label: string): Promise<void> { await this.call("block-rename", ["block", "rename", "-s", blockId, blockId, label]); }
  async focus(blockId: string): Promise<void> { await this.call("block-focus", ["block", "focus", "-s", blockId, blockId]); }
  /** Closes exactly this block; one that is already gone is closed. */
  async close(blockId: string): Promise<void> {
    try { await this.call("block-close", ["block", "close", "-s", blockId, blockId]); } catch (e) {
      if (!(e instanceof RexError && e.kind === "not_found")) throw e;
    }
  }
}

/** The rex a run would execute: the running app's own (REX_BIN_DIR), else the first absolute PATH entry holding one. Filesystem only. */
export function rexBinary(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string | undefined {
  for (const dir of [env.REX_BIN_DIR ?? "", ...(env.PATH ?? "").split(delimiter)]) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, "rex");
    try { if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; } } catch { /* not here */ }
  }
  return undefined;
}

/** What admission pins: every later call uses this session and this launching pane, never a REX_BLOCK read later. */
export interface RexAdmission { bin: string; rexVersion: string; apiRevision: number; sessionId: string; blockId: string }
export type RexAdmissionResult = { ok: true; admission: RexAdmission } | { ok: false; reason: string };

/** Ask Rex once whether this process runs in one of its panes and whether this client can drive it. Never throws. */
export async function admitRex(env: NodeJS.ProcessEnv = process.env, opts: Pick<RexClientOpts, "executor" | "timeoutMs"> = {}): Promise<RexAdmissionResult> {
  const bin = rexBinary(env);
  if (!bin) return { ok: false, reason: "no rex command in REX_BIN_DIR or on PATH" };
  const client = new RexClient({ bin, env, ...opts });
  try {
    const me = await client.whoami();
    if (me.apiRevision < REX_MIN_API_REVISION) {
      return { ok: false, reason: `Rex ${me.rexVersion} has api_revision ${me.apiRevision}; this tickmarkr needs ${REX_MIN_API_REVISION} or newer` };
    }
    if (!me.sessionId || !me.blockId) return { ok: false, reason: "this process is not inside a Rex pane" };
    const launched = env.REX_BLOCK?.trim();
    if (launched && launched !== me.blockId) return { ok: false, reason: "REX_BLOCK names another pane than the one Rex reports" };
    // The second read this driver depends on, proven before a run exists. It is also the later word on the pane's
    // session, which a user can change between the two.
    const pane = await client.inspect(me.blockId);
    if (!pane) return { ok: false, reason: "Rex does not list the pane it reports" };
    return { ok: true, admission: { bin, rexVersion: me.rexVersion, apiRevision: me.apiRevision, sessionId: pane.sessionId, blockId: me.blockId } };
  } catch (e) {
    return { ok: false, reason: e instanceof HcError ? e.reason : firstLine(String(e)) };
  }
}

/** The one sentence a headless run in a Rex pane carries on its driver line, in its journal and in doctor. */
export const rexHeadless = (reason: string): string =>
  `Rex detected but not usable (${reason}): running headless; pass --driver subprocess to silence`;
