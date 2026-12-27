import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { tickmarkrDir, stateDirName } from "../graph/graph.js";
import { GitTrustRefusal, trustedCommonDir } from "./git-trust.js";
import { bindHost, qualifiedId, type ReaderIdentity } from "../board/host.js";
import { readHostIdentity, type HostIdentity } from "./host-identity.js";
import { parseRunId, runHasEnded } from "./journal.js";

export const HEARTBEAT_MS = 10_000;
export const STALE_MS = 60_000; // 6× heartbeat headroom; PITFALLS floor is ≥5s beat / ~30s staleness

export interface DaemonEngagement {
  host: HostIdentity;
  engagementId: string;
}

// T-10-01: validate the ownership fields and fail closed on garbage.
const PayloadSchema = z.object({
  pid: z.number().int().positive(), runId: z.string(), startedAt: z.number(),
  // Keep malformed identity evidence distinct from garbage. Garbage can be explicitly removed.
  host: z.unknown().optional(), engagementId: z.unknown().optional(),
});

export function localReader(): ReaderIdentity {
  const id = qualifiedId(readHostIdentity().id);
  return id ? { state: "identified", id } : { state: "unverifiable" };
}

/** Only pre-engagement locks retain the legacy PID-only protocol. A partial or
 * malformed claim must never downgrade to that protocol, even on explicit unlock. */
export function lockLocality(data: { pid: number; runId: string; host?: unknown; engagementId?: unknown }, start?: RunLineEvent) {
  if (!("host" in data || "engagementId" in data)) return "legacy";
  return bindHost({ state: "present", data }, start && { ...start, _line: 0 }, data.runId, localReader()).relation;
}

/** Reclamation needs a known local owner on the most recent engagement. An
 * incomplete resume invalidates the previous PID just as a complete one does. */
export function recordedDaemonDead(events: readonly RunLineEvent[], runId: string): boolean {
  const start = [...events].reverse().find(e => e.event === "run-start" || e.event === "run-resume");
  if (!start) return false;
  const owner = bindHost({ state: "absent" }, { ...start, _line: 0 }, runId, localReader());
  return owner.relation === "local" && !isPidLive(owner.pid);
}

type RunObservation = { runId: string; start: RunLineEvent };

/** The recorded host name, only when it is safe to print. */
const ownerHost = (host: unknown): string | undefined => {
  const name = host !== null && typeof host === "object" ? (host as { name?: unknown }).name : undefined;
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(name) ? name : undefined;
};

/** Why an unverified owner refuses, and the one explicit way out. A Linux host identity holds the boot id and lives
 * on tmpfs, so a restart leaves this machine's own dead lock unverifiable: only the operator can say it stopped. */
export function unverifiedOwnerText(label: string, owner: { runId?: string; host?: string }, checkout?: string): string {
  // A holder is a run or a command such as `clean`. Never print anything else inside a command.
  const run = /^[A-Za-z0-9][A-Za-z0-9_-]{0,200}$/.test(owner.runId ?? "") ? owner.runId! : "<run-id>";
  return `${label} names run ${run} on ${owner.host ? `host ${owner.host}` : "an unidentified host"}, whose daemon cannot be verified from here — check the owning host. `
    + `If that daemon has stopped (a restart also changes a Linux host's identity), run \`tickmarkr unlock ${run} --owner-stopped\`${checkout ? ` in ${checkout}, or here if that checkout is gone` : ""}`;
}

/** A graph lock's owner refreshes its mtime every HEARTBEAT_MS. A future mtime counts as beating. */
const isBeating = (mtimeMs: number) => Date.now() - mtimeMs < STALE_MS;

function lockLife(data: z.infer<typeof PayloadSchema> | undefined, observed?: RunObservation) {
  if (!data) return { dead: true };
  const relation = lockLocality(data, observed?.runId === data.runId ? observed.start : undefined);
  if (relation === "unknown" || relation === "foreign") return { dead: false, unverified: true };
  return { dead: !isPidLive(data.pid) };
}

// Queue row 194 (D-2102): graph.lock lives per CHECKOUT, so a run in a linked worktree (Claude Desktop
// nests each session under <repo>/.claude/worktrees/) never saw a run in the main checkout. The daemon's
// acquire therefore also takes this REPOSITORY RUN CLAIM at the trusted common git dir — the runner
// lease's anchor — by the same link(2) idiom and the same decision table (shouldRefuse). compile's two
// holders take graph.lock only: it guards that checkout's own graph, never the repository's run.
const ClaimSchema = PayloadSchema.extend({ checkout: z.string() });
const MarkerSchema = z.object({ pid: z.number().int().positive(), startedAt: z.number() });
const CLAIM_FILE = "tickmarkr-run.claim";
const COMPILE_HOLDERS = new Set(["compile", "compile-refusal"]);
const NO_CHECKOUT = "no checkout encloses this directory"; // git-trust's refusal detail outside any checkout

const lockPath = (repoRoot: string) => join(realpathSync(tickmarkrDir(repoRoot)), "graph.lock");
const approvalSerializationPath = (repoRoot: string) => join(realpathSync(tickmarkrDir(repoRoot)), "approval.lock");

interface Generation { fd: number; stat: Stats; raw: Buffer }
const heldGraphs = new Map<string, Generation & { heartbeat: NodeJS.Timeout }>();
const heldApprovals = new Map<string, Generation & { runId: string }>();
const heldClaims = new Map<string, { path: string; payload: string }>();
const mutationPause = new Int32Array(new SharedArrayBuffer(4));
const MUTATION_WAIT_MS = 10_000;
const LOCK_POLL_MS = 5;

