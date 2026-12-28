import { randomBytes } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPidLive } from "../run/lock.js";
import { reapSeatTree } from "../run/stall.js";
import { createWorktree } from "../run/git.js";
import { readWatchBoard, requestWatchBoardStop, reserveWatchBoard, stopWatchBoard } from "../run/supervision.js";
import { boardTrampoline } from "./herdr-app.js";
import { tabLabelFor } from "./herdr.js";
import type { HcExecutor } from "./hc-client.js";
import { canonicalWorktreePath } from "./orca.js";
import { admitRex, rexBinary, RexClient, RexError, rexRefusal, seatGone, type RexAdmission, type RexReceipt } from "./rex-client.js";
import { boardPayload, createSeatFiles, forbidStart, forgetSeat, readExitCode, readLeader, readSeatLog, readSeats, recordSeat,
  removeSeatFiles, runDirOf, runRootOf, seatArgv, seatEnded, seatPayload, seatProcesses, starterOf, type SeatEntry, type SeatFiles, type SeatLeader } from "./rex-seat.js";
import { forkCapShellPrefix, sealHerdrEnv, SubprocessDriver } from "./subprocess.js";
import { throwIfStopped } from "../run/execution-budget.js";
import { canonicalizeLegacyName, formatOwnedName, panesToClose, parseOwnedName, type ExecutorDriver, type FocusResult, type FocusTarget,
  type NotificationPost, type NotifyOpts, type PanesToCloseOpts, type Slot, type SlotOpts, type TransportState } from "./types.js";

// Queue row 391 — Rex as an execution surface. Every seat is one Rex tab, named at birth and opened without taking the
// user's focus; it goes away when its command ends. tickmarkr keeps worktrees, routing, gates, journal and merges.
// Three rules hold it together:
//   1. A seat's output is its log file (rex-seat.ts), never a screen capture, so a closed tab loses nothing.
//   2. A pane is tickmarkr's only when Rex's own receipt put it in the run's registry. Names are for people. The seat is
//      recorded before Rex is asked, so a daemon that dies in between still finds what started.
//   3. A seat whose creation failed or timed out is forbidden to start before anything is tried again, so no command
//      runs twice and a pane that appears late does nothing.
// Workers run in print mode: this driver never types into a pane.

const POLL_MS = 200;
const GONE_MS = 5_000;
const ENDING_MS = 2_000;
const START_MS = 10_000;
/** How often a wait asks whether the seat is still there at all. */
const LOOK_MS = 2_000;
/** A seat that wrote its last line leaves by itself; only what stays longer than this is ended. */
const LEAVE_MS = 1_000;
const BOARD_WAIT_MS = 30_000;
const BOARD_RATIO = 35;

export interface RexDriverOpts {
  /** What run start pinned. Absent (plan, a focus from the cockpit), the first call that needs Rex asks for it. */
  admission?: RexAdmission;
  env?: NodeJS.ProcessEnv;
  executor?: HcExecutor;
  sleep?: (ms: number) => Promise<void>;
  /** Only end what earlier seats left running, without asking Rex: a tab closes with its command. */
  processesOnly?: boolean;
}
interface RexSlot { owner: string; cwd: string; runDir?: string; seat?: SeatEntry }

const firstLine = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!;

/**
 * A resumed run may go on without Rex, headless or under another host. What its earlier Rex seats left running is ended
 * all the same, by the run's own registry and without asking Rex.
 */
export async function endLeftSeats(repoRoot: string, desired: Set<string>, runId: string, opts: PanesToCloseOpts, append: NonNullable<Parameters<NonNullable<ExecutorDriver["journalWith"]>>[0]>): Promise<void> {
  const driver = new RexDriver({ processesOnly: true });
  driver.journalWith(append);
  await driver.reconcile(desired, runId, { ...opts, repoRoot });
}
/** Throws while an earlier worker of the task may still run: a second one would write to the same checkout. One that was just
 * killed gets a moment, because a process is listed until it is quite gone. */
