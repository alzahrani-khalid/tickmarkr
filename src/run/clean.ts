import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { stateDirName } from "../graph/graph.js";
import { claudeSessions, sessionsOf } from "./agent-sessions.js";
import { INSTALLS } from "./dependency-paths.js";
import { availableMiB, diskReserveMiB } from "./disk-space.js";
import { checkoutIncarnation, cleanupRunWorktrees, removeWorktree, sanitizeBranch, WORKTREES_DIR } from "./git.js";
import { ensureHostIdentity } from "./host-identity.js";
import { removeInstallation, unusedInstallations } from "./installation.js";
import { Journal, parseRunId, readJournalSnapshot, removedTasks, runHasEnded, visibleControls, type JournalEvent } from "./journal.js";
import { acquireRunLock, isRunLockLive, recordedDaemonDead, releaseRunLock, runLockOwner, unverifiedOwnerText } from "./lock.js";
import { workerMayRun } from "../drivers/rex-seat.js";
import { assertStoredFiles, checkoutAdmin, checkoutChanges, readOnlyGit, scratchRefusal, verifyStateDir, type ScratchKind } from "./scratch-owner.js";

export interface CleanOptions {
  apply?: boolean;
  archiveStaged?: boolean;
  run?: string;
  logDays?: number;
  sessionDays?: number;
}

interface Item {
  path: string;
  kind: "task" | "worker-log" | "agent-sessions" | "installation" | ScratchKind;
  task?: string;
  run?: string;
  bytes: number;
  action: "keep" | "remove" | "archive" | "preserve" | "compress";
  reason?: string;
  removed?: boolean;
  error?: string;
  refs?: string[];
}

interface Plan { item: Item; execute?: () => Promise<void> }
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const names = (dir: string) => stat(dir)?.isDirectory() ? readdirSync(dir).sort() : [];
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const fail = (reason: string): never => { throw new Error(reason); };

// Logical file sizes. Never follow links into dependencies or another volume.
function bytes(path: string): number {
  const s = lstatSync(path);
  if (!s.isDirectory()) return s.size;
  let total = 0;
  for (const entry of readdirSync(path)) {
    const child = join(path, entry);
    if (lstatSync(child).dev !== s.dev) fail("nested mount");
    total += bytes(child);
  }
  return total;
}

function localHistory(dir: string): JournalEvent[] {
  const path = join(dir, "journal.jsonl");
  if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) fail("unreadable journal");
  const snapshot = readJournalSnapshot(path);
  if (snapshot.unreadableLines.length || snapshot.pendingLine !== undefined || !snapshot.raw.endsWith("\n")
    || snapshot.raw !== snapshot.classifiedRaw) fail("unfinished or unreadable journal");
  if (!recordedDaemonDead(snapshot.events, basename(dir))) fail("owner is live, foreign or unknown");
  // A crash can leave a launched process writing after the daemon has died.
  // Only a later successful census of that attempt and slot closes its claim.
  const claims = new Set<string>();
  for (const { event, taskId, data } of snapshot.events) {
    if (event !== "worker-launch" && event !== "worker-process-reaped") continue;
    const launch = event === "worker-launch";
    const slot = launch ? (data.slot as { name?: string } | undefined)?.name : data.slot;
    if (typeof slot !== "string" || !slot || !taskId || !Number.isSafeInteger(data.attempt)) {
      fail("worker ownership unverified");
    }
    const key = JSON.stringify([taskId, data.attempt, slot]);
    if (launch) {
      if (claims.has(key)) fail("overlapping worker ownership");
      claims.add(key);
    } else if (!data.error && Array.isArray(data.survivors) && data.survivors.length === 0) {
      claims.delete(key);
    }
  }
  // Queue row 391: a Rex seat is in the run's registry before its launch row is written.
  if (claims.size || workerMayRun(dir)) fail("a worker of the interrupted attempt may still be writing here. Resume the run, or check that no agent uses this checkout and remove it with git worktree remove");
  return snapshot.events;
}