interface GuardWait { remainingMs: number }

function waitSynchronously<T>(attempt: Generator<number, T, void>): T {
  for (let step = attempt.next(); ; step = attempt.next()) {
    if (step.done) return step.value;
    Atomics.wait(mutationPause, 0, 0, step.value);
  }
}

process.once("exit", () => {
  for (const path of heldGraphs.keys()) {
    try { releaseGraphLock(path); } catch { /* the dead owner can be reclaimed */ }
  }
});

// Requires a local state filesystem with atomic hard links and stable inode identity,
// and processes sharing the host's PID namespace. Each mutation holds a marker until
// it finishes. A dead marker stays in place forever: only its owner may unlink it,
// and a contender can advance only after proving death of the inode still at that slot.
// The retirement link preserves that proof across crashes and later PID reuse.
function withMutationGuard<T>(path: string, wait: boolean, operation: () => T): T | undefined {
  return waitSynchronously(mutationGuard(path, wait ? { remainingMs: MUTATION_WAIT_MS } : undefined, operation));
}

// Both the synchronous callers and async approval acquisition use the same
// guard wait. Only guard contention spends the budget.
function* mutationGuard<T>(
  path: string, wait: GuardWait | undefined, operation: () => T, noteContention?: () => void,
): Generator<number, T | undefined, void> {
  let deadline: number | undefined;
  for (let generation = 0; ;) {
    const marker = `${path}.guard.${generation}`;
    const retired = `${marker}.retired`;
    const owner = lstatSync(retired, { throwIfNoEntry: false }) ? true : retireDeadGuard(marker, retired);
    if (owner === true) {
      generation++;
      continue;
    }
    // Try the atomic publication even if a live owner was seen. It may have
    // released in the meantime, in which case this slot can be reused safely.
    if (publishGuard(marker)) {
      if (wait && deadline !== undefined) wait.remainingMs = Math.max(0, deadline - performance.now());
      try { return operation(); }
      finally { unlinkSync(marker); }
    }
    if (!wait) return undefined;
    noteContention?.();
    deadline ??= performance.now() + wait.remainingMs;
    const remaining = deadline - performance.now();
    if (remaining > 0) yield Math.min(LOCK_POLL_MS, remaining);
    else if (owner !== undefined) {
      throw new Error(`lock mutation guard ${marker} held by pid ${owner} — once that pid is no longer a tickmarkr process, remove ${marker} by hand`);
    }
    // If publication raced with a new marker, resample it for the diagnostic.
  }
}