export async function requireWorkersEnded(runDir: string, taskId: string): Promise<void> {
  let seats: SeatEntry[];
  try { seats = readSeats(runDir); } catch (e) {
    throw rexRefusal("block-close", `${join(runDir, "rex-seats.json")} is unreadable (${firstLine(e)}), so an earlier worker of ${taskId} may still run. Remove the file once none does, then retry`);
  }
  for (const seat of seats) {
    const owner = parseOwnedName(seat.owner);
    if (owner?.role !== "worker" || owner.taskId !== taskId) continue;
    if (!seat.leader && forbidStart(seat.files)) continue; // a tab Rex still opens for it does nothing from here on
    let by = await starterOf(seat);
    const ended = async (): Promise<boolean> => by === undefined || (by !== null && (await seatProcesses(seat.files, by))?.length === 0);
    let gone = await ended();
    for (const patience = Date.now() + ENDING_MS; !gone && Date.now() < patience;) {
      await new Promise((go) => setTimeout(go, POLL_MS));
      by = await starterOf(seat);
      gone = await ended();
    }
    if (!gone) throw rexRefusal("block-close", `an earlier worker of ${taskId} (process group ${by?.pid ?? "unknown"}) could not be proven ended, so no second one was started beside it. End what runs in that group, then retry`);
  }
}

export class RexDriver implements ExecutorDriver {
  id = "rex";
  interactive = false; // print mode: a seat's stdin is /dev/null
  readSource = "rex seat log (what the seat prints, appended by tee; the newest 2 MiB are read)";
  private readonly env: NodeJS.ProcessEnv;
  private readonly slots = new Map<string, RexSlot>();
  private readonly boards = new Map<string, Slot>();
  private readonly checkouts = new Set<string>();
  private readonly fallback = new SubprocessDriver(); // OS notifications only
  private readonly sleep: (ms: number) => Promise<void>;
  private admission: RexAdmission | undefined;
  private announced = false;
  private runId = `run-local-${randomBytes(4).toString("hex")}`;
  private n = 0;
  private append?: Parameters<NonNullable<ExecutorDriver["journalWith"]>>[0];