function taskIdentity(repo: string, path: string, branch: string) {
  const admin = checkoutAdmin(repo, path);
  const identity = checkoutIncarnation(path);
  if (!identity || stat(join(admin, "locked")) || stat(join(admin, "index.lock"))
    || readOnlyGit(path, "symbolic-ref", "-q", "HEAD").trim() !== "refs/heads/" + branch) {
    fail("locked or replaced task checkout");
  }
  const head = readOnlyGit(path, "rev-parse", "--verify", "HEAD").trim();
  return { admin, identity, head };
}

/** Starting a later run may encounter a halted checkout before the operator
 * uses clean. It must make the same conservative decision, without authority
 * to archive the index. */
export function deadTaskGuard(repo: string, runDir: string, branch: string) {
  const preflight = (task: string, path: string) => {
    const events = localHistory(runDir);
    const state = join(repo, stateDirName(repo));
    if (!branch.endsWith(basename(runDir)) || !lstatSync(state).isDirectory()
      || !lstatSync(dirname(path)).isDirectory() || !lstatSync(dirname(runDir)).isDirectory()
      || !events.some(e => e.event === "task-dispatch" && e.taskId === task)
      || removedTasks(events).has(task) || events.find(e => e.event === "run-start")?.data?.branch !== branch) fail("ownership changed");
    const identity = taskIdentity(repo, path, branch + "--" + task);
    const rows = checkoutChanges(repo, path);
    if (rows.some(row => row.startsWith("!!"))) fail("ignored files need manual preservation");
    if (rows.some(row => ![" ", "?"].includes(row[0]!))) {
      fail(`staged changes kept. Preview tickmarkr clean --run ${basename(runDir)} --archive-staged`);
    }
    return identity;
  };
  return {
    preflight,
    confirm(head: string, recovery: string | undefined, _index: string | undefined, task: string, path: string) {
      if (preflight(task, path).head !== head) fail("checkout HEAD changed");
      assertStoredFiles(repo, path, recovery ?? head, head);
    },
  };
}

function taskPlan(repo: string, runDir: string, path: string, events: JournalEvent[], branch: string, task: string, archive?: boolean): Plan {
  const run = basename(runDir);
  const item: Item = { kind: "task", run, task, path, action: "keep", bytes: 0 };
  const full = branch + "--" + task;
  try {
    const before = taskIdentity(repo, path, full);
    const changes = checkoutChanges(repo, path);
    if (changes.some(row => row.startsWith("!!"))) fail("ignored files need manual preservation");
    if (changes.some(row => /^(DD|AA|.U|U.)/.test(row))) fail("unresolved index conflicts");
    if (readOnlyGit(path, "ls-files", "-v", "-z").split("\0").some(row => row && !row.startsWith("H "))) fail("sparse or hidden index entries");
    item.bytes = bytes(path);
    const staged = changes.some(row => ![" ", "?"].includes(row[0]!));
    if (staged && !archive) fail(`staged changes kept. Preview tickmarkr clean --run ${run} --archive-staged`);
    if (!changes.length) assertStoredFiles(repo, path, before.head, before.head);
    item.action = staged ? "archive" : changes.length ? "preserve" : "remove";
    return { item, execute: async () => {
      const { knownProducer } = await import("./daemon.js");
      const check = () => {
        const rows = localHistory(runDir);
        const current = taskIdentity(repo, path, full);
        if (current.admin !== before.admin || current.identity !== before.identity || current.head !== before.head
          || !rows.some(e => e.taskId === task && e.event === "task-dispatch") || removedTasks(rows).has(task)
          || rows.find(e => e.event === "run-start")?.data?.branch !== branch) fail("ownership changed");
      };
      check();
      const journal = Journal.open(repo, run);
      await cleanupRunWorktrees(repo, branch, {
        run, by: "clean", removeTaskIds: [task], archiveIndex: staged,
        producer: () => knownProducer(events, task),
        confirm(head, recovery, index) {
          check();
          if (head !== before.head) fail("checkout HEAD changed");
          for (const ref of [recovery, index]) {
            if (ref && readOnlyGit(path, "rev-parse", "--verify", ref).trim() !== basename(ref)) fail("recovery ref changed");
          }
          assertStoredFiles(repo, path, recovery ?? head, index ?? head);
        },
        append(event, id, data) {
          journal.append(event, id, data);
          if (typeof data.ref === "string" && event !== "worktree-removed") (item.refs ??= []).push(data.ref);
        },
        failed(data) { item.error = String(data.error); journal.append("worktree-removal-failed", undefined, data); },
      });
      if (item.error || stat(path)) fail(item.error ?? "worktree retained");
    } };
  } catch (error) { item.reason = message(error); return { item }; }
}

