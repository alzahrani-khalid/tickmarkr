import { requireDiskSpace } from "./disk-space.js";
import { HOST_DEADLINE_CHECK_MS, HostClock, pollHostDeadline, type HostInterruption, type TimeoutObservation } from "./host-interruption.js";
import type { CommandReceiptAttribution, ShellReceipt } from "./protocol.js";
import { observeVerificationReceipt, observeVerificationSpawn, verificationInvocationContext, verificationJobEnvironment } from "./verification-job.js";
import { executionSignal, Stopped, withoutExecutionBudget } from "./execution-budget.js";
import {
  commandLeaseEnvironment, describeLeaseBlockers, finishOracleLease, ORACLE_TOKEN_ENV, repositoryLeaseEnvironment,
  registerRepositoryChild, withCommandLease, type LeaseBlocker,
} from "./lease.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, constants as osConstants, homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import { shq } from "../adapters/types.js";
import { tickmarkrDir } from "../graph/graph.js";
import { ROUTING_ENV_SEAMS } from "../route/router.js";
import { HERDR_CONTROL_VARS, HOST_SESSION_VARS, SEAT_MARKER_ENV } from "../drivers/host-env.js";
import { agentEnv, agentShellCommand, isAgentEnv } from "../drivers/agent-env.js";
import { hasPython, pythonCheckoutEnv, pythonCheckoutExport } from "./python-checkout.js";
import { titleEnvironment } from "./title-environment.js";
import { isRegisteredWorktree, pathPresent, withBranchSafety, WorktreePathExistsError } from "./worktree-quarantine.js";
import { npmLockKeeps } from "./npm-range.js";
import { assertGitTrust, GitTrustRefusal, ownGitPin, protectedGitEnv, trustedCommonDir, type DetachedAddCapability, type OwnGitCapability, type TrustedStoreCapability, type WorktreeRollback } from "./git-trust.js";

export { ROUTING_ENV_SEAMS };

// OBS-110: gate/baseline/tip-verify children are vitest suites; without a fork cap, concurrent
// full-suite gate runs fork a worker-per-core pool per worktree and saturate the operator box.
// Default to a modest cap through the environment so vitest honors it natively; never pass it
// as argv (OBS-55) so child test oracles stay intact. The operator's own export wins.
export const FORK_CAP_ENV = "VITEST_MAX_FORKS";
/** What a worker's own shell needs so that Python takes the code of its worktree. */
export const pythonWorktreeExport = (worktree: string): string => pythonCheckoutExport(pythonCheckoutEnv(worktree, gitSync));
export const pythonProject = (checkout: string): boolean => { try { return hasPython(checkout, gitSync); } catch { return false; } };
/**
 * The same limit as every Vitest reads it. Vitest 1 and 2 keep one fork for each core as their minimum and refuse to start
 * with a maximum below it, so the minimum goes down to one. Vitest 4 and later read VITEST_MAX_WORKERS alone; an
 * exported one can lower the limit, never raise it.
 */
export const workerLimits = (cap: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> => {
  const own = env.VITEST_MAX_WORKERS ?? "";
  return { [FORK_CAP_ENV]: cap, VITEST_MIN_FORKS: "1", VITEST_MAX_WORKERS: /^[1-9]\d*$/.test(own) && Number(own) < Number(cap) ? own : cap };
};
/** The same for a shell that builds an environment of its own. */
export const workerLimitExport = (cap: string, env: NodeJS.ProcessEnv = process.env): string =>
  Object.entries(workerLimits(cap, env)).map(([name, value]) => `export ${name}=${shq(value)}`).join("; ");
export const SUITE_PARENT_ENV = "TICKMARKR_SUITE_PARENT";

/** A pid is an address, not an identity. Keep this evidence out of ShellReceipt. */
const linuxIdentity = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19];
    return start && /^\d+$/.test(start) ? `${pid}:${start}` : undefined;
  } catch { return undefined; }
};
/** OBS-1173 add.2: only ps's clean "no such process" (exit 1, nothing printed) means gone (""). A
 *  timeout, a signal, a spawn error or any other exit is a FAILED probe (null) that says nothing. */
export function classifyIdentityProbe(error: { code?: number | string | null; killed?: boolean; signal?: string | null } | null, stdout: string): string | null {
  const start = stdout.trim().replace(/\s+/g, " ");
  if (!error) return start || null;
  return !error.killed && !error.signal && error.code === 1 && !start ? "" : null;
}
/** `undefined` = the pid is gone; `null` = the probe failed and proves nothing (never gone, never a match). */
export async function processIdentity(pid: number): Promise<string | null | undefined> {
  if (process.platform === "linux") return linuxIdentity(pid);
  // Async and bounded like every other ps probe: a loaded host is slow, not unreadable.
  const start = await new Promise<string | null>((done) => execFile("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", timeout: 15_000, maxBuffer: 4096,
  }, (error, stdout) => done(classifyIdentityProbe(error, stdout))));
  if (start === null) return null;
  return start ? `${pid}:${start}` : undefined;
}

// Started receipts own these live pids; terminal receipts retire exactly that invocation. The
// shell hot path never probes: Linux reads /proc in place, other hosts resolve on demand below.
const activeShells = new Map<number, { identity?: string | null; startedMs: number; invocation: symbol }>();
/** The shells that are running now, by pid. */
export const runningShells = (): number[] => [...activeShells.keys()];
export const activeShellIdentities = (): ReadonlyMap<number, string | undefined> =>
  new Map([...activeShells].map(([pid, live]) => [pid, live.identity ?? undefined]));
/** A process that started after its receipt is a pid reuse, never that receipt's child. */
export async function resolveActiveShellIdentities(): Promise<void> {
  await Promise.all([...activeShells].filter(([, live]) => live.identity === undefined).map(async ([pid, live]) => {
    const identity = await processIdentity(pid);
    if (identity === null) return; // a failed probe resolves nothing; the next resolve retries
    const started = identity ? Date.parse(identity.slice(identity.indexOf(":") + 1)) : NaN;
    if (live.identity === undefined) live.identity = identity && started <= live.startedMs + 1_000 ? identity : null;
  }));
}
export const DEFAULT_FORK_CAP = "6";

/** Worker concurrency is resolved once per run and isolated from other async runs. */
const forkBudget = new AsyncLocalStorage<() => string>();
const verificationBudget = new AsyncLocalStorage<RunCapacity>();

/** Verification uses command leases; workers keep their concurrency budget. */
export const runWithVerificationBudget = <T>(capacity: RunCapacity, fn: () => Promise<T>): Promise<T> =>
  verificationBudget.run(capacity, fn);

/**
 * OBS-618: how many PROCESSES one vitest fork can hold at its peak — the fork, a daemon it spawns,
 * and that daemon's own `git` child. The previous formula counted FORKS and assumed one process
 * each, which is the assumption this suite violates by design: its tests spawn daemons that spawn
 * git, so demand is a MULTIPLE of the cap and the fork table sees that multiple, not the cap.
 *
 * Measured, not guessed: on an 18-core machine at `concurrency: 1` the old formula authorised 18
 * forks. Six gate batteries across two tasks with no shared file (T1, T3) and two vendors (claude,
 * codex) then died on `spawn EAGAIN` — at load1 as low as 2.21, so this is fork-table exhaustion and
 * not CPU saturation. 18 ÷ 3 = 6, which is exactly the value `DEFAULT_FORK_CAP` was already set to;
 * the number was right and only the derivation was missing.
 */
export const SPAWN_FANOUT = 3;

/**
 * cap = max(1, floor(cores / (concurrency × SPAWN_FANOUT))). Total PROCESS demand is then
 * cap × concurrency × SPAWN_FANOUT, which stays at or under `cores` wherever the floor is non-zero,
 * and the `max(1, …)` pins it to one fork per run when the machine is too small to divide — a run
 * cannot give a suite less than one fork.
 *
 * Portable by construction: `availableParallelism()` reports the CPUs actually usable by this
 * process (it honours CPU affinity), so a 2-core CI runner derives 1, an 18-core workstation derives
 * 6, and a 64-core host derives 21 — no machine is named anywhere and no value is pinned.
 * ⚠ It is a FLOOR of 1, never 0: on a small host the cap stops dividing and the protection this
 * provides runs out. That is the honest bound — a 2-core runner at concurrency 1 gets one fork and
 * the fan-out is then bounded by the suite itself, not by us.
 */
export const deriveForkCap = (concurrency: number, cores: number = availableParallelism()): number =>
  Math.max(1, Math.floor(cores / (Math.max(1, concurrency) * SPAWN_FANOUT)));

/**
 * Run `fn` with the fork budget this run's concurrency implies. A function is read each time the cap is: the run's own budget
 * follows a count changed while it runs. A task's dispatch passes the count itself, and its budget is worked out once, here.
 */
export const runWithForkBudget = <T>(concurrency: number | (() => number), fn: () => Promise<T>): Promise<T> => {
  if (typeof concurrency === "function") return forkBudget.run(() => String(deriveForkCap(concurrency())), fn);
  const cap = String(deriveForkCap(concurrency));
  return forkBudget.run(() => cap, fn);
};

/** The cap owned by the run on this async context; the standalone default outside one. */
export const resolvedForkCap = (): string => forkBudget.getStore()?.() ?? DEFAULT_FORK_CAP;

/**
 * The cap a worker's shell gets. Inside a run an exported cap never raises a worker above its share of the machine: several
 * workers may test at once, and what their own test runs say is no evidence. Gates keep the export (`resolvedCapacity`).
 */
export const workerForkCap = (env: NodeJS.ProcessEnv = process.env): string => {
  const exported = env[FORK_CAP_ENV];
  const share = forkBudget.getStore()?.();
  if (exported === undefined) return share ?? DEFAULT_FORK_CAP;
  return share === undefined || (/^[1-9]\d*$/.test(exported) && Number(exported) <= Number(share)) ? exported : share;
};

/**
 * T7: the CAPACITY a suite verdict was measured under — the fork cap the command's child actually
 * received, and the core count that cap was divided from. Two verdicts are comparable only when both
 * numbers match: a run resumed at a different capacity divides the machine by a different
 * number, so a green measured in that other world is not evidence about this one.
 *
 * This pair is the WHOLE comparable identity, and the load averages a gate row already carries beside
 * it are deliberately NOT part of it — no reader below ever feeds a load sample into the comparison.
 * The capacity is deterministic and resolved here, where the child's environment is built. The load
 * endpoints are neither: they are two samples taken at a gate's boundaries, and a gate's INTERIOR is
 * invisible to them — on this milestone's own run a gate's interior reached well over twice what
 * either of its own endpoints saw. So matching capacity establishes only that two measurements
 * divided the same machine by the same number. It says nothing about whether the machine was calm.
 */
export interface RunCapacity { forkCap: number; cores: number }

export type CapacityRead =
  | { state: "present"; capacity: RunCapacity }
  | { state: "absent" }
  | { state: "malformed" };

const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/**
 * Three states, never two. A record carrying NO capacity is an older record from before this stamp
 * existed: it keeps exactly the verdict it has today. A record carrying a capacity it cannot state —
 * half the pair, an empty container, a zero, a negative, an unparseable value — is a NEWER record
 * that is malformed, and reading it as an older one is how a fail-closed guard stops firing silently.
 */
export function readCapacity(value: unknown): CapacityRead {
  if (value === undefined) return { state: "absent" };
  if (value === null || typeof value !== "object") return { state: "malformed" };
  const { forkCap, cores } = value as Record<string, unknown>;
  return positiveInt(forkCap) && positiveInt(cores)
    ? { state: "present", capacity: { forkCap, cores } }
    : { state: "malformed" };
}

/**
 * May a verdict recorded under `recorded` be reused — forgiven, cached, replayed — by a session
 * running under `current`? Absent → yes, unchanged. Present and identical → yes. Malformed, a
 * different capacity, or a current capacity the caller could not state → no.
 */
export function sameCapacity(recorded: unknown, current: RunCapacity | undefined): boolean {
  const read = readCapacity(recorded);
  if (read.state === "absent") return true;
  if (read.state === "malformed" || current === undefined) return false;
  return read.capacity.forkCap === current.forkCap && read.capacity.cores === current.cores;
}

export interface PhaseCapacityStamp {
  phase: "first-pass" | "continuation";
  nonce: string;
  capacity?: RunCapacity;
}

export interface ManifestCapacityStamp {
  phases: readonly PhaseCapacityStamp[];
  eligible: boolean;
}

/** The verdict's own nonce and continuation chain say which payloads have to prove their capacity. */
export function combinePhaseCapacities(phases: unknown, nonce: unknown, recovery: unknown): RunCapacity | undefined {
  if (!Array.isArray(phases) || typeof nonce !== "string" || !nonce) return undefined;
  let firstNonce = nonce;
  if (recovery !== undefined) {
    if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) return undefined;
    const chain = recovery as Record<string, unknown>;
    if (typeof chain.firstNonce !== "string" || !chain.firstNonce || chain.firstNonce === nonce || chain.retryNonce !== nonce) return undefined;
    firstNonce = chain.firstNonce;
  }
  if (phases.length !== (recovery === undefined ? 1 : 2)) return undefined;

  let combined: RunCapacity | undefined;
  for (const [index, phase] of phases.entries()) {
    if (!phase || typeof phase !== "object" || Array.isArray(phase)) return undefined;
    const stamp = phase as Record<string, unknown>;
    if (stamp.phase !== (index === 0 ? "first-pass" : "continuation") || stamp.nonce !== (index === 0 ? firstNonce : nonce)) return undefined;
    const read = readCapacity(stamp.capacity);
    if (read.state !== "present" || (combined && !sameCapacity(read.capacity, combined))) return undefined;
    combined = read.capacity;
  }
  return combined;
}

interface GateCapacityRecord {
  capacity?: unknown;
  capacityStamp?: unknown;
  nonce?: unknown;
  recovery?: unknown;
  meta?: Record<string, unknown>;
}