// A retired slot returns true. A live-reading slot returns its recorded PID.
function retireDeadGuard(marker: string, retired: string): true | number | undefined {
  let fd: number;
  try { fd = openSync(marker, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error(`invalid lock guard at ${marker}`);
    const owner = MarkerSchema.parse(JSON.parse(readFileSync(fd, "utf8")));
    const live = isPidLive(owner.pid);
    // A reader can outlive a normal release and subsequent process exit.
    // Keep the descriptor open so that a replacement cannot reuse its inode.
    const current = lstatSync(marker, { bigint: true, throwIfNoEntry: false });
    if (current?.dev !== stat.dev || current.ino !== stat.ino) return undefined;
    if (live) return owner.pid;
    linkIfAbsent(marker, retired);
    return true;
  } finally { closeSync(fd); }
}

function publishGuard(marker: string): boolean {
  const temp = `${marker}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: "wx", mode: 0o600 });
  try { return linkIfAbsent(temp, marker); }
  finally {
    try { unlinkSync(temp); } catch { /* private staging file */ }
  }
}

function inspectOwner(path: string, probe = true): Inspection | undefined {
  try { return inspect(path, PayloadSchema, probe); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function publishOwner(path: string, runId: string, engagement?: DaemonEngagement): Generation {
  const tmp = `${path}.tmp`;
  try { unlinkSync(tmp); } // a crash can leave this private link behind
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const fd = openSync(tmp, "wx+", 0o600);
  const raw = Buffer.from(JSON.stringify({ ...engagement, pid: process.pid, runId, startedAt: Date.now() }));
  try {
    try {
      writeFileSync(fd, raw);
      const stat = fstatSync(fd);
      linkSync(tmp, path);
      return { fd, stat, raw };
    } finally {
      try { unlinkSync(tmp); } catch { /* the next publisher can retry cleanup */ }
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function isGeneration(path: string, owner: Generation): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.dev !== owner.stat.dev || stat.ino !== owner.stat.ino || stat.size !== owner.raw.length) return false;
  const bytes = Buffer.alloc(owner.raw.length);
  return readSync(owner.fd, bytes, 0, bytes.length, 0) === bytes.length && bytes.equals(owner.raw);
}

function removeGeneration(path: string, owner: Generation): void {
  withMutationGuard(path, true, () => {
    if (isGeneration(path, owner)) unlinkSync(path);
  });
}

export interface Inspection { unverified?: boolean; host?: string; hostId?: string; engagementId?: unknown; pid?: number; runId?: string; startedAt?: number; checkout?: string; garbage: boolean; dead: boolean; expired: boolean; mtimeMs: number; ino: number }
export type RunLineEvent = { event: string; ts: string; data?: Record<string, unknown> };

// LOCK-04: the ONE decision table. Both acquireRunLock and isRunLockLive consume this — the two
// hand-maintained copies of the rule cannot drift. The table changes HERE, once. previewUnlock /
// commitUnlock (below) read the SAME underlying snapshot shape with their own eligibility rules
// (matching run ID, provably dead, not garbage) — they are the escape hatch, not a second copy of
// the rule.
// LOCK-02 (OBS-05): refuse iff garbage OR alive. dead (ESRCH) self-clears through the reclaim branch
// below — no 60s heartbeat wait. Expiry no longer participates in the DECISION (Inspect still carries
// `expired` for the race guard + reclaim audit); the heartbeat mechanism itself is untouched.
// ponytail: a pid REUSED by an unrelated live process reads ALIVE (kill(pid,0) succeeds) and now
// refuses indefinitely instead of expiring out in ≤60s — that is the fail-closed direction; the
// escape hatch is `tickmarkr unlock`. Acceptable for a single-machine tool (ESRCH is the only
// proof-positive death; narrowing further needs pid-start-time correlation, out of scope here).
// LOCK-01: garbage ⇒ always refuse (mtime irrelevant). It short-circuits before dead can matter —
// so inspect()'s `dead = pid === undefined` fallback for the garbage row stays harmless. Safe post-16-01:
// the atomic link(2) write means tickmarkr can no longer mint garbage itself; a garbage payload can only
// come from external corruption, which is exactly what must refuse. Only `tickmarkr unlock` removes it
// — a self-heal reclaim would silently overwrite whatever corrupted the file.
export function shouldRefuse(i: Pick<Inspection, "garbage" | "dead">): boolean {
  return i.garbage || !i.dead;
}

// LOCK-04, PID-SCOPED: the same decision table, in the shape a caller holding only a pid can consume.
// Every other liveness export here takes a repository root, so a reader with a pid off a journal row
// had no seam to reach and wrote the four lines itself — twice. One copy was faithful; the other
// treated ANY thrown error as death, so a daemon owned by another user (EPERM) read dead there and
// alive here. A rule that forbids a second `process.kill(pid, 0)` without exporting a usable
// predicate produces exactly those copies, so this is the predicate. no throw ⇒ ALIVE; ESRCH ⇒ the
// only proof-positive death; ANY other errno (EPERM = alive-but-not-ours, EINVAL, …) ⇒ ALIVE,
// because none of them is evidence of death and this table fails closed toward alive.
export function isPidLive(pid: number): boolean {
  return probePid(pid) !== false;
}

/** A signal-zero probe, preserving uncertainty for readers that can report it. */
export function probePid(pid: number): boolean | null {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === "ESRCH" ? false : code === "EPERM" ? true : null;
  }
}

// openSync throws ENOENT when no lock exists — callers treat that as "not held".
// Queue row 305 (D-2178 add.80): ONE descriptor answers both the stat and the read. A separate stat then
// read let a holder's release land between them, so the read saw no file, the payload parsed as garbage
// and a just-released lock refused as live with pid unknown. An unlink after open cannot change what the
// open descriptor reads.
// Only ENOENT means "not held": a lock that exists but cannot be opened or read (EACCES, EISDIR, …) stays
// garbage and refuses, exactly as the stat-then-read form did — the fix must never turn it into "absent".
function inspect(p: string, schema: typeof PayloadSchema | typeof ClaimSchema = PayloadSchema, probe: boolean | RunObservation = true): Inspection {
  let fd: number | undefined;
  // O_NONBLOCK, as every state read here: a FIFO planted at the lock path must never hang the open.
  // O_NOFOLLOW: tickmarkr writes every lock by link(2) of a regular file, never as a symlink, so a symlink
  // at the lock path is not a lock tickmarkr wrote and must not lend it a target's (possibly dead) payload.
  try { fd = openSync(p, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error; }
  let st: Stats;
  let raw: string | undefined;
  try {
    if (fd === undefined) st = lstatSync(p); // present but unopenable (or a symlink): stat the path itself, read nothing ⇒ garbage below
    else {
      st = fstatSync(fd); // single stat: both the heartbeat mtime and the reclaim-guard inode
      // Only a regular file can hold a lock: a FIFO, socket or device yields bytes another process chose
      // (a FIFO writer could hand over valid dead-pid JSON and invite a reclaim), so it stays garbage.
      if (st.isFile()) { try { raw = readFileSync(fd, "utf8"); } catch { /* unreadable ⇒ garbage below */ } }
    }
  } finally { if (fd !== undefined) closeSync(fd); }
  const mtimeMs = st.mtimeMs;
  const expired = Date.now() - mtimeMs > STALE_MS;
  let payload: unknown = null;
  if (raw !== undefined) { try { payload = JSON.parse(raw); } catch { /* not JSON ⇒ garbage below */ } }
  const parsed = schema.safeParse(payload);
  const garbage = !parsed.success; // LOCK-01: its own state — shouldRefuse refuses it unconditionally; only `tickmarkr unlock` removes it
  const pid = parsed.success ? parsed.data.pid : undefined;
  // harmless fallback for the garbage row — garbage short-circuits shouldRefuse before this is read
  const life: { dead: boolean; unverified?: boolean } = probe ? lockLife(parsed.data, probe === true ? undefined : probe) : { dead: false };
  const checkout = parsed.success ? (parsed.data as { checkout?: string }).checkout : undefined;
  return { pid, runId: parsed.success ? parsed.data.runId : undefined, startedAt: parsed.success ? parsed.data.startedAt : undefined, checkout, garbage, ...life, ...(life.unverified ? { host: ownerHost(parsed.data?.host), hostId: qualifiedId((parsed.data?.host as { id?: unknown } | undefined)?.id) ?? undefined, engagementId: parsed.data?.engagementId } : {}), expired, mtimeMs, ino: st.ino };
}

function unlinkClaimIfOurs(claim: { path: string; payload: string }): void {
  try {
    if (readFileSync(claim.path, "utf8") === claim.payload) unlinkSync(claim.path);
  } catch { /* ENOENT — nothing to release */ }
}

/** The repository run claim for the checkout enclosing `repoRoot`; undefined when no checkout encloses it
 * (graph.lock alone guards there, as before). Any other git trust refusal propagates: fail closed. */
export function repositoryClaimPath(repoRoot: string): string | undefined {
  try { return join(trustedCommonDir(repoRoot), CLAIM_FILE); }
  catch (e) {
    if (e instanceof GitTrustRefusal && e.detail === NO_CHECKOUT) return undefined;
    throw e;
  }
}

// The case table: a live holder from ANY other checkout of this repository refuses naming its checkout,
// run id and pid; a provably dead holder is reclaimed, then the taker re-serializes through link(2);
// garbage refuses and is removed by hand only. A holder in another repository never meets this path: its
// common dir — and so its claim — differs.
function takeRepositoryClaim(repoRoot: string, runId: string, engagement?: DaemonEngagement): void {
  const p = repositoryClaimPath(repoRoot);
  if (!p) return;
  const checkout = realpathSync(repoRoot);
  const payload = { ...engagement, pid: process.pid, runId, startedAt: Date.now(), checkout };
  while (!linkExclusive(p, payload)) {
    const held = readClaim(p);
    if (!held) continue; // released between our link and our read
    if (shouldRefuse(held.insp)) refuseClaim(p, held.insp);
    reclaimDeadClaim(p, held.id);
  }
  heldClaims.set(lockPath(repoRoot), { path: p, payload: JSON.stringify(payload) });
  // While this live claim is the claim, every reclaim marker is keyed to a claim gone for good — moot,
  // guarding nothing — so the taker sweeps them all; a reclaimer that died holding one strands nothing.
  const prefix = `${basename(p)}.reclaim.`;
  try {
    for (const name of readdirSync(dirname(p))) if (name.startsWith(prefix)) try { unlinkSync(join(dirname(p), name)); } catch { /* another taker swept it */ }
  } catch { /* best-effort: a later taker sweeps what is left */ }
}

// link(2) exclusive create of a complete payload: true when created, false when `p` already exists.
function linkExclusive(p: string, payload: object): boolean {
  const tmp = join(dirname(p), `${CLAIM_FILE}.${process.pid}.tmp`); // one per process: the claim and its markers share it
  try { unlinkSync(tmp); } catch { /* best-effort clean of our own stray tmp from a prior SIGKILL */ }
  writeFileSync(tmp, JSON.stringify(payload));
  try { return linkIfAbsent(tmp, p); }
  finally { unlinkSync(tmp); }
}

function linkIfAbsent(source: string, destination: string): boolean {
  try { linkSync(source, destination); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") return false; throw e; }
}

// A claim's identity is its inode, pid and start time: a claim is never rewritten in place, so an identity
// once replaced never returns. undefined when no claim exists.
function readClaim(p: string): { insp: Inspection; id: string } | undefined {
  try {
    const insp = inspect(p, ClaimSchema);
    return { insp, id: `${insp.ino}-${insp.pid}-${insp.startedAt}` };
  } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
}

// The reclaim runs under an exclusive RECLAIM MARKER beside the claim, keyed to the dead claim's identity:
// two takers that both saw one dead claim could otherwise each pass a re-stat, and the later unlink would
// delete the earlier taker's live replacement. Under the marker the claim is re-read, and only that same
// dead claim is removed. A live marker owner refuses the other taker — a concurrent reclaimer is a run
// starting in this repository. A marker whose owner died inside the reclaim is STRANDED: the next taker
// passes to the next generation, which only one taker creates — a dead owner never removes its marker, so
// two live owners never hold one identity at once — and recovers with no hand removal.
// ponytail: a stranded marker whose dead pid is reused by an unrelated live process reads live and refuses
// until the next successful taker sweeps it or it is removed by hand — the fail-closed direction, as graph.lock.
function reclaimDeadClaim(p: string, id: string, ownerStopped = false): void {
  let marker = `${p}.reclaim.${id}.0`;
  for (let gen = 0; !linkExclusive(marker, { pid: process.pid, startedAt: Date.now() });) {
    if (markerStranded(p, marker)) marker = `${p}.reclaim.${id}.${++gen}`;
  }
  try {
    const now = readClaim(p);
    if (now?.id !== id) return; // replaced since our read: the caller re-serializes through link(2)
    if (shouldRefuse(now.insp) && !(ownerStopped && now.insp.unverified)) refuseClaim(p, now.insp);
    try { unlinkSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  } finally {
    try { unlinkSync(marker); } catch { /* swept as moot by the claim's next taker */ }
  }
}

// true when `marker`'s owner provably died holding it: dead, and the same bytes on the same inode after the
// death proof. false when it went or changed under the read (that generation is retried). A live owner
// refuses; a garbage marker refuses for removal by hand.
function markerStranded(p: string, marker: string): boolean {
  const read = () => {
    try { return { ino: statSync(marker).ino, bytes: readFileSync(marker, "utf8") }; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  };
  const before = read();
  if (!before) return false;
  let owner: z.infer<typeof MarkerSchema>;
  try { owner = MarkerSchema.parse(JSON.parse(before.bytes)); }
  catch { throw new Error(`reclaim marker ${marker} holds an unreadable/garbage payload — refusing to reclaim repository run claim ${p}; once no tickmarkr run is starting in this repository, remove ${marker} by hand`); }
  if (isPidLive(owner.pid)) throw new Error(`repository run claim ${p} is being reclaimed from its dead holder by another tickmarkr process (pid ${owner.pid}) — retry; if none is starting in this repository, remove ${marker} by hand`);
  const after = read();
  return after !== undefined && after.ino === before.ino && after.bytes === before.bytes;
}

function refuseClaim(p: string, insp: Inspection): never {
  if (insp.unverified) throw new Error(unverifiedOwnerText(`repository run claim ${p}`, insp, insp.checkout));
  if (insp.garbage) throw new Error(`repository run claim ${p} holds an unreadable/garbage payload — refusing to reclaim it; once no tickmarkr run is live in this repository, remove ${p} by hand`);
  throw new Error(`repository run claim ${p} held by pid ${insp.pid} (run ${insp.runId}) in checkout ${insp.checkout} — one live tickmarkr run per repository across its main checkout and linked worktrees; wait for that run to end`);
}

// Run and resume (runDaemon) take graph.lock, then the repository claim; a claim refusal releases the
// graph.lock just taken, before any journal exists. compile's holders take graph.lock alone.
export function acquireRunLock(repoRoot: string, runId: string, engagement?: DaemonEngagement): { reclaimed?: { pid: number; mtimeMs: number } } {
  const acquired = tryAcquireGraphLock(lockPath(repoRoot), runId, true, engagement)!;
  if (COMPILE_HOLDERS.has(runId)) return acquired;
  try { takeRepositoryClaim(repoRoot, runId, engagement); }
  catch (e) { releaseRunLock(repoRoot); throw e; }
  return acquired;
}

function tryAcquireGraphLock(path: string, runId: string, wait: boolean, engagement?: DaemonEngagement): { reclaimed?: { pid: number; mtimeMs: number } } | undefined {
  return withMutationGuard(path, wait, () => {
    const owner = inspectOwner(path);
    if (owner && shouldRefuse(owner)) {
      if (!wait) return undefined;
      const label = `${basename(dirname(path))}/graph.lock`;
      if (owner.unverified) throw new Error(unverifiedOwnerText(label, owner));
      if (owner.garbage) throw new Error(`${label} holds an unreadable/garbage payload — refusing to reclaim it; run \`tickmarkr unlock --garbage\` to remove it`);
      throw new Error(`${label} held by pid ${owner.pid} (run ${owner.runId}) — another tickmarkr run? (operator escape: \`tickmarkr unlock ${owner.runId}\`)`);
    }
    if (owner) unlinkSync(path);
    const generation = publishOwner(path, runId, engagement);
    const heartbeat = setInterval(() => {
      try {
        withMutationGuard(path, false, () => {
          if (isGeneration(path, generation)) {
            const now = new Date();
            futimesSync(generation.fd, now, now);
          }
        });
      } catch { /* heartbeat is best effort */ }
    }, HEARTBEAT_MS);
    heartbeat.unref();
    heldGraphs.set(path, { ...generation, heartbeat });
    return owner ? { reclaimed: { pid: owner.pid!, mtimeMs: owner.mtimeMs } } : {};
  });
}

