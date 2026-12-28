import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { z } from "zod";
import { shq } from "../adapters/types.js";
import { stateDirName } from "../graph/graph.js";
import { WORKTREES_DIR } from "../run/git.js";
import { workerReapHost, type ReapProcess } from "../run/stall.js";
import { agentShellCommand } from "./agent-env.js";
import { RexReadUnavailableError } from "./rex-client.js";
import { MAX_BUF } from "./subprocess.js";
import { parseOwnedName } from "./types.js";

const PROBE_TIMEOUT_MS = 15_000;

// Queue row 391 — one Rex seat's files and process. A Rex pane starts in the Rex SERVER's environment, and its screen is
// not a record, so a seat brings its own environment in a private file and writes everything it prints to a log the
// daemon reads. No environment value ever enters an argument list, where `ps` would show it.

export interface SeatFiles {
  /** Holds the log, the exit code and the claim. */
  dir: string;
  log: string;
  exit: string;
  /** Created exclusively, by the seat when it starts or by the daemon to forbid a start that may still be coming. */
  claim: string;
  /** Mode 0600 in a private temporary folder; the seat removes it as soon as it has read it. */
  env: string;
  /** Appended to the log once every byte the command wrote is in it. */
  drained: string;
}
/** The process that started the seat. `leads`: it leads its own process group, so the group answers for the whole seat. */
export interface SeatLeader { pid: number; identity: string; leads: boolean }
export interface SeatEntry {
  owner: string; cwd: string; files: SeatFiles; blockId?: string; leader?: SeatLeader;
}

const DRAINED = "TICKMARKR_REX_DRAINED_";
const EXPORT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The shell keeps these for itself; the daemon's own values would lie about the seat's folder. */
const SHELL_OWNED = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
const NOT_LOADED = "[tickmarkr rex] the seat's environment file is missing; nothing ran";

/** The checkout whose state folder holds the run that `cwd` belongs to: a task worktree sits inside that folder. */
export function runRootOf(cwd: string): string {
  const at = cwd.lastIndexOf(`${sep}${stateDirName(cwd)}${sep}${WORKTREES_DIR}${sep}`);
  return at < 0 ? cwd : cwd.slice(0, at);
}
export const runDirOf = (root: string, runId: string): string => join(root, stateDirName(root), "runs", runId);

export function envFileText(env: NodeJS.ProcessEnv): string {
  return Object.entries(env)
    .filter(([k, v]) => v !== undefined && EXPORT_NAME_RE.test(k) && !SHELL_OWNED.has(k))
    .map(([k, v]) => `export ${k}=${shq(v!)}\n`).join("");
}

/** `runDir` when the run has one; otherwise (a draft outside any run) a private temporary folder. */
export function createSeatFiles(runDir: string | undefined, env: NodeJS.ProcessEnv): SeatFiles {
  const tag = randomBytes(6).toString("hex");
  const secret = mkdtempSync(join(tmpdir(), "tickmarkr-rex-"));
  const dir = runDir ? join(runDir, "rex", tag) : join(secret, "seat");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = { dir, log: join(dir, "log"), exit: join(dir, "exit"), claim: join(dir, "claim"), env: join(secret, "env"), drained: `${DRAINED}${tag}` };
  writeFileSync(files.log, "", { mode: 0o600 });
  writeFileSync(files.env, envFileText(env), { mode: 0o600 });
  return files;
}
export function removeSeatFiles(files: SeatFiles): void {
  rmSync(files.dir, { recursive: true, force: true });
  rmSync(dirname(files.env), { recursive: true, force: true });
}

const print = "printf '%s\\n'";
/** The first words of a seat's shell command, and of the shell a board replaces it with. They do nothing but name the seat to
 * `ps`, in plain ASCII, because `ps` rewrites other letters. */
const opening = (f: SeatFiles): string => `: ${f.drained}; `;
/** Whether this command line is the seat's own shell. Any program may name the seat's folder; only its shell opens so. */
const isSeatShell = (command: string, f: SeatFiles): boolean => ["/bin/sh -c ", "bash -lc "].some((shell) => command.startsWith(shell + opening(f)));
/** Claim the start, then load and delete the environment. A `.` that fails ends a POSIX shell, so the file is tested first. */
const prologue = (f: SeatFiles, refuse: string): string =>
  `${opening(f)}( set -C; ${print} "$$" > ${shq(f.claim)} ) 2>/dev/null || exit 98\n` +
  `[ -r ${shq(f.env)} ] || { ${refuse}exit 97; }\n` +
  `. ${shq(f.env)}; rm -f ${shq(f.env)}; rmdir ${shq(dirname(f.env))} 2>/dev/null\n`;
const drain = (f: SeatFiles): string => `printf '\\n%s\\n' ${shq(f.drained)} >> ${shq(f.log)}\n`;

