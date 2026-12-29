import { boardIdentity, promptAge, type BoardProps } from "./board";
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

/** Queue row 600: what the status line says when the board could not start by itself: one line, with the way to open it. */
export const startFailure = (thrown: unknown): string =>
  visible(`tickmarkr board did not start: ${(thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0]!.slice(0, 120)}. /tickmarkr-board opens it.`);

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
  /** opens the board pane without asking for focus; resolves whether the surface placed it */
  open: () => Promise<boolean>;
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
export const READY_HINT = "Run board ready — /tickmarkr-board opens it";
/** B7 (D-2184): an automatic tick replaces a read that has stayed in flight for this many polls (60 s at POLL_MS). */
const STALE_READ_TICKS = 12;

/**
 * Queue row 280: autoload at session start requires the session folder to hold tickmarkr state. Queue row 343
 * (D-2180): it reads first and opens only a run that has not ended, keeping one poll while the pane stays closed.
 * R239, PORT-RULES B12: placement latches per source and run id, and remote-mode ticks use the current cwd directly.
 * B7 (D-2184): the command leaves exactly one armed timer, rearming a stopped poll, and starts a fresh read.
 * A read in flight for 12 automatic ticks is replaced. Those ticks are counted when they start and stay bound to
 * the read then in flight, rejected checks included. Newest wins: only the most recently started read publishes,
 * sets the status line or feeds autoOpen, so a placement that resolves after a newer empty or failed read does not
 * restore the ready hint. end() bumps the session generation, which every publication, status and pane effect
 * checks first, so a late read lands nowhere.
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
  let latest: BoardState | undefined;
  /** Snapshot identities successfully placed this session, by an automatic open or by a command that displayed a snapshot. */
  const opened = new Set<string>();
  /** One automatic placement at a time. A narrow miss does not enter `opened`, so the next poll may try again. */
  let placing = false;
  let placeGen = 0;

  /**
   * The session folder when its own `.tickmarkr` is a directory. `rejected` is a thrown check, distinct from an
   * answer that the path is not a directory (B7, D-2184).
   */
  const probe = async (): Promise<{ ok: true; cwd: string } | { ok: false; rejected: boolean; reason?: unknown }> => {
    let cwd: string | undefined;
    try {
      cwd = await deps.cwd();
      const dir = await deps.isDirectory(`${cwd.replace(/\/+$/, "")}/.tickmarkr`);
      return dir === true ? { ok: true, cwd } : { ok: false, rejected: false };
    } catch (reason) {
      return { ok: false, rejected: true, ...(cwd === undefined ? { reason } : {}) };
    }
  };

  /**
   * `checked` binds an automatic read to the folder whose `.tickmarkr` was just checked. `force` starts a fresh
   * read even when one is in flight (the command, or a read held for STALE_READ_TICKS).
   * B7 (D-2184), newest wins: only the most recently started read publishes, sets the status line or feeds
   * autoOpen. An older read that settles later has no effect.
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
      latest = state;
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
  const arm = (): void => {
    const generation = ++timerGen;
    cancel = deps.every(POLL_MS, () => {
      if (generation !== timerGen) return;
      void tick().catch(() => undefined);
    });
  };
  /** Exactly one subscription (B7, D-2184). A stopped poll is armed again. An armed poll stays that subscription. */
  const poll = (): void => {
    if (cancel) return;
    arm();
  };

  // Automatic placement only. The decision uses the snapshot just published — never a second read. Daemon liveness
  // is not an input: an unfinished run opens once whether the daemon is alive, down or unknown. A false placement
  // keeps the ready hint and leaves the identity unlatched. Concurrent completions share this gate, so two of them
  // cannot open the same identity, and a miss cannot become a latch.
  const autoOpen = async (live: number, mine: number): Promise<void> => {
    if (live !== session || mine !== current || placing) return;
    const snap = latest?.snapshot ?? null;
    if (snap === null || snap.ended !== null) return;
    const identity = boardIdentity(snap);
    if (opened.has(identity)) return;
    placing = true;
    const gen = placeGen;
    try {
      const placed = await deps.open();
      if (live !== session) return;
      // A successful placement still latches, including when a newer read began while the pane request was open.
      if (placed) {
        opened.add(identity);
        return;
      }
      if (opened.has(identity)) return;
      // Contract C's newest-wins status rule applies even when the newer read is still pending or shows the same run.
      if (mine !== current) return;
      deps.status(READY_HINT);
    } finally {
      if (placeGen === gen) placing = false;
    }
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
    const mine = await refresh(found?.cwd, replace);
    if (live !== session || mine !== current) return;
    await autoOpen(live, mine);
  };

  return {
    /** session.start: read an eligible interactive folder, then open only an unfinished run. The poll stays either way. */
    async start(interactive: boolean): Promise<void> {
      if (!interactive) return;
      const live = session;
      const found = await probe();
      if (live !== session) return;
      // A rejected, missing or not-a-directory check still has no board effect (B7). The caller hears of it where the
      // session did not even name its folder (queue row 600).
      if (!found.ok) {
        if ("reason" in found) throw found.reason;
        return;
      }
      const mine = await refresh(found.cwd, false);
      if (live !== session || mine !== current) return;
      // An ended, empty, failed or still-unplaced read keeps watching the folder. The open itself is one cheap
      // placement request per poll, not another read.
      poll();
      await autoOpen(live, mine);
    },
    /** /tickmarkr-board: exactly one armed timer, a fresh read, and a placed snapshot's identity counts as opened. */
    async command(): Promise<void> {
      const live = session;
      poll();
      const mine = await refresh(undefined, true);
      if (live !== session || mine !== current) return;
      const snap = latest?.snapshot ?? null;
      const placed = await deps.open();
      if (live !== session || mine !== current) return;
      // An empty or failed display has no snapshot identity. A false placement records none, so a later poll may still open.
      if (placed && snap !== null) opened.add(boardIdentity(snap));
    },
    /** session.end: cancel the timer, drop this session's autoload memory, and invalidate every pending effect. */
    end(): void {
      session += 1;
      current = ++readSeq;
      placeGen += 1;
      placing = false;
      reading = undefined;
      latest = undefined;
      flight = 0;
      opened.clear();
      stopPolling();
    },
  };
}