/** The idle projection may hold approval, so it must try graph ownership without waiting. */
export function tryAcquireGraphProjection(repoRoot: string): (() => void) | undefined {
  const path = lockPath(repoRoot);
  if (!tryAcquireGraphLock(path, "approval-projection", false)) return undefined;
  const generation = heldGraphs.get(path)!;
  return () => { if (heldGraphs.get(path) === generation) releaseGraphLock(path); };
}

function releaseGraphLock(path: string): void {
  const generation = heldGraphs.get(path);
  if (!generation) return;
  clearInterval(generation.heartbeat);
  const claim = heldClaims.get(path);
  if (claim) { unlinkClaimIfOurs(claim); heldClaims.delete(path); }
  try { removeGeneration(path, generation); }
  finally {
    heldGraphs.delete(path);
    closeSync(generation.fd);
  }
}

export function releaseRunLock(repoRoot: string): void {
  releaseGraphLock(lockPath(repoRoot));
}

export interface ApprovalSerialization {
  /** true when another generation or mutation guard was encountered */
  contended: boolean;
  release(): void;
}

// The CLI, journal recovery and final close all acquire this boundary. Final close
// retains it through graph release. Recovery acquires the per-run append lock last.
function* tryAcquireApproval(path: string, runId: string, wait: GuardWait, noteContention: () => void): Generator<number, (() => void) | undefined, void> {
  // A live record can only make us wait. A missing or dead record gives no
  // permission to mutate until we have inspected it again under the guard.
  const observed = inspectOwner(path);
  if (observed) noteContention();
  if (observed && !observed.garbage && !observed.dead) return undefined;
  return yield* mutationGuard(path, wait, () => {
    const owner = inspectOwner(path);
    if (owner) {
      noteContention();
      if (owner.garbage) {
        throw new Error(`${basename(dirname(path))}/approval.lock holds an unreadable/garbage payload — refusing to cross the run-end boundary`);
      }
      if (!owner.dead) return undefined;
      unlinkSync(path);
    }
    const generation = { ...publishOwner(path, runId), runId };
    heldApprovals.set(path, generation);
    return () => {
      if (heldApprovals.get(path) !== generation) return;
      try { removeGeneration(path, generation); }
      finally {
        heldApprovals.delete(path);
        closeSync(generation.fd);
      }
    };
  }, noteContention);
}