  constructor(private readonly opts: RexDriverOpts = {}) {
    this.env = { ...(opts.env ?? process.env) };
    this.admission = opts.admission;
    this.sleep = opts.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  journalWith(append: NonNullable<RexDriver["append"]>): void {
    this.append = append;
    this.fallback.journalWith(append);
  }
  private journal(event: string, taskId: string | undefined, data: Record<string, unknown>): void {
    try { this.append?.(event, taskId, data); } catch { /* a diagnostic row never fails the run */ }
  }

  private async admitted(): Promise<RexAdmission> {
    if (!this.admission) {
      const r = await admitRex(this.env, { executor: this.opts.executor });
      if (!r.ok) throw rexRefusal("whoami", r.reason);
      this.admission = r.admission;
    }
    const { rexVersion, apiRevision, sessionId } = this.admission;
    // At the first use, not at binding: a run's first row is its own start.
    if (!this.announced && this.append) { this.announced = true; this.journal("rex-admitted", undefined, { rexVersion, apiRevision, sessionId }); }
    return this.admission;
  }
  private async client(): Promise<RexClient> {
    return new RexClient({ bin: (await this.admitted()).bin, env: this.env, executor: this.opts.executor });
  }

  // ---- seats -----------------------------------------------------------------------------------------------------
  private ownerFor(name: string, opts?: SlotOpts): string {
    const owned = opts?.owned ?? parseOwnedName(name) ?? canonicalizeLegacyName(name, this.runId);
    const owner = formatOwnedName(owned);
    const back = parseOwnedName(owner);
    if (!back) throw new Error(`rex slot: ${JSON.stringify(name)} has no parseable owned identity`);
    if (opts?.owned ?? parseOwnedName(name)) this.runId = back.runId;
    return owner;
  }
  /** The run's own folder, wherever the seat works; none for a draft outside any run. */
  private runDirFor(cwd: string, runId: string): string | undefined {
    return [runRootOf(cwd), ...this.checkouts].map((root) => runDirOf(root, runId)).find((dir) => existsSync(dir));
  }

  /** Logical only: no tab exists until the command does. */
  async slot(cwd: string, name: string, opts?: SlotOpts): Promise<Slot> {
    const owner = this.ownerFor(name, opts);
    const dir = canonicalWorktreePath(cwd);
    const slot: Slot = { id: `rex-${++this.n}-${randomBytes(4).toString("hex")}`, name: owner, cwd };
    this.slots.set(slot.id, { owner, cwd: dir, runDir: this.runDirFor(dir, parseOwnedName(owner)!.runId) });
    return slot;
  }
  private state(slot: Slot): RexSlot {
    const st = this.slots.get(slot.id);
    if (!st) throw new Error(`unknown slot ${slot.id}`);
    return st;
  }

  async run(slot: Slot, cmd: string): Promise<void> {
    const st = this.state(slot);
    if (st.seat) throw new Error(`rex seat ${st.owner} already launched: a print-mode seat launches once`);
    const { sessionId } = await this.admitted();
    const client = await this.client();
    const env = sealHerdrEnv(this.env);
    const seat = await this.launch(st, env,
      (files) => {
        throwIfStopped();
        return client.windowNew({ session: sessionId, label: tabLabelFor(st.owner), cwd: st.cwd, argv: seatArgv(seatPayload(files, forkCapShellPrefix(env) + cmd)) });
      }, slot.id);
    if (!this.slots.has(slot.id)) {
      await this.end(st.runDir, seat);
      throw rexRefusal("window-new", `${st.owner} was closed while its tab was opening`);
    }
    if (!seat.blockId) return;
    // The tab already carries the short title; this names the pane for `rex block ls`. A seat may finish first.
    await client.rename(seat.blockId, st.owner).catch((e: unknown) => {
      if (e instanceof RexError && e.kind === "not_found") return;
      this.journal("rex-label-failed", parseOwnedName(st.owner)!.taskId, { slot: st.owner, block: seat.blockId, reason: firstLine(e) });
    });
  }

  /** Open one pane for the files' payload, for `slotId` when a slot waits for it. Only a timed-out creation, proven never
   * to have started and still wanted, is tried again. */
  private async launch(st: RexSlot, env: NodeJS.ProcessEnv, open: (files: SeatFiles) => Promise<RexReceipt>, slotId?: string): Promise<SeatEntry> {
    const wanted = (): boolean => slotId === undefined || this.slots.has(slotId);
    const hold = (seat: SeatEntry | undefined): void => { if (slotId !== undefined && wanted()) this.slots.set(slotId, { ...st, seat }); };
    const note = (seat: SeatEntry): SeatEntry => { if (st.runDir) recordSeat(st.runDir, seat); hold(seat); return seat; };
    for (let attempt = 0; ; attempt++) {
      let seat = note({ owner: st.owner, cwd: st.cwd, files: createSeatFiles(st.runDir, env) });
      try { seat = note({ ...seat, blockId: (await open(seat.files)).blockId }); } catch (e) {
        const ended = !existsSync(seat.files.dir); // someone closed it meanwhile, and it may have run
        if (forbidStart(seat.files)) {
          removeSeatFiles(seat.files);
          if (st.runDir) forgetSeat(st.runDir, seat);
          hold(undefined);
          if (attempt === 0 && !ended && wanted() && e instanceof RexError && e.diagnostics.timedOut) continue;
          throw e;
        }
        // It started, so the command is running once: only Rex's answer was lost, and with it the pane's id.
        this.journal("rex-receipt-lost", parseOwnedName(st.owner)!.taskId, { slot: st.owner, reason: firstLine(e) });
      }
      seat = await this.withLeader(st.runDir, seat, START_MS);
      hold(seat);
      return seat;
    }
  }
  /** The seat with its starting process recorded, which is what lets a later daemon stop it. */
  private async withLeader(runDir: string | undefined, seat: SeatEntry, waitMs: number): Promise<SeatEntry> {
    if (seat.leader) return seat;
    const deadline = Date.now() + waitMs;
    let leader: SeatLeader | undefined;
    while (!(leader = await readLeader(seat.files)) && existsSync(seat.files.dir) && !this.drained(seat) && Date.now() < deadline) await this.sleep(50);
    if (!leader) return seat;
    const led = { ...seat, leader };
    if (runDir) recordSeat(runDir, led);
    return led;
  }
  private drained({ files }: SeatEntry): boolean { return existsSync(files.log) && readSeatLog(files).drained; }
  /** The slot's seat, with its process recorded as soon as it is known. */
  private async known(slot: Slot): Promise<SeatEntry | undefined> {
    const st = this.state(slot);
    if (!st.seat) return undefined;
    const seat = await this.withLeader(st.runDir, st.seat, 0);
    if (seat !== st.seat && this.slots.has(slot.id)) this.slots.set(slot.id, { ...st, seat });
    return seat;
  }

  async read(slot: Slot, lines: number): Promise<string> {
    const { seat } = this.state(slot);
    return seat ? readSeatLog(seat.files).text.split("\n").slice(-lines).join("\n") : "";
  }

  /** Throws once the seat ended without printing it: what it did not print by then it never will. */
  async waitOutput(slot: Slot, pattern: string, timeoutMs: number, opts?: { regex?: boolean }): Promise<boolean> {
    const { seat, owner } = this.state(slot);
    const re = opts?.regex ? new RegExp(pattern) : undefined;
    const deadline = Date.now() + timeoutMs;
    let seen = -1, look = 0;
    const read = (files: SeatFiles): { hit: boolean; drained: boolean } => {
      const out = readSeatLog(files);
      const hit = out.bytes !== seen && (re ? re.test(out.text) : out.text.includes(pattern));
      seen = out.bytes;
      return { hit, drained: out.drained };
    };
    for (;;) {
      if (seat) {
        const now = read(seat.files);
        if (now.hit) return true;
        if (now.drained) throw seatGone(owner);
        if (Date.now() >= look) {
          look = Date.now() + LOOK_MS;
          const current = await this.known(slot);
          if (current && await seatEnded(current)) {
            if (read(seat.files).hit) return true; // read after the liveness, so nothing is written behind it
            throw seatGone(owner);
          }
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await this.sleep(Math.min(POLL_MS, left));
    }
  }

  async waitAgentStatus(slot: Slot, status: string, timeoutMs: number): Promise<boolean> {
    if (status !== "done") return false;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await this.transportState(slot)).closed) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await this.sleep(Math.min(POLL_MS, left));
    }
  }
  async status(): Promise<string> { return "unknown"; } // a log shows no dialog

