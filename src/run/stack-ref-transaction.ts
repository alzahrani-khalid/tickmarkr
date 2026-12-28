import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { tickmarkrDir } from "../graph/graph.js";
import { processIdentity } from "./git.js";
import { assertGitTrust, trustedCommonDir } from "./git-trust.js";
import { isPidLive, repositoryClaimPath } from "./lock.js";

export interface StackRefTransactionKey {
  runId: string;
  attemptKey: string;
  transactionKey: string;
}

type Integration = { integration: string; expected: string; proposed: string };
export type StackRefOperation =
  | (Integration & { kind: "publication"; member: { ref: string; oid: string }; message: string })
  | (Integration & { kind: "verify"; at: "expected" | "proposed" })
  | { kind: "scratch"; ref: string; expected: string | null; proposed: string }
  | { kind: "scratch-verify"; ref: string; expected: string | null; proposed: string; at: "expected" | "proposed" };

const scratch = (op: StackRefOperation) => op.kind === "scratch" || op.kind === "scratch-verify";

interface FileIdentity {
  device: string;
  inode: string;
  modified: string;
  size: string;
  content: string;
}

interface Owner { pid: number; start: string; host: string }
interface Binding {
  version: 1;
  repository: string;
  key: StackRefTransactionKey;
  operation: StackRefOperation;
  refs: string[];
}
interface Preparation extends Binding { owner: Owner }

export interface PreparedStackRefs {
  readonly pid: number;
  readonly refs: readonly string[];
  /** Read the retained integration reflog while the barrier is held. Throws on an unavailable or discontinuous log. */
  readHistory(): string;
}

export class StackRefParked extends Error {
  constructor(readonly paths: readonly string[], reason: string, readonly retry: string) {
    super(`${reason} (${paths.join(", ")}). Retry when ${retry}.`);
    this.name = "StackRefParked";
  }
}

const retryProof = "the named locks are released or their original ownership, owner death and ref state can be proved";
const oidPattern = /^[0-9a-f]+$/;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const hash = (value: unknown) => digest(JSON.stringify(value, (_key, entry: unknown) =>
  entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a < b ? -1 : Number(a > b)))
    : entry));

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function regularFile(path: string): { identity: FileIdentity; bytes: Buffer } | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) throw new Error(`expected a regular file at ${path}`);
    const bytes = readFileSync(fd);
    return {
      identity: {
        device: String(info.dev), inode: String(info.ino), modified: String(info.mtimeNs), size: String(info.size),
        content: digest(bytes),
      },
      bytes,
    };
  } finally {
    closeSync(fd);
  }
}

function sync(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); }
  finally { closeSync(fd); }
}

function writeOnce(path: string, value: unknown): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    sync(temporary);
    linkSync(temporary, path);
    sync(dirname(path));
  } finally {
    if (stat(temporary)) unlinkSync(temporary);
  }
}

function json(path: string): unknown {
  const file = regularFile(path);
  return file && JSON.parse(file.bytes.toString("utf8"));
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_")) delete env[name];
  }
  return {
    ...env, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1", GIT_AUTHOR_NAME: "tickmarkr", GIT_AUTHOR_EMAIL: "tickmarkr@localhost",
    GIT_COMMITTER_NAME: "tickmarkr", GIT_COMMITTER_EMAIL: "tickmarkr@localhost",
  };
}

const gitConfig = [
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.lockfilePid=true",
  "-c", "core.logAllRefUpdates=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
  "-c", "core.filesRefLockTimeout=0",
];

function gitRun(repository: string, args: readonly string[], gitdir = repository) {
  return spawnSync("git", [...gitConfig, ...args], {
    cwd: repository, env: { ...gitEnv(), GIT_DIR: gitdir, GIT_COMMON_DIR: repository },
    encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
}

function checked(result: ReturnType<typeof gitRun>): string {
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || "Git command failed");
  return result.stdout.trim();
}

function hostGeneration(): string {
  if (process.platform === "linux") {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = readlinkSync("/proc/self/ns/pid");
    if (/^[0-9a-f-]{36}$/i.test(boot) && /^pid:\[\d+\]$/.test(namespace)) return `linux:${boot}:${namespace}`;
  }
  if (process.platform === "darwin") {
    const info = spawnSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 5_000 });
    const uuid = info.status === 0 && /"IOPlatformUUID" = "([0-9a-f-]{36})"/i.exec(info.stdout)?.[1];
    if (uuid) return `darwin:${uuid.toLowerCase()}`;
  }
  throw new Error("cannot identify the local host");
}

