import { DISK_PAUSE } from "./disk-space.js";
import type { GateEvidenceOptions } from "../gates/baseline.js";
import type { GateEvidenceReceipt, ShellReceipt } from "./protocol.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";

export interface NodeVersions {
  daemon: string;
  gate: string;
}

export interface NodeRuntimes {
  daemon: { path: string; version: string };
  gate: { path?: string; version: string };
}

const versionPattern = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

export function readNodeVersions(value: unknown): NodeVersions | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { daemon, gate } = value as Partial<NodeVersions>;
  if (typeof daemon !== "string" || typeof gate !== "string") return undefined;
  if (!versionPattern.test(daemon) || !(gate === "absent" || gate === "unknown" || versionPattern.test(gate))) return undefined;
  return { daemon, gate };
}

export function readRecordedNodeRuntimes(value: unknown): NodeRuntimes | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { daemon, gate } = value as Partial<NodeRuntimes>;
  if (typeof daemon?.path !== "string" || !gate || (gate.path !== undefined && typeof gate.path !== "string")
    || !readNodeVersions({ daemon: daemon.version, gate: gate.version })) return undefined;
  return { daemon, gate };
}

export function sameNodeVersions(recorded: unknown, current: NodeVersions): boolean {
  const pair = readNodeVersions(recorded);
  return pair !== undefined && pair.daemon === current.daemon && pair.gate === current.gate && pair.gate !== "unknown";
}

export function nodeVersions(runtimes: NodeRuntimes): NodeVersions {
  return { daemon: runtimes.daemon.version, gate: runtimes.gate.version };
}

// Reuse the observation for a checkout throughout an engagement. A resumed
// engagement takes a fresh observation even when PATH has the same spelling.
interface RuntimeObservations {
  readings: Map<string, NodeRuntimes>;
  check?: (launchFailed: boolean) => void;
  shells?: Set<ChildProcess>;
  stopping?: boolean;
}
const observations = new AsyncLocalStorage<RuntimeObservations>();

export function withNodeRuntimeObservations<T>(
  fn: () => T, { fresh, seed }: { fresh?: boolean; seed?: { cwd: string; runtimes: NodeRuntimes } } = {},
): T {
  if (!fresh && observations.getStore()) return fn();
  const readings = new Map<string, NodeRuntimes>();
  if (seed) readings.set(runtimeKey(seed.cwd, process.env), seed.runtimes);
  return observations.run({ readings }, fn);
}

let defaultPath: string | undefined;

function shellPath(env: NodeJS.ProcessEnv): string {
  if (env.PATH !== undefined) return env.PATH;
  // Bash supplies its compiled-in PATH when the shell receives none.
  return defaultPath ??= spawnSync("bash", ["-c", 'printf "%s" "$PATH"'], {
    env: {}, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 4096,
  }).stdout || "/usr/bin:/bin";
}

export function nodePathDependsOnCheckout(env: NodeJS.ProcessEnv = process.env): boolean {
  return shellPath(env).split(delimiter).some(entry => !isAbsolute(entry));
}

function runtimeKey(cwd: string, env: NodeJS.ProcessEnv): string {
  return JSON.stringify([nodePathDependsOnCheckout(env) ? cwd : null, shellPath(env), env.NODE_OPTIONS, env.NODE_PATH, process.execPath, process.version]);
}

const initialIdentities = new WeakMap<NodeRuntimes, { daemon?: string; gate?: string }>();