/** A seat: shown in the pane and written to the log, with no terminal on stdin (an agent CLI would wait on it). */
export const seatPayload = (f: SeatFiles, cmd: string): string =>
  prologue(f, `${print} ${shq(NOT_LOADED)} >> ${shq(f.log)}; ${print} 97 > ${shq(f.exit)}; ${drain(f).trim()}; `) +
  `{ bash -lc ${shq(agentShellCommand(cmd))} < /dev/null; ${print} "$?" > ${shq(f.exit)}; } 2>&1 | tee -a ${shq(f.log)}\n` +
  drain(f);
/** The run board: a full-screen program, so it keeps the pane's terminal and writes no log. */
export const boardPayload = (f: SeatFiles, cmd: string): string => `${prologue(f, "")}exec bash -lc ${shq(opening(f) + cmd)}\n`;
/** What Rex starts: nothing of the Rex server's environment survives `env -i`. */
export const seatArgv = (payload: string): string[] => ["/usr/bin/env", "-i", "/bin/sh", "-c", payload];

const FORBIDDEN = "forbidden";
/** Forbid a seat from ever starting: Rex may still open a tab it was asked for. False: it already started. */
export function forbidStart(files: SeatFiles): boolean {
  try { writeFileSync(files.claim, FORBIDDEN, { flag: "wx" }); return true; } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return true; // its folder is gone, and a start is claimed in it
    if (code !== "EEXIST") throw e;
    return readClaim(files) === FORBIDDEN;
  }
}
/** Empty for a start nobody claimed, and for one whose shell has created the claim and not yet written its number. */
function readClaim(files: SeatFiles): string {
  try { return readFileSync(files.claim, "utf8").trim(); } catch { return ""; }
}

/** The process id the seat claimed its start with; undefined before that, and for a forbidden start. */
function claimedPid(files: SeatFiles): number | undefined {
  const pid = Number(readClaim(files));
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}
/** A process number is reused, so it is the seat's only while its command line is still the seat's own. */
const runsSeat = (pid: number, files: SeatFiles): Promise<boolean> => new Promise((done) => execFile("ps", ["-ww", "-p", String(pid), "-o", "command="],
  { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, command) => done(!error && isSeatShell(command, files))));