/** Gate results and cache entries carry invocation identity in meta. Journal rows carry it inline. */
export function readGateCapacity(row: GateCapacityRecord): CapacityRead {
  if (!Object.hasOwn(row, "capacityStamp")) return readCapacity(row.capacity);
  const stamp = row.capacityStamp as Partial<ManifestCapacityStamp> | undefined;
  if (stamp?.eligible !== true) return { state: "malformed" };
  const { nonce, recovery } = row.meta ?? row;
  const combined = combinePhaseCapacities(stamp.phases, nonce, recovery);
  const read = readCapacity(row.capacity);
  return combined && read.state === "present" && sameCapacity(read.capacity, combined)
    ? read : { state: "malformed" };
}

export function sameGateCapacity(row: GateCapacityRecord, current: RunCapacity | undefined): boolean {
  const read = readGateCapacity(row);
  return read.state === "absent" || (read.state === "present" && sameCapacity(read.capacity, current));
}

/**
 * R41: the verification PROTOCOL a verdict was produced under — which implementation of the manifest
 * discovery/report contract judged it, and the npm lifecycle policy its runner children ran with.
 * Two verdicts are comparable only when both match: a manifest built from module collection ("vl1.1",
 * the pre-stamp implementation) and one built from file specifications ("vl1.2") certify different
 * sets, and a suite whose `pretest` hook ran (ignore-scripts=false) is a different measurement from
 * one where npm skipped it. Bump VERIFICATION_PROTOCOL whenever discovery or report semantics change.
 */
export const VERIFICATION_PROTOCOL = "vl1.2";
export type RunnerLifecycle = "hooks" | "ignore-scripts" | "unknown";
export interface VerificationProtocol {
  protocol: string;
  /** The EFFECTIVE npm lifecycle policy a runner child receives: `hooks` (pretest/prebuild run),
   * `ignore-scripts` (npm skips them), or `unknown` (could not be measured — never comparable). */
  lifecycle: RunnerLifecycle;
  /** Provenance only, never part of compatibility: an explicit process-scoped env export, or npm's
   * own resolved config for that checkout (user/project npmrc). */
  source: "explicit" | "npm-config" | "unknown";
}

const lifecycleOf = (raw: string | undefined): Exclude<RunnerLifecycle, "unknown"> | undefined => {
  const v = raw?.trim().toLowerCase();
  return v === "false" ? "hooks" : v === "true" ? "ignore-scripts" : undefined;
};

// Measured effective policy, keyed on everything npm resolves it from that this process can see:
// the checkout, its project npmrc and the user npmrc (path + mtime), and the explicit env. A
// rewritten npmrc changes the key, so a later battery in the same process re-measures.
const measuredLifecycle = new Map<string, { lifecycle: RunnerLifecycle; until: number }>();
const mtimeOf = (p: string): string => { try { return String(statSync(p).mtimeMs); } catch { return "-"; } };

/**
 * R41: the lifecycle policy a runner child spawned from `env` in `cwd` receives. An explicit
 * process-scoped `npm_config_ignore_scripts` export decides (npm reads env over every npmrc) and is
 * recorded as such; otherwise the policy is MEASURED from npm's own resolved config for that checkout
 * (`npm config get ignore-scripts` — user npmrc, project npmrc, env), so the identity binds what
 * npm will actually do rather than a guess. A policy that cannot be measured is `unknown`, and an
 * unknown policy is never compatible with anything, itself included. No env or npmrc is written here.
 */
export function runnerLifecycle(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): Pick<VerificationProtocol, "lifecycle" | "source"> {
  const explicit = lifecycleOf(env.npm_config_ignore_scripts ?? env.NPM_CONFIG_IGNORE_SCRIPTS);
  if (explicit) return { lifecycle: explicit, source: "explicit" };
  const userconfig = env.NPM_CONFIG_USERCONFIG ?? env.npm_config_userconfig ?? join(homedir(), ".npmrc");
  const key = [cwd, mtimeOf(join(cwd, ".npmrc")), userconfig, mtimeOf(userconfig),
    env.npm_config_ignore_scripts ?? env.NPM_CONFIG_IGNORE_SCRIPTS ?? ""].join("\0");
  const measured = measuredLifecycle.get(key);
  let lifecycle = measured && Date.now() < measured.until ? measured.lifecycle : undefined;
  if (lifecycle === undefined) {
    try {
      const out = execFileSync("npm", ["config", "get", "ignore-scripts"], {
        cwd: existsSync(cwd) ? cwd : process.cwd(), env, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
      });
      lifecycle = lifecycleOf(out) ?? "unknown";
    } catch { lifecycle = "unknown"; }
    // Nothing is reused under an unknown policy. npm is asked again, so that this does not last for a whole run.
    measuredLifecycle.set(key, { lifecycle, until: lifecycle === "unknown" ? Date.now() + 300_000 : Infinity });
  }
  return { lifecycle, source: lifecycle === "unknown" ? "unknown" : "npm-config" };
}

export function verificationProtocol(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): VerificationProtocol {
  return { protocol: VERIFICATION_PROTOCOL, ...runnerLifecycle(env, cwd) };
}

/**
 * May a verdict recorded under `recorded` be reused — cached, replayed — by a session running
 * `current`? Unlike capacity, ABSENT is NOT compatible: a row with no protocol stamp was produced by
 * the pre-stamp implementation (module-collection discovery, lifecycle unstated), which is exactly
 * the evidence a changed protocol must not inherit — positive or negative. Malformed → no. An
 * `unknown` lifecycle on either side → no: two unmeasured policies are not the same policy.
 * `source` is provenance and never enters the comparison — an explicit `false` and an npmrc `false`
 * are the same effective policy.
 */
export function sameVerification(recorded: unknown, current: VerificationProtocol): boolean {
  if (recorded === null || typeof recorded !== "object") return false;
  const { protocol, lifecycle } = recorded as Record<string, unknown>;
  if (lifecycle === "unknown" || current.lifecycle === "unknown") return false;
  return protocol === current.protocol && lifecycle === current.lifecycle;
}

export const describeVerification = (value: unknown): string => {
  if (value === null || typeof value !== "object") return "an unrecorded verification protocol";
  const { protocol, lifecycle, source } = value as Record<string, unknown>;
  return typeof protocol === "string" && typeof lifecycle === "string"
    ? `protocol ${protocol}, lifecycle ${lifecycle}${typeof source === "string" ? ` (${source})` : ""}` : "a malformed verification protocol";
};

export const describeCapacity = (value: unknown): string => {
  const read = readCapacity(value);
  return read.state === "present"
    ? `fork cap ${read.capacity.forkCap} of ${read.capacity.cores} cores`
    : read.state === "absent" ? "an unrecorded capacity" : "a malformed capacity";
};

/**
 * The capacity a child spawned on THIS async context would receive: the same precedence `shell`
 * applies below — the verification budget captures any operator export at run start — beside the
 * cores it was divided from. A caller holding a command's own result reads the capacity off THAT
 * result (`ShResult.capacity`, stamped where the child's environment was built); this is for the
 * decisions taken BEFORE any child exists — a cache hit, a reuse predicate.
 */
export const resolvedCapacity = (): RunCapacity => verificationBudget.getStore() ?? ({
  forkCap: Number(FORK_CAP_ENV in process.env ? process.env[FORK_CAP_ENV] : resolvedForkCap()),
  cores: availableParallelism(),
});

/** The shipped shell ceiling: the fallback every caller gets when nothing measured a better one. */
export const DEFAULT_SHELL_TIMEOUT_MS = 600000;

// durationMs is the child's own wall clock, measured at this one seam so no caller has to bracket its
// own Date.now() around a shell (two callers bracketing differently is how a "measured" number starts
// disagreeing with itself). On a timeout it is the elapsed time at the kill, not the ceiling.
export interface ShResult {
  code: number;
  signalExit?: boolean;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  timeout?: TimeoutObservation;
  /** Child service through exit or timeout when suspend time was credited. */
  activeDurationMs?: number;
  cancelled?: boolean;
  oracleCleanup?: { blockers: LeaseBlocker[]; error?: string };
  /** The shell exited, but descendants still held its process group and pipes past the grace. */
  reapedGroup?: boolean;
  /** The grace reap's group kill failed with something other than ESRCH (for example EPERM). */
  reapError?: string;
  durationMs?: number;
  /** T7: the capacity THIS child ran under, stamped where its environment was built (see `shell`). */
  capacity?: RunCapacity;
  /** Queue row 142: stdout exactly as the child wrote it, present only when the own-git caller asked for bytes. */
  stdoutBytes?: Buffer;
}

/**
 * OBS-688: every gate, every baseline capture and every tip verification reaches the machine through
 * this one seam, and the seam took its spawn from the standard library directly — so the one failure
 * it must handle, the kernel REFUSING the fork, was unreachable from a fixture and could only be
 * described. It is injectable here for exactly that reason; production always holds `spawn` itself.
 * Undefined-until-set, never captured at module load: the standard library binding stays read at
 * CALL time, exactly as before this seam existed, so a suite that mocks `node:child_process` without
 * a `spawn` export still imports this module (tests/adapters/pi-auth.test.ts does).
 */
let spawnChild: typeof spawn | undefined;
export const setSpawnForTests = (fn: typeof spawn): void => { spawnChild = fn; };
export const resetSpawnForTests = (): void => { spawnChild = undefined; };

/**
 * A refusal is NOT evidence about the work: the command never started, so nothing ran, and a retry
 * cannot repeat a side effect. That argument is the whole safety case for retrying here, and it
 * holds for exactly one closed case — the kernel refused the fork for a temporary resource shortage
 * (EAGAIN: the fork table is full, which a gate burst does to a box twice in one night). Every
 * other spawn error skips the resource backoff. A direct git lookup failure returns to the original
 * bash launcher so bash can report it. Both paths are gated on the child having produced NO byte and never having
 * emitted `spawn`: past either, a command has run and re-running it is a side effect, never a retry.
 */
const RETRYABLE_SPAWN_CODE = "EAGAIN";
export const SPAWN_ATTEMPT_LIMIT = 4;
export const SPAWN_RETRY_BACKOFF_MS = 50;

/** A spawn the machine refused before the command started; carries the error for the caller. */
interface SpawnRefusal { refused: NodeJS.ErrnoException }

// RULING-P99-28: SHIP — every gate user can hit the inherited-pipe hang at this product seam.
/** Give a normally-exited shell's descendants this long to close their inherited pipes themselves. */
const SHELL_REAP_GRACE_MS = 2000;

const ORACLE_TRACK_MS = 100;
const ORACLE_REAP_MS = 1_500;
let signalNames: Map<number, string> | undefined;
export function signalExitName(code: number): string | undefined {
  const number = code - 128;
  if (number < 1 || number > 64) return undefined;
  signalNames ??= new Map(Object.entries(osConstants.signals).map(([name, value]) => [value, name]));
  const named = signalNames.get(number);
  if (named) return named;
  // Linux also encodes real-time signals in shell exit statuses; Node's named constants omit them.
  if (process.platform === "linux" && number >= 34 && number <= 64) return `signal ${number}`;
}

/** What a script passes on when its child was killed: 128 + HUP, INT, QUIT, ABRT, KILL, SEGV or TERM. */
export const KILLED_EXITS: ReadonlySet<number> = new Set([129, 130, 131, 134, 137, 139, 143]);

interface OracleProcess {
  pid: number;
  parent: number;
  group: number;
  state: string;
  birth: string;
}

/** A busy machine is slow, not unreadable: one list that does not come leaves the whole test without its proof. */
const PROCESS_LIST_MS = 5_000;
/** All questions of one cleanup together, after which each has a second. Nothing else happens in that time, not even a stop. */
const CLEANUP_LISTS_MS = 15_000;