export function readNodeRuntimes(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeRuntimes {
  const key = runtimeKey(cwd, env);
  const cache = observations.getStore()?.readings;
  const cached = cache?.get(key);
  if (cached) return cached;
  const daemon = { path: process.execPath, version: process.version };
  const own = fileStat(daemon.path);
  const found = gateExecutable(cwd, shellPath(env));
  const same = own && found && own.dev === found.file.dev && own.ino === found.file.ino;
  const gate = found ? { path: found.path, version: same ? daemon.version : probeVersion(found.path, cwd, env) ?? "unknown" } : { version: "absent" };
  const result = { daemon, gate };
  initialIdentities.set(result, { daemon: fileIdentity(own), gate: fileIdentity(found?.file) });
  cache?.set(key, result);
  return result;
}

const fileStat = (file: string) => {
  try { return statSync(file, { bigint: true }); } catch { return undefined; }
};

function gateExecutable(cwd: string, path: string) {
  for (const entry of path.split(delimiter)) {
    // Preserve filesystem traversal through symlinks followed by '..'.
    const candidate = isAbsolute(entry) ? `${entry}/node` : `${cwd}/${entry || "."}/node`;
    const file = fileStat(candidate);
    if (!file?.isFile()) continue;
    try { accessSync(candidate, constants.X_OK); } catch { continue; }
    return { path: candidate, file };
  }
  return undefined;
}

/** A busy machine may take seconds to start Node, or refuse a new process for a moment. */
let probeLimitsMs = [2_000, 5_000, 10_000];
export const setNodeProbeLimitsForTests = (limits: number[] = [2_000, 5_000, 10_000]): void => { probeLimitsMs = limits; };
const NO_ANSWER = ["ETIMEDOUT", "EAGAIN", "EMFILE", "ENFILE", "ENOMEM"];

/** What this Node says its version is: "unknown" when it does not run or says something else, undefined when the machine gave no answer. */
function probeVersion(path: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const [i, timeout] of probeLimitsMs.entries()) {
    if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    const probe = spawnSync(path, ["--version"], { cwd, env, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 4096 });
    if (NO_ANSWER.includes((probe.error as NodeJS.ErrnoException | undefined)?.code ?? "")) continue;
    const version = probe.stdout?.trim();
    return probe.status === 0 && version && versionPattern.test(version) ? version : "unknown";
  }
  return undefined;
}

const fileIdentity = (file: ReturnType<typeof fileStat>): string | undefined => file &&
  [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(":");

export const RUNTIME_CHANGED_EVENT = "runtime-changed-midrun";

export class RuntimeChangedError extends Error {
  readonly resume: string;

  constructor(runId: string, readonly recorded: NodeRuntimes, readonly current: NodeRuntimes) {
    const pair = ({ daemon, gate }: NodeRuntimes) =>
      `daemon ${daemon.path} (${daemon.version}), gate ${gate.path ?? "(no path)"} (${gate.version})`;
    const resume = `tickmarkr resume ${runId}`;
    super(`run stopped — Node runtime changed midrun. Resume with ${resume}. Recorded ${pair(recorded)} → current ${pair(current)}`);
    this.resume = resume;
  }
}

/** One comparison owns the last accepted identities for the engagement's recorded pair. */
export function monitorNodeRuntimes(
  cwd: string, recorded: NodeRuntimes, active: () => boolean, onChanged: (current: NodeRuntimes) => never,
): void {
  const scope = observations.getStore()!;
  scope.shells = new Set();
  const measured = initialIdentities.get(recorded)!;
  let daemonIdentity = measured.daemon;
  let gateIdentity = measured.gate;
  let gatePath = recorded.gate.path;
  let stopped: unknown;
  scope.check = launchFailed => {
    if (stopped !== undefined) throw stopped;
    if (!active()) return;
    const daemonFile = fileIdentity(fileStat(recorded.daemon.path));
    const found = gateExecutable(cwd, shellPath(process.env));
    const gateFile = fileIdentity(found?.file);
    const removedGate = gatePath !== undefined && !fileStat(gatePath);
    if (!launchFailed && daemonFile && daemonFile === daemonIdentity && !removedGate && gateFile === gateIdentity) return;

    const daemonAnswer = !daemonFile ? "absent" : launchFailed || daemonFile !== daemonIdentity
      ? probeVersion(recorded.daemon.path, cwd, process.env) : recorded.daemon.version;
    const gateAnswer = !found ? "absent" : launchFailed || gateFile !== gateIdentity
      ? gateFile === daemonFile ? daemonAnswer : probeVersion(found.path, cwd, process.env)
      : recorded.gate.version;
    // Without an answer the same file still is the same Node.
    const daemonVersion = daemonAnswer ?? (daemonFile === daemonIdentity ? recorded.daemon.version : "unknown");
    const gateVersion = gateAnswer ?? (gateFile === gateIdentity ? recorded.gate.version : "unknown");
    if (removedGate || daemonVersion !== recorded.daemon.version || gateVersion !== recorded.gate.version
      || launchFailed && gateAnswer === "unknown" || gateFile !== gateIdentity && (gateAnswer ?? "unknown") === "unknown") {
      try {
        onChanged({ daemon: { path: recorded.daemon.path, version: daemonVersion }, gate: { path: found?.path, version: gateVersion } });
      } catch (error) {
        stopped = error;
        throw error;
      }
    }
    daemonIdentity = daemonFile;
    gateIdentity = gateFile;
    gatePath = found?.path;
  };
}

export const checkNodeRuntimes = (launchFailed = false): void => observations.getStore()?.check?.(launchFailed);
export const monitorsNodeRuntimes = (): boolean => observations.getStore()?.check !== undefined;

// The signal reaper owns pane processes and the tip subprocess. In-process gate and
// baseline shells are detached too, so keep their handles until close during a runtime stop.
const commandOwner = new AsyncLocalStorage<symbol>();
export async function withRuntimeCommandCleanup<T>(run: () => Promise<T>): Promise<T> {
  const scope = observations.getStore();
  const shells = scope?.shells;
  if (!shells) return run();
  checkNodeRuntimes();
  if (commandOwner.getStore()) return run();
  const owner = Symbol();
  const children = channel("child_process");
  const observe = (event: unknown) => {
    if (commandOwner.getStore() !== owner) return;
    const { process: child } = event as { process: ChildProcess };
    const failed = () => {
      if (child.spawnfile !== process.execPath) return;
      // The owner still observes the failure and reaps the child.
      try { scope.check?.(true); } catch { /* the run has already begun its stop */ }
    };
    // Node publishes before filling spawnfile and spawnargs. A refused spawn only
    // emits error, so subscribe to it now and identify the executable at delivery.
    child.once("error", failed);
    child.once("spawn", () => {
      if (child.spawnfile === process.execPath) {
        child.once("exit", code => { if (childCouldNotStart({ code })) failed(); });
      }
      if (child.spawnfile !== "bash" || !["-c", "-lc"].includes(child.spawnargs[1] ?? "")) return;
      shells.add(child);
      child.once("close", () => shells.delete(child));
      if (scope.stopping) retireShell(child);
    });
  };
  children.subscribe(observe);
  try { return await commandOwner.run(owner, run); }
  finally { children.unsubscribe(observe); }
}

function retireShell(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  // These are the detached groups started by the scoped gate shell runner.
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* shell close still owns pipe and process cleanup */ }
}