// Darwin's ps reports whole seconds and may be unavailable under the run sandbox.
// PROC_PIDTBSDINFO includes the process start time at microsecond resolution.
const darwinStartProbe = `
import ctypes, struct, sys
proc = ctypes.CDLL("/usr/lib/libproc.dylib")
proc.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
info = ctypes.create_string_buffer(136)
if proc.proc_pidinfo(int(sys.argv[1]), 3, 0, info, len(info)) != len(info):
    sys.exit(1)
seconds, micros = struct.unpack_from("=QQ", info, 120)
if seconds == 0 or micros >= 1000000:
    sys.exit(1)
print(f"{seconds}.{micros:06d}")
`;

async function probeChildStart(pid: number): Promise<string | null | undefined> {
  if (process.platform !== "darwin") return processIdentity(pid);
  return new Promise(resolve => execFile("/usr/bin/python3", ["-I", "-c", darwinStartProbe, String(pid)], {
    encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
  }, (error, stdout) => {
    const start = stdout.trim();
    resolve(!error && /^\d+\.\d{6}$/.test(start) ? `${pid}:${start}` : null);
  }));
}

/** An exited child is absent; an unreadable identity on a live child is not. */
async function childStart(child: ChildProcess, pid: number): Promise<string | null | undefined> {
  const live = () => child.exitCode === null && child.signalCode === null && isPidLive(pid);
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (!live()) return undefined;
    const start = await probeChildStart(pid);
    if (!live()) return undefined;
    if (start) return start;
    if (attempt < attempts) await delay(25);
  }
  return null;
}

interface Backend { repository: string; device: bigint; inode: bigint; oidLength: number; host: string; gitVersion: string }
const qualifications = new WeakMap<StackRefQualification, Backend>();

export interface StackRefQualification {
  readonly repository: string;
}

function backend(repo: string): Backend {
  assertGitTrust(repo);
  const repository = trustedCommonDir(repo);
  const info = stat(repository);
  if (!info?.isDirectory() || checked(gitRun(repository, ["rev-parse", "--show-ref-format"])) !== "files") {
    throw new Error(`unqualified ref storage at ${repository}`);
  }
  const format = checked(gitRun(repository, ["rev-parse", "--show-object-format"]));
  if (format !== "sha1" && format !== "sha256") throw new Error(`unsupported object format at ${repository}`);
  return {
    repository, device: info.dev, inode: info.ino, oidLength: format === "sha1" ? 40 : 64,
    host: hostGeneration(), gitVersion: checked(gitRun(repository, ["version", "--build-options"])),
  };
}

function qualified(repo: string, qualification: StackRefQualification): Backend {
  const actual = backend(repo);
  if (!isDeepStrictEqual(actual, qualifications.get(qualification))) {
    throw new Error(`ref backend requires qualification at ${actual.repository}`);
  }
  return actual;
}

function rawOid(store: Backend, oid: unknown): oid is string {
  return typeof oid === "string" && oid.length === store.oidLength && oidPattern.test(oid) && /[1-9a-f]/.test(oid);
}

function binding(store: Backend, key: StackRefTransactionKey, operation: StackRefOperation): Binding {
  const { repository } = store;
  if (!/^[A-Za-z0-9_-]+$/.test(key.runId) ||
      ![key.attemptKey, key.transactionKey].every(value => typeof value === "string" && value.length > 0 && !value.includes("\0"))) {
    throw new Error("invalid ref transaction key");
  }
  const refs = scratch(operation) ? [operation.ref]
    : operation.kind === "verify" ? [operation.integration] : [operation.integration, operation.member.ref];
  for (const ref of refs) {
    const inScope = scratch(operation)
      ? ref === `refs/tickmarkr/scratch/${key.runId}`
      : ref.startsWith("refs/heads/");
    if (!inScope || /\s|\0/u.test(ref) || gitRun(repository, ["check-ref-format", ref]).status !== 0) {
      throw new Error(`invalid stack transaction ref ${ref}`);
    }
  }
  if (new Set(refs).size !== refs.length ||
      !rawOid(store, operation.proposed) || !(scratch(operation) && operation.expected === null || rawOid(store, operation.expected)) ||
      (operation.kind === "publication" && (operation.expected === operation.proposed || !rawOid(store, operation.member.oid) || !operation.message.trim() || /[\r\n\0]/.test(operation.message))) ||
      ((operation.kind === "verify" || operation.kind === "scratch-verify") && operation.at !== "expected" && operation.at !== "proposed")) {
    throw new Error("invalid stack transaction operation");
  }
  return { version: 1, repository, key: structuredClone(key), operation: structuredClone(operation), refs };
}