function scratchPlan(repo: string, path: string, kind: ScratchKind, pid?: number, runDir?: string): Plan {
  const item: Item = { kind, path, action: "keep", bytes: 0, ...(runDir && { run: basename(runDir) }) };
  const check = () => {
    if (runDir) localHistory(runDir);
    const reason = scratchRefusal(repo, path, kind, pid);
    if (reason) fail(reason);
  };
  try {
    check();
    item.bytes = bytes(path);
    item.action = "remove";
    return { item, execute: async () => {
      check();
      await removeWorktree(repo, path, { registeredOnly: true });
    } };
  } catch (error) { item.reason = message(error); return { item }; }
}

/** v2.56.0: packages that were installed for a change, once no checkout leads to them. */
function installationPlans(repo: string, place: string): Plan[] {
  if (!stat(place)?.isDirectory()) return [];
  return unusedInstallations(repo, place).sort().map((path) => {
    const item: Item = { kind: "installation", path, action: "keep", bytes: 0 };
    try {
      item.bytes = bytes(path);
      item.action = "remove";
      return { item, execute: async () => {
        if (!(await removeInstallation(repo, place, path))) fail("in use");
      } };
    } catch (error) { item.reason = message(error); return { item }; }
  });
}

function logPlans(repo: string, dir: string, events: JournalEvent[], days: number): Plan[] {
  if (!runHasEnded(events) || !stat(join(dir, "prompts"))?.isDirectory()) return [];
  const plans: Plan[] = [];
  const run = basename(dir);
  const cutoff = Date.now() - days * 86_400_000;
  const done = new Set(events.filter(e => e.event === "task-done").map(e => e.taskId));
  for (const { event, taskId: task, data } of events) {
    const { stream, streamSha256 } = data ?? {};
    if (event !== "worker-result" || !task || !done.has(task) || data?.ok !== true || data.finished !== true
      || typeof stream !== "string" || !/^prompts\/[a-zA-Z0-9_.-]+-a\d+\.out$/.test(stream)
      || !stream.startsWith("prompts/" + task + "-a") || typeof streamSha256 !== "string") continue;
    const path = join(dir, stream);
    const output = path + ".gz";
    const st = stat(path);
    if (!st?.isFile() || st.nlink !== 1 || st.size > 2 * 1024 * 1024 || st.mtimeMs >= cutoff || stat(output)) continue;
    const read = () => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const now = fstatSync(fd);
        if (!now.isFile() || now.dev !== st.dev || now.ino !== st.ino || now.nlink !== 1 || now.ctimeMs !== st.ctimeMs) fail("worker log changed");
        const raw = readFileSync(fd);
        if (createHash("sha256").update(raw).digest("hex") !== streamSha256) fail("worker log changed");
        return raw;
      } finally { closeSync(fd); }
    };
    const item: Item = { kind: "worker-log", run, task, path, action: "keep", bytes: 0 };
    try {
      const size = gzipSync(read()).length;
      if (size >= st.size) continue;
      item.bytes = st.size - size;
      item.action = "compress";
      plans.push({ item, execute: async () => {
        if (!runHasEnded(localHistory(dir)) || !lstatSync(dirname(path)).isDirectory()) fail("log owner changed");
        const raw = read();
        const fd = openSync(output, "wx+", 0o600);
        try {
          writeFileSync(fd, gzipSync(raw));
          fsyncSync(fd);
          const saved = fstatSync(fd);
          if (lstatSync(output).ino !== saved.ino || !gunzipSync(readFileSync(output)).equals(raw)) fail("compressed log did not verify");
          const directory = openSync(dirname(output), "r");
          try { fsyncSync(directory); } finally { closeSync(directory); }
          Journal.open(repo, run).append("worker-log-compressed", task, { stream, streamSha256, archive: stream + ".gz" });
          read();
          unlinkSync(path);
        } finally { closeSync(fd); }
      } });
    } catch (error) { item.reason = message(error); plans.push({ item }); }
  }
  return plans;
}

