import { promptAge, type BoardProps } from "./board";
import { budget } from "./budget";
import type { BoardState, RunSnapshot } from "./state";
import { checkBoard } from "./wire";

/**
 * The board's model and lifecycle (queue rows 280, 331, 332 and 343). Pure but for its plain-function deps: nothing
 * here imports claude-code or src/board at runtime, so every rule is tested under Vitest with fixed wire fixtures.
 */

/**
 * queue row 281: display text for a snapshot string (park reasons carry model text). Every C0 control but tab and
 * newline, DEL and every C1 control shows as its visible escape, as the CLI's visibleControls does, so no OSC or CSI
 * sequence reaches a terminal. The state keeps the raw bytes, so Copy still copies the exact command.
 */
export const visible = (text: unknown): string => String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, c => {
  const code = c.charCodeAt(0);
  return `\\${code < 0x80 ? "x" : "u"}${code.toString(16).padStart(code < 0x80 ? 2 : 4, "0")}`;
});

/** A deep copy of the snapshot with every nested string through `visible`: what the board, keys and Copy posts see. */
export const shown = (snapshot: RunSnapshot): RunSnapshot => deep(snapshot) as RunSnapshot;
const deep = (value: unknown): unknown => typeof value === "string" ? visible(value)
  : Array.isArray(value) ? value.map(deep)
  : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deep(item)]))
  : value;

/** The manifest's comma lists (stateRoots, releaseRoots) as `tickmarkr board` flags: trimmed, blanks dropped. */
export function boardArgs(options: { stateRoots?: unknown; releaseRoots?: unknown; remoteBoard?: unknown } | undefined): string[] {
  const list = (value: unknown): string[] =>
    (Array.isArray(value) ? value.map(String) : String(value ?? "").split(",")).map(entry => entry.trim()).filter(Boolean);
  const args = [...list(options?.stateRoots).flatMap(root => ["--root", root]),
    ...list(options?.releaseRoots).flatMap(release => ["--release", release])];
  // R239, PORT-RULES B4: the remote command travels whole as one inline argument.
  const remote = typeof options?.remoteBoard === "string" ? options.remoteBoard.trim() : "";
  if (remote) args.push(`--remote=${remote}`);
  return args;
}

/** What one `tickmarkr board --json` run gave: the process result, or the rejection of the run itself. */
export type BoardRun = { exitCode: number; stdout: string; stderr?: string; isStdoutTruncated?: boolean } | { rejected: unknown };
export const NEEDS_VERSION = "the board needs tickmarkr 2.19.0 or later";

