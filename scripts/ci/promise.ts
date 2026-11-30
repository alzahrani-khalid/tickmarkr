import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { resolveTestHistory } from "../../src/run/daemon.js";
import { readCapacity, readGateCapacity, type RunCapacity } from "../../src/run/git.js";
import { parseJournalText, parseRunId, physicalLine } from "../../src/run/journal.js";
import { LISTING_INVOCATION_SUFFIX } from "../../src/run/recovery.js";
import { isRecord, jsonLine, readJson } from "./json.js";
import { isCanonicalPath } from "./shard.js";

const MINUTE_MS = 60_000;
const WALL_LIMIT_MS = 25 * MINUTE_MS;
const REQUIRED_FORK_CAP = 6;
const LOAD_CORES_DIVISOR = 2;

type FileTime = { file: string; durationMs: number };
type FileTimes = { totalMs: number; files: FileTime[] };
type Phase = {
  phase: string; nonce: string; parentNonce?: string; startedAt: number; endedAt: number;
};
type RunSubject = { runId: string; taskId: string; attempt: number; subjectHead: string; nonce: string };
type Readings = {
  runDir: string;
  taskId: string;
  beforePath: string;
  runId?: string;
  row?: { line: number; attempt: number; subjectHead?: string; nonce?: string; execution: string };
  capacity?: RunCapacity & { source: "gate-result.capacity" | "run-start.environment (contemporaneous producer stamp)" };
  load1Start?: number;
  load1Limit?: number;
  job?: { state?: string; admittedAt?: number; repositoryAdmittedAt?: number; observedHolder: boolean };
  phases?: (Phase & { requestedFiles?: number; completedFiles?: number; exitCode?: number; certificateAt?: number })[];
  wallMs?: number;
  before?: FileTimes;
  after?: FileTimes;
};

export type PromiseRecord = Readings & { version: 1; wallLimitMs: number; requiredForkCap: number } & (
  | { grade: "pass" | "over" }
  | { grade: "ungradeable"; reason: string; fallback?: "OBSERVER out-of-run measurement with a quiet-machine probe" }
);

function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const nonnegativeNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const validNonce = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value) && !value.endsWith(LISTING_INVOCATION_SUFFIX);
const reportName = (nonce: string) => `test-manifest-report-${nonce}.json`;
const manifestName = (nonce: string) => `test-manifest-expected-${nonce}.json`;