function directory(binding: Binding): string {
  const { repository, key } = binding;
  return join(repository, "tickmarkr-ref-preparations", hash([key.runId, key.attemptKey, key.transactionKey]));
}

function lockPairs(binding: Binding) {
  return binding.refs.map(ref => ({
    lock: join(binding.repository, `${ref}.lock`),
    pid: join(binding.repository, `${ref}~pid.lock`),
  }));
}

function lockPaths(binding: Binding): string[] {
  return lockPairs(binding).flatMap(({ lock, pid }) => [lock, pid]);
}

function park(binding: Binding, reason: string, paths = lockPaths(binding)): never {
  throw new StackRefParked(paths, reason, retryProof);
}

function checkParents(store: Backend, path: string): void {
  let current = store.repository;
  for (const part of relative(current, dirname(path)).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = stat(current);
    if (!info) return;
    if (!info.isDirectory() || info.dev !== store.device) throw new Error(`unqualified ref path at ${current}`);
  }
}

type RefState = string | null | "unreadable";

function readRef(store: Backend, ref: string, gitdir?: string): RefState {
  const { repository } = store;
  const path = join(repository, ref);
  checkParents(store, path);
  const loose = stat(path);
  if (loose && !loose.isFile()) return "unreadable";
  const symbolic = gitRun(repository, ["symbolic-ref", "--quiet", "--no-recurse", ref], gitdir);
  if (symbolic.status !== 1 || symbolic.stderr) return "unreadable";
  const exact = gitRun(repository, ["show-ref", "--verify", "--hash", ref], gitdir);
  if (exact.status === 0 && rawOid(store, exact.stdout.trim())) return exact.stdout.trim();
  const exists = gitRun(repository, ["show-ref", "--exists", ref], gitdir);
  return exists.status === 2 ? null : "unreadable";
}

function anchor(operation: StackRefOperation) {
  return scratch(operation) ? operation.ref : operation.integration;
}

function expectedAtPrepare(operation: StackRefOperation): string | null {
  return (operation.kind === "verify" || operation.kind === "scratch-verify") && operation.at === "proposed" ? operation.proposed : operation.expected;
}

function recoverable(store: Backend, prep: Binding): RefState {
  const { operation } = prep;
  const state = readRef(store, anchor(operation));
  if (state !== operation.expected && state !== operation.proposed) {
    park(prep, `unexpected or symbolic ref at ${anchor(operation)}`);
  }
  return state;
}

// Callers keep the repository/run claim and approval serialization across each operation,
// including callbacks. The final reclaim check and unlink run synchronously under that guard.
function assertSerialization(repo: string, store: Backend, runId: string): void {
  const claim = repositoryClaimPath(repo);
  const info = stat(store.repository);
  const owns = (path: string, checkout?: string): boolean => {
    const owner = json(path) as { pid?: number; runId?: string; checkout?: string } | undefined;
    return owner?.pid === process.pid && owner.runId === runId && (!checkout || owner.checkout === checkout);
  };
  if (!claim || dirname(claim) !== store.repository || info?.dev !== store.device || info.ino !== store.inode ||
      !owns(claim, realpathSync(repo)) || !owns(join(tickmarkrDir(repo), "approval.lock"))) {
    throw new Error("stack ref transactions require the repository run claim and approval serialization");
  }
}

type Guard = () => void;
type LockEvidence = Record<string, FileIdentity>;

function pinPath(dir: string, prep: Preparation, path: string): string {
  const { owner, repository, key, operation, refs } = prep;
  return join(dir, `pin-${hash([repository, key, operation, refs, owner, path])}`);
}