function* approvalAcquisition(path: string, runId: string): Generator<number, ApprovalSerialization, void> {
  const wait = { remainingMs: MUTATION_WAIT_MS };
  let contended = false;
  while (true) {
    const release = yield* tryAcquireApproval(path, runId, wait, () => { contended = true; });
    if (release) return { contended, release };
    contended = true;
    yield LOCK_POLL_MS;
  }
}

export async function acquireApprovalSerialization(repoRoot: string, runId: string): Promise<ApprovalSerialization> {
  const attempt = approvalAcquisition(approvalSerializationPath(repoRoot), runId);
  for (let step = attempt.next(); ; step = attempt.next()) {
    if (step.done) return step.value;
    const delay = step.value;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  }
}

export function ownsApprovalSerialization(repoRoot: string, runId?: string): boolean {
  const path = approvalSerializationPath(repoRoot);
  const owner = heldApprovals.get(path);
  return owner !== undefined && (runId === undefined || owner.runId === runId) && isGeneration(path, owner);
}

export function withApprovalRecoveryLock<T>(repoRoot: string, runId: string, operation: () => T): T {
  if (ownsApprovalSerialization(repoRoot)) return operation();
  const { release } = waitSynchronously(approvalAcquisition(approvalSerializationPath(repoRoot), runId));
  try { return operation(); }
  finally { release(); }
}