/** The started seat's process, or undefined while it has not claimed its start or once it is gone. */
export async function readLeader(files: SeatFiles): Promise<SeatLeader | undefined> {
  const pid = claimedPid(files);
  if (pid === undefined) return undefined;
  const identity = await workerReapHost.identity(pid);
  return identity && await runsSeat(pid, files) ? { pid, identity, leads: signalled(-pid) } : undefined;
}
function signalled(target: number): boolean {
  try { process.kill(target, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}
/** Whether any process of the seat may still run. A group number held by someone else reads as alive, never as gone. */
export async function seatAlive(files: SeatFiles, leader: SeatLeader): Promise<boolean> {
  if (leader.leads) return signalled(-leader.pid);
  const now = await workerReapHost.identity(leader.pid);
  // null: the probe failed, which proves nothing. An identity is a start time in the reader's time zone, so another daemon
  // may read the same process differently; its command line settles it.
  return now === null || now === leader.identity || await runsSeat(leader.pid, files);
}
/** A started seat's process as recorded, or by its claim alone when it was gone before anyone looked: no identity then, and
 * its number still names the group it led. */
export function startedBy({ files, leader }: SeatEntry): SeatLeader | undefined {
  const pid = leader ? undefined : claimedPid(files);
  return leader ?? (pid === undefined ? undefined : { pid, identity: "", leads: true });
}
/** As `startedBy`, for a seat that may be starting now: a shell that claimed its start and has not written its number yet is
 * found among the running processes. Undefined: nothing of it ever ran. Null: the host cannot say. */
export async function starterOf(seat: SeatEntry): Promise<SeatLeader | null | undefined> {
  const by = startedBy(seat);
  if (by || !existsSync(seat.files.claim) || readClaim(seat.files) === FORBIDDEN) return by;
  const rows = await workerReapHost.snapshot();
  const shell = rows?.find((r) => r.pid === r.group && isSeatShell(r.command, seat.files));
  if (shell) return { pid: shell.pid, identity: shell.identity, leads: true };
  return startedBy(seat) ?? (rows ? undefined : null); // it may have written its number, and ended, meanwhile
}
/** Whether a seat that started has nothing left running. */
export async function seatEnded(seat: SeatEntry): Promise<boolean> {
  const by = startedBy(seat);
  return by !== undefined && !await seatAlive(seat.files, by) && (seat.leader !== undefined || !signalled(by.pid));
}

/** When each of these processes started, by its age: a start time printed in local time repeats itself for an hour each autumn. */
const bornAt = (pids: number[]): Promise<Map<number, number> | null> => new Promise((done) => execFile("ps", ["-p", pids.join(","), "-o", "pid=,etime="],
  { encoding: "utf8", timeout: PROBE_TIMEOUT_MS }, (_error, out) => {
    const born = new Map<number, number>();
    for (const [, pid, days, hours, minutes, seconds] of out.matchAll(/^\s*(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/gm)) {
      born.set(Number(pid), Date.now() - 1_000 * (Number(seconds) + 60 * (Number(minutes) + 60 * (Number(hours ?? 0) + 24 * Number(days ?? 0)))));
    }
    done(born.size ? born : null); // none answered: all of them ended, or the probe failed; the caller looks again
  }));

/**
 * What still runs of a started seat, or null when the host cannot say. No process is given a number that a group still
 * uses, so another holder of the leader's number proves that the seat's group had ended. With no holder the members are
 * what the leader left behind: the seat's own when they were born by the time it last wrote its log. For one born later
 * the host cannot say, because a group that took the number since may have lost its leader too.
 */
export async function seatProcesses(files: SeatFiles, leader: SeatLeader): Promise<ReapProcess[] | null> {
  if (!await seatAlive(files, leader)) return [];
  const rows = await workerReapHost.snapshot();
  if (!rows) return null;
  const holder = rows.find((r) => r.pid === leader.pid);
  // Its command line names it, whatever time zone its start was recorded in. A board may have replaced its own, and then
  // only the record names it.
  const leads = holder && (isSeatShell(holder.command, files) || holder.identity === leader.identity);
  if (!leader.leads) return holder && leads ? [holder] : [];
  if (holder && !leads) return [];
  const group = rows.filter((r) => r.group === leader.pid);
  if (holder || !group.length) return group;
  let wrote = 0;
  try { wrote = statSync(files.log).mtimeMs; } catch { /* no log, no proof */ }
  const born = await bornAt(group.map((r) => r.pid));
  return born && group.every((r) => (born.get(r.pid) ?? Infinity) <= wrote + 2_000) ? group : null; // an age is given in whole seconds
}

export interface SeatOutput { text: string; bytes: number; drained: boolean }
/** The log's newest MAX_BUF bytes, without the drain line. A log that cannot be read is never empty output. */
export function readSeatLog(files: SeatFiles): SeatOutput {
  const end = `\n${files.drained}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(files.log, "r");
    const size = fstatSync(fd).size;
    const want = Math.min(size, MAX_BUF + end.length);
    const buf = Buffer.alloc(want);
    const got = readSync(fd, buf, 0, want, size - want);
    const text = buf.subarray(0, got).toString("utf8");
    const drained = text.endsWith(end);
    return { text: (drained ? text.slice(0, -end.length) : text).slice(-MAX_BUF), bytes: drained ? size - end.length : size, drained };
  } catch (e) {
    throw new RexReadUnavailableError(`seat log ${files.log} is unreadable (${(e as NodeJS.ErrnoException).code ?? String(e)})`);
  } finally { if (fd !== undefined) closeSync(fd); }
}
export function readExitCode(files: SeatFiles): number | null {
  try { const t = readFileSync(files.exit, "utf8").trim(); return /^\d+$/.test(t) ? Number(t) : null; } catch { return null; }
}

// ---- the run's seat registry -----------------------------------------------------------------------------------
// The panes tickmarkr opened, from Rex's own receipts. It alone says a pane is tickmarkr's: labels can be edited by hand.
const Files = z.object({ dir: z.string(), log: z.string(), exit: z.string(), claim: z.string(), env: z.string(), drained: z.string() });
const Registry = z.object({ version: z.literal(1), seats: z.array(z.object({
  owner: z.string(), cwd: z.string(), files: Files, blockId: z.string().optional(),
  leader: z.object({ pid: z.number().int().gt(1), identity: z.string(), leads: z.boolean() }).optional(),
})) });
const registryPath = (runDir: string): string => join(runDir, "rex-seats.json");

/** The run's recorded seats; none when it has no registry. A damaged registry throws: it may name open panes. */
export function readSeats(runDir: string): SeatEntry[] {
  const path = registryPath(runDir);
  if (!existsSync(path)) return [];
  return Registry.parse(JSON.parse(readFileSync(path, "utf8"))).seats;
}
function writeSeats(runDir: string, seats: SeatEntry[]): void {
  const path = registryPath(runDir);
  if (!seats.length) { rmSync(path, { force: true }); return; }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, seats })}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
/** Add the seat or replace its entry (its folder is its key). */
export const recordSeat = (runDir: string, seat: SeatEntry): void =>
  writeSeats(runDir, [...readSeats(runDir).filter((s) => s.files.dir !== seat.files.dir), seat]);
/** Whether a worker of this run may still run or start, for a reader that cannot ask more: a number held by anyone counts. */
export function workerMayRun(runDir: string): boolean {
  return readSeats(runDir).filter((seat) => parseOwnedName(seat.owner)?.role === "worker").some((seat) => {
    const by = startedBy(seat);
    // Rex may still open a tab it was asked for. A start that has its number, or is forbidden, needs no more waiting.
    return by ? signalled(by.leads ? -by.pid : by.pid) : existsSync(seat.files.dir) && readClaim(seat.files) !== FORBIDDEN;
  });
}
export const forgetSeat = (runDir: string, seat: SeatEntry): void =>
  writeSeats(runDir, readSeats(runDir).filter((s) => s.files.dir !== seat.files.dir));
