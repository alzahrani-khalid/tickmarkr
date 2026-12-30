import { markScratch } from "./scratch-owner.js";
import { diskSpaceLow, DiskSpacePause, withDiskMonitor } from "./disk-space.js";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { shq } from "../adapters/types.js";
import { secretsOf, withoutSecretsOf } from "./local-secrets.js";
import { classifiedFileDurations, effectiveCeilingMs, redactGateOutput, vitestArgumentBase, type BaselineCommand } from "../gates/baseline.js";
import { fileHangBudgetMs, manifestChildEnv, MIN_FILE_HANG_BUDGET_MS, readTestReport, toManifestPath, type TestReport } from "../gates/test-manifest.js";
import { testReporterSource } from "../gates/test-reporter.js";
import {
  addDetachedWorktree, dependencyLinkRefusal, removeWorktree, sh, shGit, shell, withoutGitReplacements, type GateInvocationRole,
  gitSync,
} from "./git.js";
import { installsOf, provide } from "./installation.js";
import { withFreshCommandLease, withRepositoryLease } from "./lease.js";
import { isPidLive } from "./lock.js";

export const FOCUSED_VERIFY_DIR = "TICKMARKR_FOCUSED_VERIFY_DIR";
export const FOCUSED_VERIFY_TOKEN = "TICKMARKR_FOCUSED_VERIFY_TOKEN";
export const FOCUSED_REQUEST_BYTES = 16 * 1024;
export const FOCUSED_REQUEST_LIMIT = 12;
export const FOCUSED_PATH_LIMIT = 8;
export const FOCUSED_POLL_MS = 100;
export const FOCUSED_CLIENT_LIMIT_MS = 120 * 60_000;
const REQUEST_FILE = "request.json";
const OWNER_FILE = "owner.json";

const identity = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const ownerSchema = z.strictObject({
  version: z.literal(1), pid: z.number().int().positive(), deadline: z.number().positive(),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
const testPath = z.string().refine(path => /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)
  && !/^[A-Za-z]:|[\\\x00-\x1f\x7f]|[\uD800-\uDFFF]/u.test(path)
  && path.split("/").every(part => part && part !== "." && part !== ".." && !part.startsWith("-")));
const requestSchema = z.strictObject({
  version: z.literal(1), attemptToken: identity, requestId: identity, head: oid,
  paths: z.array(testPath).min(1).max(FOCUSED_PATH_LIMIT).refine(paths => new Set(paths).size === paths.length),
});
export type FocusedRequest = z.infer<typeof requestSchema>;
const resultSchema = z.strictObject({
  version: z.literal(1), attemptToken: identity, requestId: identity, head: oid,
  testedCommit: oid.nullable(), exitCode: z.number().int().nonnegative().nullable(),
  firstFailingAssertion: z.string().max(4096).nullable(),
  verdict: z.enum(["red", "green", "inconclusive"]),
});
export type FocusedResult = z.infer<typeof resultSchema>;
type Measurement = Pick<FocusedResult, "testedCommit" | "exitCode" | "firstFailingAssertion" | "verdict">;
const inconclusive: Measurement = { testedCommit: null, exitCode: null, firstFailingAssertion: null, verdict: "inconclusive" };

export function focusedResult(request: FocusedRequest, measurement = inconclusive): FocusedResult {
  return { version: 1, attemptToken: request.attemptToken, requestId: request.requestId, head: request.head, ...measurement };
}

function readRecord(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > FOCUSED_REQUEST_BYTES) return;
    const bytes = Buffer.alloc(FOCUSED_REQUEST_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, size);
      if (n === 0) break;
      size += n;
    }
    const after = fstatSync(fd);
    if (size > FOCUSED_REQUEST_BYTES || size !== before.size || size !== after.size || before.mtimeMs !== after.mtimeMs) return;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } finally { closeSync(fd); }
}

