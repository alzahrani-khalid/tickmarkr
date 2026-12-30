import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { GitTrustRefusal, trustedCommonDir } from "./git-trust.js";

// The process census and command admission deliberately use the same command-head classifier.
export function isRunnerCommand(command: string): boolean {
  // Inspect executable positions only: inference prompts and shell script bodies may name runners.
  let head = command.trim().replace(/['"]/g, "");
  for (;;) {
    const unwrapped = head
      .replace(/^(?:\S*\/)?(?:ba|z)?sh\s+-[a-z]*c\s+/i, "")
      .replace(/^cd\s+[^;&|]+\s*&&\s*/, "")
      .replace(/^(?:env\s+)?(?:[A-Za-z_]\w*=\S+\s+)+/, "");
    if (unwrapped === head) break;
    head = unwrapped;
  }
  const binary = "(?:\\S*/)?";
  const flags = "(?:\\s+(?:--?[\\w-]+(?:=[^\\s]+)?|--))*";
  const manager = `${binary}(?:npm|pnpm|yarn|bun)${flags}`;
  const jsRunner = `${binary}(?:vitest(?:\\.mjs)?|jest|mocha)(?:\\s|$)`;
  // Test scripts may be scoped (test:unit, test.integration); runner binaries may be launched
  // through a manager. Keep each match anchored to that executable position so prompt/argument
  // mentions stay out. OBS-1045: the scope is `test` followed by a `:` or `.` separator — the npm
  // scoping convention — so a differently named script such as `test-lint` is never leased.
  return new RegExp(`^${manager}\\s+(?:run${flags}\\s+)?test(?:[:.][\\w.-]+)?(?:\\s|$)`, "i").test(head)
    || new RegExp(`^${manager}\\s+(?:(?:exec|x|dlx)${flags}\\s+)?${jsRunner}`, "i").test(head)
    || new RegExp(`^${binary}npx${flags}\\s+${jsRunner}`, "i").test(head)
    || /^(?:\S*\/)?(?:go|make|cargo)\s+test(?:\s|$)/i.test(head)
    || /^(?:(?:\S*\/)?(?:node|npx)\s+)?(?:\S*\/)?(?:vitest(?:\.mjs)?|jest|mocha|pytest(?:\d+(?:\.\d+)*)?)(?:\s|$)/i.test(head)
    || /^(?:\S*\/)?python[\d.]*\s+-m\s+pytest(?:\s|$)/i.test(head);
}

export const COMMAND_LEASE_TOKEN_ENV = "TICKMARKR_LEASE_TOKEN";
export type CommandLease = <T>(command: string, run: (token?: string) => Promise<T>) => Promise<T>;
const context = new AsyncLocalStorage<CommandLease>();
const ownership = new AsyncLocalStorage<{ token: string; active: boolean }>();

/** Async descendants share the reservation; a shell's descendants inherit the same token. */
export function currentCommandLeaseToken(): string | undefined {
  const owner = ownership.getStore();
  return owner ? (owner.active ? owner.token : undefined) : process.env[COMMAND_LEASE_TOKEN_ENV] || undefined;
}

/** Never export a command's token through process.env: concurrent sibling commands must queue. */
export function commandLeaseEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  const token = currentCommandLeaseToken();
  if (token) child[COMMAND_LEASE_TOKEN_ENV] = token;
  else delete child[COMMAND_LEASE_TOKEN_ENV];
  return child;
}

export const runWithCommandLease = <T>(lease: CommandLease, run: () => Promise<T>): Promise<T> =>
  context.run(lease, run);
export const withCommandLease = <T>(command: string, run: () => Promise<T>): Promise<T> => {
  const lease = context.getStore();
  if (!lease || !isRunnerCommand(command) || currentCommandLeaseToken()) return run();
  return lease(command, token => {
    const owner = { token: token ?? randomUUID(), active: true };
    return ownership.run(owner, async () => {
      try { return await run(); }
      finally { owner.active = false; } // A continuation after release must acquire a new lease.
    });
  });
};

/** Each reservation releases only itself, including an aborted waiter. */
export class CommandLeases {
  private readonly owners = new Set<symbol>();
  async run<T>(run: () => Promise<T>, waiting: (count: number) => void, pollMs: number, signal?: AbortSignal): Promise<T> {
    const owner = Symbol("command");
    this.owners.add(owner);
    try {
      let reported = false;
      while (this.owners.values().next().value !== owner) {
        signal?.throwIfAborted();
        if (!reported) { waiting(this.owners.size - 1); reported = true; }
        await new Promise((wake) => setTimeout(wake, pollMs));
      }
      signal?.throwIfAborted();
      return await run();
    } finally {
      this.owners.delete(owner);
    }
  }
}

/**
 * OBS-1042: the standalone battery's cross-process lease. Two `tickmarkr verify` runs in two linked
 * worktrees of one clone share NO daemon and NO state directory, so the in-process `CommandLeases`
 * above never saw each other and both full suites ran on one host. This reservation is keyed on the
 * repository's COMMON git dir (`git rev-parse --git-common-dir`), which every linked worktree of a
 * clone shares and an unrelated repository never does. One file, created exclusively; the holder
 * writes its pid and cwd so a waiter can journal who it waits on and reclaim a reservation whose
 * holder is dead. Each reservation releases only itself: a waiter that never acquired removes nothing,
 * so cancelling it never frees the holder. The daemon's adoption is deferred to 2.5.7.
 */
export interface RepositoryLeaseHolder {
  pid: number; cwd: string; at: number; token: string;
  /** Exact owner birth and token-bound execution roots; retained across owner death. */
  identity?: string;
  protectOrphans?: true;
  /** The owner settled; only its protected tree can still block reclamation. */
  ownerReleased?: true;
  /** The acceptance invocation that spawned this runner, distinct from the reentry token. */
  oracleToken?: string;
  roots?: number[];
  rootBirths?: Record<string, string>;
}
/** Queue row 120: a live process keeping a dead or released holder's lease, as the wait names it: pid, executable and
 * cwd. Its arguments and environment are never printed or read (`ps -o comm=`, the census's cwd-only probe). */
export interface LeaseBlocker { pid: number; executable: string; cwd?: string }
export const REPOSITORY_LEASE_ORPHAN_BOUND_MS = 600_000;
export const REPOSITORY_LEASE_WAIT_REPEAT_MS = 60_000;
const ORACLE_LEASE_LOCK_MS = 2_000;
export interface RepositoryLeaseOptions {
  pollMs?: number;
  signal?: AbortSignal;
  /** How long a dead or released holder's protected processes may keep this waiter queued. */
  orphanBoundMs?: number;
  waitRepeatMs?: number;
  /** Called at first sight, on a change of holder or blockers, and at each repeat interval while waiting. */
  onWait?: (holder: RepositoryLeaseHolder, blockers?: readonly LeaseBlocker[]) => void;
  /** The token a descendant inherited; defaults to REPOSITORY_LEASE_TOKEN_ENV. */
  inherited?: string;
  /** Manifest jobs bridge capabilities through explicit child environments, never process.env. */
  isolated?: boolean;
  protectOrphans?: boolean;
  oracleToken?: string;
  onAdmission?: (holder: RepositoryLeaseHolder) => void;
  onRelease?: () => void;
  /** A new job inside an existing job cannot borrow that job's async capability. */
  independent?: boolean;
}

/** OBS-880/1071: the file lease's token, exported to the holder's descendants for the span it is held
 * so a nested runner (a gate's suite under `tickmarkr verify`, a mutation child inside a leased suite)
 * reenters instead of waiting on its own ancestor. Deliberately NOT COMMAND_LEASE_TOKEN_ENV: the
 * installed daemon clears and rewrites that in-process token, and a command-lease token never names
 * this file. Environment text alone proves nothing: see `reentrantHolder`. */
export const REPOSITORY_LEASE_TOKEN_ENV = "TICKMARKR_REPOSITORY_LEASE_TOKEN";
export const ORACLE_TOKEN_ENV = "TICKMARKR_ORACLE_TOKEN";

/** The strict ancestors of this process, from one `ps` snapshot; empty when unreadable (fail closed). */
const ancestorPids = (): Promise<Set<number>> => new Promise((ok) => execFile("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }, (error, stdout) => {
  const parent = new Map<number, number>();
  if (!error) for (const line of stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) parent.set(pid!, ppid!);
  }
  const seen = new Set<number>();
  for (let pid = error ? 0 : process.ppid; pid > 1 && !seen.has(pid); pid = parent.get(pid) ?? 0) seen.add(pid);
  ok(seen);
}));