/** Row 609: what Claude Code kept in the user's home of its sessions in a checkout that is gone. */
function sessionPlans(repo: string, dir: string, events: JournalEvent[], days: number): Plan[] {
  const branch = events.find(e => e.event === "run-start")?.data?.branch;
  if (!runHasEnded(events) || typeof branch !== "string" || !branch.endsWith(basename(dir))) return [];
  const parent = join(realpathSync(join(repo, stateDirName(repo))), WORKTREES_DIR);
  const run = basename(dir);
  return [...new Set(events.filter(e => e.event === "task-dispatch").map(e => e.taskId))].flatMap((task): Plan[] => {
    if (!task || !/^[A-Za-z0-9_.-]+$/.test(task)) return [];
    const checkout = join(parent, sanitizeBranch(branch + "--" + task));
    const item: Item = { kind: "agent-sessions", run, task, path: claudeSessions(checkout), action: "keep", bytes: 0 };
    const expired = () => {
      if (stat(checkout)) return undefined;
      const held = sessionsOf(checkout);
      return held && held.changedMs < Date.now() - days * 86_400_000 ? held : undefined;
    };
    try {
      const held = expired();
      if (!held) return [];
      item.bytes = held.bytes;
      item.action = "remove";
      return [{ item, execute: async () => {
        if (!runHasEnded(localHistory(dir)) || !expired()) fail("sessions changed");
        rmSync(item.path, { recursive: true });
      } }];
    } catch (error) { item.reason = message(error); return [{ item }]; }
  });
}

/** Read-only inventory. Do not use tickmarkrDir/worktreePath here — both
 * initialize repository state, even when invoked by a reader. */
function inventory(repo: string, opts: CleanOptions): Plan[] {
  const state = join(repo, stateDirName(repo));
  if (stat(state) && !lstatSync(state).isDirectory()) fail("unsafe state directory");
  const parent = join(state, WORKTREES_DIR);
  const entries = new Set(names(parent));
  const plans: Plan[] = [];
  if (!opts.run) {
    for (const entry of entries) {
      const match = /^(tip-verify|candidate-verify|baseline-recapture)-(\d+)-\w{6}$/.exec(entry);
      if (match) plans.push(scratchPlan(repo, join(parent, entry), match[1] as ScratchKind, Number(match[2])));
    }
    const tmp = verifyStateDir(repo);
    if (stat(dirname(tmp))?.isDirectory()) for (const name of names(tmp)) {
      const match = /^base-[a-f0-9]{12}-(\d+)-\w{6}$/.exec(name);
      if (match) plans.push(scratchPlan(repo, join(tmp, name), "verify-base", Number(match[1])));
    }
    for (const place of [join(state, INSTALLS), join(tmp, INSTALLS)]) plans.push(...installationPlans(repo, place));
  }

  const runs = join(state, "runs");
  if (opts.run && !stat(runs)?.isDirectory()) return plans;
  for (const run of opts.run ? [opts.run] : names(runs)) {
    try { if (parseRunId(run) !== run) continue; } catch { continue; }
    const dir = join(runs, run);
    for (const child of names(dir)) {
      if (!/^focused-checkout-\w{6}$/.test(child)) continue;
      const path = join(dir, child, "checkout");
      if (stat(dirname(path))?.isDirectory() && stat(path)) plans.push(scratchPlan(repo, path, "focused-checkout", undefined, dir));
    }
    if (!opts.logDays && !opts.sessionDays && ![...entries].some(name => name.includes(run + "--"))) continue;
    let events: JournalEvent[];
    try { events = localHistory(dir); }
    catch (error) {
      for (const name of entries) if (name.includes(run + "--")) {
        plans.push({ item: { path: join(parent, name), run, kind: "task", bytes: 0, action: "keep", reason: message(error) } });
      }
      continue;
    }
    if (opts.logDays) plans.push(...logPlans(repo, dir, events, opts.logDays));
    if (opts.sessionDays) plans.push(...sessionPlans(repo, dir, events, opts.sessionDays));
    const branch = events.find(e => e.event === "run-start")?.data?.branch;
    if (typeof branch !== "string" || !branch.endsWith(run)) continue;
    const removed = removedTasks(events);
    const tasks = new Set(events.filter(e => e.event === "task-dispatch").map(e => e.taskId));
    for (const task of tasks) {
      if (!task || !/^[A-Za-z0-9_.-]+$/.test(task) || removed.has(task)) continue;
      const entry = sanitizeBranch(branch + "--" + task);
      if (entries.has(entry)) plans.push(taskPlan(repo, dir, join(parent, entry), events, branch, task, opts.archiveStaged));
    }
  }
  return plans;
}