function atomicRecord(dir: string, name: string, record: object, exclusive = false): void {
  const draft = join(dir, `.${randomUUID()}.draft`);
  const target = join(dir, name);
  try {
    writeFileSync(draft, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    if (exclusive) linkSync(draft, target);
    else renameSync(draft, target);
  } finally { rmSync(draft, { force: true }); }
}

export function submitFocusedRequest(dir: string, request: FocusedRequest): boolean {
  if (!isAbsolute(dir) || !requestSchema.safeParse(request).success || Buffer.byteLength(JSON.stringify(request)) > FOCUSED_REQUEST_BYTES) return false;
  try { atomicRecord(dir, REQUEST_FILE, request, true); return true; }
  catch { return false; }
}

export function readFocusedResult(dir: string, request: FocusedRequest): FocusedResult | undefined {
  if (!identity.safeParse(request.requestId).success) return;
  try {
    const r = resultSchema.parse(readRecord(join(dir, `result-${request.requestId}.json`)));
    if (r.attemptToken !== request.attemptToken || r.requestId !== request.requestId || r.head !== request.head
      || (r.testedCommit !== null && r.testedCommit !== request.head)) return;
    if (r.verdict === "green" && (r.testedCommit !== request.head || r.exitCode !== 0 || r.firstFailingAssertion !== null)) return;
    if (r.verdict === "red" && (r.testedCommit !== request.head || r.exitCode !== 1 || !r.firstFailingAssertion)) return;
    return r;
  } catch { return undefined; }
}

/** The owner lives beside the exchange. The worker's grant covers only the exchange itself. */
export function readFocusedOwner(dir: string, token: string): { pid: number; deadline: number } | undefined {
  if (!isAbsolute(dir) || !identity.safeParse(token).success) return;
  try {
    if (!lstatSync(dir).isDirectory()) return;
    const owner = ownerSchema.parse(readRecord(join(dirname(dir), OWNER_FILE)));
    if (owner.tokenHash === tokenHash(token) && Date.now() < owner.deadline && isPidLive(owner.pid)) return owner;
  } catch { /* absent or stale owner */ }
}

export function focusedRequestPending(dir: string): boolean {
  try { return lstatSync(join(dir, REQUEST_FILE)).isFile(); }
  catch { return false; }
}

interface BrokerOptions {
  parentDir: string;
  signal?: AbortSignal;
  budgetMs: (paths: readonly string[]) => number;
  execute: (request: FocusedRequest, signal: AbortSignal, admit: () => void, deadline: number) => Promise<Measurement>;
  record: (result: FocusedResult, request: FocusedRequest) => void;
}

/** One mailbox and one capability belong to one dispatch. The fixed request name stays occupied
 * until the daemon settles the request. The in-memory claim also excludes writes that bypass the client. */
export class FocusedVerifyBroker {
  readonly dir: string;
  readonly token = randomUUID();
  private readonly parent: string;
  private readonly directory: Stats;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private readonly seen = new Set<string>();
  private readonly pauses: { start: number; end?: number }[] = [];
  private deadline?: number;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private closing?: Promise<void>;

  constructor(private readonly options: BrokerOptions) {
    this.signal = options.signal ? AbortSignal.any([options.signal, this.controller.signal]) : this.controller.signal;
    this.parent = mkdtempSync(join(realpathSync(options.parentDir), "focused-"));
    this.dir = join(this.parent, "exchange");
    try {
      mkdirSync(this.dir, { mode: 0o700 });
      this.directory = lstatSync(this.dir);
    } catch (error) { rmSync(this.parent, { recursive: true, force: true }); throw error; }
  }

  start(deadline: number): void {
    if (this.deadline !== undefined || this.closing) throw new Error("focused exchange already started or closed");
    atomicRecord(this.parent, OWNER_FILE, { version: 1, tokenHash: tokenHash(this.token), pid: process.pid, deadline });
    this.deadline = deadline;
    this.timer = setInterval(() => this.poll(), FOCUSED_POLL_MS);
  }

  get holdingInactivity(): boolean {
    const pause = this.pauses.at(-1);
    return pause !== undefined && pause.end === undefined;
  }

  inactivityCredit(since: number, until = Date.now()): number {
    return this.pauses.reduce((sum, { start, end }) => sum + Math.max(0, Math.min(end ?? until, until) - Math.max(start, since)), 0);
  }

  private ownsExchange(): boolean {
    try {
      const stat = lstatSync(this.dir);
      return stat.isDirectory() && stat.dev === this.directory.dev && stat.ino === this.directory.ino;
    } catch { return false; }
  }

  private poll(): void {
    const deadline = this.deadline;
    if (deadline === undefined || this.pending || this.signal.aborted || Date.now() >= deadline || !this.ownsExchange()) return;
    const path = join(this.dir, REQUEST_FILE);
    let raw: unknown;
    try { raw = readRecord(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; }
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.attemptToken !== this.token || this.seen.has(parsed.data.requestId)) {
      this.clearRequest();
      return;
    }
    const request = parsed.data;
    if (this.seen.size >= FOCUSED_REQUEST_LIMIT) {
      this.clearRequest();
      return;
    }
    this.seen.add(request.requestId);
    this.pending = this.run(request, deadline).finally(() => { this.pending = undefined; });
  }

  private async run(request: FocusedRequest, attemptDeadline: number): Promise<void> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.signal, controller.signal]);
    let pause: { start: number; end?: number } | undefined;
    let measurement = inconclusive;
    let until = attemptDeadline;
    let timer: NodeJS.Timeout | undefined;
    try {
      until = Math.min(until, Date.now() + this.options.budgetMs(request.paths));
      if (!(until > Date.now())) return;
      timer = setTimeout(() => controller.abort(), Math.min(2 ** 31 - 1, until - Date.now()));
      measurement = await this.options.execute(request, signal, () => {
        signal.throwIfAborted();
        if (pause === undefined) {
          pause = { start: Date.now() };
          this.pauses.push(pause);
        }
      }, until);
    } catch { /* an unavailable or interrupted execution has no verdict */ }
    finally {
      clearTimeout(timer);
      if (pause) pause.end = Date.now();
      this.finish(request, signal.aborted || Date.now() >= until ? inconclusive : measurement);
    }
  }

  private clearRequest(): void {
    try { if (this.ownsExchange()) rmSync(join(this.dir, REQUEST_FILE), { force: true }); }
    catch { /* a worker-controlled destination can be unavailable */ }
  }

  private finish(request: FocusedRequest, measurement: Measurement): void {
    const result = focusedResult(request, measurement);
    try {
      this.options.record(result, request);
      if (this.ownsExchange()) atomicRecord(this.dir, `result-${request.requestId}.json`, result);
    } catch { /* absent copy is inconclusive */ }
    finally { this.clearRequest(); }
  }

  close(): Promise<void> {
    if (!this.closing) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.controller.abort();
      this.closing = Promise.resolve(this.pending).finally(() => rmSync(this.parent, { recursive: true, force: true }));
    }
    return this.closing;
  }
}

