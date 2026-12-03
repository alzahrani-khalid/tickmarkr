import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filesGlob } from "../graph/files-glob.js";
import { gitSync, readCapacity, type RunCapacity } from "../run/git.js";
import type { Baseline, BaselineCommand, BaselineFileDuration } from "./baseline.js";
import { readTestReport } from "./test-manifest.js";
import type { GateResult } from "./types.js";

/**
 * Queue row 560, report-only for 2.29.0 (R80, R82): what each file the ACCEPTED full job ran cost against
 * the baseline capture. Every file is classified before any threshold. The row never changes a pass,
 * funds no repair and re-measures nothing; the red cost gate is queue row 569.
 */
export const NEW_FILE_MS = 15_000;
export const GROWN_MS = 15_000;
export const MIN_SCALE_FILES = 5;
export const UNMEASURED_REASONS = ["no baseline record", "skipped baseline", "no candidate record", "partial capture", "duplicate", "legacy record", "capacity mismatch"] as const;
export type UnmeasuredReason = typeof UNMEASURED_REASONS[number];

export interface CandidateRecord { file: string; project: string; durationMs: number; failed?: true; status?: "passed" | "failed" | "skipped" }
export interface TestCostFile {
  file: string;
  project: string;
  basis: "proven-addition" | "pre-existing";
  /** new-over-15s / grown: a suspect; within: under its rule; rule-unmeasured: compatible records, no scale. */
  verdict: "new-over-15s" | "grown" | "within" | "rule-unmeasured" | "unmeasured";
  candidateMs?: number;
  baselineMs?: number;
  scaledBaselineMs?: number;
  reason?: UnmeasuredReason;
}
export interface TestCostRow {
  subject: string;
  nonce: string;
  manifestReport: string;
  baseline: { commit: string | null; timingOrigin: string | null; tree: "read" | "unreadable" | "no commit" };
  capacity: { candidate: RunCapacity | null; baseline: RunCapacity | null };
  scale: number | null;
  scaleFiles: number;
  grownRule: "measured" | "unmeasured";
  sources: { candidate: "test-reporter"; baseline: "test-reporter" | "legacy" | "none" };
  /** The baseline side the review matches on: its capture commit and timing origin; null without provenance. */
  source: string | null;
  counts: { files: number; additions: number; suspects: number; unmeasured: number };
  /** Every file but a pre-existing one within its rule: additions, suspects and unmeasured files. */
  files: TestCostFile[];
}

const sameCap = (a?: RunCapacity | null, b?: RunCapacity | null) => !!a && !!b && a.forkCap === b.forkCap && a.cores === b.cores;
const isDuration = (ms: unknown): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms >= 0;

interface Fraction { n: bigint; d: bigint }

/** Preserve the reporter's decimal milliseconds, including scientific notation. */
function milliseconds(ms: number): Fraction {
  const [mantissa, exponent = "0"] = ms.toString().split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const places = fraction.length - Number(exponent);
  const digits = BigInt(whole + fraction);
  return places < 0 ? { n: digits * 10n ** BigInt(-places), d: 1n } : { n: digits, d: 10n ** BigInt(places) };
}

/** Convert only for reporting or checking scale range. Converting each operand could overflow even for a finite quotient. */
function fractionValue({ n, d }: Fraction): number {
  const places = 20 + d.toString().length - n.toString().length;
  const digits = places < 0 ? n / (d * 10n ** BigInt(-places)) : (n * 10n ** BigInt(places)) / d;
  return Number(`${digits}e${-places}`);
}

/** The capture a cost report rests on; a baseline without provenance has none, and nothing matches it. */
export function costSource(baseline: Pick<Baseline, "provenance"> | undefined): string | null {
  const p = baseline?.provenance;
  return p && typeof p.baseRef === "string" && p.baseRef && typeof p.capturedAt === "string" && p.capturedAt ? `${p.baseRef}@${p.capturedAt}` : null;
}