export function stopRuntimeCommands(): void {
  const scope = observations.getStore()!;
  scope.stopping = true;
  for (const child of scope.shells ?? []) retireShell(child);
}

/** Cover every gate invocation, including discovery and retries that take no suite lease. */
export function runtimeCheckedEvidence(
  evidence: GateEvidenceOptions = {},
  check: ((failed?: boolean) => void | Promise<void>) | undefined = monitorsNodeRuntimes() ? checkNodeRuntimes : undefined,
): GateEvidenceOptions {
  if (!check || evidence.invocationHook) return evidence;
  return {
    ...evidence,
    invocationHook: {
      authorize: () => check(),
      checkOpening: () => checkNodeRuntimes(),
      checkClosing: () => check(),
    },
  };
}

export function checkRuntimeReceipt(receipt: ShellReceipt): void {
  if (receipt.outcome !== "started") {
    checkNodeRuntimes(receipt.outcome === "spawn-failed" || childCouldNotStart({ code: receipt.exitCode }));
  }
}

export function gateChildCouldNotStart(result: {
  evidenceReceipt?: GateEvidenceReceipt; evidenceReceipts?: GateEvidenceReceipt[]; exitCode?: number; meta?: Record<string, unknown>;
}): boolean {
  return childCouldNotStart({ code: result.exitCode }) || result.meta?.cause === "seat-launch-failed"
    || [result.evidenceReceipt, ...(result.evidenceReceipts ?? [])].some(receipt =>
      receipt?.termination.kind === "not-started" || childCouldNotStart({ code: receipt?.termination.exitCode }));
}

/** Shell launch statuses and errors, rather than the text of an ordinary red result. */
export function childCouldNotStart(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { code, cause } = value as { code?: unknown; cause?: unknown };
  return code === 126 || code === 127 || (typeof code === "string" && ["ENOENT", "EACCES", "ENOEXEC", "EAGAIN", "EPERM"].includes(code))
    || (cause !== value && childCouldNotStart(cause));
}

export function currentRuntimeStop(events: readonly { event: string; data: Record<string, unknown> }[]): string | undefined {
  return currentStop(events)?.reason;
}

export function currentStop(events: readonly { event: string; data: Record<string, unknown> }[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const { event, data } = events[i]!;
    if (["run-start", "run-resume", "run-end", "superseded"].includes(event)) return;
    if ((event === RUNTIME_CHANGED_EVENT || event === DISK_PAUSE) && typeof data.reason === "string") return { event, reason: data.reason, index: i };
  }
  return undefined;
}