export function focusedBudgetMs(paths: readonly string[], baseline?: BaselineCommand): number {
  const ceiling = effectiveCeilingMs(baseline);
  const timings = classifiedFileDurations(baseline);
  return paths.reduce((sum, file) =>
    sum + Math.min(ceiling, Math.max(MIN_FILE_HANG_BUDGET_MS, fileHangBudgetMs(file, timings, ceiling, baseline?.longestFile))), 0);
}

interface ExecutionOptions {
  repoRoot: string;
  workerTree: string;
  parentDir: string;
  command: string;
}

const matchesFiles = (files: readonly string[], expected: readonly string[]) =>
  files.length === expected.length && new Set(files).size === expected.length && expected.every(path => files.includes(path));

// Only plain words reach a focused command: no quoting, expansion, globbing or shell operators.
// An environment assignment may single-quote a value without spaces. Every forwarded word is
// re-quoted, so the constructed listing never depends on shell interpretation of the configuration.
const PLAIN_WORD = /^[\w./,@%+:=-]+$/;
const QUOTED_ASSIGNMENT = /^[A-Za-z_]\w*='[^'\s\\]*'$/;
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const FLAG_VALUE = /^[\w./,@%+-]+$/;
const BARE_FLAGS = ["--run", "--no-file-parallelism", "--fileParallelism", "--no-color"];
const VALUE_FLAGS = ["--config", "-c", "--project", "--pool", "--maxWorkers", "--minWorkers", "--testTimeout", "--hookTimeout", "--environment"];
const MANAGER_FLAGS = ["-s", "--silent"];