/** Pure classification of one accepted full job's per-file records against the baseline capture. */
export function classifyTestCost(input: {
  manifest: readonly string[];
  candidate: readonly CandidateRecord[];
  duplicates?: readonly string[];
  entry: BaselineCommand | undefined;
  candidateCapacity?: RunCapacity;
  /** True unless the file is provably absent from the baseline capture commit's tree. */
  inBaselineTree: (file: string) => boolean;
}): Pick<TestCostRow, "scale" | "scaleFiles" | "grownRule" | "counts" | "files"> & { sources: TestCostRow["sources"]["baseline"] } {
  const entry = input.entry;
  const base: readonly BaselineFileDuration[] = entry?.fileDurations ?? [];
  const dups = new Set(input.duplicates ?? []);
  const capacityOk = sameCap(input.candidateCapacity, entry?.capacity);
  const all: TestCostFile[] = [];
  const compared: { row: TestCostFile; candidate: Fraction; baseline: Fraction }[] = [];
  const ratios: Fraction[] = [];
  for (const file of new Set(input.manifest)) {
    const records = input.candidate.filter((r) => r.file === file);
    const baseRecords = base.filter((r) => r.file === file);
    const addition = baseRecords.length === 0 && !input.inBaselineTree(file);
    const projects = records.length ? [...new Set(records.map((r) => r.project))] : [""];
    for (const project of projects) {
      const mine = records.filter((r) => r.project === project);
      const c = isDuration(mine[0]?.durationMs) ? mine[0] : undefined;
      if (addition) {
        all.push(mine.length > 1 || dups.has(file) ? { file, project, basis: "proven-addition", verdict: "unmeasured", reason: "duplicate" }
          : c ? { file, project, basis: "proven-addition", candidateMs: c.durationMs, verdict: c.durationMs > NEW_FILE_MS ? "new-over-15s" : "within" }
            : { file, project, basis: "proven-addition", verdict: "unmeasured", reason: "no candidate record" });
        continue;
      }
      const baseMine = baseRecords.filter((r) => r.project !== undefined && r.project === project);
      const b = baseMine[0];
      // Closed reason list, most specific first; capacity is asked only of two otherwise comparable records.
      const reason: UnmeasuredReason | undefined = mine.length > 1 || baseMine.length > 1 || dups.has(file) ? "duplicate"
        : !c ? "no candidate record"
          : !b && entry?.partial ? "partial capture"
            : !b && baseRecords.some((r) => r.project === undefined) ? "legacy record"
              : !b || b.failed || !isDuration(b.durationMs) ? "no baseline record"
                : b.status === "skipped" ? "skipped baseline"
                  : entry?.partial ? "partial capture"
                    : !capacityOk ? "capacity mismatch" : undefined;
      if (reason) { all.push({ file, project, basis: "pre-existing", verdict: "unmeasured", reason, ...(c ? { candidateMs: c.durationMs } : {}) }); continue; }
      const row: TestCostFile = { file, project, basis: "pre-existing", verdict: "rule-unmeasured", candidateMs: c!.durationMs, baselineMs: b!.durationMs };
      all.push(row);
      const candidate = milliseconds(c!.durationMs);
      const baseline = milliseconds(b!.durationMs);
      compared.push({ row, candidate, baseline });
      if (c!.status === "passed" && !c!.failed && candidate.n > 0n && baseline.n > 0n) {
        ratios.push({ n: candidate.n * baseline.d, d: candidate.d * baseline.n });
      }
    }
  }
  // Exact rational median of c/b over green files positive on both sides: no rounding reaches a threshold.
  ratios.sort((x, y) => {
    const delta = x.n * y.d - y.n * x.d;
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  });
  let scale: number | null = null;
  if (ratios.length >= MIN_SCALE_FILES) {
    const m = Math.floor(ratios.length / 2);
    const lo = ratios[m - 1]!, hi = ratios[m]!;
    const median = ratios.length % 2 ? hi : { n: lo.n * hi.d + hi.n * lo.d, d: 2n * lo.d * hi.d };
    const value = fractionValue(median);
    if (Number.isFinite(value) && value > 0) {
      scale = value;
      for (const { row, candidate, baseline } of compared) {
        const scaled = { n: baseline.n * median.n, d: baseline.d * median.d };
        row.scaledBaselineMs = fractionValue(scaled);
        // Put both timings over the same denominator before applying either strict threshold.
        const c = candidate.n * scaled.d;
        const b = scaled.n * candidate.d;
        const threshold = BigInt(GROWN_MS) * candidate.d * scaled.d;
        row.verdict = c - b > threshold && 2n * c > 3n * b ? "grown" : "within";
      }
    }
  }
  const files = all.filter((f) => f.basis === "proven-addition" || f.verdict !== "within");
  return {
    scale, scaleFiles: ratios.length, grownRule: scale === null ? "unmeasured" : "measured",
    sources: !base.length ? "none" : base.some((r) => r.project === undefined) ? "legacy" : "test-reporter",
    counts: { files: all.length, additions: all.filter((f) => f.basis === "proven-addition").length,
      suspects: all.filter((f) => f.verdict === "grown" || f.verdict === "new-over-15s").length,
      unmeasured: all.filter((f) => f.verdict === "unmeasured").length },
    files,
  };
}