// LOCK-04: the owner the decision table sees, read-only, for callers that need the pid as well as
// the answer. inspect() owns pid-liveness (ESRCH dead / EPERM alive / garbage fail-closed) and reads
// it from isPidLive above; a second `process.kill(pid, 0)` anywhere else would be a second copy of
// that rule, free to drift — a caller holding only a pid consumes isPidLive, never its own probe.
// undefined ⇒ no lock at all — never conflate that with a lock whose recorded owner is dead.
export interface RunLockOwner { pid?: number; runId?: string; live: boolean; unverified?: boolean; host?: string; identityless?: boolean }
export function runLockOwner(repoRoot: string, observed?: RunObservation): RunLockOwner | undefined {
  let insp: Inspection;
  try { insp = inspect(join(repoRoot, stateDirName(repoRoot), "graph.lock"), PayloadSchema, observed); }
  catch { return undefined; } // statSync ENOENT ⇒ not held
  // `runId` is carried so a caller can name the run the live owner is actually executing — the lock is
  // REPOSITORY-wide, so a live pid here is not proof it is running the run the caller cares about.
  if (insp.unverified) return { pid: insp.pid, runId: insp.runId, live: false, unverified: true, host: insp.host,
    // Neither side can name a host, as opposed to a lock that names another one.
    identityless: !insp.hostId && localReader().state === "unverifiable" };
  return { pid: insp.pid, runId: insp.runId, live: shouldRefuse(insp) };
}

export function runLockRunId(repoRoot: string): string | undefined {
  let runId: string | undefined;
  try { runId = inspectOwner(join(repoRoot, stateDirName(repoRoot), "graph.lock"), false)?.runId; }
  catch { return undefined; }
  if (runId === undefined) return undefined;
  try { return parseRunId(runId); } catch { return undefined; }
}

export function runStatusLine(repoRoot: string, runId: string, events: readonly RunLineEvent[]): string | null {
  let parsedRunId: string;
  try { parsedRunId = parseRunId(runId); } catch { return null; }
  if (events.some(e => e.event === "superseded")) return null;
  const start = [...events].reverse().find(e => e.event === "run-start" || e.event === "run-resume");
  const owner = runLockOwner(repoRoot, start && !runHasEnded(events) ? { runId, start } : undefined);
  const ownerRunId = owner?.runId === undefined ? undefined : (() => {
    try { return parseRunId(owner.runId); } catch { return undefined; }
  })();
  if (start?.data?.pid !== undefined && !runHasEnded(events)) {
    const bound = bindHost({ state: "absent" }, { ...start, _line: 0 }, runId, localReader());
    if (bound.relation === "foreign") return `run ${runId} on another host`;
    if (bound.relation === "unknown") return `run ${runId} liveness unknown`;
  }
  if (owner && ownerRunId === parsedRunId) {
    if (owner.unverified) return `run ${runId} liveness unknown — check the owning host`;
    if (owner.live) return `run ${parsedRunId} active`;
    return owner.pid === undefined
      ? `run ${parsedRunId} stale lock`
      : `run ${parsedRunId} stale lock naming dead holder pid ${owner.pid}`;
  }
  if (runHasEnded(events)) return null;
  return `run ${parsedRunId} abandoned since ${events.at(-1)?.ts ?? "unknown"}`;
}

// Read-only predicate: true iff a lock exists that the decision table would REFUSE on (alive,
// EPERM, or ANY garbage). A provably-dead holder (ESRCH) reads not-live (LOCK-02/OBS-05). Never
// mutates the lock. compile now acquires via acquireRunLock; this remains for drift oracles/tests.
export function isRunLockLive(repoRoot: string): boolean {
  const owner = runLockOwner(repoRoot);
  return !!(owner?.live || owner?.unverified);
}