  /** Closed when the seat drained its output, or when none of its processes is left to write any (a tab closed by hand). */
  async transportState(slot: Slot): Promise<TransportState> {
    const seat = await this.known(slot);
    if (!seat) return { closed: false, bytes: 0, exitCode: null, signal: null };
    const gone = await seatEnded(seat);
    const out = readSeatLog(seat.files); // after the liveness read, so nothing is written behind it
    return { closed: out.drained || gone, bytes: out.bytes, exitCode: readExitCode(seat.files), signal: null };
  }

  /** End what still runs of a started seat, background tools it left behind included. */
  private async stop(seat: SeatEntry, leader: SeatLeader): Promise<void> {
    const until = Date.now() + (this.drained(seat) ? LEAVE_MS : 0);
    while (Date.now() < until && !await seatEnded(seat)) await this.sleep(50);
    const running = await seatProcesses(seat.files, leader);
    if (running?.length === 0) return;
    const survivors = running && await reapSeatTree({ root: leader, recorded: new Map(running.map((p) => [p.pid, p.identity])) });
    if (!survivors || survivors.length || (await seatProcesses(seat.files, leader))?.length !== 0) {
      throw rexRefusal("block-close", `${seat.owner}: its processes could not be proven ended`);
    }
  }
  /** End the seat's processes, then its pane, and prove both gone. Anything unproven throws and stays recorded. */
  private async end(runDir: string | undefined, entry: SeatEntry): Promise<void> {
    if (!forbidStart(entry.files)) {
      const seat = await this.withLeader(runDir, entry, 0);
      const leader = await starterOf(seat);
      if (leader === null) throw rexRefusal("block-close", `${seat.owner}: whether it started could not be read`);
      if (leader) await this.stop(seat, leader);
    }
    if (entry.blockId && !this.opts.processesOnly) {
      const client = await this.client();
      if (await client.inspect(entry.blockId)) await client.close(entry.blockId);
      const deadline = Date.now() + GONE_MS;
      while (await client.inspect(entry.blockId)) {
        if (Date.now() >= deadline) throw rexRefusal("block-close", `${entry.owner} pane ${entry.blockId} is still open`);
        await this.sleep(POLL_MS);
      }
    }
    removeSeatFiles(entry.files);
    if (runDir) forgetSeat(runDir, entry);
  }

  async close(slot: Slot): Promise<void> {
    const board = [...this.boards].find(([, s]) => s.id === slot.id);
    if (board) return this.closeBoard(board[0], slot);
    const st = this.slots.get(slot.id);
    if (st?.seat) await this.end(st.runDir, st.seat);
    this.slots.delete(slot.id);
  }