/** tickmarkr's own git against THIS worktree: an inherited GIT_DIR or GIT_WORK_TREE never redirects it. */
function ownGit(cwd: string, args: string[]): string | undefined {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  try { const r = gitSync(cwd, args, { env }); return r.status === 0 && typeof r.stdout === "string" ? r.stdout : undefined; } catch { return undefined; }
}

interface Leg { path: string; nonce: string; files: readonly string[] }
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The row for an ACCEPTED fresh full proof, or undefined when it carries no freshly timed, bound report. */
export function buildTestCostRow(worktree: string, proof: GateResult, baseline: Baseline): TestCostRow | undefined {
  const { reportPath, nonce, manifest, recovery } = (proof.meta ?? {}) as { reportPath?: unknown; nonce?: unknown; manifest?: unknown; recovery?: { firstNonce?: unknown; firstReportPath?: unknown; files?: unknown } };
  if (!str(reportPath) || !str(nonce) || !Array.isArray(manifest) || !manifest.every(str)) return undefined;
  // A single-fork continuation: the first pass timed every file it completed, the continuation the stranded rest.
  let legs: Leg[] = [{ path: reportPath, nonce, files: manifest }];
  if (recovery !== undefined) {
    if (!str(recovery.firstReportPath) || !str(recovery.firstNonce) || !Array.isArray(recovery.files)) return undefined;
    const stranded = new Set(recovery.files as string[]);
    legs = [{ path: recovery.firstReportPath, nonce: recovery.firstNonce, files: manifest.filter((f) => !stranded.has(f)) },
      { path: reportPath, nonce, files: [...stranded] }];
  }
  const candidate: CandidateRecord[] = [];
  const duplicates: string[] = [];
  for (const leg of legs) {
    const report = readTestReport(leg.path) as (ReturnType<typeof readTestReport> & { fileDurations?: Record<string, CandidateRecord> }) | undefined;
    if (!report || report.nonce !== leg.nonce) return undefined;
    const own = new Set(leg.files);
    for (const r of Object.values(report.fileDurations ?? {})) {
      if (!r || !str(r.file) || !own.has(r.file) || typeof r.project !== "string" || !isDuration(r.durationMs)) continue;
      const done = report.completed[r.file];
      candidate.push({ file: r.file, project: r.project, durationMs: r.durationMs, ...(r.failed ? { failed: true as const } : {}), ...(done ? { status: done.status } : {}) });
    }
    duplicates.push(...(report.duplicateCompletions ?? []).filter((f) => own.has(f)));
  }
  // The subject the invocation bound when its job started, never a later HEAD.
  let subject: unknown;
  try { subject = (JSON.parse(readFileSync(`${legs[0]!.path}.job.json`, "utf8")) as { subject?: { commit?: unknown } }).subject?.commit; } catch { subject = undefined; }
  if (!str(subject)) return undefined;
  const ref = baseline.provenance?.baseRef;
  const commit = str(ref) ? ownGit(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() : undefined;
  const listing = commit ? ownGit(worktree, ["ls-tree", "-r", "-z", "--name-only", commit]) : undefined;
  const tree = listing === undefined ? undefined : new Set(listing.split("\0"));
  // An unread tree proves no addition: such a file stays pre-existing and is reported, never mislabelled.
  const inBaselineTree = (file: string) => !tree || tree.has(file);
  const entry = baseline.commands.test;
  const candidateCapacity = (proof as { capacity?: RunCapacity }).capacity;
  const { sources, ...rest } = classifyTestCost({ manifest, candidate, duplicates, entry, candidateCapacity, inBaselineTree });
  return {
    subject, nonce, manifestReport: reportPath,
    baseline: { commit: commit ?? (str(ref) ? ref : null), timingOrigin: baseline.provenance?.capturedAt ?? null, tree: !str(ref) ? "no commit" : tree ? "read" : "unreadable" },
    capacity: { candidate: candidateCapacity ?? null, baseline: entry?.capacity ?? null },
    sources: { candidate: "test-reporter", baseline: sources }, source: costSource(baseline), ...rest,
  };
}

export const testCostPath = (artifactDir: string, taskId: string) => join(artifactDir, `test-cost-${taskId}.json`);
export function persistTestCost(artifactDir: string | undefined, taskId: string, row: TestCostRow): void {
  if (artifactDir) try { writeFileSync(testCostPath(artifactDir, taskId), JSON.stringify(row)); } catch { /* report-only */ }
}

type Loose = Record<string, unknown>;
const obj = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown) => isDuration(v) && Number.isInteger(v);
const isCap = (c: unknown) => c === null || readCapacity(c).state === "present";
const isFile = (f: unknown) => obj(f) && str(f.file) && typeof f.project === "string"
  && (f.basis === "proven-addition" || f.basis === "pre-existing")
  && (f.verdict === "unmeasured" ? UNMEASURED_REASONS.some((r) => r === f.reason)
    : ["new-over-15s", "grown", "within", "rule-unmeasured"].some((v) => v === f.verdict))
  && [f.candidateMs, f.baselineMs, f.scaledBaselineMs].every((v) => v === undefined || isDuration(v));