// LOCK-03/R16-17/R41: operator escape hatch, split into the two routes a snapshot's trustworthiness
// actually supports. A valid (parseable) payload carries a trustworthy run ID, so its recovery
// (previewUnlock/commitUnlock) REQUIRES the operator to name that run and refuses any other. A
// garbage payload has NO trustworthy run ID (R17) — its recovery (previewGarbageUnlock/
// commitGarbageUnlock) identifies it by raw bytes + inode instead and never invents one.
//
// Both routes split into preview (read-only) and commit (mutating): the CLI shows the preview,
// gets TTY confirmation or --yes, then validates and removes under the graph mutation guard.
export interface LockSnapshot { unverified?: boolean; host?: string; pid?: number; runId?: string; garbage: boolean; unreadable: boolean; dead: boolean; ino: number; mtimeMs: number; raw: Buffer }

// A content READ failure (stat succeeds, the bytes don't — e.g. EACCES) is its OWN `unreadable`
// state, distinct from `garbage`: we never observed the bytes, so we cannot confirm the payload is
// malformed, and a well-formed live lock made merely unreadable must never become eligible for
// either recovery route. `raw` stays a Buffer (never decoded) for identity: decoding invalid UTF-8
// collapses distinct byte sequences to the same replacement-character string, which would let a
// changed-bytes attack slip past a text-equality check (AC2's byte-confirmation requirement).
function readLockSnapshot(p: string): LockSnapshot | undefined {
  let st: Stats;
  try { st = lstatSync(p); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw e; }
  const unreadable = (): LockSnapshot => ({ garbage: false, unreadable: true, dead: true, ino: st.ino, mtimeMs: st.mtimeMs, raw: Buffer.alloc(0) });
  if (!st.isFile()) return unreadable();
  let raw: Buffer;
  let fd: number | undefined;
  try {
    // Read bytes and inode from the same open file. Refuse symlinks/non-files even if the path
    // changes after lstat; NONBLOCK prevents a substituted FIFO from hanging the command.
    fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    st = fstatSync(fd);
    if (!st.isFile()) return unreadable();
    raw = readFileSync(fd);
  }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined; // raced away between stat and read
    return unreadable();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let parsedJson: unknown = null;
  try { parsedJson = JSON.parse(raw.toString("utf8")); } catch { /* not JSON ⇒ garbage below */ }
  const parsed = PayloadSchema.safeParse(parsedJson);
  const pid = parsed.success ? parsed.data.pid : undefined;
  return {
    pid,
    runId: parsed.success ? parsed.data.runId : undefined,
    garbage: !parsed.success,
    unreadable: false,
    ...lockLife(parsed.data),
    host: ownerHost(parsed.data?.host),
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    raw,
  };
}

export type UnlockPreview =
  | { held: false }
  | { held: true; eligible: false; reason: string; pid?: number; runId?: string }
  | { held: true; eligible: true; pid: number; runId: string; ino: number; mtimeMs: number; raw: Buffer; ownerStopped?: { host?: string } };

type UnlockRefusal = { removed: false; reason: string };

function commitGraphUnlock(
  repoRoot: string,
  validate: (snap: LockSnapshot) => string | undefined,
): { removed: true; snap: LockSnapshot } | UnlockRefusal {
  const path = lockPath(repoRoot);
  return withMutationGuard(path, true, () => {
    const snap = readLockSnapshot(path);
    if (!snap) return { removed: false, reason: "graph.lock no longer exists — nothing removed" } as const;
    const reason = validate(snap);
    if (reason) return { removed: false, reason } as const;
    try { unlinkSync(path); }
    catch (error) { return { removed: false, reason: `graph.lock could not be removed: ${(error as Error).message}` } as const; }
    return { removed: true, snap } as const;
  })!;
}

// AC1: eligible only for a matching-run, provably-dead, non-garbage lock. Live, EPERM and any other
// signal-probe error all read `dead: false` through the one shared isPidLive predicate — never a
// second copy that would treat an unknown errno as death. A different run ID refuses even when the
// holder is dead: the operator named a run, and this is not it.
// `ownerStopped` is the operator's word for the one owner this machine cannot check. It never overrides
// a verified live holder, and a lock whose heartbeat is still advancing refuses it.
export function previewUnlock(repoRoot: string, runId: string, ownerStopped = false): UnlockPreview {
  const snap = readLockSnapshot(lockPath(repoRoot));
  if (!snap) return { held: false };
  const stateDir = stateDirName(repoRoot);
  if (snap.unreadable) {
    return { held: true, eligible: false, reason: `${stateDir}/graph.lock content could not be read — refusing to unlock without observing its payload` };
  }
  if (snap.garbage) {
    return { held: true, eligible: false, reason: `${stateDir}/graph.lock holds an unreadable/garbage payload — run \`tickmarkr unlock --garbage\` to recover it, not a named unlock`, pid: snap.pid, runId: snap.runId };
  }
  if (snap.runId !== runId) {
    return { held: true, eligible: false, reason: `${stateDir}/graph.lock is held for run ${snap.runId ?? "?"}, not ${runId} — refusing to unlock a different run`, pid: snap.pid, runId: snap.runId };
  }
  const beating = snap.unverified && isBeating(snap.mtimeMs);
  if (snap.unverified && (!ownerStopped || beating)) {
    const label = `${stateDir}/graph.lock`;
    return { held: true, eligible: false, pid: snap.pid, runId: snap.runId, reason: ownerStopped
      ? `${label} was refreshed within the last ${STALE_MS / 1000} seconds, so its owning host may still be running it — stop that run first`
      : unverifiedOwnerText(label, snap) };
  }
  if (!snap.dead && !snap.unverified) {
    return { held: true, eligible: false, reason: `${stateDir}/graph.lock held by LIVE pid ${snap.pid}${snap.runId ? ` (run ${snap.runId})` : ""} — refusing to unlock; stop that run first`, pid: snap.pid, runId: snap.runId };
  }
  return { held: true, eligible: true, pid: snap.pid!, runId: snap.runId!, ino: snap.ino, mtimeMs: snap.mtimeMs, raw: snap.raw, ...(snap.unverified ? { ownerStopped: { host: snap.host } } : {}) };
}