function capture(store: Backend, dir: string, prep: Preparation): void {
  const evidence: LockEvidence = {};
  for (const { lock, pid } of lockPairs(prep)) {
    checkParents(store, lock);
    const primary = regularFile(lock);
    const sidecar = regularFile(pid);
    if (!primary || !sidecar || sidecar.bytes.toString() !== `pid ${prep.owner.pid}\n`) {
      park(prep, "Git did not attribute the prepared lock", [lock, pid]);
    }
    for (const [path, identity] of [[lock, primary.identity], [pid, sidecar.identity]] as const) {
      const pin = pinPath(dir, prep, path);
      linkSync(path, pin);
      if (!isDeepStrictEqual(identity, regularFile(pin)?.identity) || !isDeepStrictEqual(identity, regularFile(path)?.identity)) {
        park(prep, "Git lock changed during attribution", [path]);
      }
      sync(pin);
      evidence[path] = identity;
    }
    // Prepare may have created a previously missing scratch ref directory.
    for (let parent = dirname(lock); parent !== store.repository; parent = dirname(parent)) sync(parent);
  }
  writeOnce(join(dir, "attribution.json"), { preparation: hash(prep), evidence });
}

function currentPaths(prep: Binding): string[] {
  return lockPaths(prep).filter(path => stat(path));
}

type Outcome = "commit" | "abort";

export interface StackRefPrepareOptions {
  // Observation and interruption seams. Neither callback can grant commit authority to a verify operation.
  beforePrepare?(pid: number, record: string): void | Promise<void>;
  /** Invoked after sending commit, before consuming Git's acknowledgement. */
  afterCommit?(): void | Promise<void>;
}