/** A row a renderer can draw: a journaled or persisted row missing any field is no report at all. */
export function isTestCostRow(v: unknown): v is TestCostRow {
  if (!obj(v) || !str(v.subject) || !str(v.nonce) || !str(v.manifestReport)) return false;
  const { baseline, capacity, sources, counts, files } = v;
  return obj(baseline) && (baseline.commit === null || str(baseline.commit)) && (baseline.timingOrigin === null || str(baseline.timingOrigin))
    && (baseline.tree === "read" || baseline.tree === "unreadable" || baseline.tree === "no commit")
    && obj(capacity) && isCap(capacity.candidate) && isCap(capacity.baseline)
    && (v.scale === null ? v.grownRule === "unmeasured" : isDuration(v.scale) && v.scale > 0 && v.grownRule === "measured")
    && count(v.scaleFiles)
    && obj(sources) && sources.candidate === "test-reporter"
    && (sources.baseline === "test-reporter" || sources.baseline === "legacy" || sources.baseline === "none")
    && (v.source === null || str(v.source))
    && obj(counts) && [counts.files, counts.additions, counts.suspects, counts.unmeasured].every(count)
    && Array.isArray(files) && files.every(isFile);
}
export function readPersistedTestCost(artifactDir: string | undefined, taskId: string): TestCostRow | undefined {
  if (!artifactDir) return undefined;
  try { const v: unknown = JSON.parse(readFileSync(testCostPath(artifactDir, taskId), "utf8")); return isTestCostRow(v) ? v : undefined; } catch { return undefined; }
}