const plainWords = (text: string): string[] | undefined => {
  const words = text.trim().split(/[ \t]+/).filter(Boolean);
  return words.every(word => PLAIN_WORD.test(word) || QUOTED_ASSIGNMENT.test(word)) ? words : undefined;
};
const assignment = (word: string): string => {
  const at = word.indexOf("=");
  const value = word.slice(at + 1);
  return `${word.slice(0, at)}=${shq(value.startsWith("'") ? value.slice(1, -1) : value)}`;
};

/** Mirrors the manifest gate's script recognition (leading assignments, npm/pnpm/yarn, `run` or
 * `run-script`, `t`/`tst`, silent flags and trailing arguments) and its direct-runner recognition.
 * Every forwarded runner argument must be an allowlisted flag with a plain value. A command outside
 * this closed form is unavailable for focused verification. */
export function focusedCommands(command: string, dir: string, paths: readonly string[]): { list: string; run: string } | undefined {
  const base = vitestArgumentBase(command, dir);
  const words = plainWords(command);
  if (!base || !words || /[\r\n]/.test(command)) return;
  let manager = 0;
  while (ASSIGNMENT.test(words[manager] ?? "")) manager++;
  const environment = words.slice(0, manager);
  let body = words.slice(manager);
  let trailing: string[] = [];
  if (["npm", "pnpm", "yarn"].includes(words[manager]!)) {
    let offset = manager + (["run", "run-script"].includes(words[manager + 1]!) ? 2 : 1);
    while (offset > manager + 1 && MANAGER_FLAGS.includes(words[offset]!)) offset++;
    const name = ["t", "tst"].includes(words[offset]!) ? "test" : words[offset]!;
    let script: unknown;
    try { script = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts?.[name]; } catch { return; }
    const parsed = typeof script === "string" && !/[\r\n]/.test(script) ? plainWords(script) : undefined;
    if (!parsed) return;
    body = parsed;
    trailing = words.slice(offset + 1);
    if (trailing[0] === "--") trailing.shift(); // the manager's separator; any later one reaches Vitest and is refused
  }
  let i = 0;
  while (ASSIGNMENT.test(body[i] ?? "")) i++;
  environment.push(...body.slice(0, i));
  const launcher = body[i] === "node" || body[i] === "npx" ? body[i++] : undefined;
  const binary = body[i];
  if (!binary || !/(?:^|\/)vitest(?:\.mjs)?$/.test(binary) || (launcher === "node" && binary === "vitest")) return;
  const args = [...body.slice(i + 1), ...trailing];
  if (args[0] === "run") args.shift();
  // Positional filters widen Vitest's selection (OR). Options that can alter control flow or
  // reporting are refused. The supported flags are identical in discovery and execution.
  const forwarded: string[] = [];
  for (let a = 0; a < args.length; a++) {
    const word = args[a]!;
    const at = word.indexOf("=");
    const flag = at < 0 ? word : word.slice(0, at);
    const inline = at < 0 ? undefined : word.slice(at + 1);
    if (BARE_FLAGS.includes(flag) && inline === undefined) { if (flag !== "--run") forwarded.push(flag); continue; }
    if (!VALUE_FLAGS.includes(flag)) return;
    const value = inline ?? args[++a];
    if (!value || !FLAG_VALUE.test(value) || value.startsWith("-")) return;
    forwarded.push(flag, value);
  }
  const executable = binary === "vitest" ? join(dir, "node_modules/.bin/vitest") : resolve(dir, binary);
  const filters = paths.map(path => shq(join(dir, path))).join(" ");
  return {
    list: [...environment.map(assignment), ...(launcher === "node" ? ["node"] : []), shq(executable), "list",
      ...forwarded.map(shq), filters, "--filesOnly", "--json"].join(" "),
    run: `${base} ${filters} --run`,
  };
}