export interface StoppedClaim { id: string; checkout: string; host?: string }

/** The repository claim an unverifiable run left behind. It has no heartbeat of its own, so it goes only with the graph
 * lock of the same engagement (`lock`, removed first), or alone once its checkout holds no lock for that run. */
export function previewStoppedClaim(repoRoot: string, runId: string, lock?: { raw: Buffer }): StoppedClaim | undefined {
  const p = repositoryClaimPath(repoRoot);
  const held = p && readClaim(p);
  if (!held || !held.insp.unverified || held.insp.runId !== runId) return undefined;
  const checkout = held.insp.checkout!;
  const found = { id: held.id, checkout, host: held.insp.host };
  if (lock) {
    const own = JSON.parse(lock.raw.toString("utf8")) as { pid?: unknown; engagementId?: unknown; host?: unknown };
    return checkout === realpathSync(repoRoot) && own.pid === held.insp.pid
      && !!own.engagementId && own.engagementId === held.insp.engagementId
      && qualifiedId((own.host as { id?: unknown } | null | undefined)?.id) === (held.insp.hostId ?? null) ? found : undefined;
  }
  const beside = readLockSnapshot(join(checkout, stateDirName(checkout), "graph.lock"));
  if (beside && (beside.unreadable || beside.garbage || beside.runId === runId)) {
    throw new Error(`checkout ${checkout} still holds a graph lock for run ${runId} — run \`tickmarkr unlock ${runId} --owner-stopped\` there`);
  }
  return found;
}

export function commitStoppedClaim(repoRoot: string, runId: string, id: string): void {
  if (previewStoppedClaim(repoRoot, runId)?.id !== id) throw new Error("repository run claim changed since preview — refusing to remove it");
  reclaimDeadClaim(repositoryClaimPath(repoRoot)!, id, true);
}

export function commitUnlock(
  repoRoot: string,
  target: { pid: number; runId: string; ino: number; mtimeMs: number; raw: Buffer; ownerStopped?: object },
): { removed: true; pid: number; runId: string } | { removed: false; reason: string } {
  const commit = commitGraphUnlock(repoRoot, (snap) => {
    if (snap.unreadable || snap.garbage || snap.ino !== target.ino || snap.mtimeMs !== target.mtimeMs || snap.pid !== target.pid || !snap.raw.equals(target.raw)) {
      return "graph.lock changed since preview — refusing to remove the new holder";
    }
    if (snap.runId !== target.runId) return `graph.lock now names run ${snap.runId ?? "?"}, not ${target.runId}`;
    if (snap.unverified) return target.ownerStopped ? undefined : "lock host can no longer be verified";
    if (!snap.dead) return `holder pid ${snap.pid} is alive`;
  });
  if (!commit.removed) return commit;
  return { removed: true, pid: commit.snap.pid!, runId: commit.snap.runId! };
}

export type UnlockGarbagePreview =
  | { held: false }
  | { held: true; eligible: false; reason: string; pid?: number; runId?: string }
  | { held: true; eligible: true; ino: number; raw: Buffer };

// AC2: eligible only for an ACTUALLY malformed snapshot — a well-formed payload (dead or live) is
// refused here and pointed at the ordinary named route instead, so --garbage can never become a
// second, run-ID-free way to remove a legitimate lock. An unreadable payload is refused too: its
// bytes were never observed, so it is neither confirmed malformed nor confirmed well-formed.
export function previewGarbageUnlock(repoRoot: string): UnlockGarbagePreview {
  const snap = readLockSnapshot(lockPath(repoRoot));
  if (!snap) return { held: false };
  if (snap.unreadable) {
    return { held: true, eligible: false, reason: `${stateDirName(repoRoot)}/graph.lock content could not be read — refusing to treat it as garbage without observing its bytes` };
  }
  if (!snap.garbage) {
    return { held: true, eligible: false, reason: `${stateDirName(repoRoot)}/graph.lock holds a well-formed payload — run \`tickmarkr unlock ${snap.runId ?? "<run-id>"}\` instead of --garbage`, pid: snap.pid, runId: snap.runId };
  }
  return { held: true, eligible: true, ino: snap.ino, raw: snap.raw };
}

export function commitGarbageUnlock(
  repoRoot: string,
  target: { ino: number; raw: Buffer },
): { removed: true } | { removed: false; reason: string } {
  const commit = commitGraphUnlock(repoRoot, (snap) => {
    if (snap.unreadable) return "graph.lock content became unreadable since preview — refusing to remove it blind";
    if (!snap.garbage) return "graph.lock now holds a well-formed payload — refusing to remove a valid holder";
    if (snap.ino !== target.ino || !snap.raw.equals(target.raw)) {
      return "graph.lock bytes/inode changed since preview — refusing to remove the new file";
    }
  });
  return commit.removed ? { removed: true } : commit;
}