/** A committed filename is data: control bytes and line separators render escaped, never raw. */
export const clean = (v: unknown): string => String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
const secs = (ms: number | undefined) => typeof ms !== "number" ? "?" : `${(ms / 1000).toFixed(1)} s`;
const capText = (c: RunCapacity | null) => c ? `${c.forkCap}/${c.cores}` : "unrecorded";
const short = (v: unknown, n = 12) => typeof v === "string" ? clean(v.slice(0, n)) : "unknown";
export function renderTestCostFile(f: TestCostFile): string {
  const id = clean(f.file) + (f.project ? ` [${clean(f.project)}]` : "");
  if (f.verdict === "unmeasured") return `${id} unmeasured (${clean(f.reason)})`;
  if (f.basis === "proven-addition") return `${id} proven addition ${secs(f.candidateMs)}, no baseline (new-file rule > 15 s: ${f.verdict === "new-over-15s" ? "over" : "within"})`;
  return `${id} ${clean(f.verdict)} ${secs(f.candidateMs)} vs ${secs(f.scaledBaselineMs ?? f.baselineMs)}${f.scaledBaselineMs === undefined ? " unscaled" : " scaled"}`;
}
export function renderTestCostRow(row: TestCostRow): string {
  const scale = row.scale === null ? `no scale (${row.scaleFiles} comparable; grown rule unmeasured)` : `scale ×${row.scale.toFixed(2)} over ${row.scaleFiles} files`;
  const origin = typeof row.baseline.timingOrigin === "string" ? clean(row.baseline.timingOrigin) : "unknown";
  return [`subject ${short(row.subject)} nonce ${short(row.nonce)} report ${clean(row.manifestReport)}; ${row.counts.suspects} suspect, ${row.counts.additions} added, ${row.counts.unmeasured} unmeasured of ${row.counts.files}; ${scale}`,
    `baseline ${short(row.baseline.commit)} @ ${origin}; capacity candidate ${capText(row.capacity.candidate)} baseline ${capText(row.capacity.baseline)}; sources ${clean(row.sources.candidate)}/${clean(row.sources.baseline)}`,
    ...row.files.map(renderTestCostFile)].join("; ");
}

/** status and report: the last journaled row per task — report-only, never a gate. */
export function testCostLines(events: readonly { event: string; taskId?: string; data: Record<string, unknown> }[]): string[] {
  const last = new Map<string, TestCostRow>();
  for (const e of events) if (e.event === "test-cost" && e.taskId && isTestCostRow(e.data)) last.set(e.taskId, e.data);
  return last.size ? ["test cost — report only, never a gate:", ...[...last].map(([id, row]) => `  ${clean(id)} ${renderTestCostRow(row)}`)] : [];
}

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

function addedTestFiles(worktree: string, baseRef: string, files: string[]): string[] {
  const output = ownGit(worktree, ["diff", "--name-status", "-z", "--diff-filter=A", "--find-renames", "--end-of-options", `${baseRef}..HEAD`, "--"]);
  if (!output) return [];
  const fields = output.split("\0");
  const inScope = files.length ? filesGlob(files) : () => true;
  const added: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const path = fields[i + 1]!;
    if (fields[i] === "A" && TEST_FILE_RE.test(path) && inScope(path)) added.push(path);
  }
  return added;
}

/** The static line, then the measured line or "no cost report yet". A diff with no static cost and no
 * artifact leaves the brief bytes pinned in tests/gates/review.test.ts. */
export function reviewCostSection(opts: { baseRef: string; files: string[]; artifactDir?: string; taskId: string; worktree: string }): string {
  const added = addedTestFiles(opts.worktree, opts.baseRef, opts.files);
  if (!added.length && (!opts.artifactDir || !existsSync(testCostPath(opts.artifactDir, opts.taskId)))) return "";
  const paths = added.length ? ` (${added.map(clean).join(", ")})` : "";
  const line = `static cost (from the diff alone): ${added.length} new test file${added.length === 1 ? "" : "s"}${paths}`;
  const persisted = readPersistedTestCost(opts.artifactDir, opts.taskId);
  let measured = "measured cost: no cost report yet";
  if (persisted?.baseline.commit?.trim() && persisted.baseline.timingOrigin?.trim() && opts.artifactDir) {
    const subject = ownGit(opts.worktree, ["rev-parse", "HEAD"])?.trim();
    let source: string | null = null;
    try {
      source = costSource(JSON.parse(readFileSync(join(opts.artifactDir, "baseline.json"), "utf8")) as Baseline);
    } catch { /* no baseline: no match */ }
    if (subject === persisted.subject && source !== null && source === persisted.source) {
      measured = `measured cost (persisted report): ${renderTestCostRow(persisted)}`;
    }
  }
  return `## Test cost (report only, never a gate)\n${line}\n${measured}\n\n`;
}