async function execute(
  store: Backend, prep: Binding, guard: Guard, decide: (prepared: PreparedStackRefs) => Outcome | Promise<Outcome>,
  options: StackRefPrepareOptions = {},
): Promise<void> {
  guard();
  const { repository, operation } = prep;
  const dir = directory(prep);
  const stateDir = dirname(dir);
  for (const ref of prep.refs) checkParents(store, join(repository, ref));
  const busy = currentPaths(prep);
  if (busy.length) park(prep, "a ref lock is already present", busy);
  const detached = operation.expected ?? operation.proposed;
  if (checked(gitRun(repository, ["cat-file", "-t", operation.proposed])) !== "commit") {
    park(prep, "proposed raw OID does not identify a commit");
  }
  if (readRef(store, anchor(operation)) !== expectedAtPrepare(operation) ||
      (operation.kind === "publication" && readRef(store, operation.member.ref) !== operation.member.oid)) {
    park(prep, "ref state does not match the requested preparation");
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  checkParents(store, dir);
  if (!stat(stateDir)?.isDirectory()) throw new Error(`unqualified preparation directory at ${stateDir}`);
  sync(repository);
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") park(prep, "a prior preparation needs settlement");
    throw error;
  }
  sync(stateDir);
  // A private detached HEAD keeps Git from taking an implicit HEAD lock or appending to its log.
  writeFileSync(join(dir, "HEAD"), `${detached}\n`, { flag: "wx" });
  writeFileSync(join(dir, "commondir"), `${repository}\n`, { flag: "wx" });
  // R286: only publication records its transaction marker in the integration reflog.
  const args = operation.kind === "publication"
    ? ["update-ref", "--stdin", "--create-reflog", "-m", operation.message]
    : ["update-ref", "--stdin", "--no-create-reflog"];
  const child = spawn("git", [...gitConfig, ...args], {
    cwd: repository, env: { ...gitEnv(), GIT_DIR: dir, GIT_COMMON_DIR: repository },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let errors = "";
  let complete = false;
  let held = false;
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  child.on("error", error => { errors += error.message; });
  child.stdin.on("error", error => { errors += error.message; });
  child.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  async function send(command: string, acknowledgement: string, afterWrite?: () => void | Promise<void>): Promise<void> {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      child.stdin.write(`${command}\n`);
      await afterWrite?.();
      if ((await replies.next()).value !== acknowledgement) {
        park(prep, errors.trim() || `Git did not acknowledge ${acknowledgement}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await send("start", "start: ok");
    const pid = child.pid;
    if (!pid) park(prep, "Git child start identity is unavailable");
    const readStart = async (phase: string) => {
      const observed = await childStart(child, pid);
      if (observed === undefined) park(prep, `Git child exited ${phase}`);
      if (observed === null) park(prep, `Git child start identity is unavailable ${phase}`);
      return observed;
    };
    const start = await readStart("before prepare");
    const owner = { pid, start, host: store.host };
    const record = join(dir, "preparation.json");
    const preparation = { ...prep, owner };
    writeOnce(record, preparation);
    await options.beforePrepare?.(pid, record);
    const old = expectedAtPrepare(operation) ?? "0".repeat(store.oidLength);
    const update = operation.kind === "verify" || operation.kind === "scratch-verify" ? `verify ${anchor(operation)} ${old}`
      : `update ${anchor(operation)} ${operation.proposed} ${old}`;
    const member = operation.kind === "publication" ? `option no-deref\nverify ${operation.member.ref} ${operation.member.oid}\n` : "";
    guard();
    const existing = currentPaths(prep);
    if (existing.length) park(prep, "ref lock appeared before preparation", existing);
    if (await readStart("before prepare") !== start) park(prep, "Git child identity changed before prepare");
    if (!isDeepStrictEqual(json(record), preparation)) park(prep, "durable preparation changed before Git prepare");
    await send(`${member}option no-deref\n${update}\nprepare`, "prepare: ok");
    if (await readStart("at prepare") !== start) park(prep, "Git child identity changed at prepare");
    guard();
    capture(store, dir, preparation);
    if (await readStart("while attributing locks") !== start) park(prep, "Git child identity changed while attributing locks");
    if (readRef(store, anchor(operation), dir) !== expectedAtPrepare(operation) ||
        (operation.kind === "publication" && readRef(store, operation.member.ref, dir) !== operation.member.oid)) {
      park(prep, "Git prepared an unexpected or symbolic ref");
    }
    if (!scratch(operation)) history(store, operation.integration, expectedAtPrepare(operation)!);
    held = true;
    const outcome = await decide({
      pid, refs: Object.freeze([...prep.refs]),
      readHistory() {
        if (!held || child.exitCode !== null || child.signalCode !== null || scratch(operation)) {
          throw new Error("integration history requires a live prepared barrier");
        }
        guard();
        if (!isDeepStrictEqual(json(record), preparation)) park(prep, "durable preparation changed under the history barrier");
        checkAttribution(dir, preparation, lockPaths(prep));
        return history(store, operation.integration, expectedAtPrepare(operation)!);
      },
    });
    held = false;
    guard();
    if (outcome === "commit" && (operation.kind === "publication" || operation.kind === "scratch")) {
      if (!isDeepStrictEqual(json(record), preparation)) park(prep, "durable preparation changed before commit");
      if (operation.kind === "publication") history(store, operation.integration, operation.expected);
      checkAttribution(dir, preparation, lockPaths(prep));
      await send("commit", "commit: ok", options.afterCommit);
    } else {
      await send("abort", "abort: ok");
    }
    child.stdin.end();
    if (await closed !== 0) park(prep, errors.trim() || "Git did not exit cleanly after releasing the transaction");
    complete = true;
  } finally {
    held = false;
    // EOF permits normal abort on local validation failures. A killed child can leave locks behind.
    child.stdin.end();
    await closed;
    guard();
    if ((complete || !stat(join(dir, "preparation.json"))) && currentPaths(prep).length === 0) {
      rmSync(dir, { recursive: true });
      sync(stateDir);
    }
  }
}

function readOwner(value: unknown): Owner | undefined {
  if (!value || typeof value !== "object") return;
  const { pid, start, host } = value as Partial<Owner>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
      typeof start !== "string" || !start.startsWith(`${pid}:`) || typeof host !== "string") return;
  const generation = start.slice(String(pid).length + 1);
  const format = host.startsWith("darwin:") ? /^\d+\.\d{6}$/ : /^\d+$/;
  if (!format.test(generation)) return;
  return { pid, start, host };
}

// The pin keeps the inode allocated even after its original name disappears. The PID
// sidecar alone is never authority, and neither is a matching inode number in JSON.
function checkAttribution(dir: string, prep: Preparation, paths: string[]): void {
  const proof = json(join(dir, "attribution.json")) as { preparation?: string; evidence?: LockEvidence } | undefined;
  for (const path of paths) {
    const expected = proof?.evidence?.[path];
    const pin = regularFile(pinPath(dir, prep, path));
    const actual = regularFile(path);
    if (proof?.preparation !== hash(prep) || !expected || !pin || !actual ||
        !isDeepStrictEqual(expected, pin.identity) || !isDeepStrictEqual(expected, actual.identity)) {
      park(prep, "lock attribution or identity is unproven", [path]);
    }
  }
}

async function settle(store: Backend, prep: Binding, guard: Guard, waitMs: number): Promise<void> {
  const dir = directory(prep);
  const deadline = performance.now() + waitMs;
  for (;;) {
    guard();
    let paths = lockPaths(prep);
    try {
      for (const path of paths) checkParents(store, path);
      paths = currentPaths(prep);
      checkParents(store, dir);
      const info = stat(dir);
      if (info && !info.isDirectory()) park(prep, "invalid preparation directory");
      const document = info && json(join(dir, "preparation.json"));
      if (!document) {
        if (paths.length) park(prep, "no keyed owner for the current ref lock", paths);
        // An interrupted write before publication of the record cannot have sent prepare.
        // Leave the directory alone if this process is still starting that transaction.
        if (info) {
          if (starting.has(dir)) park(prep, "preparation is still starting");
          recoverable(store, prep);
          rmSync(dir, { recursive: true });
          sync(dirname(dir));
        }
        return;
      }
      const { owner: rawOwner, ...recorded } = document as Preparation;
      const owner = readOwner(rawOwner);
      if (!isDeepStrictEqual(recorded, prep) || owner?.host !== store.host) {
        park(prep, "keyed preparation or host-qualified owner does not match", paths.length ? paths : undefined);
      }
      if (!isPidLive(owner.pid)) {
        // No async gap from proof to removal. All cooperating reclaimers share the live
        // repository/run and approval guard. Git cannot acquire a successor while the
        // primary lock exists, so the PID sidecar is removed before the primary lock.
        const attributed = { ...prep, owner };
        for (const { lock, pid } of lockPairs(prep)) {
          if (stat(pid) && !stat(lock)) park(prep, "PID sidecar has no attributable primary lock", [pid, lock]);
        }
        checkAttribution(dir, attributed, paths);
        recoverable(store, prep);
        for (const { lock, pid } of lockPairs(prep)) {
          if (!stat(lock)) continue;
          guard();
          checkParents(store, lock);
          recoverable(store, prep);
          if (isPidLive(owner.pid)) park(prep, "owner PID is live or reused", [lock]);
          const remaining = stat(pid) ? [pid, lock] : [lock];
          checkAttribution(dir, attributed, remaining);
          for (const path of remaining) unlinkSync(path);
          sync(dirname(lock));
        }
        const remaining = currentPaths(prep);
        if (remaining.length) park(prep, "a successor ref lock is present", remaining);
        rmSync(dir, { recursive: true });
        sync(dirname(dir));
        return;
      }
      if (performance.now() >= deadline) park(prep, "owner PID is live, reused or inaccessible", paths.length ? paths : undefined);
    } catch (error) {
      if (error instanceof StackRefParked) throw error;
      park(prep, `cannot prove ref lock settlement: ${(error as Error).message}`, paths.length ? paths : undefined);
    }
    await delay(Math.min(25, Math.max(1, deadline - performance.now())));
  }
}

function history(store: Backend, ref: string, current: string): string {
  const path = join(store.repository, "logs", ref);
  checkParents(store, path);
  const file = regularFile(path);
  const body = file?.bytes.toString("utf8");
  if (!body?.endsWith("\n") || !Buffer.from(body).equals(file!.bytes)) {
    throw new Error(`unavailable integration ref history at ${path}`);
  }
  let previous = "0".repeat(store.oidLength);
  for (const line of body.slice(0, -1).split("\n")) {
    const entry = /^([0-9a-f]+) ([0-9a-f]+) [^\r\n\0\t]+ [0-9]+ [+-][0-9]{4}(?:\t[^\r\n\0]*)?$/.exec(line);
    if (!entry || entry[1] !== previous || !rawOid(store, entry[2])) {
      throw new Error(`discontinuous integration ref history at ${path}`);
    }
    previous = entry[2];
  }
  if (previous !== current) throw new Error(`integration ref history disagrees with the prepared ref at ${path}`);
  return body;
}

const starting = new Set<string>();

/** Caller must hold the repository run claim and approval serialization through the callback. */
export async function withPreparedStackRefs(
  repo: string, qualification: StackRefQualification, key: StackRefTransactionKey, operation: StackRefOperation,
  decide: (prepared: PreparedStackRefs) => Outcome | Promise<Outcome>, options?: StackRefPrepareOptions,
): Promise<void> {
  const store = qualified(repo, qualification);
  const prep = binding(store, key, operation);
  await guardedExecute(store, prep, () => assertSerialization(repo, store, prep.key.runId), decide, options);
}

async function guardedExecute(
  store: Backend, prep: Binding, guard: Guard, decide: (prepared: PreparedStackRefs) => Outcome | Promise<Outcome>,
  options?: StackRefPrepareOptions,
): Promise<void> {
  const dir = directory(prep);
  if (starting.has(dir)) park(prep, "keyed transaction is already in progress");
  starting.add(dir);
  try {
    await execute(store, prep, guard, decide, options);
  } finally {
    starting.delete(dir);
  }
}

/** Settle a prior exact binding. This operation never writes refs and conveys no publication authority. */
export async function settleStackRefPreparation(
  repo: string, qualification: StackRefQualification, key: StackRefTransactionKey, operation: StackRefOperation,
  waitMs = 250,
): Promise<void> {
  const store = qualified(repo, qualification);
  const prep = binding(store, key, operation);
  if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 5_000) throw new Error("invalid ref settlement wait");
  await settle(store, prep, () => assertSerialization(repo, store, prep.key.runId), waitMs);
}

/** Reacquire at E or S. Invoke history and budget decisions inside this verify-only callback. */
export async function withStackRefRecoveryBarrier<T>(
  repo: string, qualification: StackRefQualification, key: StackRefTransactionKey, integration: Integration,
  inspect: (at: "expected" | "proposed", prepared: PreparedStackRefs) => T | Promise<T>,
): Promise<T> {
  const store = qualified(repo, qualification);
  const operation = { ...integration, kind: "verify", at: "expected" } as const;
  const prep = binding(store, key, operation);
  const at = recoverable(store, prep) === operation.expected ? "expected" : "proposed";
  let result: T;
  await withPreparedStackRefs(repo, qualification, key, { ...operation, at }, async barrier => {
    result = await inspect(at, barrier);
    return "abort" as const;
  });
  return result!;
}

/** Verify the exact scratch ref at its original raw state (including absence) or installed S. */
export async function withStackScratchRecoveryBarrier<T>(
  repo: string, qualification: StackRefQualification, key: StackRefTransactionKey,
  scratchOperation: Extract<StackRefOperation, { kind: "scratch" }>,
  inspect: (at: "expected" | "proposed", prepared: PreparedStackRefs) => T | Promise<T>,
): Promise<T> {
  const store = qualified(repo, qualification);
  const operation = { ...scratchOperation, kind: "scratch-verify", at: "expected" } as const;
  const prep = binding(store, key, operation);
  const at = recoverable(store, prep) === operation.expected ? "expected" : "proposed";
  let result: T;
  await withPreparedStackRefs(repo, qualification, key, { ...operation, at }, async barrier => {
    result = await inspect(at, barrier);
    return "abort" as const;
  });
  return result!;
}

/**
 * Exercise the installed Git and the repository filesystem before issuing a qualification.
 * Use an isolated repo on the same device, then require real attribution and lock proof
 * again for every production prepare. Existing integration history is checked under its barrier.
 */
export async function qualifyStackRefBackend(repo: string): Promise<StackRefQualification> {
  const store = backend(repo);
  const probeDir = mkdtempSync(join(store.repository, "tickmarkr-ref-qualification-"));
  const guard = () => {};
  const runId = "qualification";
  const bind = (transactionKey: string, operation: StackRefOperation) =>
    binding(probe, { runId, attemptKey: runId, transactionKey }, operation);
  let probe: Backend;
  try {
    checked(gitRun(probeDir, ["init", "--quiet", `--object-format=${store.oidLength === 40 ? "sha1" : "sha256"}`, "."]));
    const info = stat(probeDir)!;
    probe = { ...store, repository: probeDir, device: info.dev, inode: info.ino };
    if (probe.device !== store.device || checked(gitRun(probeDir, ["rev-parse", "--show-ref-format"])) !== "files") {
      throw new Error("probe is on a different backend");
    }
    const tree = checked(gitRun(probeDir, ["hash-object", "-t", "tree", "-w", "--stdin"]));
    const expected = checked(gitRun(probeDir, ["commit-tree", tree, "-m", "qualification base"]));
    const proposed = checked(gitRun(probeDir, ["commit-tree", tree, "-p", expected, "-m", "qualification proposal"]));
    const integration = "refs/heads/integration";
    const member = { ref: "refs/heads/member", oid: proposed };
    const message = "tickmarkr qualification transition";
    const publication = { kind: "publication", integration, expected, proposed, member, message } as const;
    const scratchOperation = { kind: "scratch", ref: `refs/tickmarkr/scratch/${runId}`, expected: null, proposed } as const;
    checked(gitRun(probeDir, ["update-ref", "--create-reflog", "-m", "qualification start", integration, expected]));
    checked(gitRun(probeDir, ["update-ref", member.ref, member.oid]));
    const interrupted = new Error("qualification interruption");
    async function rejectsWithInterruption(run: Promise<void>): Promise<void> {
      try { await run; }
      catch (error) { if (error === interrupted) return; throw error; }
      throw new Error("qualification interruption was not observed");
    }
    const beforePrepare = bind("before-prepare", publication);
    await rejectsWithInterruption(guardedExecute(probe, beforePrepare, guard, () => "commit", {
      beforePrepare: () => { throw interrupted; },
    }));
    if (currentPaths(beforePrepare).length) throw new Error("a lock appeared before prepare");
    await settle(probe, beforePrepare, guard, 0);

    async function killAndSettle(prep: Binding): Promise<void> {
      await rejectsWithInterruption(guardedExecute(probe, prep, guard, ({ pid }) => {
        process.kill(pid, "SIGKILL");
        throw interrupted;
      }));
      if (currentPaths(prep).length !== lockPaths(prep).length) throw new Error("SIGKILL left an unqualified lock set");
      await settle(probe, prep, guard, 0);
      if (currentPaths(prep).length) throw new Error("qualified locks did not settle");
    }
    await killAndSettle(bind("killed-publication", publication));
    await killAndSettle(bind("killed-scratch", scratchOperation));
    if (readRef(probe, scratchOperation.ref) !== null) throw new Error("scratch moved before commit");
    let checkpoint = "";
    await guardedExecute(probe, bind("verify-base", { ...publication, kind: "verify", at: "expected" }), guard, barrier => {
      checkpoint = barrier.readHistory();
      return "abort" as const;
    });
    const scratchCommit = bind("scratch-commit", scratchOperation);
    await rejectsWithInterruption(guardedExecute(probe, scratchCommit, guard, () => "commit", {
      afterCommit: () => { throw interrupted; },
    }));
    await settle(probe, scratchCommit, guard, 0);
    await guardedExecute(probe, bind("verify-scratch", { ...scratchOperation, kind: "scratch-verify", at: "proposed" }), guard, () => "abort");
    await guardedExecute(probe, bind("publish", publication), guard, () => "commit");
    await guardedExecute(probe, bind("verify-proposal", { ...publication, kind: "verify", at: "proposed" }), guard, barrier => {
      const body = barrier.readHistory();
      const update = body.slice(checkpoint.length);
      if (!body.startsWith(checkpoint) || !update.startsWith(`${expected} ${proposed} `) ||
          update.split("\n").length !== 2 || !update.endsWith(`\t${message}\n`)) {
        throw new Error("marked history is not a single retained ref transition");
      }
      return "abort" as const;
    });
    const capability = Object.freeze({ repository: store.repository });
    qualifications.set(capability, store);
    return capability;
  } catch (error) {
    throw new Error(`ref backend qualification failed at ${store.repository}: ${(error as Error).message}`, { cause: error });
  } finally {
    // All Git children have exited. Only the disposable probe repo is removed.
    rmSync(probeDir, { recursive: true, force: true });
  }
}