/** Reentry is identity-bound: the inherited token must name the record at THIS repository's lease path
 * right now, its holder must be alive, and that holder must be a strict ancestor of this process. A
 * forged, stale (released or superseded), foreign-repository or command-lease token matches no record;
 * an in-process sibling is not a descendant — each of those waits like any other runner. */
export async function reentrantHolder(path: string, inherited: string | undefined): Promise<RepositoryLeaseHolder | undefined> {
  if (!inherited) return undefined;
  const holder = readHolder(path);
  if (holder?.token !== inherited || holder.pid === process.pid || !holderAlive(holder)) return undefined;
  return (await ancestorPids()).has(holder.pid) ? holder : undefined;
}

const LEASE_FILE = "tickmarkr-runner.lease";

export async function repositoryLeasePath(cwd: string): Promise<string> {
  return join(trustedCommonDir(cwd), LEASE_FILE);
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
};
const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

/** Queue row 406; D-2187 add.99 (7), add.100 and add.131 (amendment D): an acquisition's FIRST filesystem mutation —
 * creating the lock directory, or publishing this acquisition's owner entry when that directory already exists — was
 * denied (EPERM or EACCES). Typed at that one site only, so a caller never infers it from an errno a lease read, a
 * process census or any later mutation raised; a denial after an earlier mutation succeeded keeps its original error. */
export class LeaseWriteDenied extends Error {
  constructor(public readonly path: string, public readonly cause: NodeJS.ErrnoException) {
    super(`runner lease write denied (${cause.code}): ${path}`);
    this.name = "LeaseWriteDenied";
  }
}
const leaseWrite = <T>(path: string, write: () => T): T => {
  try { return write(); } catch (error) {
    if (isCode(error, "EPERM") || isCode(error, "EACCES")) throw new LeaseWriteDenied(path, error as NodeJS.ErrnoException);
    throw error;
  }
};

/** OBS-1057: dev+ino alone is not an identity across unlink/recreate — Linux hands the freed inode
 * number straight to the next file, so a stale observation of a dead or corrupt reservation matched
 * the fresh reservation that replaced it and reclaimDead removed the live winner (public CI, ubuntu).
 * The bytes are the generation: a fragment never hashes like a complete record, and two complete
 * records differ by token. Size and mtime are not enough (a same-length reservation written within
 * the filesystem's timestamp resolution — Leg-2 review of the first cut). */