  /** Bind to a seat an earlier daemon of this run opened, read-only. Its log answers even after its tab is gone. */
  async adopt(slot: Slot): Promise<Slot> {
    const owned = parseOwnedName(slot.name);
    const cwd = canonicalWorktreePath(slot.cwd);
    const runDir = owned ? this.runDirFor(cwd, owned.runId) : undefined;
    const found = runDir ? readSeats(runDir).filter((s) => s.owner === slot.name && s.cwd === cwd && existsSync(s.files.log)) : [];
    if (found.length !== 1) throw rexRefusal("block-inspect", `${found.length} recorded seats match ${slot.name}; none adopted`);
    const bound: Slot = { ...slot };
    this.slots.set(bound.id, { owner: slot.name, cwd, runDir, seat: found[0]! });
    return bound;
  }

  async reconcile(desired: Set<string>, runId: string, opts?: PanesToCloseOpts): Promise<void> {
    if (opts?.repoRoot) this.checkouts.add(canonicalWorktreePath(opts.repoRoot)); // a resumed run has made no worktree yet
    for (const root of this.checkouts) {
      for (const run of new Set([runId, ...(opts?.endedRunIds ?? [])])) {
        const runDir = runDirOf(root, run);
        let seats: SeatEntry[];
        try { seats = readSeats(runDir); } catch (e) {
          this.journal("rex-cleanup-unconfirmed", undefined, { runId: run, reason: `seat registry unreadable (${firstLine(e)})` });
          continue;
        }
        const doomed = new Set(panesToClose(seats.map((s) => ({ name: s.owner, paneId: s.files.dir, workspaceId: this.id })), desired, this.id, runId, opts).map((p) => p.paneId));
        // No driver of this run holds a board left under Rex, so it goes here once the run no longer wants one.
        const left = (s: SeatEntry): boolean => this.opts.processesOnly === true && run === runId && parseOwnedName(s.owner)?.role === "watch" && !desired.has(s.owner);
        for (const seat of seats.filter((s) => doomed.has(s.files.dir) || left(s))) {
          const data = { runId, owner: seat.owner, block: seat.blockId };
          try {
            const board = left(seat) ? readWatchBoard(root, run) : undefined;
            if (board && board.pane === seat.blockId && board.pid !== undefined && isPidLive(board.pid)) await stopWatchBoard(board).catch(() => { /* its process is ended next */ });
            await this.end(runDir, seat);
            this.journal("rex-reconcile-close", parseOwnedName(seat.owner)?.taskId, data);
          } catch (e) {
            this.journal("rex-cleanup-unconfirmed", parseOwnedName(seat.owner)?.taskId, { ...data, reason: firstLine(e) });
          }
        }
      }
    }
  }