function oracleProcesses(pid?: number, timeout = PROCESS_LIST_MS): OracleProcess[] {
  if (process.platform === "linux") {
    const pids = pid === undefined ? readdirSync("/proc").filter(name => /^[1-9]\d*$/.test(name)).map(Number) : [pid];
    return pids.flatMap(id => {
      try {
        const stat = readFileSync(`/proc/${id}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
        return [{ pid: id, parent: Number(fields[1]), group: Number(fields[2]), state: fields[0]!, birth: fields[19]! }];
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
        throw error;
      }
    });
  }
  const args = ["-o", "pid=,ppid=,pgid=,stat=,lstart=", ...(pid === undefined ? ["-A"] : ["-p", String(pid)])];
  const result = spawnSync("/bin/ps", args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" } });
  if (pid !== undefined && result.status === 1 && !result.stdout?.trim() && !result.stderr?.trim()) return [];
  if (result.status !== 0) throw result.error ?? new Error(`process census exited ${result.status}`);
  return result.stdout.trim().split("\n").filter(Boolean).map(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!row) throw new Error("unreadable process census row");
    return { pid: Number(row[1]), parent: Number(row[2]), group: Number(row[3]), state: row[4]!, birth: row[5]!.trim() };
  });
}

const sameOracleProcess = (previous: OracleProcess | undefined, current: OracleProcess) =>
  !!previous?.birth && previous.birth === current.birth;

/** A private ledger per shell. A surviving group member can anchor a recorded leaderless group.
 * Neither the token nor a numeric pid/pgid surviving on its own confers signal authority. */
class OracleTree {
  private readonly owned = new Map<number, OracleProcess>();
  private readonly groups = new Map<number, OracleProcess>();
  private unreadable = new Set<number>();
  private unprovedGroupMembers: OracleProcess[] = [];
  private censusError?: string;
  private readonly signalErrors = new Map<number, string>();
  /** A cleanup asks about each process several times, and nothing else happens meanwhile: its questions share one long wait. */
  private patientUntil?: number;

  constructor(private readonly root: number) {
    try {
      const [child] = oracleProcesses(root);
      if (child?.parent === process.pid && this.record(child) && child.group === root) this.groups.set(root, child);
    } catch (error) { this.censusError = String(error); this.unreadable.add(root); }
  }

  private patience(): number {
    return this.patientUntil === undefined ? PROCESS_LIST_MS : Math.min(PROCESS_LIST_MS, Math.max(1_000, Math.ceil(this.patientUntil - performance.now())));
  }

  private record(row: OracleProcess): boolean {
    if (!row.birth) { this.unreadable.add(row.pid); return false; }
    this.unreadable.delete(row.pid);
    this.owned.set(row.pid, row);
    return true;
  }

  census(ancestry = true): OracleProcess[] {
    try {
      const rows = oracleProcesses(undefined, this.patience()).filter(row => !row.state.startsWith("Z"));
      const current = new Map(rows.map(row => [row.pid, row]));
      this.unreadable = new Set([...this.unreadable].filter(pid => current.has(pid)));
      for (const [pid, previous] of this.owned) {
        const row = current.get(pid);
        if (!row || (row.birth && !sameOracleProcess(previous, row))) this.owned.delete(pid);
      }
      const admitted = new Map<number, OracleProcess>();
      const anchoredGroups = new Set<number>();
      const unprovedGroups = new Set<number>();
      for (const [group, recorded] of this.groups) {
        const leader = current.get(group);
        const members = rows.filter(row => row.group === group);
        if (leader?.birth && !sameOracleProcess(recorded, leader)) {
          this.groups.delete(group); // a different group now owns this address
        } else if ((leader && sameOracleProcess(recorded, leader) && leader.group === group)
          || members.some(row => this.owned.get(row.pid)?.group === group && sameOracleProcess(this.owned.get(row.pid), row))) {
          anchoredGroups.add(group);
        } else if (members.length) {
          unprovedGroups.add(group);
        } else {
          this.groups.delete(group);
        }
      }
      this.unprovedGroupMembers = rows.filter(row => unprovedGroups.has(row.group));
      const children = new Map<number, OracleProcess[]>();
      const queue: OracleProcess[] = [];
      for (const row of rows) {
        const previous = this.owned.get(row.pid);
        if (previous && !row.birth) this.unreadable.add(row.pid);
        if (sameOracleProcess(previous, row) || anchoredGroups.has(row.group)) queue.push(row);
        if (ancestry) {
          const siblings = children.get(row.parent) ?? [];
          siblings.push(row);
          children.set(row.parent, siblings);
        }
      }
      for (const row of queue) {
        if (admitted.has(row.pid)) continue;
        admitted.set(row.pid, row);
        if (!this.record(row)) continue;
        if (row.pid === row.group) this.groups.set(row.group, row);
        if (ancestry) queue.push(...(children.get(row.pid) ?? []));
      }
      return [...admitted.values()].filter(row => row.birth);
    } catch (error) {
      this.censusError = String(error);
      return [...this.owned.values()];
    }
  }

  private current(row: OracleProcess): OracleProcess | undefined {
    try {
      const [live] = oracleProcesses(row.pid, this.patience());
      if (live && !live.birth) { this.unreadable.add(row.pid); return undefined; }
      this.unreadable.delete(row.pid);
      if (!live || live.state.startsWith("Z")) return undefined;
      return sameOracleProcess(row, live) ? live : undefined;
    } catch (error) {
      this.censusError = String(error);
      this.unreadable.add(row.pid);
      return undefined;
    }
  }

  private signal(row: OracleProcess, signal: NodeJS.Signals, group?: number): boolean {
    const live = this.current(row);
    if (!live || (group !== undefined && live.group !== group)) return false;
    try { process.kill(row.pid, signal); return true; }
    catch (error) {
      if (signal === "SIGKILL" && (error as NodeJS.ErrnoException).code !== "ESRCH") {
        this.signalErrors.set(row.pid, String(error));
      }
      return false;
    }
  }

  /** For a process that this cleanup stopped, when the machine no longer says whose number that is. A stopped process does not
   * end by itself, so the number still is its own; without a signal it would stay stopped for good. */
  private signalStopped(pid: number, signal: NodeJS.Signals): boolean {
    if (!this.unreadable.has(pid)) return false;
    try { process.kill(pid, signal); return true; } catch { return false; }
  }

  /** Preserve the ordinary pipe grace: only members of the shell's own group are reaped here. */
  drainGroup(): boolean {
    let reaped = false;
    this.patientUntil = performance.now() + CLEANUP_LISTS_MS;
    for (const row of this.census().filter(row => row.group === this.root)) {
      reaped = this.signal(row, "SIGKILL", this.root) || reaped;
    }
    return reaped;
  }

  async stop(): Promise<{ survivors: { pid: number; birth?: string }[]; error?: string }> {
    // Census while the root still lives, before the first signal. Subsequent passes may add
    // members of recorded groups, but do not use parentage to enlarge the kill set.
    this.patientUntil = performance.now() + CLEANUP_LISTS_MS;
    const frozen = new Map<number, string>();
    const failed = new Set<number>();
    let targets = this.census();
    const deadline = performance.now() + ORACLE_REAP_MS;
    for (;;) {
      const fresh = targets.filter(row => frozen.get(row.pid) !== row.birth && !failed.has(row.pid));
      if (!fresh.length || performance.now() >= deadline) break;
      for (const row of fresh) {
        if (this.signal(row, "SIGSTOP")) frozen.set(row.pid, row.birth);
        else failed.add(row.pid);
      }
      targets = this.census(false);
    }
    // Include anything frozen before a failed or incomplete census.
    for (const row of this.owned.values()) {
      const stopped = frozen.get(row.pid) === row.birth;
      if (this.signal(row, "SIGKILL") || (stopped && this.signalStopped(row.pid, "SIGKILL"))) continue;
      // A denied kill can leave a stopped process. Resume it so it can finish in its own time.
      if (stopped && !this.signal(row, "SIGCONT")) this.signalStopped(row.pid, "SIGCONT");
    }
    let left: number[];
    for (;;) {
      left = this.census(false).filter(row => this.current(row)).map(row => row.pid);
      if (!left.length || performance.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const survivors = new Map(this.unprovedGroupMembers.map(row => [row.pid, { pid: row.pid, birth: row.birth || undefined }]));
    for (const pid of [...left, ...this.unreadable]) survivors.set(pid, { pid, birth: this.owned.get(pid)?.birth });
    const errors = new Set([this.censusError, ...[...survivors.keys()].map(pid => this.signalErrors.get(pid))]);
    return { survivors: [...survivors.values()], error: [...errors].filter(Boolean).join("\n") || undefined };
  }
}

// stdin "ignore": same class as HARD-05 / SubprocessDriver — never leave an open pipe a child can block on
// (pi -p / codex exec wait for stdin EOF). timedOut distinguishes SIGKILL-timeout from a real nonzero exit.
export type GateInvocationRole = "scripted" | "discovery" | "first-pass" | "continuation-discovery" | "continuation";

export interface AdmittedGateInvocation {
  readonly closeKey?: string;
  readonly jobKey?: string;
  readonly verificationJobId?: string;
  readonly parentNonce?: string;
  readonly invocationId: string;
  readonly nonce: string;
  readonly gate: string;
  readonly role: GateInvocationRole;
  readonly configuredCommand: string;
  readonly actualCommand: string;
  readonly cwd: string;
  readonly capacity: Readonly<RunCapacity>;
  /** In-process snapshot of the environment passed to spawn. */
  readonly env: Readonly<NodeJS.ProcessEnv>;
}

export interface GateInvocationHook {
  readonly closeKey?: string;
  readonly jobKey?: string;
  readonly requireQuiescence?: boolean;
  releaseGroup?(pid: number): void;
  /** Runs under admission. Return false to refuse, or return the checkout witness for both checks. */
  authorize(invocation: AdmittedGateInvocation): unknown;
  /** Synchronous so the check and spawn share the same turn. */
  checkOpening(invocation: AdmittedGateInvocation, witness: unknown): boolean | void;
  checkClosing(invocation: AdmittedGateInvocation, witness: unknown, measured?: GateInvocationClose): boolean | void | Promise<boolean | void>;
}

export interface GateInvocationClose {
  receipt: ShellReceipt;
  result: ShResult;
  quiescent: true;
}

const rawGit = new AsyncLocalStorage<boolean>();
export const withoutGitReplacements = <T>(run: () => T): T => rawGit.run(true, run);

/** The shell a candidate's commands get: `bash -c` with no startup file, whatever the operator's profile would add. */
const plainShell = new AsyncLocalStorage<boolean>();
export const withPlainShell = <T>(run: () => T): T => plainShell.run(true, run);
export const inPlainShell = (): boolean => plainShell.getStore() === true;

/** A detached group remains ours after the leader exits while the group still exists. */
async function awaitShellGroup(pid: number, release: () => void): Promise<void> {
  // The child has been waitpid-reaped. A new leader at that PID is a different group.
  try {
    process.kill(pid, 0);
    release();
    throw new Error("candidate shell group leader address was reused");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  for (let i = 0; i < 50; i++) {
    try { process.kill(-pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("candidate shell group did not retire");
}

export class GateInvocationRefusal extends Error {
  constructor(readonly step: "authorization" | "opening" | "closing", cause?: unknown) {
    super(`gate invocation ${step} refused`, { cause });
  }
}

export const gateInvocationId = (nonce: string, attempt: number): string =>
  attempt === 1 ? nonce : `${nonce}-attempt-${attempt}`;

async function checkInvocation<T>(step: "authorization" | "closing", check: () => T): Promise<Awaited<T>> {
  let result: Awaited<T>;
  try { result = await check(); }
  catch (error) { throw new GateInvocationRefusal(step, error); }
  if (result === false) throw new GateInvocationRefusal(step);
  return result;
}

export interface ShellOptions {
  /** Queue row 647: what the shell gets for the command, the same parts one by one (command-parts.ts). The command stays the name of
   * this run: in its lease, its admission and its receipts. */
  runs?: string;
  /** tickmarkr's own look at the machine, such as `ps`. It runs no code of the project, so Git is not asked for Python files (queue row 113). */
  looksOnly?: true;
  gateInvocation?: {
    hook: GateInvocationHook;
    nonce: string;
    gate: string;
    role: GateInvocationRole;
    configuredCommand: string;
  };
  env?: NodeJS.ProcessEnv;
  oracleToken?: string;
  /** Manifest discovery lists files without executing tests, so it needs no command lease. */
  unleased?: boolean;
  signal?: AbortSignal;
  onSpawn?: (pid: number | undefined) => void;
  /** Row 364; D-2185 add.3: a consult's silence clock observes bytes on either pipe. */
  onOutput?: () => void;
  onTimeout?: () => void;
  /** Check a runner's own deadline before the command ceiling sends its signal. */
  deadlineCheckMs?: number;
  onDeadlineCheck?: (clock: HostClock, atCeiling: boolean, gap?: HostInterruption) => number | void;
  onHostInterruption?: (gap: HostInterruption) => void;
  onExit?: () => void;
  /** Independent of the legacy pid callback; started means the child emitted spawn. */
  onReceipt?: (receipt: ShellReceipt) => void;
  /** Called once per invocation (1-based), including each pre-spawn retry. */
  receiptAttribution?: (invocation: number) => CommandReceiptAttribution;
  /** Queue row 142: also keep stdout as raw bytes (ShResult.stdoutBytes); only shGit's byte readers opt in. */
  bytes?: boolean;
  /** D-2174 (queue row 274): a seat shell's identity check. When set, the shell's own backstop, abort, fallback and
   * post-exit signals are each sent only after it confirms the leader still bears the identity recorded at spawn, and a
   * refused post-exit reap drains the pipes instead. Ordinary shells leave it unset and signal as before. */
  ownsLeader?: (pid: number) => Promise<boolean>;
  /** D-2174 (queue row 267): the seat role this shell's child carries as its marker; unset, an inherited marker is stripped.
   * Queue row 371 (D-2186): scope is the scope drafting launch's role. */
  seat?: "judge" | "review" | "consult" | "scope";
  /** Queue row 340 (D-2180): this shell launches an agent CLI. Like a seat it drops the host control vars (herdr, Orca
   * and the hc pair plus HC_SCOPE) from its child copy, but sets no seat marker. Non-agent shells keep them. */
  agent?: boolean;
}

/** Shared command seam, including invocation-bound manifested runners. A PAYLOAD entry: its children keep the
 * operator's git config (hooks, fsmonitor) and get no checkout pin — ownership follows the entry, never `login`
 * or the command text. tickmarkr's own git goes through shGit/shGitOk. */
export function shell(cmd: string, cwd: string, timeoutMs: number, login = false, options: ShellOptions = {}): Promise<ShResult> {
  return shellEntry(cmd, cwd, timeoutMs, login, options, undefined);
}

/**
 * v2.6.8 T2: what an OWN-GIT caller declares at its call site — never inferred from the command text. Every own-git
 * child in a linked checkout keeps the path pin and the ref-store pin; `createsWorktree` is the worktree capability the
 * branch-creating call sites declare, and addDetachedWorktree is the detached one (see OwnGitCapability and ownGitPin).
 */
export type OwnGitOptions = OwnGitCapability;

function shellEntry(cmd: string, cwd: string, timeoutMs: number, login: boolean, options: ShellOptions, ownGit: OwnGitOptions | DetachedAddCapability | TrustedStoreCapability | undefined): Promise<ShResult> {
  const inherited = executionSignal();
  const signal = inherited && options.signal ? AbortSignal.any([inherited, options.signal]) : inherited ?? options.signal;
  let attribution: CommandReceiptAttribution | undefined;
  let confirmedStart = false;
  let terminal = false;
  let activePid: number | undefined;
  let activeInvocation: symbol | undefined;
  const begin = (invocation: number) => {
    attribution = options.receiptAttribution?.(invocation);
    confirmedStart = false;
    terminal = false;
  };
  const emit = (receipt: Omit<ShellReceipt, "attribution" | "confirmedStart">) => {
    if (terminal) return;
    if (receipt.outcome === "started") {
      confirmedStart = true;
      activePid = receipt.pid;
      if (activePid !== undefined) {
        activeInvocation = Symbol("shell invocation");
        activeShells.set(activePid, { startedMs: Date.now(), invocation: activeInvocation,
          ...(process.platform === "linux" ? { identity: linuxIdentity(activePid) ?? null } : {}) });
      }
    } else {
      terminal = true;
      if (activePid !== undefined && activeShells.get(activePid)?.invocation === activeInvocation) activeShells.delete(activePid);
      activePid = undefined;
    }
    observeVerificationReceipt({ ...receipt, confirmedStart });
    // Observational callbacks must not change process cleanup, retries or cancellation.
    try { options.onReceipt?.({ ...receipt, confirmedStart, ...(attribution ? { attribution: { ...attribution } } : {}) }); }
    catch { /* receipt sinks are observational */ }
  };
  const checkAbort = () => {
    if (signal?.aborted) emit({ outcome: "cancelled", exitCode: null, signal: null });
    signal?.throwIfAborted();
  };
  begin(1);
  checkAbort();
  const run = () => executeShell(cmd, cwd, timeoutMs, login, { ...options, signal }, { begin, emit, checkAbort }, ownGit);
  return (options.unleased ? run() : withCommandLease(cmd, run))
    .then((result) => {
      // Row 607: the user's stop killed it, or came just after. Its exit is no answer to anybody, and least of all a red one.
      if (inherited?.reason instanceof Stopped) throw inherited.reason;
      return result;
    })
    .catch((error: unknown) => {
      if (signal?.aborted && !(error instanceof GateInvocationRefusal)) emit({ outcome: "cancelled", exitCode: null, signal: null });
      throw error;
    });
}

interface ShellObservation {
  begin: (invocation: number) => void;
  emit: (receipt: Omit<ShellReceipt, "attribution" | "confirmedStart">) => void;
  checkAbort: () => void;
}

/** D-2187 add.586 (GHSA-2): consume the entire command, accepting only bare words and the exact
 * single-quoted form produced by shq. Callers must still shq dynamic arguments for the bash path. */
export function parseOwnGitArgv(cmd: string): string[] | undefined {
  // In Unicode mode a valid surrogate pair is one scalar outside the surrogate range.
  if (!cmd.startsWith("git") || /[\0\r\n\u2028\u2029\uD800-\uDFFF]/u.test(cmd)) return undefined;
  const argv: string[] = [];
  // Each token includes its one separating space. Within quotes only '\'' interrupts the literal bytes.
  const token = / (?:([A-Za-z0-9._/:=@^+-]+)|'([^']*(?:'\\''[^']*)*)')/y;
  token.lastIndex = 3;
  while (token.lastIndex < cmd.length) {
    const match = token.exec(cmd);
    if (!match) return undefined;
    argv.push(match[1] ?? match[2]!.replaceAll("'\\''", "'"));
  }
  return argv;
}

function directGitEnvironment(env: NodeJS.ProcessEnv): boolean {
  return env.BASH_ENV === undefined && env.ENV === undefined &&
    env.SHELLOPTS === undefined && env.BASHOPTS === undefined &&
    !Object.keys(env).some(key => key.startsWith("BASH_FUNC_")) &&
    env.PATH !== undefined && env.PATH.split(delimiter).every(isAbsolute);
}

function executeShell(cmd: string, cwd: string, timeoutMs: number, login: boolean, options: ShellOptions, observation: ShellObservation, ownGit: OwnGitOptions | DetachedAddCapability | TrustedStoreCapability | undefined): Promise<ShResult> {
  observation.checkAbort();
  // OBS-74: scrub tickmarkr's own routing env seams from every child — a daemon carrying
  // TICKMARKR_QUALITY leaked it into baseline/gate/tip-verify children, turning a dogfood
  // repo's route() tests red inside the gates. Scrub a copy at this one choke point so
  // children are hermetic by construction; the daemon's own process.env stays unchanged.
  // v2.6.7 T4 (E1) / v2.6.8 T2: tickmarkr's OWN git children (shGit/shGitOk) run with core.fsmonitor=false and
  // an inert hooksPath whatever the repository or inherited GIT_CONFIG_* say; payload children keep the
  // operator's config. Every other parent, capability and explicit value survives.
  const payloadEnv = verificationJobEnvironment(repositoryLeaseEnvironment(commandLeaseEnvironment(options.env ?? process.env)));
  const sealed = ownGit ? protectedGitEnv(payloadEnv) : payloadEnv;
  // Queue row 367 (D-2187 add.21 (2)): an agent or seat child — or a probe handed an agentEnv() copy — never receives the
  // Artificial Analysis key, neither from this environment nor from a startup file its shell sources; payloads keep it.
  const agentChild = Boolean(options.seat || options.agent) || isAgentEnv(options.env);
  const env = agentChild ? agentEnv(sealed) : sealed;
  if (options.oracleToken) env[ORACLE_TOKEN_ENV] = options.oracleToken;
  const requireQuiescence = options.gateInvocation?.hook.requireQuiescence === true;
  const plain = requireQuiescence || inPlainShell();
  if (rawGit.getStore() || plain) {
    env.GIT_NO_REPLACE_OBJECTS = "1";
    // Startup files can override the sealed environment before the configured command begins.
    delete env.BASH_ENV;
    delete env.ENV;
  }
  for (const k of ROUTING_ENV_SEAMS) delete env[k];
  // Queue row 193 (D-2102 add.1): no gate or agent child inherits the launching agent session's host variables.
  for (const k of HOST_SESSION_VARS) delete env[k];
  // D-2174: an inherited seat marker never reaches a child; only a seat launch names its own role.
  delete env[SEAT_MARKER_ENV];
  if (options.seat) env[SEAT_MARKER_ENV] = options.seat;
  // Queue row 340 (D-2180): an agent or seat child never inherits the caller's host addressing, so it cannot act as ORCH,
  // type into it or become its child. Ordinary shells (gate payloads, the hc client) keep it: removing the hc pair there
  // would redirect a non-default session to the default core.
  if (options.seat || options.agent) for (const k of HERDR_CONTROL_VARS) delete env[k];
  // A run freezes the operator override and cores at startup; admission can lower the round cap.
  env[FORK_CAP_ENV] = verificationBudget.getStore()
    ? String(resolvedCapacity().forkCap)
    : env[FORK_CAP_ENV] ?? resolvedForkCap();
  Object.assign(env, workerLimits(env[FORK_CAP_ENV], env));
  if (!ownGit && !options.looksOnly) Object.assign(env, pythonCheckoutEnv(cwd, gitSync, env));
  // OBS-854: descendants can leave the checkout (nested fixture suites do), so cwd alone cannot
  // attribute them. Every daemon shell exports the daemon pid as their durable parentage marker.
  env[SUITE_PARENT_ENV] = String(process.pid);
  // A2: on Darwin a Node child's title writes stay in JavaScript (title-environment.ts); runnerInputsHash
  // hashes this same effective NODE_OPTIONS, so a verdict is only reused under the identical mode. Native
  // mode is applied too: it drops a preload a nested shell inherited from its parent (unset when that was all).
  const { nodeOptions } = titleEnvironment(env);
  if (nodeOptions === undefined) delete env.NODE_OPTIONS; else env.NODE_OPTIONS = nodeOptions;
  // T7: the capacity every result of this shell carries, read HERE — off the environment the child
  // is about to receive, after the precedence above has settled. An operator export is already in
  // `env`, so what gets recorded is the operator's number, which is the case a release was re-taken
  // for; re-deriving the run's own budget after the command returned would stamp a cap no child ran
  // under. `Number` of an unparseable export is NaN, which every reader treats as malformed and
  // therefore fails closed — the honest direction when the cap in play cannot be stated.
  const capacity: RunCapacity = { forkCap: Number(env[FORK_CAP_ENV]), cores: resolvedCapacity().cores };
  // v2.6.8 T2: the pin's post-exit recheck for the attempt that actually ran its child, and its ref view's release.
  let recheck: (() => void) | undefined, release: (() => void) | undefined, unview: ((text: string) => string) | undefined, store: string | undefined;
  let fallbackToBash = false;
  const attempt = async (n: number): Promise<ShResult | SpawnRefusal> => {
    // v2.6.7 T4: the trust check runs before EVERY spawn attempt (retries included) and caches nothing — a
    // seat can rewrite its gitdir's commondir/config.worktree between any two calls. A refusal names the file.
    // v2.6.8 T2 (P3): an own-git attempt in a linked checkout also pins its child (config, objects and the ref store)
    // to the authority that check derived, and its result is refused when commondir changed before the child exited;
    // payloads get no pin. The command text never selects a pin.
    let childEnv = env;
    recheck = undefined; unview = undefined; store = undefined;
    try {
      const pin = ownGit ? ownGitPin(cwd, env, ownGit) : (assertGitTrust(cwd), undefined);
      if (pin) ({ env: childEnv, recheck, release, unview, store } = pin);
    } catch (error) {
      observation.emit({ outcome: "spawn-failed", exitCode: null, signal: null, error: String(error) });
      throw error;
    }
    const gitArgv = ownGit && !login && !agentChild && !fallbackToBash && directGitEnvironment(childEnv)
      ? parseOwnGitArgv(cmd) : undefined;
    const actualCommand = agentChild ? agentShellCommand(cmd) : cmd;
    const registration = options.gateInvocation;
    const hook = registration?.hook;
    let invocation: AdmittedGateInvocation | undefined;
    let witness: unknown;
    if (registration && hook) {
      invocation = Object.freeze({
        closeKey: hook.closeKey, jobKey: hook.jobKey, ...verificationInvocationContext(),
        invocationId: gateInvocationId(registration.nonce, n), nonce: registration.nonce,
        gate: registration.gate, role: registration.role, configuredCommand: registration.configuredCommand,
        actualCommand, cwd, capacity: Object.freeze({ ...capacity }), env: Object.freeze({ ...childEnv }),
      });
      const admitted = invocation;
      witness = await checkInvocation("authorization", () => hook.authorize(admitted));
      observation.checkAbort();
      // An authorization wait can outlast the payload checkout's first trust check.
      if (!ownGit) {
        try { assertGitTrust(cwd); }
        catch (error) { throw new GateInvocationRefusal("opening", error); }
      }
      let opening: boolean | void;
      try { opening = hook.checkOpening(admitted, witness); }
      catch (error) { throw new GateInvocationRefusal("opening", error); }
      if (opening !== undefined && opening !== true) throw new GateInvocationRefusal("opening");
      observation.checkAbort();
    }
    if (!hook || !invocation) return spawnAndWait(gitArgv, options.runs ?? actualCommand, childEnv);
    let measured: GateInvocationClose | undefined;
    try { return await spawnAndWait(gitArgv, options.runs ?? actualCommand, childEnv, close => { measured = close; }); }
    finally {
      const admitted = invocation;
      await checkInvocation("closing", () => hook.checkClosing(admitted, witness, measured));
    }
  };
  const spawnAndWait = (gitArgv: string[] | undefined, actualCommand: string, childEnv: NodeJS.ProcessEnv,
    measured?: (close: GateInvocationClose) => void) => new Promise<ShResult | SpawnRefusal>((resolve, reject) => {
    const startedAt = Date.now();
    let p: ReturnType<typeof spawn>;
    const gitLookupFailed = (code: string | undefined) => gitArgv !== undefined && (code === "ENOENT" || code === "EACCES");
    // The detached group lets a timeout reap descendants that still hold the output pipes.
    try {
      p = (spawnChild ?? spawn)(gitArgv ? "git" : "bash", gitArgv ?? [login && !plain ? "-lc" : "-c", actualCommand],
        { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      observation.emit({ outcome: "spawn-failed", exitCode: null, signal: null, error: String(error) });
      const e = error as NodeJS.ErrnoException;
      if (gitLookupFailed(e?.code)) { resolve({ refused: e }); return; }
      throw error;
    }
    const oracle = options.oracleToken && p.pid !== undefined ? new OracleTree(p.pid) : undefined;
    let tracker: NodeJS.Timeout | undefined;
    const track = (after: number) => {
      tracker = setTimeout(() => {
        const from = performance.now();
        oracle!.census();
        // A list that takes long would leave tickmarkr no time for anything else.
        const took = performance.now() - from;
        track(took < 1_000 ? Math.max(0, ORACLE_TRACK_MS - took) : took);
      }, after);
    };
    if (oracle) track(ORACLE_TRACK_MS);
    let cleanup: Promise<NonNullable<ShResult["oracleCleanup"]> | undefined> | undefined;
    const stopOracle = () => {
      if (!oracle || cleanup) return;
      clearTimeout(tracker);
      cleanup = (async () => {
        const { survivors, error: censusError } = await oracle.stop();
        let remaining = survivors.map(row => row.pid);
        let error = censusError;
        try { remaining = await finishOracleLease(cwd, options.oracleToken!, survivors, !!error); }
        catch (cause) { error = [error, String(cause)].filter(Boolean).join("\n"); }
        if (remaining.length || error) return { blockers: await describeLeaseBlockers(remaining), error };
        return undefined;
      })();
      void cleanup.then(() => {
        if (p.exitCode === null && p.signalCode === null) p.unref();
        boundDrain();
      }, reject);
    };
    let stdout = "", stderr = "";
    const stdoutChunks: Buffer[] = [];
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const outputEncoding = requireQuiescence ? [new TextDecoder("utf-8", { fatal: true }), new TextDecoder("utf-8", { fatal: true })] : [];
    let outputError = false;
    const checkEncoding = (stream: number, bytes?: Buffer) => {
      try { outputEncoding[stream]?.decode(bytes, { stream: bytes !== undefined }); }
      catch { outputError = true; }
    };
    let timeout: TimeoutObservation | undefined;
    let timedOut = false, reapedGroup = false, done = false, started = false, outputSeen = false;
    let reapError: string | undefined, exitedCode: number | undefined;
    let signalExit = false;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: string | undefined;
    let reapTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let group: Promise<void> | undefined;
    const beginGroupReap = () => {
      if (!requireQuiescence || !p.pid || group || exitedCode === undefined) return;
      group = awaitShellGroup(p.pid, () => options.gateInvocation?.hook.releaseGroup?.(p.pid!));
      void group.catch(() => {});
    };
    const finish = (code: number, err?: string) => {
      if (done) return;
      done = true;
      deadline.sample();
      deadline.stop();
      clearTimeout(tracker);
      clearTimeout(reapTimer);
      clearTimeout(drainTimer);
      options.signal?.removeEventListener("abort", abort);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      checkEncoding(0);
      checkEncoding(1);
      const receipt: ShellReceipt = {
        outcome: options.signal?.aborted ? "cancelled" : timedOut ? "timed-out" : spawnError ? "spawn-failed" : "completed",
        confirmedStart: started,
        pid: p.pid, exitCode: signalExit || spawnError ? null : code,
        signal: exitSignal, ...(spawnError ? { error: spawnError } : {}),
        durationMs: Date.now() - startedAt,
      };
      observation.emit(receipt);
      const result: ShResult = {
        code,
        ...(signalExit ? { signalExit: true } : {}),
        stdout,
        stderr: err ?? stderr,
        timedOut,
        ...(oracle && options.signal?.aborted ? { cancelled: true } : {}),
        durationMs: timeout?.wallMs ?? clock.wallMs,
        ...(clock.suspendedMs > 0 ? { activeDurationMs: clock.activeMs } : {}),
        ...(timeout ? { timeout } : {}),
        capacity,
        ...(options.bytes ? { stdoutBytes: Buffer.concat(stdoutChunks) } : {}),
        ...(reapedGroup ? { reapedGroup: true } : {}),
        ...(reapError ? { reapError } : {}),
      };
      if (cleanup) {
        void cleanup.then(report => resolve(report ? { ...result, oracleCleanup: report } : result), reject);
        return;
      }
      if (!requireQuiescence) { resolve(result); return; }
      beginGroupReap();
      void (group ?? Promise.resolve()).then(() => {
        if (group && p.pid) {
          try { options.gateInvocation?.hook.releaseGroup?.(p.pid); }
          catch (error) { reject(error); return; }
        }
        if (group && !reapError && !outputError) {
          measured?.({ receipt, result, quiescent: true });
        }
        resolve(result);
      }, error => reject(new GateInvocationRefusal("closing", error)));
    };
    // Escaped descendants can retain pipes even after the shell and its group are dead.
    const boundDrain = () => {
      if (!done && !drainTimer) drainTimer = setTimeout(() => {
        if (requireQuiescence) outputError = true;
        p.stdout?.destroy();
        p.stderr?.destroy();
        finish(exitedCode ?? 1);
      }, 100);
    };
    // D-2174 (queue row 274): a seat shell sends each signal only after rechecking its leader's spawn identity; an
    // ordinary shell sends it synchronously, exactly as before. `then` runs either way, signalled or refused.
    const guarded = (send: () => void, then?: () => void) => {
      if (!options.ownsLeader) { send(); then?.(); return; }
      void options.ownsLeader(p.pid!).then((own) => { if (own) send(); }, () => {}).then(then);
    };
    // A consult with its own watchdog journals from that watchdog. Other shells own their samples.
    const clock = new HostClock(options.onHostInterruption, !options.ownsLeader || !!options.onDeadlineCheck);
    const checkMs = options.deadlineCheckMs ?? HOST_DEADLINE_CHECK_MS;
    const deadline = pollHostDeadline(clock, Math.min(timeoutMs, checkMs), gap => {
      const remaining = timeoutMs - clock.activeMs;
      const nextCheck = options.onDeadlineCheck?.(clock, remaining <= 0, gap);
      if (options.signal?.aborted || done || exitedCode !== undefined) return;
      if (remaining > 0) return Math.min(remaining, checkMs, nextCheck ?? Infinity);
      timeout = clock.timeout(timeoutMs);
      timedOut = true;
      options.onTimeout?.();
      deadline.stop();
      if (oracle) { stopOracle(); return; }
      guarded(() => {
        try {
          process.kill(-p.pid!, "SIGKILL");
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== "ESRCH") {
            reapError ??= `${code ?? "kill"}: ${error instanceof Error ? error.message : String(error)}`;
          }
          guarded(() => p.kill("SIGKILL"));
          // A failed group kill can leave inherited pipes open forever; the command ceiling still wins.
          if (code !== "ESRCH") finish(exitedCode ?? 1);
        }
      }, boundDrain);
    });
    const abort = () => {
      deadline.stop();
      if (oracle) { stopOracle(); return; }
      guarded(() => { try { process.kill(-p.pid!, "SIGKILL"); } catch { guarded(() => p.kill("SIGKILL")); } }, boundDrain);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    try { registerRepositoryChild(p.pid); }
    catch (error) {
      // Unguarded even for a seat: this runs in the spawn's own tick, before the child can be reaped and its pid reused.
      if (oracle) stopOracle();
      else try { process.kill(-p.pid!, "SIGKILL"); } catch { p.kill("SIGKILL"); }
      spawnError = String(error);
    }
    observeVerificationSpawn(p.pid);
    options.onSpawn?.(p.pid);
    if (options.signal?.aborted) abort();
    p.on("spawn", () => { started = true; observation.emit({ outcome: "started", pid: p.pid }); }); // the command exists from here on — never retryable past it
    // OBS-716: one stateful decoder per stream carries an incomplete UTF-8 sequence into that
    // stream's next pipe chunk; decoding each chunk through string concatenation corrupts bytes at
    // kernel-chosen boundaries. A deterministic fixture proves this decoder correct rather than
    // proving every caller byte-safe: real chunk boundaries are the kernel's to choose, so timing
    // still decides whether a chunk-local decoder exposes the defect in any particular run.
    p.stdout!.on("data", (d) => {
      checkEncoding(0, d);
      if (d.length > 0) outputSeen = true;
      if (d.length > 0) options.onOutput?.();
      if (options.bytes) stdoutChunks.push(d);
      stdout += stdoutDecoder.write(d);
    });
    p.stderr!.on("data", (d) => {
      checkEncoding(1, d);
      if (d.length > 0) outputSeen = true;
      if (d.length > 0) options.onOutput?.();
      stderr += stderrDecoder.write(d);
    });
    p.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = String(e);
      if (!done && !started && !outputSeen && (e.code === RETRYABLE_SPAWN_CODE || gitLookupFailed(e.code))) {
        done = true;
        deadline.stop();
        clearTimeout(tracker);
        options.signal?.removeEventListener("abort", abort);
        observation.emit({ outcome: "spawn-failed", exitCode: null, signal: null, error: String(e), durationMs: Date.now() - startedAt });
        resolve({ refused: e });
        return;
      }
      finish(127, String(e));
    });
    p.on("close", (code, signal) => { signalExit = code === null; exitSignal = signal; finish(code ?? 1); });
    // "close" waits for stdio to drain. Once bash exits normally, give descendants a bounded grace
    // to exit with it; a survivor still in bash's detached group is then reaped so its inherited pipe
    // cannot hold this promise until the command ceiling. A real timeout wins first and is never
    // reclassified as a grace reap.
    p.on("exit", (code, signal) => {
      exitSignal = signal;
      signalExit = code === null;
      exitedCode = code ?? 1;
      deadline.sample();
      deadline.stop();
      options.onExit?.();
      if (oracle && (signal !== null || (code !== null && signalExitName(code)))) {
        stopOracle();
        return;
      }
      if (requireQuiescence) {
        beginGroupReap();
        if (group) void group.then(boundDrain, boundDrain);
        return;
      }
      // Allow a short pipe drain after killing, bounded even for an escaped descendant.
      if (timedOut) return;
      reapTimer = setTimeout(() => {
        if (done) return;
        if (oracle) {
          reapedGroup = oracle.drainGroup();
          boundDrain();
          return;
        }
        // A seat's leader has exited by now, so its group cannot be proven the seat's: the reap is refused and the
        // seat's pipes are drained rather than held to the backstop by a survivor (D-2174).
        guarded(() => {
          if (done) return;
          try {
            process.kill(-p.pid!, "SIGKILL");
            reapedGroup = true;
          } catch (error) {
            // ESRCH means the group closed in the grace race. Keep other errors in the result.
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code !== "ESRCH") reapError = `${code ?? "kill"}: ${error instanceof Error ? error.message : String(error)}`;
          }
        }, boundDrain);
      }, SHELL_REAP_GRACE_MS);
    });
  });
  return (async () => {
    const startedAt = Date.now();
    let forkRefusals = 0;
    for (let n = 1; ; n++) {
      if (n > 1) observation.begin(n);
      observation.checkAbort();
      let r: ShResult | SpawnRefusal;
      try { r = await attempt(n); } finally { release?.(); release = undefined; }
      if (!("refused" in r)) {
        try { recheck?.(); } catch (error) {
          // v2.6.8 T2: a raced worktree add already registered what it created in the trusted store; it is removed through
          // the trusted common directory this attempt derived, even while the caller's commondir stays hostile and even
          // when the execution budget expired meanwhile; a failed rollback rides on the refusal, never swallowed
          const rollback = ownGit && "rollback" in ownGit ? ownGit.rollback : undefined;
          if (rollback && store) await dropWorktree(store, rollback, timeoutMs).catch((failure: unknown) => { throw rollbackFailed(error, failure); });
          throw error;
        }
        return unview ? { ...r, stdout: unview(r.stdout), stderr: unview(r.stderr) } : r;
      }
      // Give bash its original command for its own lookup and diagnostic. The next attempt takes a fresh pin.
      if (r.refused.code !== RETRYABLE_SPAWN_CODE) { fallbackToBash = true; continue; }
      // Bounded, and the bound is what makes a persisting shortage a REPORTED failure rather than a
      // wedged daemon: past it the caller gets the refusal's own text under exit 127, as before.
      if (++forkRefusals >= SPAWN_ATTEMPT_LIMIT) {
        return { code: 127, stdout: "", stderr: String(r.refused), durationMs: Date.now() - startedAt, capacity };
      }
      await new Promise((wake) => setTimeout(wake, SPAWN_RETRY_BACKOFF_MS * forkRefusals));
    }
  })();
}

export function sh(cmd: string, cwd: string, timeoutMs = DEFAULT_SHELL_TIMEOUT_MS, options: ShellOptions = {}): Promise<ShResult> {
  return shell(cmd, cwd, timeoutMs, true, options);
}

// Git plumbing never needs an operator profile; skip login-shell startup and its side effects.
// v2.6.8 T2: the explicit OWN-GIT entry — forced inert hooks/fsmonitor and, in a linked checkout, the trusted-path and
// ref-store pin. Queue row 142: `bytes` is the one opt-in raw-stdout capture; every other caller's output is unchanged.
export function shGit(cmd: string, cwd: string, timeoutMs = DEFAULT_SHELL_TIMEOUT_MS, own: OwnGitOptions | TrustedStoreCapability = {}, options: Pick<ShellOptions, "bytes" | "signal"> = {}): Promise<ShResult> {
  return shellEntry(cmd, cwd, timeoutMs, false, options, own);
}

export async function shOk(cmd: string, cwd: string): Promise<string> {
  const r = await sh(cmd, cwd);
  if (r.code !== 0) throw new Error(`command failed (${r.code}): ${cmd}\n${r.stderr || r.stdout}`);
  return r.stdout;
}

export async function shGitOk(cmd: string, cwd: string, own: OwnGitOptions = {}): Promise<string> {
  const r = await shGit(cmd, cwd, DEFAULT_SHELL_TIMEOUT_MS, own);
  if (r.code !== 0) throw new Error(`command failed (${r.code}): ${cmd}\n${r.stderr || r.stdout}`);
  return r.stdout;
}

/**
 * Queue row 2 item b (D-1042, D-2112, D-2114): the SYNCHRONOUS own-git entry for operator commands — argv, no shell.
 * It applies what shGit's own-git entry applies, from the same sources: the uncached trust check and, in a linked
 * checkout, ownGitPin's pin, post-exit recheck and ref-view release, each derived from `dir` — the directory git
 * targets (a site's -C directory), never the caller's cwd — and protectedGitEnv's forced core.fsmonitor=false and
 * inert core.hooksPath appended last. A trust refusal throws GitTrustRefusal naming the path (before the spawn, or
 * after it for a commondir changed while the child ran); every other outcome is spawnSync's own result, so a caller's
 * fail-open answer for an ordinary git failure is unchanged.
 */
export function gitSync(dir: string, args: readonly string[], { env = process.env }: { env?: NodeJS.ProcessEnv } = {}): SpawnSyncReturns<string> {
  const forced = protectedGitEnv(rawGit.getStore() ? { ...env, GIT_NO_REPLACE_OBJECTS: "1" } : env);
  const pin = ownGitPin(dir, forced);
  try {
    const r = spawnSync("git", args, { cwd: dir, env: pin?.env ?? forced, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
    pin?.recheck();
    return pin && typeof r.stdout === "string" ? { ...r, stdout: pin.unview(r.stdout), stderr: pin.unview(r.stderr) } : r;
  } finally { pin?.release(); }
}

/** Raw object/index plumbing at the synchronous candidate witness boundary. */
export function rawGitBytes(dir: string, args: readonly string[]): Buffer {
  const forced = protectedGitEnv({ ...process.env, GIT_NO_REPLACE_OBJECTS: "1" });
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"]) delete forced[key];
  const pin = ownGitPin(dir, forced);
  try {
    const result = spawnSync("git", ["--no-replace-objects", ...args], {
      cwd: dir, env: pin?.env ?? forced, timeout: 30_000, maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"],
    });
    pin?.recheck();
    if (result.status !== 0) throw new Error(`raw git ${args[0]} failed: ${result.error ?? result.stderr}`);
    return result.stdout;
  } finally { pin?.release(); }
}

// Queue row 223 (D-2118): one process-wide administration queue; recreation and rollback retain
// their caller's hold, including trust rechecks and branch restoration, without queuing behind it.
let worktreeAdminTail: Promise<void> = Promise.resolve();
const worktreeAdminHold = new AsyncLocalStorage<boolean>();
async function withWorktreeAdmin<T>(operation: () => Promise<T>): Promise<T> {
  if (worktreeAdminHold.getStore()) return operation();
  const prior = worktreeAdminTail;
  let release!: () => void;
  worktreeAdminTail = new Promise<void>((done) => { release = done; });
  await prior;
  try { return await worktreeAdminHold.run(true, operation); }
  finally { release(); }
}

/** Queue row 223 (D-2118): git could not read a sibling's partially written admin file during add. */
export class WorktreeAdminRaceError extends Error {
  constructor(readonly evidence: string) {
    super(`worktree add encountered a sibling admin read race (queue row 223, D-2118): ${evidence}`);
    this.name = "WorktreeAdminRaceError";
  }
}

/** Another task's worktree was being made or removed while git went through all of them. */
export const siblingAdminReadFailed = (stderr: string): boolean => {
  for (const line of stderr.split("\n")) {
    const read = /^(?:fatal: |error: )?failed to read (?:'([^'\r\n]+)'|"([^"\r\n]+)"|([^:\r\n]+))(?::|$)/.exec(line);
    if (read && /(?:^|\/)worktrees\/[^/\r\n]+\/(?:commondir|gitdir|HEAD|locked)$/.test(read[1] ?? read[2] ?? read[3]!)) return true;
  }
  return false;
};

/**
 * v2.6.8 T2: the DETACHED worktree capability, declared by calling it (the daemon's baseline recapture and standalone
 * verify's base worktree). Under the ref-store pin git stubs a detached add's new HEAD as `ref: refs/heads/.invalid`
 * and checks out nothing, and no own-git step ever runs unpinned instead: the commit-ish is resolved to an object id in
 * `cwd`'s checkout (HEAD and branch names read the trusted store), the checkout is added `--no-checkout --detach` at
 * that id (its ref store pinned to the trusted common directory, see DetachedAddCapability), and then — pinned to the
 * NEW checkout's own authority — its HEAD is written as that id, git's `refs/heads/.invalid` stub ref is deleted and the
 * checkout is populated.
 * A step raced by a commondir change is refused by name before the next one runs, and what the add created is rolled
 * back through the trusted common directory derived here once (dropWorktree), even while that commondir stays hostile.
 */
export async function addDetachedWorktree(cwd: string, dir: string, commitish: string, timeoutMs = DEFAULT_SHELL_TIMEOUT_MS,
  { logHead = false, signal }: { logHead?: boolean; signal?: AbortSignal } = {}): Promise<ShResult> {
  return withWorktreeAdmin(() => addDetachedWorktreeHeld(cwd, dir, commitish, timeoutMs, logHead, signal));
}

async function addDetachedWorktreeHeld(cwd: string, dir: string, commitish: string, timeoutMs: number, logHead: boolean, signal?: AbortSignal): Promise<ShResult> {
  requireDiskSpace(dir, "detached");
  // 2.8.1 T1 (ANL-023 §7.1): `logHead` writes the new checkout's HEAD reflog whatever the repository's
  // core.logAllRefUpdates says, so a later HEAD move by any command is appended to an established witness.
  const git = logHead ? "git -c core.logAllRefUpdates=always" : "git";
  // the authority this operation keeps, rollback included: derived once from the trusted layout, never a commondir
  const store = trustedCommonDir(cwd);
  const resolved = await shGit(`git rev-parse --verify --end-of-options ${shq(`${commitish}^{commit}`)}`, cwd, timeoutMs, {}, { signal });
  if (resolved.code !== 0) return resolved;
  const oid = resolved.stdout.trim();
  // under a ref payload git also resolves its new-HEAD stub into a shared refs/heads/.invalid; it is deleted again
  const rollback: WorktreeRollback = { dir, branch: { name: ".invalid" } };
  const added = await shellEntry(`${git} worktree add --no-checkout --detach ${shq(dir)} ${shq(oid)}`, cwd, timeoutMs, false, { signal }, { createsWorktree: "detached", rollback });
  if (added.code !== 0) return added;
  let repaired: ShResult;
  try {
    repaired = await shGit(`${git} update-ref --no-deref HEAD ${shq(oid)} && ${git} update-ref -d refs/heads/.invalid && ${git} reset -q --hard --no-recurse-submodules`, dir, timeoutMs, {}, { signal });
  } catch (error) { await dropWorktree(store, rollback, timeoutMs).catch((failure: unknown) => { throw rollbackFailed(error, failure); }); throw error; }
  if (repaired.code !== 0) await dropWorktree(store, rollback, timeoutMs);
  return repaired;
}

/**
 * 2.8.1 T1 (ANL-023 §7.1): the reflog witness W(dir, ref) — read-only, the newest entry first. It is valid for a commit
 * x only when the exit is 0, at least one line came back and the first is x: exit 0 with no lines is git's answer for
 * a missing or unreadable log, so an empty witness is a refusal, never an accepted empty.
 */
export async function reflogWitness(dir: string, ref: string): Promise<{ code: number; lines: string[] }> {
  const r = await shGit(`git reflog show --no-abbrev --format=%H ${shq(ref)}`, dir);
  return { code: r.code, lines: r.stdout.split("\n").map((line) => line.trim()).filter(Boolean) };
}

/** A failed rollback is never swallowed: it rides on the error the operation already throws (a refusal stays one). */
function rollbackFailed(error: unknown, failure: unknown): Error {
  const why = `; its rollback failed, so what it created may remain: ${failure instanceof Error ? failure.message : String(failure)}`;
  return error instanceof GitTrustRefusal ? new GitTrustRefusal(error.path, `${error.detail}${why}`, { cause: failure })
    : new AggregateError([error, failure], `${error instanceof Error ? error.message : String(error)}${why}`);
}

/**
 * Removes a checkout `dir` and its registration — and, when named, a branch the add created (deleted) or moved
 * (restored to `prior`) — through `store`, a trusted common directory derived from the layout (TrustedStoreCapability):
 * nothing here reads the caller's checkout, so it completes while that checkout's commondir is hostile. Cleanup only, so
 * it runs outside any execution budget (an expired one would refuse every step and leave what the add created), each
 * step bounded by `timeoutMs`; every step is tried, and any that failed is thrown, never swallowed.
 */
async function dropWorktree(store: string, { dir, branch }: WorktreeRollback, timeoutMs = DEFAULT_SHELL_TIMEOUT_MS): Promise<void> {
  return withWorktreeAdmin(() => dropWorktreeHeld(store, { dir, branch }, timeoutMs));
}

async function dropWorktreeHeld(store: string, { dir, branch }: WorktreeRollback, timeoutMs: number): Promise<void> {
  const failed = await withoutExecutionBudget(async () => {
    const run = async (cmd: string): Promise<string | undefined> => {
      try {
        const r = await shellEntry(cmd, store, timeoutMs, false, {}, { store });
        return r.code === 0 ? undefined : `${cmd} (${r.code}): ${(r.stderr || r.stdout).trim()}`;
      } catch (error) { return `${cmd}: ${String(error)}`; }
    };
    await run(`git worktree remove --force ${shq(dir)}`); // best-effort; the steps below decide
    const steps = [`rm -rf ${shq(dir)}`, "git worktree prune"];
    if (branch) {
      const ref = shq(`refs/heads/${branch.name}`);
      steps.push(branch.prior ? `git update-ref ${ref} ${shq(branch.prior)}` : `git update-ref -d ${ref}`);
    }
    const out: string[] = [];
    for (const cmd of steps) { const f = await run(cmd); if (f) out.push(f); }
    return out;
  });
  if (failed.length) throw new Error(`cleanup of ${dir} through ${store} failed: ${failed.join("; ")}`);
}

const NPM_DEPENDENCY_MANIFESTS = ["package.json", "package-lock.json", "npm-shrinkwrap.json"];
const NPM_DEPENDENCY_GROUPS = ["peerDependencies", "devDependencies", "dependencies", "optionalDependencies"] as const;

// Only the groups consumed by the install below matter in package.json; publishing metadata must
// not re-provision dependencies. Lockfiles still compare byte-for-byte, including untracked files.
export async function npmDependencyManifestChanged(cwd: string, baselineRef: string): Promise<boolean> {
  const lockfiles = NPM_DEPENDENCY_MANIFESTS.slice(1).map(shq).join(" ");
  const diff = await shGit(`git diff --quiet ${shq(baselineRef)} -- ${lockfiles}`, cwd);
  if (diff.code === 1) return true;
  if (diff.code !== 0) {
    throw new Error(`dependency manifest comparison failed (${diff.code}): ${diff.stderr || diff.stdout}`);
  }
  const untracked = await shGit(`git ls-files --others --exclude-standard -- ${NPM_DEPENDENCY_MANIFESTS.map(shq).join(" ")}`, cwd);
  if (untracked.code !== 0) {
    throw new Error(`dependency manifest comparison failed (${untracked.code}): ${untracked.stderr || untracked.stdout}`);
  }
  if (untracked.stdout.trim().length > 0) return true;
  const baseline = await shGit(`git show ${shq(`${baselineRef}:package.json`)}`, cwd);
  const manifestPath = join(cwd, "package.json");
  if (baseline.code !== 0) return existsSync(manifestPath);
  try {
    const before = JSON.parse(baseline.stdout) as Record<string, unknown>;
    const after = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    return NPM_DEPENDENCY_GROUPS.some((group) => !isDeepStrictEqual(before[group], after[group]));
  } catch { return true; }
}

interface NpmDependencyLock {
  lockfileVersion?: number;
  packages?: Record<string, { name?: string; version?: string }>;
  dependencies?: Record<string, { name?: string; version?: string }>;
}

function npmDependencyLock(cwd: string): NpmDependencyLock | undefined {
  // npm gives shrinkwrap precedence even when package-lock.json contains a matching entry.
  for (const file of ["npm-shrinkwrap.json", "package-lock.json"]) {
    try {
      try { lstatSync(join(cwd, file)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const lock: unknown = JSON.parse(readFileSync(join(cwd, file), "utf8"));
      if (!lock || typeof lock !== "object" || Array.isArray(lock)) throw new Error("expected a JSON object");
      return lock as NpmDependencyLock;
    } catch (error) {
      throw new Error(`dependency install failed: ${file} unreadable — ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return undefined;
}

// npm reifies a worktree's node_modules symlink as a private directory, which makes a successful
// install disappear at worktree cleanup. Build positional specs from the attempt manifest so the
// daemon can install them at the main repo root (the provisioned link's target) without saving them
// into that baseline manifest. Pin registry specs only when npm would keep the attempt's locked
// version for that range or tag (aliases use their own range). Let npm read the repository lock
// to retain its transitive versions. `--no-save` leaves both root files untouched.
// `--install-links` packs file: dependencies before the attempt is removed.
export function npmDependencyInstallCommand(cwd: string): string {
  const manifestPath = join(cwd, "package.json");
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    : {};
  const lock = npmDependencyLock(cwd);
  const dependencies: Record<string, string> = {};
  for (const key of NPM_DEPENDENCY_GROUPS) {
    const group = manifest[key];
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    for (const [name, spec] of Object.entries(group)) {
      if (typeof spec === "string") dependencies[name] = spec;
    }
  }
  const specs = Object.entries(dependencies).map(([name, rawSpec]) => {
    let spec = rawSpec;
    if (spec.startsWith("file:")) spec = `file:${resolve(cwd, spec.slice("file:".length))}`;
    else if (spec.startsWith("./") || spec.startsWith("../")) spec = resolve(cwd, spec);
    else {
      const entry = lock?.lockfileVersion === 1 ? lock.dependencies?.[name]
        : lock?.lockfileVersion === 2 || lock?.lockfileVersion === 3 ? lock.packages?.[`node_modules/${name}`] : undefined;
      if (typeof entry?.version === "string") {
        if (spec.startsWith("npm:")) {
          const alias = spec.slice(4);
          const separator = alias.lastIndexOf("@");
          const packageName = separator > 0 ? alias.slice(0, separator) : alias;
          const range = separator > 0 ? alias.slice(separator + 1) || "*" : "*";
          // v1 records aliases in version itself; v2/v3 record the real package's name separately.
          const locked = entry.version.startsWith("npm:") ? entry.version.slice(entry.version.lastIndexOf("@") + 1) : entry.version;
          if (npmLockKeeps(range, locked)) {
            spec = entry.version.startsWith("npm:") ? entry.version : `npm:${entry.name ?? packageName}@${entry.version}`;
          }
        } else if (!/[:/\\]/.test(spec) && npmLockKeeps(spec, entry.version)) spec = entry.version;
      }
    }
    return shq(`${name}@${spec}`);
  });
  return [
    "npm install --no-save --no-audit --no-fund --install-links",
    ...specs,
  ].join(" ");
}

export async function gitHead(cwd: string): Promise<string> {
  return (await shGitOk("git rev-parse HEAD", cwd)).trim();
}

export const sanitizeBranch = (branch: string) => branch.replace(/[^\w.-]+/g, "-");

const sanitize = sanitizeBranch;

// OBS-49: macOS Spotlight skips any *.noindex directory, so worktree churn during gate bursts
// stops spawning mdworkers (9 mdworkers measured on an 18-core M5 Max at load-77). Accepted cost:
// CLI trust stores key on exact worktree paths (OBS-16), so each worktree re-prompts for trust
// once after this rename — the same one-time per-install cost as the v1.38 state-dir rename.
export const WORKTREES_DIR = "worktrees.noindex";

export const worktreePath = (repo: string, branch: string) =>
  join(tickmarkrDir(repo), WORKTREES_DIR, sanitize(branch));

/**
 * Queue row 240 (D-2138): remove only journaled task checkouts, after preserving their recovery tree.
 * There is no in-use check. Branches and recovery refs remain; a failed operation keeps the checkout.
 */
export async function cleanupRunWorktrees(
  repo: string,
  branch: string,
  opts: {
    removeTaskIds: string[];
    run: string;
    by: string;
    producer: (task: string) => PreserveProducer;
    append: (event: string, task: string | undefined, data: Record<string, unknown>) => void;
    failed: (data: Record<string, unknown>) => void;
    /** An explicit operator archive in addition to the working tree. */
    archiveIndex?: boolean;
    preflight?: (task: string, dir: string) => unknown;
    confirm?: (head: string, recovery: string | undefined, staged: string | undefined, task: string, dir: string) => void;
  },
): Promise<void> {
  for (const task of new Set(opts.removeTaskIds)) {
    const dir = worktreePath(repo, `${branch}--${task}`);
    if (!existsSync(dir)) continue;
    try {
      await opts.preflight?.(task, dir);
      const head = await gitHead(dir);
      const producer = opts.producer(task);
      const indexRef = opts.archiveIndex ? await archiveIndex(dir, head) : undefined;
      if (indexRef) opts.append("worktree-index-archived", task, { ref: indexRef, head, by: opts.by });
      let ref = await preserveWorktree(dir, producer, repo);
      if (!ref) {
        const merged = await shGit(`git merge-base --is-ancestor ${shq(head)} ${shq(`refs/heads/${branch}`)}`, repo);
        if (merged.code !== 0 && merged.code !== 1) throw new Error(merged.stderr || merged.stdout || "ancestry comparison failed");
        if (merged.code === 1) {
          ref = `refs/tickmarkr/preserved/${head}`;
          await pinRecoveryRef(repo, ref, head);
        }
      }
      // Queue row 240 (D-2138 add.4): a disposable preservation index never sees staged-only bytes.
      const staged = await shGit(`git diff-index --cached --name-only --diff-filter=ACMRT -z ${shq(ref ?? head)} --`, dir);
      if (staged.code !== 0) throw new Error(staged.stderr || "could not verify the checkout index");
      if (staged.stdout.length && !indexRef) {
        // A tracked edit in the worktree alone also differs from the real index.
        // Explicit cleanup proves that index is still HEAD, then verifies both trees byte by byte.
        const unchanged = opts.confirm && await shGit(`git diff-index --cached --quiet ${shq(head)} --`, dir);
        if (unchanged?.code !== 0) throw new Error("staged bytes are absent from the recovery tree");
      }
      if (ref) opts.append("worktree-preserved", task, { ref, ...producerFields(producer), by: opts.by });
      // Queue row 240 (D-2138): unlike rollback, a refused deletion must never fall through to rm -rf.
      await withWorktreeAdmin(() => {
        opts.confirm?.(head, ref, indexRef, task, dir);
        // Before the removal: resume carries the saved work forward from this row, so a cut must never lose it.
        if (ref) opts.append("worktree-removed", undefined, { task, dir, head, ref, by: opts.by });
        return shGitOk(`git worktree remove --force ${shq(dir)}`, repo);
      });
    } catch (error) {
      try { opts.failed({ run: opts.run, task, dir, error: error instanceof Error ? error.message : String(error) }); }
      catch { /* Queue row 240 (D-2138): cleanup never replaces the run's outcome, even with an unwritable journal. */ }
    }
  }
}


export async function resolveIntegrationBranch(_repo: string, branch: string): Promise<string> {
  return branch;
}

const resolveTaskBranch = async (repo: string, branch: string): Promise<string> => {
  const split = branch.lastIndexOf("--");
  if (split < 0) return branch;
  const integration = await resolveIntegrationBranch(repo, branch.slice(0, split));
  return `${integration}${branch.slice(split)}`;
};

/**
 * The attempt whose worker last wrote in a checkout, or explicit "unknown" when no worker launch is
 * on record for the current tree (gate-only recreations, standalone verify, legacy callers). The
 * label is what the preserve commit trailer and every `worktree-preserved`/refusal row carry, so a
 * preserved engine commit is never credited to whichever seat is dispatched next.
 */
export type PreserveProducer = { channel: string; attempt: number } | "unknown";
export const PRESERVE_PRODUCER_TRAILER = "Tickmarkr-Producer";
/** Subject of every engine preserve commit; only such commits are owned by their preserve row. */
export const PRESERVE_COMMIT_SUBJECT = "tickmarkr: preserve uncommitted worktree";
export const producerFields = (producer: PreserveProducer | undefined): { producer: string; producerAttempt?: number } =>
  producer && producer !== "unknown" ? { producer: producer.channel, producerAttempt: producer.attempt } : { producer: "unknown" };

const producerLabel = (producer: PreserveProducer): string => {
  const f = producerFields(producer);
  return f.producerAttempt === undefined ? f.producer : `${f.producer} attempt ${f.producerAttempt}`;
};

// Old recovery handles belong to the operator. Never retarget one, including
// a symbolic ref. Repeated attempts may safely find the identical direct pin.
async function pinRecoveryRef(cwd: string, ref: string, commit: string): Promise<void> {
  const existing = await shGit(`git symbolic-ref -q ${shq(ref)}`, cwd);
  if (existing.code !== 1) throw new Error(`cannot create recovery ref ${ref}: symbolic or unreadable`);
  const create = await shGit(`git update-ref --no-deref ${shq(ref)} ${shq(commit)} ''`, cwd);
  if (create.code === 0) return;
  const sym = await shGit(`git symbolic-ref -q ${shq(ref)}`, cwd);
  if (sym.code === 1 && (await shGitOk(`git rev-parse --verify ${shq(ref)}`, cwd)).trim() === commit) return;
  throw new Error(`cannot create recovery ref ${ref}: ${create.stderr.trim()}`);
}

const recoveryIdentity = "GIT_AUTHOR_NAME=tickmarkr GIT_AUTHOR_EMAIL=tickmarkr@localhost "
  + "GIT_COMMITTER_NAME=tickmarkr GIT_COMMITTER_EMAIL=tickmarkr@localhost";

async function archiveIndex(cwd: string, head: string): Promise<string> {
  const tree = (await shGitOk("git write-tree", cwd)).trim();
  const commit = (await shGitOk(
    `${recoveryIdentity} git commit-tree ${shq(tree)} -p ${shq(head)} -m 'tickmarkr: archive staged worktree'`, cwd,
  )).trim();
  const ref = `refs/tickmarkr/archive/${commit}`;
  await pinRecoveryRef(cwd, ref, commit);
  return ref;
}

/**
 * Preserve the bytes an existing checkout holds before recreation removes it.
 *
 * `git stash create` cannot do this job: its apparent `-u` argument is accepted as a message and
 * untracked files never enter the stash object. Build the snapshot through a disposable index
 * instead. The index starts at HEAD (so no unrelated residue from the checkout's real index enters
 * the tree), stages the complete working tree including ordinary untracked paths, and lives outside
 * the repository so it cannot stage itself. None of these plumbing commands writes the checkout or
 * its real index.
 *
 * The returned ref is the durable recovery handle. A clean checkout returns undefined and creates
 * neither a commit nor a ref, keeping meaningful deaths visible rather than minting one ref per
 * ordinary dispatch.
 */
export async function preserveWorktree(cwd: string, producer: PreserveProducer = "unknown", repo?: string): Promise<string | undefined> {
  // Row 412 (D-2187 add.67, add.156): never from a plain directory, where git resolves the PARENT repository; a failed
  // registration probe or an unresolvable-but-present path (EACCES) throws GitProbeUnknownError, never "nothing to preserve".
  if (!await isRegisteredWorktree(cwd, repo)) return undefined;
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-preserve-index-"));
  const index = join(scratch, "index");
  const withIndex = (command: string) => `GIT_INDEX_FILE=${shq(index)} ${command}`;
  try {
    await shGitOk(withIndex("git read-tree HEAD"), cwd);
    await shGitOk(withIndex("git add -A -- ."), cwd);
    const tree = (await shGitOk(withIndex("git write-tree"), cwd)).trim();
    const headTree = (await shGitOk("git rev-parse 'HEAD^{tree}'", cwd)).trim();
    if (tree === headTree) return undefined;

    // Do not depend on consumer-level identity configuration: this is an engine recovery object,
    // not an authored project commit. Its HEAD parent makes the preserved tree directly inspectable.
    const commit = (await shGitOk(
      `${recoveryIdentity} git commit-tree ${shq(tree)} -p HEAD -m ${shq(PRESERVE_COMMIT_SUBJECT)} -m ${shq(`${PRESERVE_PRODUCER_TRAILER}: ${producerLabel(producer)}`)}`,
      cwd,
    )).trim();
    const ref = `refs/tickmarkr/preserved/${commit}`;
    await pinRecoveryRef(cwd, ref, commit);
    return ref;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Identity of the physical checkout, including recreation at the same path. Unlike mtime/ctime,
 * birthtime does not change when builds add outputs. Read from disk on every call so process
 * restarts preserve reuse. Filesystems without birthtime cannot prove build-output continuity.
 */
export function checkoutIncarnation(worktree: string): string | undefined {
  try {
    const root = realpathSync(worktree);
    const stat = statSync(root, { bigint: true });
    if (!stat.isDirectory() || stat.birthtimeNs <= 0n) return undefined;
    return `${root}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch { return undefined; }
}

export async function createWorktree(repo: string, branch: string, baseRef: string): Promise<string> {
  return withWorktreeAdmin(() => createWorktreeHeld(repo, branch, baseRef));
}

async function createWorktreeHeld(repo: string, branch: string, baseRef: string): Promise<string> {
  branch = await resolveTaskBranch(repo, branch);
  const dir = join(tickmarkrDir(repo), WORKTREES_DIR, sanitize(branch));
  requireDiskSpace(dir, "task");
  // the worktree capability: a branch add, whose symbolic HEAD keeps the ref-store pin (see OwnGitCapability); a raced
  // add is rolled back, its branch restored to the prior head withBranchSafety checked or deleted when it is new
  const cmd = `git worktree add -B ${shq(branch)} ${shq(dir)} ${shq(baseRef)}`;
  // Row 412 (D-2187 add.67, add.156): only a registered worktree is removed; a stray is left for the add to name and
  // quarantine; an unknown registration throws before any safety ref is written or anything removed.
  const registered = await isRegisteredWorktree(dir, repo);
  await withBranchSafety(repo, branch, async (prior) => {
    if (registered) await removeWorktree(repo, dir);
    const added = await shGit(cmd, repo, DEFAULT_SHELL_TIMEOUT_MS, { createsWorktree: "branch", rollback: { dir, branch: { name: branch, prior } } });
    if (added.code === 0) return;
    if (siblingAdminReadFailed(added.stderr)) throw new WorktreeAdminRaceError(added.stderr.trim());
    if (pathPresent(dir) && !await isRegisteredWorktree(dir, repo)) throw new WorktreePathExistsError(dir, (added.stderr || added.stdout).trim());
    throw new Error(`command failed (${added.code}): ${cmd}\n${added.stderr || added.stdout}`);
  });
  linkNodeModules(repo, dir);
  return dir;
}

// OBS-41/OBS-47: the harness provisions node_modules as a symlink into the main repo so devDep-based
// gates (tsx, vitest) resolve in a bare worktree. Provisioning (createWorktree) calls this LENIENT —
// create the link only when dest is absent, never clobber (best-effort, never fails worktree creation).
// The pre-gate re-assert (OBS-47) calls this with force:true — a worker that deleted/replaced the link
// (real directory, wrong/broken symlink) is restored to the provisioned link. Idempotent: an
// already-correct link is a no-op. Returns whether dest is the provisioned link: provisioning ignores
// the result; the pre-gate caller treats false as a named environmental park, never a masked test red.
// OBS-78: target repos typically ignore `node_modules/` — a directories-only pattern that does NOT
// match the provisioned SYMLINK, so a worker staging with `git add -A` commits the link and burns an
// attempt on the scope gate. Write `node_modules` (no slash: matches the link too) into the exclude
// file git actually consults for this worktree. Per-worktree `info/` is ignored in linked worktrees
// (gitrepository-layout redirects it), so write the common git dir's exclude. Local git metadata only — the target repository's .gitignore is never edited.
// Idempotent (appends only when no entry exists) and best-effort, like the link itself.
// v2.6.7 T4 (W1): the common dir is the independently derived one (trustedCommonDir), never what a
// seat-writable commondir names — a redirected commondir never receives the write.
function excludeNodeModules(dir: string): void {
  try {
    lstatSync(join(dir, ".git")); // only the checkout itself, never an enclosing repository
    const gitDir = trustedCommonDir(dir);
    const exclude = join(gitDir, "info", "exclude");
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (/^node_modules$/m.test(current)) return; // already excluded — repeated re-asserts add nothing
    mkdirSync(join(gitDir, "info"), { recursive: true });
    writeFileSync(exclude, current + (current && !current.endsWith("\n") ? "\n" : "") + "node_modules\n");
  } catch { /* not a git checkout (bare tmpdir in tests) — never fail provisioning over the exclude */ }
}

export interface DependencyLink {
  /** Package link, relative to node_modules (including @scope/name). */
  link: string;
  target: string;
  classification: "worktree" | "node_modules" | "outside";
}

/** Inventory only package-level links; never descend into installed packages. */
export function inventoryDependencyLinks(worktree: string): DependencyLink[] {
  const dependencyPath = join(worktree, "node_modules");
  try { lstatSync(dependencyPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const root = realpathSync(worktree);
  const dependencies = realpathSync(dependencyPath);
  const inside = (parent: string, target: string): boolean => {
    const rel = relative(parent, target);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
  };
  const links: DependencyLink[] = [];
  const inspect = (link: string): void => {
    const path = join(dependencies, link);
    if (!lstatSync(path).isSymbolicLink()) return;
    const target = realpathSync(path);
    links.push({ link, target, classification: inside(root, target) ? "worktree"
      : inside(dependencies, target) ? "node_modules" : "outside" });
  };
  for (const entry of readdirSync(dependencies).sort()) {
    inspect(entry);
    if (entry.startsWith("@") && statSync(join(dependencies, entry)).isDirectory()) {
      for (const child of readdirSync(join(dependencies, entry)).sort()) inspect(join(entry, child));
    }
  }
  return links;
}

/** Shared pre-command refusal; unreadable inventories cannot establish isolation either. */
export function dependencyLinkRefusal(worktree: string): string | undefined {
  try {
    const outside = inventoryDependencyLinks(worktree).filter(link => link.classification === "outside");
    if (!outside.length) return undefined;
    return "infra: OBS-1118 refusing verification: dependency links resolve outside the worktree and real node_modules:\n"
      + outside.map(({ link, target }) => `node_modules/${link} -> ${target}`).join("\n");
  } catch (error) {
    return `infra: OBS-1118 refusing verification: cannot inventory dependency links in ${worktree}: ${String(error)}`;
  }
}

export function linkNodeModules(repo: string, dir: string, { force = false } = {}): boolean {
  const src = join(repo, "node_modules");
  const dest = join(dir, "node_modules");
  if (!existsSync(src)) return true; // nothing provisioned to link — correct state is no link (OBS-27 best-effort)
  excludeNodeModules(dir); // OBS-78: the link must never be stageable in this worktree
  try {
    if (lstatSync(dest).isSymbolicLink() && readlinkSync(dest) === src) return true; // already the provisioned link
  } catch { /* dest absent — fall through to create */ }
  if (!force && existsSync(dest)) return false; // lenient provisioning (OBS-41): never clobber an existing entry
  try {
    rmSync(dest, { recursive: true, force: true }); // force tolerates absent; clears a wrong link / real dir / file
    symlinkSync(src, dest, "dir");
    return true;
  } catch {
    return false;
  }
}

// OBS-47: the worktree layout the harness provisions, stated in the worker prompt so cheap-tier workers
// stop tripping the scope gate by committing/deleting/replacing node_modules. The harness re-asserts the
// link itself before gates regardless (gates never trust worker claims) — this contract just keeps the
// worker from spending an attempt on environment repair.
export const WORKTREE_LAYOUT_CONTRACT = `## Worktree layout contract (harness-provisioned — do not modify)
- node_modules is a symlink into the main repo's node_modules, provisioned by tickmarkr. Never commit, delete, or replace it — the harness re-asserts this link before gates run, so modifying it cannot help and may fail your attempt.`;

/** A declared patch this probe could not find in the target's history, with the paths it touched. */
export interface MissingDeclaredPatch { commit: string; paths: string[]; merge: boolean }

/**
 * `contained` — every declared patch is in the target, by ancestry or by patch identity.
 * `drifted`   — at least one declared patch is missing (or is an unproven merge); each is named.
 * `unresolvable` — git could not answer; the raw git output is kept so the caller reports evidence,
 * not a guess. Only `contained` is a clean verdict: the other two never let a caller assume one.
 */
export type BaseContainment =
  | { result: "contained"; via: "ancestry" | "patch-id" }
  | { result: "drifted"; missing: MissingDeclaredPatch[] }
  | { result: "unresolvable"; ref: string; evidence: string };

// First-parent name-only diff: works for ordinary commits, merges (--diff-merges=first-parent, which
// a bare -m would widen to every parent's diff) and the root commit (--root), so one command names
// the paths of every commit shape this probe can report. The raw result is returned, never a path
// list: a failed diff-tree produced NO paths, and folding that into an empty array would ship a
// drifted verdict whose "touched nothing" evidence git never said — an empty list is only an answer
// after a successful command, so the caller turns a failure into unresolvable with git's own words.
const touchedPaths = (cwd: string, sha: string): Promise<ShResult> =>
  shGit(`git diff-tree --no-commit-id --name-only -z -r --root --diff-merges=first-parent ${shq(sha)}`, cwd);

/**
 * Is the declared base contained in `targetRef`'s history? Pure git evidence — no journal, no daemon
 * state, no worker claim. Ancestry answers it outright; a recreated branch carries the same patches
 * under new commit identities, which `git cherry` settles by patch-id.
 *
 * The trap this probe exists to refuse: `git cherry` (like `git log -p | git patch-id`) SKIPS merge
 * commits, so a declared tip whose unique commits are all merges produces an EMPTY patch stream, and
 * "no missing patches" reads exactly like "contained". So the verdict is NOT read off that stream.
 * The commits are enumerated from `git rev-list --parents`, which sees merges, and patch identity
 * only ever SUBTRACTS from that list: every unique commit is drift until something proves it, and
 * for a merge the only direct proof git offers is reachability from the target — which would have
 * kept it out of the range to begin with. The `!merge` guard below keeps that fail-closed even if a
 * future `git cherry` ever emitted a `-` line for a merge.
 */
export async function declaredBaseContainment(
  cwd: string,
  declaredRef: string,
  targetRef = "HEAD",
): Promise<BaseContainment> {
  for (const ref of [declaredRef, targetRef]) {
    const r = await shGit(`git rev-parse --verify ${shq(`${ref}^{commit}`)}`, cwd);
    if (r.code !== 0) return { result: "unresolvable", ref, evidence: (r.stderr || r.stdout).trim() };
  }
  const ancestor = await shGit(`git merge-base --is-ancestor ${shq(declaredRef)} ${shq(targetRef)}`, cwd);
  if (ancestor.timedOut) {
    const detail = (ancestor.stderr || ancestor.stdout).trim();
    return {
      result: "unresolvable",
      ref: declaredRef,
      evidence: `git merge-base --is-ancestor timed out${detail ? `: ${detail}` : ""}`,
    };
  }
  if (ancestor.code === 0) return { result: "contained", via: "ancestry" };
  // 1 is the honest "not an ancestor"; anything else is git failing to answer, never a clean read.
  if (ancestor.code !== 1) {
    return { result: "unresolvable", ref: declaredRef, evidence: (ancestor.stderr || ancestor.stdout).trim() };
  }
  // Ancestry above is a POSITIVE proof and survives a truncated history; everything below reads
  // history as if it were complete, and a shallow clone is exactly the history that is not. Its
  // graft makes the boundary commit parentless, so `rev-list` stops there and `git cherry` offers
  // the boundary's whole tree as ONE synthetic patch — which a single squashed commit on the target
  // matches, hiding every truncated declared patch behind it (a depth-1 clone reports one matched
  // patch where the complete repository reports three missing ones). The same truncation on the
  // target side invents drift just as easily, so neither verdict is available: the repository does
  // not hold the evidence, and saying so is the only honest read.
  const shallow = await shGit("git rev-parse --is-shallow-repository", cwd);
  if (shallow.code !== 0 || shallow.stdout.trim() !== "false") {
    const said = (shallow.stdout || shallow.stderr).trim();
    return { result: "unresolvable", ref: declaredRef, evidence: `git rev-parse --is-shallow-repository: ${said}` };
  }
  const range = `${shq(targetRef)}..${shq(declaredRef)}`;
  const listed = await shGit(`git rev-list --parents ${range}`, cwd);
  if (listed.code !== 0) {
    return { result: "unresolvable", ref: declaredRef, evidence: (listed.stderr || listed.stdout).trim() };
  }
  const cherry = await shGit(`git cherry ${shq(targetRef)} ${shq(declaredRef)}`, cwd);
  if (cherry.code !== 0) {
    return { result: "unresolvable", ref: declaredRef, evidence: (cherry.stderr || cherry.stdout).trim() };
  }
  const proven = new Set(
    cherry.stdout.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim()),
  );
  const missing: MissingDeclaredPatch[] = [];
  for (const line of listed.stdout.split("\n").filter((l) => l.trim())) {
    const [sha, ...parents] = line.trim().split(/\s+/);
    const merge = parents.length > 1;
    if (!merge && proven.has(sha!)) continue;
    const paths = await touchedPaths(cwd, sha!);
    if (paths.code !== 0) {
      return { result: "unresolvable", ref: sha!, evidence: (paths.stderr || paths.stdout).trim() };
    }
    missing.push({ commit: sha!, paths: paths.stdout.split("\0").filter((path) => path.length > 0), merge });
  }
  return missing.length > 0 ? { result: "drifted", missing } : { result: "contained", via: "patch-id" };
}

/**
 * OBS-1107: does `dest` already hold everything `commit` changed? Replays the commit's OWN
 * parent-to-commit change onto `dest` as a three-way merge; a clean merge whose tree IS `dest`'s tree
 * brings nothing the destination lacks — a content-empty commit, or a patch already represented there
 * under another hash. Content, never hash identity. Any git failure (a root commit, a git without
 * `merge-tree --merge-base`) answers false: unproven work stays unaccounted.
 */
export async function changeRepresented(cwd: string, commit: string, dest = "HEAD"): Promise<boolean> {
  const merged = await shGit(`git merge-tree --write-tree --merge-base=${shq(`${commit}^`)} ${shq(dest)} ${shq(commit)}`, cwd);
  if (merged.code !== 0) return false;
  const tree = await shGit(`git rev-parse ${shq(`${dest}^{tree}`)}`, cwd);
  return tree.code === 0 && merged.stdout.split("\n")[0]!.trim() === tree.stdout.trim();
}

// v2.6.8 T2: through the trusted common directory derived once from `repo`'s layout, never `repo`'s mutable commondir,
// so a checkout is removed even while that commondir stays hostile (see dropWorktree)
export async function removeWorktree(repo: string, dir: string, options?: { registeredOnly: true }): Promise<void> {
  if (options?.registeredOnly) {
    // Recovery must never fall back to recursive deletion or a repository-wide prune.
    await withWorktreeAdmin(() => shGitOk(`git worktree remove --force ${shq(dir)}`, repo));
    return;
  }
  await dropWorktree(trustedCommonDir(repo), { dir });
}

export const REFS_PREFLIGHT_PREFIX = "refs/tickmarkr/preflight";
export const REFS_PROBE_REMEDY =
  "run from the main repository or a full clone; a sandbox that denies writes under that path cannot host a run";

export interface RefsProbeOk {
  ok: true;
  path: string;
  refsDir: string;
}

export interface RefsProbeRefusal {
  ok: false;
  path: string;
  refsDir: string;
  error: string;
}

export type RefsProbeResult = RefsProbeOk | RefsProbeRefusal;

export function refsRefusalMessage(action: "run" | "resume", path: string, error: string): string {
  return `refusing to ${action}: repository refs directory ${path} is not writable (${error}). `
    + `Remedy: ${REFS_PROBE_REMEDY}.`;
}

/**
 * OBS-983/984: prove the repository's common git directory accepts a ref write before starting
 * the daemon. In a linked worktree, git resolves refs to the main repository's git directory.
 * Creates and deletes a real ref under refs/tickmarkr/preflight/ through git itself, leaving
 * nothing behind on success.
 */
export async function probeRefsWritable(cwd: string = process.cwd()): Promise<RefsProbeResult> {
  const refsPathRes = await shGit("git rev-parse --git-path refs", cwd);
  if (refsPathRes.code !== 0) {
    const error = (refsPathRes.stderr || refsPathRes.stdout).trim() || "git rev-parse --git-path refs failed";
    return { ok: false, path: "", refsDir: "", error };
  }
  const raw = refsPathRes.stdout.trim();
  let refsDir = resolve(cwd, raw);
  try {
    refsDir = realpathSync(refsDir);
  } catch {
    // keep resolved path if realpath fails
  }

  const headRes = await shGit("git rev-parse HEAD", cwd);
  const target = headRes.code === 0 && headRes.stdout.trim()
    ? headRes.stdout.trim()
    : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

  const probeId = `probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ref = `${REFS_PREFLIGHT_PREFIX}/${probeId}`;

  const createRes = await shGit(`git update-ref ${shq(ref)} ${shq(target)}`, cwd);
  if (createRes.code !== 0) {
    const error = (createRes.stderr || createRes.stdout).trim() || `git update-ref failed (${createRes.code})`;
    return { ok: false, path: refsDir, refsDir, error };
  }

  const delRes = await shGit(`git update-ref -d ${shq(ref)}`, cwd);
  if (delRes.code !== 0) {
    const error = (delRes.stderr || delRes.stdout).trim() || `git update-ref -d failed (${delRes.code})`;
    return { ok: false, path: refsDir, refsDir, error };
  }

  // Queue row 194 (D-2102): remove only EMPTY directories git left behind, non-recursively — rmdir(2)
  // refuses (ENOTEMPTY) a ref another process writes under refs/tickmarkr at this moment, where an
  // emptiness check followed by a recursive remove deleted it. Best-effort: a refusal leaves the tree.
  for (const dir of [join(refsDir, "tickmarkr", "preflight"), join(refsDir, "tickmarkr")]) {
    try { rmdirSync(dir); } catch { /* absent, or no longer empty */ }
  }

  return { ok: true, path: refsDir, refsDir };
}

export const probeRefs = probeRefsWritable;
export const refsProbe = probeRefsWritable;

export async function assertRefsWritable(cwd: string = process.cwd(), action: "run" | "resume" = "run"): Promise<RefsProbeResult> {
  const probe = await probeRefsWritable(cwd);
  if (!probe.ok) {
    throw new Error(refsRefusalMessage(action, probe.path, probe.error));
  }
  return probe;
}