function readObject(path: string, label: string): Record<string, unknown> {
  try {
    const value = readJson(readFileSync(path, "utf8"));
    requireEvidence(isRecord(value), "expected an object");
    return value;
  } catch (error) {
    throw new Error(`${label} (${basename(path)}) is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function fileSet(value: unknown, label: string): Set<string> {
  requireEvidence(Array.isArray(value) && value.length > 0, `${label} has no files`);
  const files = new Set<string>();
  for (const file of value) {
    requireEvidence(typeof file === "string" && isCanonicalPath(file), `${label} contains an invalid file path`);
    requireEvidence(!files.has(file), `${label} repeats ${file}`);
    files.add(file);
  }
  return files;
}

function readManifest(runDir: string, nonce: string, parentNonce?: string): Set<string> {
  const manifest = readObject(join(runDir, manifestName(nonce)), "expected manifest");
  requireEvidence(manifest.nonce === nonce && manifest.firstNonce === parentNonce,
    `expected manifest ${nonce} names a different nonce or first pass`);
  return fileSet(manifest.files, `expected manifest ${nonce}`);
}

function readReport(raw: Record<string, unknown>, nonce: string) {
  const label = `report ${nonce}`;
  requireEvidence(raw.nonce === nonce, `${label} carries a different nonce`);
  const requested = fileSet(raw.requested, `${label} requested set`);
  requireEvidence(raw.duplicateCompletions === undefined
    || (Array.isArray(raw.duplicateCompletions) && raw.duplicateCompletions.length === 0), `${label} records a duplicate completion or a malformed duplicate list`);
  const { certificate, started, completed } = raw;
  requireEvidence(isRecord(certificate), `${label} has no terminal certificate`);
  const { at, exitCode } = certificate;
  requireEvidence(timestamp(at) && (exitCode === 0 || exitCode === 1), `${label} has a malformed terminal certificate`);
  requireEvidence(isRecord(started) && isRecord(completed), `${label} has no start/completion records`);
  const files = new Map<string, { start: number; end: number; status: string }>();
  for (const [file, completion] of Object.entries(completed)) {
    const start = started[file];
    requireEvidence(requested.has(file) && timestamp(start) && isRecord(completion),
      `${label} has a completion without a matching requested file and start for ${file}`);
    const { at: end, status } = completion;
    requireEvidence(timestamp(end) && start <= end && end <= at
      && (status === "passed" || status === "skipped" || status === "failed"), `${label} has an invalid completion for ${file}`);
    files.set(file, { start, end, status });
  }
  requireEvidence(Object.keys(started).length === files.size, `${label} has a started file with no completion`);
  return { requested, files, certificate, at, exitCode };
}

function fileTimes(durations: Map<string, number>): FileTimes {
  const files = [...durations].map(([file, durationMs]) => ({ file, durationMs }))
    .sort((a, b) => b.durationMs - a.durationMs || (a.file < b.file ? -1 : a.file === b.file ? 0 : 1));
  const totalMs = files.reduce((sum, file) => sum + file.durationMs, 0);
  requireEvidence(Number.isFinite(totalMs), "total file time is not finite");
  return { totalMs, files };
}

function readBefore(path: string): FileTimes {
  const raw = readObject(path, "before measurement");
  const durations = new Map<string, number>();
  if (isRecord(raw.commands)) {
    const capture = raw.commands.test;
    requireEvidence(isRecord(capture) && Array.isArray(capture.fileDurations) && capture.fileDurations.length > 0,
      "before baseline has no test file durations");
    for (const entry of capture.fileDurations) {
      requireEvidence(isRecord(entry) && typeof entry.file === "string" && nonnegativeNumber(entry.durationMs),
        "before baseline contains an invalid file duration");
      const file = entry.file.replace(/^\.\//, "");
      requireEvidence(isCanonicalPath(file), "before baseline contains an invalid file path");
      // The baseline reporter can time the same path once in each project.
      durations.set(file, (durations.get(file) ?? 0) + entry.durationMs);
    }
  } else {
    const { nonce } = raw;
    requireEvidence(validNonce(nonce), "before report has no valid nonce");
    const report = readReport(raw, nonce);
    requireEvidence(report.files.size === report.requested.size, "before report did not complete every requested file");
    for (const [file, { start, end }] of report.files) durations.set(file, end - start);
  }
  return fileTimes(durations);
}

function readJournal(runDir: string) {
  const contents = readFileSync(join(runDir, "journal.jsonl"), "utf8");
  for (const [i, line] of contents.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      const row = readJson(line);
      requireEvidence(isRecord(row) && isRecord(row.data), "invalid event");
    } catch {
      throw new Error(`journal line ${i + 1} is unreadable`);
    }
  }
  // Keep the engine's physical line numbers for approval/replay accounting.
  return parseJournalText(contents);
}

function phaseReceipt(data: Record<string, unknown>, nonce: string, exitCode: number): void {
  const primary = data.evidenceReceipt;
  const receipts = [primary, ...(Array.isArray(data.evidenceReceipts) ? data.evidenceReceipts : [])];
  const bound = receipts.filter(isRecord).filter(r => r.nonce === nonce
    && typeof r.invocationId === "string" && !r.invocationId.endsWith(LISTING_INVOCATION_SUFFIX) && isRecord(r.termination)
    && (r.termination.kind === "exit" || r.termination.kind === "signal" || r.termination.kind === "timeout"));
  requireEvidence(bound.length > 0 && bound.every(r => r.invocationId === bound[0]!.invocationId
    && isRecord(r.termination) && r.termination.kind === "exit" && r.termination.exitCode === exitCode)
    && (nonce !== data.nonce || bound.some(r => r === primary)),
    `no consistent exit-${exitCode} evidence receipt for nonce ${nonce}`);
}

function readPhases(readings: Readings, subject: RunSubject): Phase[] {
  const { runId, taskId, attempt, subjectHead, nonce } = subject;
  const job = readObject(join(readings.runDir, `${reportName(nonce)}.job.json`), "verification job");
  const { admittedAt, repositoryAdmittedAt, state, waitingOn } = job;
  readings.job = {
    observedHolder: waitingOn !== undefined,
    ...(typeof state === "string" ? { state } : {}),
    ...(timestamp(admittedAt) ? { admittedAt } : {}),
    ...(timestamp(repositoryAdmittedAt) ? { repositoryAdmittedAt } : {}),
  };
  requireEvidence(job.version === 1 && isRecord(job.subject) && job.subject.runId === runId
    && job.subject.taskId === taskId && job.subject.attempt === attempt && job.subject.commit === subjectHead,
    "verification job names a different run, task, attempt or measured head");
  requireEvidence(state === "completed" && timestamp(admittedAt), "verification job has no completed admission");
  requireEvidence(repositoryAdmittedAt === undefined || (timestamp(repositoryAdmittedAt) && repositoryAdmittedAt <= admittedAt),
    "verification job has invalid repository admission timing");

  const { phases } = job;
  requireEvidence(Array.isArray(phases) && (phases.length === 2 || phases.length === 4), "invalid verification job phase chain");
  const first = phases[1]?.nonce;
  const continued = phases.length === 4;
  requireEvidence(validNonce(first) && (continued ? first !== nonce : first === nonce), "invalid first-pass nonce in job phase chain");
  const expected = [
    { phase: "discovery", nonce: first + LISTING_INVOCATION_SUFFIX, path: `listing-${first}.json` },
    { phase: "first-pass", nonce: first, path: reportName(first) },
    ...(continued ? [
      { phase: "continuation-discovery", nonce: nonce + LISTING_INVOCATION_SUFFIX, path: `listing-${nonce}.json`, parentNonce: first },
      { phase: "continuation", nonce, path: reportName(nonce), parentNonce: first },
    ] : []),
  ];
  const checked: Phase[] = [];
  readings.phases = checked;
  let previousEnd = admittedAt;
  for (const [i, want] of expected.entries()) {
    const actual = phases[i];
    // An archived run can move. The grader opens only the nonce-named artifacts in runDir.
    requireEvidence(isRecord(actual) && actual.phase === want.phase && actual.nonce === want.nonce
      && actual.parentNonce === ("parentNonce" in want ? want.parentNonce : undefined)
      && typeof actual.reportPath === "string" && basename(actual.reportPath) === want.path
      && actual.state === "completed" && actual.outcome === "completed", `invalid ${want.phase} in job phase chain`);
    const { startedAt, endedAt } = actual;
    requireEvidence(timestamp(startedAt) && timestamp(endedAt) && previousEnd <= startedAt && startedAt <= endedAt,
      `invalid ${want.phase} timing in job phase chain`);
    checked.push({ phase: want.phase, nonce: want.nonce, startedAt, endedAt,
      ...("parentNonce" in want ? { parentNonce: want.parentNonce } : {}) });
    previousEnd = endedAt;
  }
  return checked;
}

function measureFiles(readings: Readings, data: Record<string, unknown>, phases: Phase[]): FileTimes {
  const first = phases[1]!;
  const continuation = phases[3];
  const full = readManifest(readings.runDir, first.nonce);
  const retry = continuation && readManifest(readings.runDir, continuation.nonce, first.nonce);
  requireEvidence(!retry || (retry.size < full.size && [...retry].every(file => full.has(file))),
    "continuation manifest must be a proper subset of the first-pass expected manifest");

  const durations = new Map<string, number>();
  let passed = false;
  const completed = new Set<string>();
  const reports = (continuation ? [first, continuation] : [first]).map(phase => {
    const firstOfTwo = continuation !== undefined && phase === first;
    const exitCode = firstOfTwo ? 1 : 0;
    phaseReceipt(data, phase.nonce, exitCode);
    const report = readReport(readObject(join(readings.runDir, reportName(phase.nonce)), "test report"), phase.nonce);
    Object.assign(phase, { requestedFiles: report.requested.size, completedFiles: report.files.size, exitCode: report.exitCode, certificateAt: report.at });
    requireEvidence(report.exitCode === exitCode && report.at >= phase.startedAt && report.at <= phase.endedAt,
      `${phase.phase} terminal certificate disagrees with the process exit or timing`);
    if (!firstOfTwo) {
      const { errors, diagnostics } = report.certificate;
      requireEvidence((errors === undefined || errors === 0) && (diagnostics === undefined || (Array.isArray(diagnostics) && diagnostics.length === 0)),
        "terminal certificate records runner errors or malformed diagnostics");
    }
    for (const file of report.files.keys()) {
      requireEvidence(!completed.has(file), `duplicate completion across phases for ${file}`);
      completed.add(file);
    }
    return { phase, report };
  });
  for (const { phase, report } of reports) {
    // The first invocation requests the whole suite even when it only finishes its parallel files.
    const requested = phase === continuation ? retry! : full;
    const subset = retry && phase === first ? new Set([...full].filter(file => !retry.has(file))) : requested;
    requireEvidence(report.requested.size === requested.size && [...report.requested].every(file => requested.has(file)),
      `${phase.phase} requested files differ from its expected manifest`);
    for (const [file, { start, end, status }] of report.files) {
      requireEvidence(subset.has(file) && start >= phase.startedAt && status !== "failed",
        `${phase.phase} has an unexpected or failing completion for ${file}`);
      durations.set(file, end - start);
      passed ||= status === "passed";
    }
    requireEvidence(report.files.size === subset.size, `${phase.phase} did not complete its expected subset`);
  }
  requireEvidence(passed, "every file in the full manifest was skipped");
  return fileTimes(durations);
}

function measureRun(readings: Readings): number {
  const { runDir, taskId } = readings;
  const runId = parseRunId(basename(runDir));
  readings.runId = runId;
  const events = readJournal(runDir);
  const history = resolveTestHistory(events, runId);
  requireEvidence(history.ok, history.ok ? "" : history.reason);
  // The latest test verdict of this task must stand on its own receipts.
  const row = history.rows.filter(r => r.kind === "test" && r.taskId === taskId).at(-1);
  requireEvidence(row?.kind === "test", "no test gate row for this task");
  const { data, attempt } = row;
  const { nonce, subjectHead, load1Start } = data;
  const line = physicalLine(events, row.at);
  readings.row = { line, attempt, subjectHead, nonce, execution: row.exec };
  requireEvidence(row.exec !== "reused", "latest test row is a cached or replayed verdict");
  requireEvidence(row.exec !== "copy", "latest test row copied a nonce or receipt from another row");
  requireEvidence(row.exec === "full", "latest test row has no fresh full-scope verdict (selected, skipped, refused or unexecuted)");
  requireEvidence(data.pass === true, "latest full test gate did not pass");
  requireEvidence(validNonce(nonce) && subjectHead, "no manifested invocation nonce or measured head on the test row");

  if (nonnegativeNumber(load1Start)) readings.load1Start = load1Start;
  const start = events.filter(e => e.event === "run-start");
  const stamped = Object.hasOwn(data, "capacityStamp");
  const legacy = !stamped && data.capacity === undefined;
  const capacity = legacy && start.length === 1 && events.indexOf(start[0]!) < row.at
    ? readCapacity(start[0]!.data.environment) : readGateCapacity(data);
  if (capacity.state === "present") {
    readings.capacity = { ...capacity.capacity, source: legacy ? "run-start.environment (contemporaneous producer stamp)" : "gate-result.capacity" };
    readings.load1Limit = capacity.capacity.cores / LOAD_CORES_DIVISOR;
  }

  const phases = readPhases(readings, { runId, taskId, attempt, subjectHead, nonce });
  const wallMs = phases.at(-1)!.endedAt - phases[1]!.startedAt;
  readings.wallMs = wallMs;
  readings.after = measureFiles(readings, data, phases);

  // Even a complete measurement taken under the wrong capacity or load is useful in the record.
  requireEvidence(capacity.state === "present", stamped ? "gate row has an ineligible capacity stamp"
    : `${legacy ? "run-start environment" : "gate row"} has no valid capacity stamp`);
  requireEvidence(capacity.capacity.forkCap === REQUIRED_FORK_CAP,
    `fork cap ${capacity.capacity.forkCap} differs from required cap ${REQUIRED_FORK_CAP}`);
  requireEvidence(nonnegativeNumber(load1Start), "no valid load1Start reading");
  const load1Limit = capacity.capacity.cores / LOAD_CORES_DIVISOR;
  requireEvidence(load1Start <= load1Limit, `load1Start ${load1Start} exceeds half the recorded cores (${load1Limit})`);
  requireEvidence(readings.job?.observedHolder === false, "verification job observed a lease holder");
  return wallMs;
}

/** SCOPE-2290 A9 / R68. Measure the producer's stored evidence only, with no host sampling or execution. */
export function gradePromise(runDir: string, taskId: string, beforePath: string): PromiseRecord {
  const readings: Readings = { runDir: resolve(runDir), taskId, beforePath: resolve(beforePath) };
  const record = { version: 1, wallLimitMs: WALL_LIMIT_MS, requiredForkCap: REQUIRED_FORK_CAP } as const;
  let beforeError: string | undefined;
  try {
    readings.before = readBefore(readings.beforePath);
  } catch (error) {
    beforeError = `Before comparison unavailable (${error instanceof Error ? error.message : String(error)})`;
  }
  let wallMs: number;
  try {
    wallMs = measureRun(readings);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ...record, ...readings, grade: "ungradeable", reason: beforeError ? `${reason}. ${beforeError}` : reason,
      fallback: "OBSERVER out-of-run measurement with a quiet-machine probe" };
  }
  if (beforeError) return { ...record, ...readings, grade: "ungradeable", reason: beforeError };
  return { ...record, ...readings, grade: wallMs <= WALL_LIMIT_MS ? "pass" : "over" };
}

export function renderPromise(record: PromiseRecord): string[] {
  const minutes = (ms: number | undefined, places: number) => ms === undefined ? "n/a" : (ms / MINUTE_MS).toFixed(places);
  const lines = [
    record.grade === "ungradeable" ? `ungradeable — ${record.reason}`
      : `${record.grade} — ${minutes(record.wallMs, 1)} minutes wall (${record.wallMs} ms, limit 25 minutes)`,
    `Total file-min before ${minutes(record.before?.totalMs, 2)} | after ${minutes(record.after?.totalMs, 2)}`,
  ];
  if (record.capacity) lines.push(`Fork cap ${record.capacity.forkCap} from ${record.capacity.source}`);
  if (record.after) {
    const before = new Map(record.before?.files.map(({ file, durationMs }) => [file, durationMs]));
    lines.push("Top thirty files by current file-min", "before | after | file");
    for (const { file, durationMs } of record.after.files.slice(0, 30)) {
      lines.push(`${minutes(before.get(file), 2)} | ${minutes(durationMs, 2)} | ${file}`);
    }
  }
  if (record.grade === "ungradeable" && record.fallback) lines.push(record.fallback);
  lines.push(`PROMISE_RECORD ${jsonLine(record)}`);
  return lines;
}