/** Exactly one of snapshot, empty and error; every read is a whole replacement, so no previous verdict survives. */
export function parseBoard(ran: BoardRun): BoardState {
  const error = (text: string): BoardState => ({ snapshot: null, empty: null, error: visible(text) });
  // R239, PORT-RULES R15: process rejections may contain credentials.
  if ("rejected" in ran) return error("the board read was rejected");
  if (ran.exitCode !== 0) {
    const last = String(ran.stderr ?? "").split("\n").map(line => line.trim()).filter(Boolean).pop();
    return error(last ?? `tickmarkr board exited ${ran.exitCode}; install tickmarkr 2.19.0 or later`);
  }
  if (ran.isStdoutTruncated === true) return error("tickmarkr board output was cut short");
  let parsed: unknown;
  try {
    parsed = JSON.parse(ran.stdout);
  } catch (thrown) {
    return error(`tickmarkr board printed malformed JSON: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  }
  const checked = checkBoard(parsed);
  if (!checked.ok) {
    switch (checked.code) {
      case "not-object": return error("tickmarkr board printed a misshapen answer");
      case "version": return error(NEEDS_VERSION);
      case "empty-shape": return error("tickmarkr board printed a misshapen empty answer");
      case "snapshot-field": return error("tickmarkr board printed a misshapen snapshot");
    }
  }
  return checked.kind === "empty"
    ? { snapshot: null, empty: (parsed as { empty: string }).empty, error: null }
    : { snapshot: parsed as RunSnapshot, empty: null, error: null };
}

/**
 * The raw command a Copy press may copy: the board shows (and so posts) `visible(cmd)`, which two raw commands can
 * share (a literal `\x1b` and the ESC byte), so only a post naming exactly one distinct raw cmd of the current snapshot
 * copies; an ambiguous, stale or non-string post copies nothing. R239, PORT-RULES B12 makes remote commands display-only.
 */
export function copyTarget(snapshot: RunSnapshot | null, posted: unknown): string | undefined {
  if (snapshot === null || snapshot.from === "remote" || typeof posted !== "string") return undefined;
  const commands = snapshot.needsYou.flatMap(need => need.offers?.map(offer => offer.command) ?? [need.cmd]);
  const matches = new Set(commands.filter(cmd => visible(cmd) === posted));
  return matches.size === 1 ? [...matches][0] : undefined;
}

/** The reference register's status line, through `visible`. */
export function boardStatusLine(s: RunSnapshot): string {
  const done = s.tasks.filter(t => t.state === "done").length;
  const busy = s.tasks.filter(t => t.state !== "done" && t.state !== "pending").map(t => `${t.id} ${t.state}`);
  const now = Date.now() / 1000;
  const recency = promptAge(s, now);
  const life = s.ended ? "ended" : s.alive === false ? "daemon down" : s.alive === true ? "live"
    : s.host ? `on ${s.host.name}${recency ? " quiet" : ""}`
    : "liveness unknown";
  const needs = s.needsYou.length ? ` · NEEDS YOU ${s.needsYou.map(n => n.task).join(", ")}` : "";
  const ci = s.release?.stages.find(g => g.name === "CI");
  const rel = s.release ? ` · ${s.release.version} CI ${ci?.state === "done" ? "green" : ci?.state ?? "?"}` : "";
  return visible(`tkr ${s.runId.slice(-4)} ${life}${recency ? ` · ${recency}` : ""} · ${done}/${s.tasks.length} done${needs}${busy.length ? " · " + busy.join(", ") : ""}${rel}`);
}

export const EMPTY_HEAD = "No tickmarkr runs found.";
export const EMPTY_TAIL = "Compile a spec and review its plan, then run tickmarkr run. This board refreshes every 5 seconds.";
export const WAITING = "Waiting for the first read of the run…";
const EMPTY_PREFIX = "no tickmarkr run under ";

const plainVersion = /^[0-9]+\.[0-9]+\.[0-9]+$/;

function versionWarning(plugin: string | undefined, cli: string | undefined): string | undefined {
  if (plugin === undefined || cli === undefined || plugin === cli) return undefined;
  const pluginText = `plugin ${visible(plugin).replaceAll("\n", "\\n")}`;
  const cliText = `tickmarkr ${visible(cli).replaceAll("\n", "\\n")}`;
  if (!plainVersion.test(plugin) || !plainVersion.test(cli)) return `${pluginText} and ${cliText} differ`;

  const pluginParts = plugin.split(".").map(part => BigInt(part));
  const cliParts = cli.split(".").map(part => BigInt(part));
  const differing = pluginParts.findIndex((part, index) => part !== cliParts[index]);
  if (differing === -1) return undefined;
  return pluginParts[differing] < cliParts[differing]
    ? `${pluginText} is older than ${cliText} — run claude plugin update tickmarkr@tickmarkr, then restart Claude Code`
    : `${pluginText} is newer than ${cliText} — run npm i -g tickmarkr@latest`;
}

/**
 * What the pane draws: the board over the shown snapshot, or one block of visible text. Queue row 408 (D-2187 add.48,
 * add.49): the props pass through the board budget. R239, PORT-RULES B12 draws a fixed error for a remote answer
 * still over a bound after shedding.
 */
export type BoardView = { props: BoardProps } | { text: string };
export function view(state: BoardState, marks: "glyph" | "devicons" = "glyph", fit?: number, pluginVersion?: string): BoardView {
  if (state.snapshot !== null) {
    const warning = versionWarning(pluginVersion, state.snapshot.cli);
    const result = budget({
      snap: shown(state.snapshot), error: null, marks,
      ...(fit === undefined ? {} : { fit }),
      ...(warning === undefined ? {} : { versionWarning: warning }),
    });
    return state.snapshot.from === "remote" && !result.fits
      ? { text: "the remote board answer is too large to draw" }
      : { props: result.props };
  }
  if (state.empty !== null) {
    const roots = state.empty.startsWith(EMPTY_PREFIX) ? state.empty.slice(EMPTY_PREFIX.length) : state.empty;
    return { text: [EMPTY_HEAD, `Searched ${visible(roots)}`, EMPTY_TAIL].join("\n") };
  }
  return { text: visible(state.error ?? WAITING) };
}

/** The lifecycle's host, as plain functions: register.tsx maps each onto `$`. */
export type BoardDeps = {
  /** the session's folder, read at each use */
  cwd: () => Promise<string>;
  /** whether the path is a directory. A throw is a rejected check (B7, D-2184); false means it is not a directory. */
  isDirectory: (path: string) => Promise<boolean>;
  /** runs the argv in the folder (no shell) */
  run: (argv: readonly string[], cwd: string) => Promise<Exclude<BoardRun, { rejected: unknown }>>;
  /** opens the board pane without asking for focus */
  open: () => Promise<void>;
  /** pins the status line; undefined clears it */
  status: (text: string | undefined) => void;
  /** a repeating timer; returns its cancel */
  every: (ms: number, tick: () => void) => () => void;
  /** replaces the whole board state */
  publish: (state: BoardState) => Promise<void>;
  /** boardArgs(options) */
  args?: readonly string[];
};
export const POLL_MS = 5000;
/** B7 (D-2184): an automatic tick replaces a read that has stayed in flight for this many polls (60 s at POLL_MS). */
const STALE_READ_TICKS = 12;

/**
 * A command starts a fresh read and keeps one poll armed. Only the newest read publishes and sets status.
 * Ending the session cancels the poll and invalidates pending reads and folder checks.
 */
export function boardController(deps: BoardDeps) {
  const remoteMode = deps.args?.some(arg => arg.startsWith("--remote=")) ?? false;
  let session = 0;
  let cancel: (() => void) | undefined;
  let timerGen = 0;
  let reading: Promise<number> | undefined;
  /** Identity of the most recently started read. An older read that settles later loses to it (B7, D-2184). */
  let current = 0;
  let readSeq = 0;
  /**
   * Automatic ticks already counted against the current read. The count is taken when the tick starts and bound to
   * the read in flight then, so a rejected check ages that read and a late probe cannot age a newer one.
   */
  let flight = 0;

  const probe = async (): Promise<{ ok: true; cwd: string } | { ok: false; rejected: boolean }> => {
    try {
      const cwd = await deps.cwd();
      const dir = await deps.isDirectory(`${cwd.replace(/\/+$/, "")}/.tickmarkr`);
      return dir === true ? { ok: true, cwd } : { ok: false, rejected: false };
    } catch {
      return { ok: false, rejected: true };
    }
  };

  /**
   * `checked` binds an automatic read to the folder whose `.tickmarkr` was just checked. `force` starts a fresh
   * read even when one is in flight (the command, or a read held for STALE_READ_TICKS).
   * B7 (D-2184), newest wins: only the most recently started read publishes and sets the status line.
   */
  const refresh = (checked: string | undefined, force: boolean): Promise<number> => {
    if (reading && !force) return reading;
    const live = session;
    const mine = ++readSeq;
    current = mine;
    flight = 0;
    const read: Promise<number> = (async () => {
      let state: BoardState;
      try {
        const cwd = checked ?? await deps.cwd();
        state = parseBoard(await deps.run(["tickmarkr", "board", "--json", ...(deps.args ?? [])], cwd));
      } catch (rejected) {
        state = parseBoard({ rejected });
      }
      if (live !== session || mine !== current) return mine;
      await deps.publish(state);
      if (live !== session || mine !== current) return mine;
      // an empty or failed read clears the status line, as the published state cleared Copy
      deps.status(state.snapshot ? boardStatusLine(shown(state.snapshot)) : undefined);
      return mine;
    })().finally(() => { if (reading === read) reading = undefined; });
    reading = read;
    return read;
  };

  const stopPolling = (): void => {
    timerGen += 1;
    const stop = cancel;
    cancel = undefined;
    stop?.();
  };
  /** An armed poll stays subscribed. A command can rearm a stopped poll. */
  const poll = (): void => {
    if (cancel) return;
    const generation = ++timerGen;
    cancel = deps.every(POLL_MS, () => {
      if (generation !== timerGen) return;
      void tick().catch(() => undefined);
    });
  };

  // Local-mode automatic refreshes recheck the session folder and read there. B7 (D-2184): a rejected folder
  // check (a throw) keeps polling and this tick reads nothing; a
  // check that answers not-a-directory stops polling, including when `.tickmarkr` is gone. The tick's age is measured
  // before that check and bound to the read already in flight, so rejected ticks count toward STALE_READ_TICKS and a
  // probe that resolves after a newer read has started does not age the newer one. R239, PORT-RULES B12: remote-mode
  // ticks bypass the folder check. A read in flight for fewer than STALE_READ_TICKS ticks is shared.
  const tick = async (): Promise<void> => {
    const live = session;
    const agedRead = reading === undefined ? undefined : current;
    const agedFlight = agedRead === undefined ? flight : flight + 1;
    if (agedRead !== undefined) flight = agedFlight;
    const found = remoteMode ? undefined : await probe();
    if (live !== session) return;
    if (found && !found.ok) {
      if (!found.rejected) stopPolling();
      return;
    }
    const replace = agedRead !== undefined && agedRead === current && reading !== undefined
      && agedFlight >= STALE_READ_TICKS;
    await refresh(found?.cwd, replace);
  };

  return {
    /** /tickmarkr-board: one armed timer, one fresh read and an explicit pane open. */
    async command(): Promise<void> {
      const live = session;
      poll();
      const mine = await refresh(undefined, true);
      if (live !== session || mine !== current) return;
      await deps.open();
    },
    end(): void {
      session += 1;
      reading = undefined;
      flight = 0;
      stopPolling();
    },
  };
}