/** The focused run's own certificate: exactly the requested files started and completed once,
 * each executed at least one test, no runner errors, and the per-file outcome agrees with the exit.
 * Unlike the baseline rerun, any Vitest pool the configured command selects is acceptable. */
export function provesFocusedRun(report: TestReport | undefined, nonce: string, files: readonly string[], exitCode: number): report is TestReport {
  const certificate = report?.certificate;
  if (!report || report.nonce !== nonce || !certificate || certificate.exitCode !== exitCode
    || (exitCode !== 0 && exitCode !== 1)
    || (certificate.errors !== undefined && certificate.errors !== 0)
    || (certificate.diagnostics !== undefined && (!Array.isArray(certificate.diagnostics) || certificate.diagnostics.length > 0))
    || report.duplicateCompletions?.length) return false;
  if (!files.length || !matchesFiles(report.requested, files) || !matchesFiles(Object.keys(report.started), files)
    || !matchesFiles(Object.keys(report.completed), files)) return false;
  let failed = false;
  for (const file of files) {
    const { status, tests } = report.completed[file]!;
    if (status === "skipped" || !tests || ![tests.passed, tests.failed, tests.skipped].every(n => Number.isSafeInteger(n) && n >= 0)
      || tests.passed + tests.failed === 0 || (status === "passed" && tests.failed !== 0)) return false;
    failed ||= status === "failed";
  }
  return failed === (exitCode !== 0);
}

const regularInCheckout = (dir: string, path: string): boolean => {
  const parts = path.split("/");
  for (const [i, part] of parts.entries()) {
    dir = join(dir, part);
    const stat = lstatSync(dir);
    if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
  }
  return true;
};