export const inodeIdentity = (st: { dev: number | bigint; ino: number | bigint }, bytes: string | Buffer): string =>
  `${st.dev}-${st.ino}-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;

/** The identity a reclaimer would observe at a path right now, or undefined when nothing is there. */
export const observeIdentity = (path: string): string | undefined => readOccupant(path)?.identity;

/** What sits at the lease path, read through one descriptor so bytes and identity always describe
 * the same inode even when another process replaces the pathname. */
type Occupant = { holder: RepositoryLeaseHolder | undefined; identity: string } | undefined;
const openLeaseFile = (path: string): number | undefined => {
  try { return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (!isCode(error, "ENOENT")) throw error; }
};

function readLeaseFile(fd: number) {
  const st = fstatSync(fd, { bigint: true });
  if (!st.isFile()) throw new Error("expected a regular file");
  const bytes = readFileSync(fd);
  return { bytes, identity: inodeIdentity(st, bytes) };
}

function parseLeaseHolder(bytes: Buffer): RepositoryLeaseHolder | undefined {
  try {
    const holder = JSON.parse(bytes.toString("utf8")) as RepositoryLeaseHolder;
    if (typeof holder.pid === "number" && typeof holder.cwd === "string" && typeof holder.token === "string") return holder;
  } catch { /* incomplete/foreign bytes are reclaimable under the mutation lock */ }
}

const readOccupant = (path: string): Occupant => {
  const fd = openLeaseFile(path);
  if (fd === undefined) return undefined;
  try {
    const { bytes, identity } = readLeaseFile(fd);
    return { holder: parseLeaseHolder(bytes), identity };
  } finally { closeSync(fd); }
};
export const readHolder = (path: string): RepositoryLeaseHolder | undefined => readOccupant(path)?.holder;

/** Crash-recoverable serialization for lease-path mutations. The highest atomic owner-generation
 * symlink is authoritative. A process killed in the critical section leaves its pid behind, so one
 * contender can exclusively publish the next generation and finish the interrupted operation. */
const mutationLock = (path: string) => `${path}.lock`;
const lockGeneration = (entry: string): number | undefined => {
  const match = /^owner\.(\d+)$/.exec(entry);
  return match ? Number(match[1]) : undefined;
};
const mutationHolder = (lock: string): { entry: string; gen: number; target?: string; pid?: number } | undefined => {
  let names: string[];
  try { names = readdirSync(lock); } catch (error) { if (isCode(error, "ENOENT")) return undefined; throw error; }
  const current = names.flatMap((entry) => {
    const gen = lockGeneration(entry);
    return gen === undefined ? [] : [{ entry, gen }];
  }).sort((a, b) => b.gen - a.gen)[0];
  if (!current) return undefined;
  try {
    const target = readlinkSync(join(lock, current.entry));
    const pid = Number(/^([1-9]\d*):/.exec(target)?.[1]);
    return Number.isInteger(pid) && pid > 0 ? { ...current, target, pid } : { ...current, target };
  } catch { return current; }
};
const releaseMutationLock = (lock: string, entry: string, target: string, inherited: string[]): void => {
  const holder = mutationHolder(lock);
  if (holder?.entry !== entry || holder.target !== target) return;
  // Remove our marker last. A successor published after that point is never in this snapshot.
  for (const name of [...inherited, entry]) {
    try { unlinkSync(join(lock, name)); } catch (error) { if (!isCode(error, "ENOENT")) return; }
  }
  try { rmdirSync(lock); } catch { /* ENOTEMPTY: a successor owns the directory */ }
};
const withMutationLock = async <T>(path: string, pollMs: number, signal: AbortSignal | undefined, run: () => T | Promise<T>,
  acquisition?: { first: boolean; mutated: () => void }): Promise<T> => {
  const lock = mutationLock(path);
  // Row 406 (add.131): only an acquisition's first mutation is typed; every later one fails as at the base.
  let first = acquisition?.first ?? false;
  const mutate = (write: () => void): void => {
    if (first) leaseWrite(lock, write); else write();
    first = false;
    acquisition?.mutated();
  };
  const target = `${process.pid}:${randomUUID()}`;
  let entry = "";
  let inherited: string[] = [];
  for (;;) {
    signal?.throwIfAborted();
    try { mutate(() => mkdirSync(lock)); } catch (error) { if (!isCode(error, "EEXIST")) throw error; }
    const holder = mutationHolder(lock);
    if (holder?.pid !== undefined && alive(holder.pid)) {
      await new Promise((wake) => setTimeout(wake, pollMs));
      continue;
    }
    entry = `owner.${(holder?.gen ?? -1) + 1}`;
    try {
      mutate(() => symlinkSync(target, join(lock, entry)));
      inherited = readdirSync(lock).filter((name) => name !== entry && lockGeneration(name) !== undefined);
      break;
    } catch (error) {
      if (!isCode(error, "EEXIST") && !isCode(error, "ENOENT")) throw error;
    }
  }
  try { return await run(); }
  finally { releaseMutationLock(lock, entry, target, inherited); }
};

/** Publish `mine` at `path` atomically: the record is written whole to a private file and linked
 * into place — `link` is exclusive (EEXIST when the path is taken) and a reader never sees a partial
 * record, so a process killed at any point of its acquisition leaves either nothing or a complete
 * record naming a pid a waiter can check. Returns false when the path is taken. */
export function tryReserve(path: string, mine: RepositoryLeaseHolder): boolean {
  const draft = `${path}.${mine.token}.draft`;
  writeFileSync(draft, JSON.stringify(mine) + "\n");
  try { linkSync(draft, path); return true; }
  catch (error) { if (isCode(error, "EEXIST")) return false; throw error; }
  finally { rmSync(draft, { force: true }); }
}

/** Link the inspected dead inode to its stable tombstone, then remove the canonical name. This runs
 * only under the mutation lock. EEXIST means an earlier reclaimer died after link: recovery finishes
 * only if both names still bind that exact inode, never a replacement holder. */
const reclaimDeadLocked = (path: string, identity: string): boolean => {
  const tombstone = `${path}.dead-${identity}`;
  try { linkSync(path, tombstone); }
  catch (error) { if (!isCode(error, "EEXIST") && !isCode(error, "ENOENT")) throw error; }
  const dead = readOccupant(tombstone);
  const current = readOccupant(path);
  if (dead?.identity !== identity || current?.identity !== identity) return false;
  removeLease(path);
  return true;
};

/** Exposed for recovery regressions; the standalone verify uses the combined critical section. */
export const reclaimDead = async (path: string, identity: string, pollMs = 10): Promise<boolean> =>
  withMutationLock(path, pollMs, undefined, () => reclaimDeadLocked(path, identity));

const orphanRecordPath = (path: string) => `${path}.orphan`;

function removeLease(path: string): void {
  unlinkSync(path);
  removeOrphanRecord(path);
}

function removeOrphanRecord(path: string): void {
  const record = orphanRecordPath(path);
  for (const file of [record, `${record}.draft`]) {
    try { unlinkSync(file); }
    catch (error) { if (!isCode(error, "ENOENT")) throw error; }
  }
}

interface OracleSurvivor { pid: number; birth?: string }
interface OrphanRecord { identity: string; at: number; survivors?: readonly OracleSurvivor[] }

function writeOrphanRecord(path: string, record: OrphanRecord): void {
  const file = orphanRecordPath(path);
  const draft = `${file}.draft`;
  rmSync(draft, { force: true });
  try {
    writeFileSync(draft, JSON.stringify(record) + "\n", { flag: "wx" });
    renameSync(draft, file);
  } finally { rmSync(draft, { force: true }); }
}

/** Called under the same mutation lock as acquisition and reclaim. Wall time persists across processes. */
function firstOrphanSight(path: string, identity: string): OrphanRecord {
  const now = Date.now();
  const prior = readOrphanRecord(path, identity);
  if (prior && Number.isSafeInteger(prior.at) && prior.at >= 0 && prior.at <= now) return prior;
  const record = { ...prior, identity, at: now };
  writeOrphanRecord(path, record);
  return record;
}

function readOrphanRecord(path: string, identity: string): OrphanRecord | undefined {
  const fd = openLeaseFile(orphanRecordPath(path));
  if (fd === undefined) return undefined;
  let bytes: Buffer;
  try { ({ bytes } = readLeaseFile(fd)); }
  finally { closeSync(fd); }
  try {
    const prior = JSON.parse(bytes.toString("utf8")) as OrphanRecord;
    if (prior?.identity !== identity) return undefined;
    const survivors = Array.isArray(prior.survivors)
      ? prior.survivors.filter(row => Number.isSafeInteger(row?.pid) && row.pid > 1
        && (row.birth === undefined || typeof row.birth === "string"))
      : undefined;
    return { identity, at: prior.at, ...(survivors ? { survivors } : {}) };
  } catch { /* a corrupt record cannot supply a start time */ }
}

function liveOracleSurvivors(record: OrphanRecord): number[] {
  return (record.survivors ?? []).flatMap(row => {
    if (!alive(row.pid) || isZombie(row.pid)) return [];
    const birth = row.birth && processBirth(row.pid);
    return !birth || sameProcessBirth(birth, row.birth) ? [row.pid] : [];
  });
}

interface OrphanWait { firstSeen: number; blocking: readonly number[] }
const inspectAndReserve = async (path: string, mine: RepositoryLeaseHolder): Promise<{
  acquired: boolean; holder?: RepositoryLeaseHolder; identity?: string; orphan?: OrphanWait;
}> => {
  let occupant = readOccupant(path);
  const holder = occupant?.holder;
  const dead = holder !== undefined && !holderAlive(holder);
  let orphan: OrphanWait | undefined;
  if (occupant && dead && holder.protectOrphans) {
    const record = firstOrphanSight(path, occupant.identity);
    const carriers = await protectedProcesses(holder, REPOSITORY_LEASE_TOKEN_ENV, false, holder.oracleToken);
    const blocking = [...new Set([...carriers, ...liveOracleSurvivors(record)])];
    if (blocking.length) orphan = { firstSeen: record.at, blocking };
  }
  if (occupant && (!holder || (dead && !orphan))) {
    reclaimDeadLocked(path, occupant.identity);
    occupant = readOccupant(path);
  }
  if (!occupant) {
    // A crash after unlink may leave the sidecar behind. It belongs to the removed generation.
    removeOrphanRecord(path);
    if (tryReserve(path, mine)) return { acquired: true };
  }
  return { acquired: false, holder: occupant?.holder, identity: occupant?.identity, orphan };
};

/** Each blocker's pid, executable and working directory, and NO argument: `ps -o comm=` (a command line joins argv with
 * spaces, so no redaction could tell where a secret value ends, D-1710). The cwd comes from the census's cwd-only probe
 * (async, batched, never rejecting, no environment read; queue row 103: no synchronous lsof on a waiting loop), imported
 * lazily because suite-census imports this module. Diagnostics only: an unreadable process reads "(executable
 * unreadable)", and this never throws into the wait. */
export async function describeLeaseBlockers(pids: readonly number[]): Promise<LeaseBlocker[]> {
  if (!pids.length) return [];
  const rows = await new Promise<string>((done) => {
    try { execFile("ps", ["-o", "pid=,comm=", "-p", pids.join(",")], { encoding: "utf8", timeout: 5_000 }, (_error, stdout) => done(stdout ?? "")); }
    catch { done(""); }
  });
  const executables = new Map(rows.split("\n").flatMap((line) => { const row = /^\s*(\d+)\s+(.*)$/s.exec(line); return row ? [[Number(row[1]), row[2]!.trim()] as const] : []; }));
  const cwds = await import("./suite-census.js").then(({ batchedProcessCwds }) => batchedProcessCwds(pids)).catch(() => undefined);
  return pids.map((pid) => {
    const cwd = cwds?.get(pid);
    return { pid, executable: executables.get(pid) || "(executable unreadable)", ...(cwd ? { cwd } : {}) };
  });
}
export const formatLeaseBlockers = (blockers: readonly LeaseBlocker[]): string =>
  blockers.map(b => `pid ${b.pid} ${b.executable} (cwd ${b.cwd ?? "unreadable"})`).join("; ");

/** The wait's own words: the holder alone while it lives; once it has exited or released the lease, every process still
 * keeping it. */
export function describeLeaseWait(holder: RepositoryLeaseHolder, blockers?: readonly LeaseBlocker[]): string {
  const held = `held by pid ${holder.pid} in ${holder.cwd}`;
  if (!blockers?.length) return held;
  return `${held}, which has exited or released it; ${blockers.length} process(es) still run and keep the lease until they exit: ${formatLeaseBlockers(blockers)}. Recovery: tickmarkr unlock --runner-lease`;
}

/** Queue row 573 (D-2187 add.670): this waiter timed out while protected processes still held the lease. */
export class LeaseOrphanTimeout extends Error {
  constructor(public readonly holder: RepositoryLeaseHolder, public readonly blockers: readonly LeaseBlocker[], boundMs: number) {
    super(`runner lease orphan wait reached its ${boundMs} ms bound: ${describeLeaseWait(holder, blockers)}`);
    this.name = "LeaseOrphanTimeout";
  }
}

// A durable capability is also a crash owner: census checks the exact generation's inherited
// environment and recorded process groups, including live orphans reparented after owner death.
// An unreadable census refuses reclamation/release. No dead-pid shortcut admits over a live tree.
export function protectedProcesses(holder: RepositoryLeaseHolder, tokenEnv = REPOSITORY_LEASE_TOKEN_ENV,
  ownedOnly = false, oracleToken?: string): Promise<number[]> {
  return protectedProcessCensus(holder, tokenEnv, ownedOnly, oracleToken);
}

async function protectedProcessCensus(holder: RepositoryLeaseHolder, tokenEnv: string, ownedOnly: boolean,
  oracleToken?: string, births?: Map<number, string>, proof?: Map<number, string | undefined>): Promise<number[]> {
  let censusPid: number | undefined;
  const includeBirths = births || proof;
  const columns = includeBirths ? "pid=,ppid=,pgid=,stat=,lstart=,command=" : "pid=,ppid=,pgid=,stat=,command=";
  const listed = () => new Promise<string>((ok, fail) => { const census = execFile(includeBirths ? "/bin/ps" : "ps", ["eww", "-A", "-o", columns],
    { encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
      ...(includeBirths ? { env: { ...process.env, LC_ALL: "C" } } : {}) },
    (error, stdout) => error ? fail(error) : ok(stdout)); censusPid = census.pid; });
  // v3.1.0: on a busy machine ps can fail once. Without its answer a finished check would end as an error of its own.
  const rows = await listed().catch(() => new Promise((next) => setTimeout(next, 500)).then(listed));
  const token = `${tokenEnv}=${holder.token}`;
  const lines = rows.split("\n");
  const parsed = lines.flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/s.exec(line);
    if (!match) return [];
    const [, pid, parent, group, stat, command] = match;
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), stat: stat!, command: command!,
      birth: includeBirths ? psBirthField.exec(command!)?.[1] : undefined }];
  });
  if (proof && !parsed.length) throw new Error("empty process census");
  const safeGroups = new Set((holder.roots ?? []).filter(pid => {
    const leader = parsed.find(row => row.pid === pid && row.group === pid);
    const birth = leader && processBirth(pid);
    // A leaderless group can block reclamation. Signal authority needs a birth-matched anchor.
    const recorded = holder.rootBirths?.[pid];
    return !leader || (proof && (!birth || !recorded)) || sameProcessBirth(birth, recorded);
  }));
  if (proof) proveRecoveryProcesses(parsed, holder, censusPid, proof);
  const parents = new Map(parsed.map(row => [row.pid, row.parent]));
  const descendant = (pid: number) => {
    const seen = new Set<number>();
    for (let at = parents.get(pid) ?? 0; at > 1 && !seen.has(at); at = parents.get(at) ?? 0) {
      if (at === holder.pid) return true;
      seen.add(at);
    }
    return false;
  };
  return parsed.flatMap(row => {
    if (row.stat.startsWith("Z") || row.pid === holder.pid || row.pid === censusPid) return [];
    const group = safeGroups.has(row.group);
    const words = row.command.split(/\s+/);
    const capability = words.includes(token);
    const oracleBlocker = oracleToken !== undefined && words.includes(`${ORACLE_TOKEN_ENV}=${oracleToken}`);
    // Copied environment text outside the owned tree can conservatively block reclamation, but
    // can never authorize signalling an unrelated process. Birth-checked groups survive reparenting.
    if (proof?.has(row.pid) || group || (capability && (!ownedOnly || descendant(row.pid))) || (!ownedOnly && oracleBlocker)) {
      if (row.birth) births?.set(row.pid, row.birth);
      return [row.pid];
    }
    return [];
  });
}
const psBirthField = /^(\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})(?:\s|$)/;

interface RecoveryProcess { pid: number; parent: number; group: number; stat: string; birth?: string }

function linuxProcess(pid: number): RecoveryProcess {
  const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
  const [stat, parent, group, ...fields] = raw.slice(raw.lastIndexOf(")") + 2).split(/\s+/);
  return { pid, parent: Number(parent), group: Number(group), stat, birth: fields[16] };
}

/** T5 proof starts at a recorded birth. A matching root can anchor its group and its
 * descendants. A leaderless group and the orphan record can still block a reclaim,
 * but neither supplies an anchor: the orphan record also contains unproved survivors. */
function proveRecoveryProcesses(rows: RecoveryProcess[], holder: RepositoryLeaseHolder, censusPid: number | undefined,
  proof: Map<number, string | undefined>): void {
  const live = rows.flatMap(row => {
    if (row.pid <= 1 || row.pid === holder.pid || row.pid === censusPid || row.stat.startsWith("Z")) return [];
    if (process.platform !== "linux") return [row];
    try {
      const current = linuxProcess(row.pid);
      if (current.stat.startsWith("Z")) return [];
      return [current.parent === row.parent && current.group === row.group ? current : { ...row, birth: undefined }];
    } catch { return [{ ...row, birth: undefined }]; }
  });
  const roots = new Set(holder.roots);
  const anchors = live.filter(row => roots.has(row.pid) && sameProcessBirth(row.birth, holder.rootBirths?.[row.pid]));
  const groups = new Set(anchors.filter(row => row.group === row.pid).map(row => row.group));
  const children = new Map<number, RecoveryProcess[]>();
  for (const row of live) {
    const siblings = children.get(row.parent) ?? [];
    siblings.push(row);
    children.set(row.parent, siblings);
  }
  const queue = [
    ...[...anchors, ...live.filter(row => groups.has(row.group))].map(row => ({ row, anchored: true })),
    ...live.filter(row => roots.has(row.pid) && !row.birth).map(row => ({ row, anchored: false })),
  ];
  for (const { row, anchored } of queue) {
    const birth = anchored ? row.birth : undefined;
    if (proof.has(row.pid) && (!birth || proof.get(row.pid))) continue;
    proof.set(row.pid, birth);
    for (const child of children.get(row.pid) ?? []) queue.push({ row: child, anchored: birth !== undefined });
  }
}

const validPid = (pid: number) => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

function recoveryHolder(path: string, bytes: Buffer): RepositoryLeaseHolder {
  const holder = parseLeaseHolder(bytes);
  if (!holder || !isUtf8(bytes) || !validPid(holder.pid) || !holder.cwd || !holder.token || !Number.isFinite(holder.at)
    || (holder.protectOrphans !== undefined && holder.protectOrphans !== true)
    || (holder.ownerReleased !== undefined && holder.ownerReleased !== true)
    || (holder.oracleToken !== undefined && (typeof holder.oracleToken !== "string" || !holder.oracleToken))
    || (holder.identity !== undefined && (typeof holder.identity !== "string"
      || !holder.identity.startsWith(`${holder.pid}:`) || !holder.identity.slice(String(holder.pid).length + 1).trim()))
    || (holder.roots !== undefined && (!Array.isArray(holder.roots) || !holder.roots.every(validPid)))
    || (holder.rootBirths !== undefined && (!holder.rootBirths || typeof holder.rootBirths !== "object"
      || Array.isArray(holder.rootBirths)
      || Object.entries(holder.rootBirths).some(([pid, birth]) => !validPid(Number(pid)) || typeof birth !== "string" || !birth.trim())))) {
    throw new Error(`malformed runner lease at ${path}`);
  }
  if (holder.ownerReleased !== true) {
    const present = recoveryProbe(holder.pid);
    if (present === "unreadable" || (present === "present" && runningHolderMatches(holder))) {
      throw new Error(`runner lease at ${path} has a live or unreadable holder pid ${holder.pid}`);
    }
  }
  return holder;
}

function recoveryProbe(pid: number): "present" | "gone" | "unreadable" {
  try { process.kill(pid, 0); return "present"; }
  catch (error) { return isCode(error, "ESRCH") ? "gone" : "unreadable"; }
}

interface RecoveryBlocker extends LeaseBlocker { birth?: string; proved: boolean }
interface RunnerLeasePreview { path: string; holder: RepositoryLeaseHolder; blockers: readonly RecoveryBlocker[] }

function refuseRecoveryProcess(pid: number, reason: string): Error {
  return new Error(`runner lease retained: pid ${pid} ${reason}. End the process and rerun tickmarkr unlock --runner-lease.`);
}

async function recoveryCensus(path: string, identity: string, holder: RepositoryLeaseHolder): Promise<RecoveryBlocker[]> {
  const proof = new Map<number, string | undefined>();
  let record: OrphanRecord | undefined;
  try { record = readOrphanRecord(path, identity); }
  catch (cause) { throw new Error(`runner lease orphan record at ${orphanRecordPath(path)} could not be read`, { cause }); }
  if (!holder.protectOrphans && !record?.survivors?.length) return [];
  let carriers: number[];
  try {
    carriers = await protectedProcessCensus(holder, REPOSITORY_LEASE_TOKEN_ENV, false, holder.oracleToken, undefined, proof);
  } catch {
    throw new Error(`cannot read the protected process census for runner lease at ${path} (holder pid ${holder.pid})`);
  }
  const survivors = record?.survivors?.filter(row => row.pid !== holder.pid);
  const pids = new Set([...carriers, ...(record ? liveOracleSurvivors({ ...record, survivors }) : [])]);
  pids.delete(holder.pid); // A released holder is never a signal target.
  const births = new Map([...pids].map(pid => [pid, proof.get(pid) ?? processBirth(pid)]));
  return (await describeLeaseBlockers([...pids])).map(blocker => ({ ...blocker, birth: births.get(blocker.pid),
    proved: blocker.pid !== process.pid && proof.get(blocker.pid) !== undefined }));
}

function recoveryProcessStillRuns(blocker: RecoveryBlocker): boolean {
  const { pid, birth } = blocker;
  const state = recoveryProbe(pid);
  if (state === "gone") return false;
  if (state === "unreadable" || !birth) throw refuseRecoveryProcess(pid, "has unreadable process identity");
  let current: { birth?: string; stat: string };
  try {
    if (process.platform === "linux") current = linuxProcess(pid);
    else {
      const row = execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat=,lstart="], {
        encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" },
      }).trim();
      const [, stat, start] = /^(\S+)\s+(.+)$/.exec(row) ?? [];
      current = { stat: stat ?? "", birth: start && psBirthField.exec(start)?.[1] };
    }
  } catch {
    if (recoveryProbe(pid) === "gone") return false;
    throw refuseRecoveryProcess(pid, "has unreadable process identity");
  }
  if (!current.birth) throw refuseRecoveryProcess(pid, "has unreadable process identity");
  if (!sameProcessBirth(current.birth, birth)) throw refuseRecoveryProcess(pid, "changed process identity");
  return !current.stat.startsWith("Z");
}

async function stopRecoveryProcesses(blockers: readonly RecoveryBlocker[], checkLease: () => RepositoryLeaseHolder): Promise<void> {
  const targets = blockers.filter(blocker => blocker.proved);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    let sent = false;
    for (const target of targets) {
      checkLease();
      if (!recoveryProcessStillRuns(target)) continue;
      try { process.kill(target.pid, signal); sent = true; }
      catch (error) { if (!isCode(error, "ESRCH")) throw refuseRecoveryProcess(target.pid, `could not receive ${signal}`); }
    }
    if (sent) await new Promise(resolve => setTimeout(resolve, 300));
  }
}

/** Confirm against a pinned inode, then serialize the reread, signalling and reclaim
 * with ordinary lease acquisition and release. The preview itself makes no writes. */
export async function recoverRunnerLease(cwd: string, confirm: (preview: RunnerLeasePreview) => Promise<boolean>): Promise<string | undefined> {
  let path: string;
  try { path = await repositoryLeasePath(cwd); }
  catch (error) {
    if (error instanceof GitTrustRefusal && error.detail === "no checkout encloses this directory") return undefined;
    throw error;
  }
  const unreadable = (cause: unknown) => new Error(`runner lease at ${path} could not be read`, { cause });
  const open = () => {
    try { return openLeaseFile(path); } catch (error) { throw unreadable(error); }
  };
  const fd = open();
  if (fd === undefined) return undefined;
  try {
    const read = (file: number) => {
      try { return readLeaseFile(file); } catch (error) { throw unreadable(error); }
    };
    const preview = read(fd);
    const holder = recoveryHolder(path, preview.bytes);
    const blockers = await recoveryCensus(path, preview.identity, holder);
    if (!await confirm({ path, holder, blockers })) {
      throw new Error("unlock --runner-lease: not confirmed (pass --yes or confirm at a TTY)");
    }

    return await withMutationLock(path, 20, AbortSignal.timeout(ORACLE_LEASE_LOCK_MS), async () => {
      const changed = () => new Error(`runner lease at ${path} changed since preview`);
      const checkLease = () => {
        const currentFd = open();
        if (currentFd === undefined) throw changed();
        try {
          const current = read(currentFd);
          if (current.identity !== preview.identity || !current.bytes.equals(preview.bytes)) throw changed();
          return recoveryHolder(path, current.bytes);
        } finally { closeSync(currentFd); }
      };
      const current = await recoveryCensus(path, preview.identity, checkLease());
      const shown = new Map(blockers.map(blocker => [blocker.pid, blocker]));
      for (const blocker of blockers) recoveryProcessStillRuns(blocker);
      for (const blocker of current) {
        const before = shown.get(blocker.pid);
        if (!before) throw refuseRecoveryProcess(blocker.pid, "appeared after the preview");
        if (!sameProcessBirth(before.birth, blocker.birth)) throw refuseRecoveryProcess(blocker.pid, "changed or has unreadable process identity");
        if (blocker.proved && !before.proved) throw refuseRecoveryProcess(blocker.pid, "was unproved in the preview");
        if (!blocker.cwd || blocker.executable === "(executable unreadable)") throw refuseRecoveryProcess(blocker.pid, "could not be read");
      }
      await stopRecoveryProcesses(current, checkLease);
      const remaining = await recoveryCensus(path, preview.identity, checkLease());
      const left = remaining.find(blocker => recoveryProcessStillRuns(blocker))
        ?? blockers.find(blocker => recoveryProcessStillRuns(blocker));
      if (left) throw refuseRecoveryProcess(left.pid, left.proved ? "survived recovery" : "is unproved");
      checkLease();
      if (!reclaimDeadLocked(path, preview.identity)) throw changed();
      return `${path}.dead-${preview.identity}`;
    });
  } finally { closeSync(fd); }
}

/** Inspect token carriers without granting them authority. Only this oracle's dead lease can be removed. */
export async function finishOracleLease(cwd: string, oracleToken: string, survivors: readonly OracleSurvivor[], unresolved: boolean): Promise<number[]> {
  const reported = survivors.map(row => row.pid);
  const tokenOnly = { pid: 0, cwd, at: 0, token: oracleToken };
  const scanToken = async () => [...new Set([...reported, ...await protectedProcesses(tokenOnly, ORACLE_TOKEN_ENV)])];
  let path: string;
  try { path = await repositoryLeasePath(cwd); }
  catch { return scanToken(); } // repository-less commands can still leave processes
  if (readHolder(path)?.oracleToken !== oracleToken) return scanToken();
  return withMutationLock(path, 20, AbortSignal.timeout(ORACLE_LEASE_LOCK_MS), async () => {
    const occupant = readOccupant(path);
    const holder = occupant?.holder;
    if (!occupant || holder?.oracleToken !== oracleToken) return scanToken();
    if (holderAlive(holder)) return [...new Set([holder.pid, ...await scanToken()])];

    const record = firstOrphanSight(path, occupant.identity);
    if (survivors.length) {
      const seen = new Map((record.survivors ?? []).map(row => [row.pid, row]));
      for (const row of survivors) seen.set(row.pid, row);
      record.survivors = [...seen.values()];
      writeOrphanRecord(path, record);
    }
    const blocking = await protectedProcesses(holder, REPOSITORY_LEASE_TOKEN_ENV, false, oracleToken);
    const left = [...new Set([...reported, ...blocking, ...liveOracleSurvivors(record)])];
    if (!left.length && !unresolved) reclaimDeadLocked(path, occupant.identity);
    return left;
  });
}

interface RepositoryOwnership { path: string; holder: RepositoryLeaseHolder; active: boolean }
const repositoryOwnership = new AsyncLocalStorage<RepositoryOwnership>();
export const repositoryLeaseEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const own = repositoryOwnership.getStore();
  if (!own) return { ...env };
  const child = { ...env };
  if (own.active) child[REPOSITORY_LEASE_TOKEN_ENV] = own.holder.token;
  else delete child[REPOSITORY_LEASE_TOKEN_ENV];
  return child;
};
/** Called synchronously at spawn, before any user callback, and only on an owned generation. */
export function registerRepositoryChild(pid: number | undefined): void {
  const own = repositoryOwnership.getStore();
  if (!own?.active || !own.holder.protectOrphans || pid === undefined) return;
  if (readHolder(own.path)?.token !== own.holder.token) throw new Error("verification reservation superseded before child registration");
  own.holder.roots = [...new Set([...(readHolder(own.path)?.roots ?? []), pid])];
  const birth = processBirth(pid);
  own.holder.rootBirths = { ...readHolder(own.path)?.rootBirths, ...(birth ? { [pid]: birth } : {}) };
  const draft = `${own.path}.${own.holder.token}.${process.pid}.roots`;
  try {
    writeFileSync(draft, JSON.stringify(own.holder) + "\n");
    renameSync(draft, own.path);
  } finally { rmSync(draft, { force: true }); }
}
export const withFreshCommandLease = <T>(command: string, run: () => Promise<T>): Promise<T> =>
  ownership.run({ token: "", active: false }, () => withCommandLease(command, run));
const repositoryQueues = new Map<string, Set<symbol>>();
/** Queue row 120: the queue head's last view of what keeps a dead holder's lease, so in-process followers name it too. */
const repositoryBlocking = new Map<string, { identity: string; orphan: OrphanWait }>();

/** The standalone wrapper uses the same command-then-repository order when a scheduler exists.
 * Without one (CLI/global setup), this remains exactly the outer file reservation API. */
export function withRepositoryLease<T>(cwd: string, run: () => Promise<T>, opts: RepositoryLeaseOptions = {}): Promise<T> {
  return opts.isolated ? repositoryLease(cwd, run, opts)
    : withCommandLease("vitest run", () => repositoryLease(cwd, run, opts));
}
export const hasRepositoryLeaseOwnership = (): boolean => repositoryOwnership.getStore()?.active === true;
async function repositoryLease<T>(cwd: string, run: () => Promise<T>, opts: RepositoryLeaseOptions): Promise<T> {
  const path = await repositoryLeasePath(cwd);
  const own = repositoryOwnership.getStore();
  // Only the private async capability can reenter within this process. Environment text cannot.
  if (!opts.independent && own?.active && own.path === path && readHolder(path)?.token === own.holder.token) {
    opts.onAdmission?.(own.holder);
    const value = await run();
    opts.onRelease?.(); // this caller's span ends; the outer reservation stays owned
    return value;
  }
  if (await reentrantHolder(path, opts.inherited ?? process.env[REPOSITORY_LEASE_TOKEN_ENV])) {
    const holder = readHolder(path)!;
    const inheritedOwner = { path, holder, active: true };
    return repositoryOwnership.run(inheritedOwner, async () => {
      opts.onAdmission?.(holder);
      try { const value = await run(); opts.onRelease?.(); return value; } finally { inheritedOwner.active = false; }
    });
  }
  const pollMs = opts.pollMs ?? 1_000;
  const orphanBoundMs = opts.orphanBoundMs ?? REPOSITORY_LEASE_ORPHAN_BOUND_MS;
  const waitRepeatMs = opts.waitRepeatMs ?? REPOSITORY_LEASE_WAIT_REPEAT_MS;
  const mine: RepositoryLeaseHolder = { pid: process.pid, cwd, at: Date.now(), token: randomUUID(),
    ...(opts.oracleToken ? { oracleToken: opts.oracleToken } : {}),
    ...(opts.protectOrphans !== false ? { protectOrphans: true, roots: [], identity: ownerIdentity() } : {}) };
  const queue = repositoryQueues.get(path) ?? new Set<symbol>();
  repositoryQueues.set(path, queue);
  const ticket = Symbol("repository job");
  queue.add(ticket);
  let waitingOn: string | undefined;
  let nextWaitReport = Infinity;
  const waitOn = async (holder: RepositoryLeaseHolder | undefined, orphan?: OrphanWait) => {
    const now = performance.now();
    const blocking = orphan?.blocking ?? [];
    const remaining = orphan ? orphanBoundMs - (Date.now() - orphan.firstSeen) : Infinity;
    if (!holder) {
      waitingOn = undefined;
      nextWaitReport = Infinity;
      return pollMs;
    }
    if (remaining <= 0) {
      const blockers = await describeLeaseBlockers(blocking);
      opts.signal?.throwIfAborted();
      throw new LeaseOrphanTimeout(holder, blockers, orphanBoundMs);
    }
    if (opts.onWait) {
      const key = `${holder.token}\0${[...blocking].sort((a, b) => a - b).join(",")}`;
      if (key !== waitingOn || now >= nextWaitReport) {
        const blockers = blocking.length ? await describeLeaseBlockers(blocking) : undefined;
        opts.onWait(holder, blockers);
        waitingOn = key;
        nextWaitReport = performance.now() + waitRepeatMs;
      }
    }
    const wakeAt = Math.min(nextWaitReport, now + remaining);
    return Math.max(0, Math.min(pollMs, wakeAt - performance.now()));
  };
  let mutated = false; // row 406: has this acquisition mutated the filesystem yet
  try {
    for (;;) {
      opts.signal?.throwIfAborted();
      let delay: number;
      if (queue.values().next().value === ticket) {
        const attempt = await withMutationLock(path, pollMs, opts.signal, () => inspectAndReserve(path, mine),
          { first: !mutated, mutated: () => { mutated = true; } });
        if (attempt.acquired) { repositoryBlocking.delete(path); break; }
        if (attempt.identity && attempt.orphan) repositoryBlocking.set(path, { identity: attempt.identity, orphan: attempt.orphan });
        else repositoryBlocking.delete(path);
        delay = await waitOn(attempt.holder, attempt.orphan);
      } else {
        const occupant = readOccupant(path);
        const seen = repositoryBlocking.get(path);
        delay = await waitOn(occupant?.holder, seen?.identity === occupant?.identity ? seen?.orphan : undefined);
      }
      await new Promise(wake => setTimeout(wake, delay));
    }
    const exported = process.env[REPOSITORY_LEASE_TOKEN_ENV];
    if (!opts.isolated) process.env[REPOSITORY_LEASE_TOKEN_ENV] = mine.token;
    const owner = { path, holder: mine, active: true };
    try {
      return await repositoryOwnership.run(owner, async () => {
        opts.signal?.throwIfAborted();
        opts.onAdmission?.(mine);
        return run();
      });
    } finally {
      owner.active = false;
      if (!opts.isolated && process.env[REPOSITORY_LEASE_TOKEN_ENV] === mine.token) {
        if (exported === undefined) delete process.env[REPOSITORY_LEASE_TOKEN_ENV];
        else process.env[REPOSITORY_LEASE_TOKEN_ENV] = exported;
      }
      // All token-bound children, including escaped descendants, cease before release. Shell has
      // already reaped its group; this closes the inherited-pipe/escaped-child boundary as well.
      if (mine.protectOrphans) await reapRepositoryChildren(mine, pollMs).catch(async error => {
        // A failed census or reap deadline must not leave a settled job naming a live owner
        // forever. Retain the exact generation and its roots for the orphan rule: admission
        // still requires a successful census proving the protected tree has ceased.
        await withMutationLock(path, pollMs, undefined, () => {
          const holder = readHolder(path);
          if (holder?.token !== mine.token) return;
          const draft = `${path}.${mine.token}.${process.pid}.released`;
          try {
            writeFileSync(draft, JSON.stringify({ ...holder, ownerReleased: true }) + "\n");
            renameSync(draft, path);
          } finally { rmSync(draft, { force: true }); }
        });
        throw error;
      });
      await withMutationLock(path, pollMs, undefined, () => {
        if (readHolder(path)?.token === mine.token) removeLease(path);
      });
      opts.onRelease?.();
    }
  } finally {
    queue.delete(ticket);
    if (!queue.size) { repositoryQueues.delete(path); repositoryBlocking.delete(path); }
    // A waiter removes no repository generation, including cancellation before acquisition.
  }
}
function psBirth(pid: number): string | undefined {
  try {
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" },
    }).trim() || undefined;
  } catch { return undefined; }
}

function processBirth(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      return linuxProcess(pid).birth;
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch { return undefined; }
}

function ownerIdentity(): string | undefined {
  const birth = processBirth(process.pid);
  // Match git.ts's independent identity format without changing recorded raw root births.
  return birth ? `${process.pid}:${canonicalBirth(birth)}` : undefined;
}

const canonicalBirth = (birth: string): string => birth.trim().replace(/\s+/g, " ");
const sameProcessBirth = (actual: string | undefined, expected: string | undefined): boolean =>
  actual !== undefined && expected !== undefined && canonicalBirth(actual) === canonicalBirth(expected);

export async function reapRepositoryChildren(holder: RepositoryLeaseHolder, pollMs: number, tokenEnv = REPOSITORY_LEASE_TOKEN_ENV): Promise<void> {
  const deadline = Date.now() + 15_000;
  const births = holder.oracleToken ? new Map<number, string>() : undefined;
  const census = await protectedProcessCensus(holder, tokenEnv, true, undefined, births);
  const told = Date.now() + 15_000; // each answer below can take its own while, and nothing else happens meanwhile
  for (const pid of census) {
    if (births && Date.now() >= told) throw new Error("verification children could not be told apart in time; reservation retained");
    if (births && !sameProcessBirth(psBirth(pid), births.get(pid))) continue;
    try { process.kill(pid, "SIGKILL"); } catch (error) { if (!isCode(error, "ESRCH")) throw error; }
  }
  while ((await protectedProcesses(holder, tokenEnv)).length) {
    if (Date.now() >= deadline) throw new Error("verification children did not cease; reservation retained");
    await new Promise(wake => setTimeout(wake, pollMs));
  }
}

function isZombie(pid: number): boolean {
  try {
    if (process.platform === "linux") {
      return linuxProcess(pid).stat === "Z";
    }
    return execFileSync("/bin/ps", ["-p", String(pid), "-o", "stat="],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
  } catch { return false; }
}

function holderAlive(holder: RepositoryLeaseHolder): boolean {
  if (holder.ownerReleased === true) return false;
  return alive(holder.pid) && runningHolderMatches(holder);
}

function runningHolderMatches(holder: RepositoryLeaseHolder): boolean {
  if (holder.oracleToken && isZombie(holder.pid)) return false;
  if (!holder.identity) return true; // legacy live holder remains protected
  const birth = processBirth(holder.pid);
  // Older live generations may contain ps's space-padded day. Formatting cannot prove owner death.
  return birth === undefined ? alive(holder.pid) : sameProcessBirth(`${holder.pid}:${birth}`, holder.identity);
}