  // ---- the run board ----------------------------------------------------------------------------------------------
  /** One board per run, beside the pane that launched it. A living one, this daemon's or an earlier one's, answers again. */
  async narrator(cwd: string, command: string, runId?: string): Promise<Slot> {
    if (!runId) throw rexRefusal("split", "a run board needs a run identity");
    const root = canonicalWorktreePath(cwd);
    const name = formatOwnedName({ role: "watch", taskId: "run", attempt: 0, runId });
    const runDir = this.runDirFor(root, runId);
    if (!runDir) throw rexRefusal("split", `run ${runId} has no folder under ${root}`);
    this.runId = runId;
    const { blockId: anchor, sessionId, bin } = await this.admitted();
    const client = await this.client();
    for (const prior of readSeats(runDir).filter((s) => s.owner === name)) {
      const rec = readWatchBoard(root, runId);
      if (prior.blockId && rec?.driver === this.id && rec.pane === prior.blockId && (rec.pid === undefined || isPidLive(rec.pid)) && await client.inspect(prior.blockId)) {
        const slot = this.boards.get(runId) ?? { id: prior.blockId, name, cwd };
        this.boards.set(runId, slot);
        return slot;
      }
      await this.end(runDir, prior); // unproven, this throws: a second board is never stacked on a first
    }
    this.boards.delete(runId);
    if (!await client.inspect(anchor)) {
      this.journal("rex-board-lost", undefined, { runId, anchor });
      throw rexRefusal("split", "the pane that launched this run is gone; the run continues without a board");
    }
    // The board waits for its ownership token, which can only name the pane once the pane exists.
    let gate = "";
    // It is tickmarkr's own screen, not an agent: it may reach this Rex, which is how it shows a worker's tab.
    const env = { ...sealHerdrEnv(this.env), REX_BIN_DIR: dirname(bin), ...(this.env.REX_SERVER ? { REX_SERVER: this.env.REX_SERVER } : {}) };
    const seat = await this.launch({ owner: name, cwd: root, runDir }, env, (files) => {
      gate = join(files.dir, "gate");
      return client.split({ anchor, ratio: BOARD_RATIO, label: name, cwd: root, argv: seatArgv(boardPayload(files, boardTrampoline(root, gate, command, process.pid, BOARD_WAIT_MS))) });
    });
    if (!seat.blockId) {
      await this.end(runDir, seat);
      throw rexRefusal("split", "Rex never confirmed the board's pane; it was stopped");
    }
    const { token } = reserveWatchBoard({ repo: root, runId, driver: this.id, workspace: sessionId, pane: seat.blockId, name });
    writeFileSync(`${gate}.tmp`, token);
    renameSync(`${gate}.tmp`, gate);
    const slot: Slot = { id: seat.blockId, name, cwd };
    this.boards.set(runId, slot);
    return slot;
  }
  private boardSeat(runId: string, slot: Slot): { runDir: string; seat: SeatEntry } | undefined {
    const runDir = this.runDirFor(canonicalWorktreePath(slot.cwd), runId);
    const seat = runDir && readSeats(runDir).find((s) => s.blockId === slot.id);
    return runDir && seat ? { runDir, seat } : undefined;
  }
  /** A board the user still reads is asked to stop and must say it did; one whose pane is gone has nothing to ask. */
  private async closeBoard(runId: string, slot: Slot): Promise<void> {
    const held = this.boardSeat(runId, slot);
    const rec = readWatchBoard(canonicalWorktreePath(slot.cwd), runId);
    if (held && rec?.pane === slot.id && rec.pid !== undefined && isPidLive(rec.pid) && await (await this.client()).inspect(slot.id)) await stopWatchBoard(rec);
    if (held) await this.end(held.runDir, held.seat);
    this.boards.delete(runId);
  }
  async retireLostWatch(slot: Slot): Promise<void> {
    const runId = parseOwnedName(slot.name)?.runId ?? "";
    this.boards.delete(runId); // first: a retirement that fails must not answer with the lost board again
    const held = this.boardSeat(runId, slot);
    if (!held) throw rexRefusal("block-close", `${slot.name} is not a board this run recorded; left alone`);
    const rec = readWatchBoard(canonicalWorktreePath(slot.cwd), runId);
    if (rec?.pane === slot.id) requestWatchBoardStop(rec);
    await this.end(held.runDir, held.seat);
  }

  // ---- the rest ---------------------------------------------------------------------------------------------------
  async focus({ repo, runId, taskId, attempt, slot }: FocusTarget): Promise<FocusResult> {
    if (slot.name !== formatOwnedName({ role: "worker", taskId, attempt, runId })) return { status: "foreign", reason: "Recorded run/task/attempt ownership does not match" };
    try {
      const cwd = canonicalWorktreePath(slot.cwd);
      const seats = readSeats(runDirOf(canonicalWorktreePath(repo), runId)).filter((s) => s.owner === slot.name && s.cwd === cwd && s.blockId);
      const bin = rexBinary(this.env); // by the pane's own id, so from wherever the board runs
      if (!bin) return { status: "unsupported", reason: "Rex could not show the tab: no rex command in REX_BIN_DIR or on PATH" };
      const client = new RexClient({ bin, env: this.env, executor: this.opts.executor });
      const open = seats.length === 1 ? await client.inspect(seats[0]!.blockId!) : undefined;
      if (!open) return { status: "closed", reason: "The worker's tab closed when it finished; open task evidence with Enter" };
      await client.focus(open.blockId);
      return { status: "focused", reason: "Showing the worker's Rex tab" };
    } catch (e) { return { status: "unsupported", reason: `Rex could not show the tab: ${firstLine(e)}` }; }
  }
  notify(msg: string, opts?: NotifyOpts): Promise<void> { return this.fallback.notify(msg, opts); }
  postSync(post: NotificationPost): void { this.fallback.postSync(post); }
  worktree(repo: string, branch: string, baseRef: string): Promise<string> {
    this.checkouts.add(canonicalWorktreePath(repo));
    return createWorktree(repo, branch, baseRef);
  }
}