export async function executeFocusedRequest(options: ExecutionOptions, request: FocusedRequest, signal: AbortSignal,
  admit: () => void, deadline: number): Promise<Measurement> {
  return withoutGitReplacements(async () => {
    const { command, repoRoot, workerTree } = options;
    const remaining = () => {
      signal.throwIfAborted();
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error("focused verification deadline expired");
      return ms;
    };
    const git = (cmd: string, cwd: string) => shGit(cmd, cwd, remaining(), {}, { signal });
    const atCommit = async (cwd: string) => {
      const result = await git("git rev-parse --verify HEAD", cwd);
      return result.code === 0 && result.stdout.trim() === request.head;
    };
    const checkoutMatches = async (dir: string) => await atCommit(dir)
      && (await git(`git diff --quiet --no-ext-diff ${request.head} --`, dir)).code === 0;
    if (!await atCommit(workerTree)) return inconclusive;
    const tree = await git(`git --literal-pathspecs ls-tree -z -r ${request.head} -- ${request.paths.map(shq).join(" ")}`, repoRoot);
    const tracked = tree.stdout.split("\0").flatMap(row => {
      const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/.exec(row);
      return match ? [match[1]!] : [];
    });
    if (tree.code !== 0 || !matchesFiles(tracked, request.paths)) return inconclusive;

    admit();
    // Advisory: a worker's request never stops the run it belongs to.
    if (diskSpaceLow(options.parentDir)) return inconclusive;
    const parent = mkdtempSync(join(realpathSync(options.parentDir), "focused-checkout-"));
    const dir = join(parent, "checkout");
    try {
      // Space can run out while this waits its turn, so the last check stays outside the run's pause too.
      const added = await withDiskMonitor(() => addDetachedWorktree(repoRoot, dir, request.head, remaining(), { signal }))
        .catch((error: unknown) => { if (error instanceof DiskSpacePause) return undefined; throw error; });
      if (!added || added.code !== 0 || !await atCommit(dir)) return inconclusive;
      markScratch(repoRoot, dir, "focused-checkout", request.head);
      const installer = { place: installsOf(repoRoot), run: (install: string, cwd: string) => sh(install, cwd, remaining(), { signal }), signal: AbortSignal.any([signal, AbortSignal.timeout(remaining())]) };
      if (!(await provide(repoRoot, dir, installer)).ok) return inconclusive;
      const commands = focusedCommands(command, dir, request.paths);
      if (!commands) return inconclusive;
      // Use a fresh daemon reservation even if the daemon inherited an outer runner token.
      return await withFreshCommandLease("vitest run", () => withRepositoryLease(dir, async () => {
        if (!await atCommit(workerTree)) return inconclusive;
        if (dependencyLinkRefusal(dir) || !request.paths.every(path => regularInCheckout(dir, path))) return inconclusive;

        const nonce = randomUUID();
        const env = manifestChildEnv(dir);
        delete env[FOCUSED_VERIFY_DIR];
        delete env[FOCUSED_VERIFY_TOKEN];
        const run = async (cmd: string, role: GateInvocationRole) => {
          let completed = false;
          const result = await shell(cmd, dir, remaining(), false, {
            env, signal, gateInvocation: { gate: "focused-verify", nonce, role, configuredCommand: command, hook: {
              requireQuiescence: true, authorize: remaining, checkOpening: () => { remaining(); },
              checkClosing: (_invocation, _witness, close) => { completed = close?.receipt.outcome === "completed"; },
            } },
          });
          remaining();
          return completed && !result.signalExit ? result : undefined;
        };
        const listed = await run(commands.list, "discovery");
        if (listed?.code !== 0) return inconclusive;
        const rows: unknown = JSON.parse(listed.stdout);
        if (!Array.isArray(rows) || !rows.every(row => typeof row?.file === "string")
          || !matchesFiles(rows.map(row => toManifestPath(row.file, dir)), request.paths)) return inconclusive;
        if (!await atCommit(workerTree) || !await checkoutMatches(dir)) return inconclusive;

        const reportPath = join(parent, "report.json");
        const reporter = join(parent, "reporter.mjs");
        const source = testReporterSource({ path: reportPath, nonce }).replace("export default class", "class");
        writeFileSync(reporter, source + `
export default class FocusedReporter extends TickmarkrReporter {
  onTestRunStart(specifications) {
    const files = specifications.map(specification => this.file(specification));
    const expected = ${JSON.stringify(request.paths)};
    if (files.length !== expected.length || new Set(files).size !== expected.length || !expected.every(file => files.includes(file))) {
      throw new Error("focused selection changed after discovery");
    }
    super.onTestRunStart(specifications);
  }
}
`);
        const measured = await run(`${commands.run} --reporter=${shq(reporter)}`, "first-pass");
        if (!measured || !await checkoutMatches(dir) || !await atCommit(workerTree)) return inconclusive;
        const report = readTestReport(reportPath);
        const observed = { ...inconclusive, testedCommit: request.head, exitCode: measured.code };
        if (!provesFocusedRun(report, nonce, request.paths, measured.code)) return observed;
        if (measured.code === 0) return { ...observed, verdict: "green" };
        const first = Object.entries(report.completed).sort(([, a], [, b]) => a.at - b.at)
          .find(([, file]) => (file.tests?.failed ?? 0) > 0)?.[1].failures?.[0];
        return typeof first === "string" && first
          ? { ...observed, verdict: "red", firstFailingAssertion: withoutSecretsOf(redactGateOutput(first, env, commands.list), secretsOf(dir, gitSync)).slice(0, 2048) }
          : observed;
      }, { isolated: true, protectOrphans: true, signal, pollMs: 20 }));
    } finally {
      try { await removeWorktree(repoRoot, dir); }
      finally { rmSync(parent, { recursive: true, force: true }); }
    }
  });
}