export function stagedCleanupAdvice(repo: string, run: string): string[] {
  try {
    const root = join(repo, stateDirName(repo));
    if (!stat(root)?.isDirectory() || !names(join(root, WORKTREES_DIR)).some(name => name.includes(run + "--"))
      || isRunLockLive(repo)) return [];
    return archiveAdvice(inventory(repo, { run: parseRunId(run) }));
  } catch { return []; }
}

function archiveAdvice(plans: Plan[]): string[] {
  return plans.filter(p => p.item.reason?.includes("--archive-staged")).map(({ item }) =>
    `kept ${visibleControls(item.path)} — ${visibleControls(item.reason!)}, then repeat with --apply to archive and remove`);
}

export function cleanupDiagnostic(repo: string): { verdict: "pass" | "warn"; detail: string } {
  try {
    if (isRunLockLive(repo)) return { verdict: "warn", detail: "cleanup deferred while repository ownership is active or unverified" };
    const plans = inventory(repo, {});
    const total = plans.reduce((n, p) => n + (p.execute ? p.item.bytes : 0), 0);
    const free = availableMiB(repo);
    const minimum = diskReserveMiB();
    const advice = archiveAdvice(plans);
    const detail = [
      `${free} MiB free${free < minimum ? ` (below reserve of ${minimum} MiB)` : ""}, ${total} bytes reclaimable (estimate)${total ? " — tickmarkr clean --apply" : ""}`,
      ...advice,
    ].join("\n");
    return { verdict: free < minimum || advice.length ? "warn" : "pass", detail };
  } catch (error) { return { verdict: "warn", detail: `cleanup inventory unavailable — ${visibleControls(message(error))}` }; }
}

export async function cleanRepository(repo: string, opts: CleanOptions) {
  const apply = !!opts.apply;
  const blocked = isRunLockLive(repo);
  if (blocked) {
    if (apply) {
      const owner = runLockOwner(repo);
      fail(owner?.unverified ? unverifiedOwnerText("graph.lock", owner) : "repository lock is live or ownership is unverified");
    }
    return { apply, blocked, reclaimableBytes: 0, items: [] as Item[] };
  }
  const first = inventory(repo, opts), state = join(repo, stateDirName(repo));
  const locked = apply && first.some(p => p.execute);
  if (locked) acquireRunLock(repo, "clean", { host: ensureHostIdentity(), engagementId: randomUUID() });
  try {
    const plans = locked ? inventory(repo, opts) : first;
    const reclaimableBytes = plans.reduce((n, p) => n + (p.execute ? p.item.bytes : 0), 0);
    if (locked) for (const { execute, item } of plans) {
      if (!execute) continue;
      try {
        if (realpathSync(dirname(item.path)) !== join(realpathSync(repo), dirname(item.path).slice(repo.length))
          && item.kind !== "verify-base" && item.kind !== "agent-sessions" && (item.kind !== "installation" || item.path.startsWith(state))) fail("checkout parent changed");
        await execute();
        item.removed = true;
      } catch (error) { item.error = message(error); item.removed = false; }
    }
    return { apply, blocked, reclaimableBytes, items: plans.map(p => p.item) };
  } finally { if (locked) releaseRunLock(repo); }
}
