import { nodeVersions, readNodeRuntimes, type NodeVersions } from "../run/node-runtime.js";
import { describeTimeout } from "../run/host-interruption.js";
import { isNpmCacheAccessDenial, splitNpmCacheAccessDenial } from "./host-fault.js";
import { type ListedFailure, ranToTheEnd, READERS, readListing } from "./listed-failures.js";
import { notTheWrapper, type OutputLine, relabelled, saidAnew, type UnreadOutput, unreadOutput } from "./unread-output.js";
import { createHash, randomUUID } from "node:crypto";
import { type EvidenceArtifact, type GateEvidenceReceipt, type ShellReceipt } from "../run/protocol.js";
import { EVICTION_TOMBSTONE_LIMIT, EVICTION_TOMBSTONES_FILE, type EvictionTombstone, parseEvictionTombstones } from "../run/receipt-resolver.js";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, rmdirSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_EVIDENCE_QUOTA_BYTES, type TickmarkrConfig } from "../config/config.js";
import type { AcceptanceItem } from "../graph/schema.js";
import { KILLED_EXITS, WORKTREES_DIR, dependencyLinkRefusal, gitSync, DEFAULT_SHELL_TIMEOUT_MS, describeCapacity, gateInvocationId, GateInvocationRefusal, type GateInvocationHook, type GateInvocationRole, type RunCapacity, sameCapacity, sh, type ShellOptions, type ShResult } from "../run/git.js";
import { executionSignal } from "../run/execution-budget.js";
import { asSettings, hidden, hideIn, secretsOf, withoutSecretsOf } from "../run/local-secrets.js";
import { SECRET_NAME } from "../run/redact.js";
import type { GateOutcome } from "../run/outcome.js";
import type { GateResult } from "./types.js";
import { stampStructuredInfra } from "./cache.js";
import { shq } from "../adapters/types.js";
import { testReporterSource } from "./test-reporter.js";
import { inParts, type Parts, UNSEEN_PARTS, type WorsePart } from "./command-parts.js";
import { ignoresFor, onlyLinters, ownFilesOf, ownFindings, type OwnFindings } from "./own-files.js";
import { captureTestManifest, withoutOwnTests, commandsOf, isVitestTestCommand, leftTestsOut, manifestChildEnv, manifestFileCount, ownFileCount, oneWorker, ownPool, provesBaselineRerun, reachesVitest, readTestReport, reportedTestFailures, singleForkRetryCommand, verifyManifestReport, vitestMajor, withoutBail, withoutCoverage, type RecordedTestFailure, type TestReport } from "./test-manifest.js";
import { limitOf, missedLimits, onlyMissedLimits } from "./coverage-limit.js";
import { cannotFail, testCount } from "./no-tests.js";
import { watches } from "./watches.js";
import { runToTheEnd, type StoppedEarly, stoppedEarly, stoppedEarlyDetails, VITEST_STOP } from "./stopped-early.js";

/**
 * T7: the capacity a gate's own command ran under rides the RESULT, beside the verdict it explains,
 * rather than inside `meta` — `meta` is a machine-readable extras bag several callers compare
 * wholesale, and identity that a later session keys reuse on does not belong in a bag. Declared here,
 * at the one producer, because only a battery gate has a command whose child received a fork cap:
 * every other gate leaves the field absent, which is the honest reading of "this gate divided
 * nothing". The daemon lifts it verbatim onto the journal's gate row (src/run/daemon.ts).
 */
declare module "./types.js" {
  interface GateResult {
    capacity?: RunCapacity;
    evidenceReceipt?: GateEvidenceReceipt;
    evidenceReceipts?: GateEvidenceReceipt[];
  }
}

/** Receipt storage is observational. An invocation hook can refuse execution. */
export interface GateEvidenceOptions {
  artifactDir?: string;
  runId?: string;
  taskId?: string;
  attempt?: number;
  subjectCommit?: string;
  quotaBytes?: number;
  env?: NodeJS.ProcessEnv;
  invocationHook?: GateInvocationHook;
  /** Injectable storage boundary; mandatory manifest/reporter writes do not use it. */
  write?: (path: string, bytes: Buffer) => void;
}
export const EVIDENCE_TAIL_BYTES = 16 * 1024;
/** The default per-run quota; `gates.evidenceQuotaBytes` in config overrides it (OBS-1140). */
export const EVIDENCE_RUN_QUOTA_BYTES = DEFAULT_EVIDENCE_QUOTA_BYTES;

export type RedactionCounts = NonNullable<GateEvidenceReceipt["redaction"]["counts"]>;
/** Benign environment locations substituted by name; every other redaction is material. */
const BENIGN_ENV_KEYS = ["HOME", "TMPDIR"] as const;

const REDACTION_CATEGORIES = ["token", "assignment", "secretEnv", "benignEnv"] as const;

/** What scripts set under the name of a secret, or with a password in it: `API_TOKEN=... node check.js`. Any other value, such as `production`, is an ordinary word. */
export const secretsIn = (lines: readonly string[]): string => lines
  .flatMap((line) => [...line.matchAll(/(?:^|[\s;&|('"])([A-Za-z_]\w*)=(?:'[^']*'|"(?:[^"$\\]|\\[\s\S])*"|(?:[^\s;&|'"\\]|\\[\s\S])+)/g)].filter(([all, name]) => SECRET_NAME.test(name!) || /:\/\/[^/\s:@]*:[^/\s@]+@/.test(all)).map(([all]) => all.replace(/^[\s;&|('"]/, ""))).join(" ");

/** The command and each script that it starts, as they are written. */
export const scriptLines = (command: string, cwd: string): string[] => [command, ...commandsOf(command, cwd, false, [], true).flatMap(({ through }) => through.map(({ line }) => line))];
/** And the secrets of an ignored `.env`: a check can print those too. */
export const toldLines = (command: string, cwd: string): string[] => [...scriptLines(command, cwd), ...asSettings(secretsOf(cwd, gitSync))];
/** A log that is kept as it was printed, only without those values: npm prints each script that it starts. */
export const withoutSecrets = (text: string, lines: readonly string[]): string => gateEvidencePairs({}, secretsIn(lines), {})
  .reduce((all, [, value]) => value.length > 3 ? all.replaceAll(value, () => "[REDACTED]") : all, text)
  .replace(/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@"']*:)[^/\s@"']+@/gi, "$1[REDACTED]@");

/** Keep inherited, evidence, and inline values as separate pairs, including overridden values. */
function gateEvidencePairs(env: NodeJS.ProcessEnv, command: string, inheritedEnv: NodeJS.ProcessEnv): [string, string][] {
  const pairs = [...Object.entries(inheritedEnv), ...Object.entries(env)]
    .filter((entry): entry is [string, string] => entry[1] !== undefined);
  for (const match of command.matchAll(/(?:^|[\s;&|(])([A-Za-z_][A-Za-z_0-9]*)=(?:'([^']*)'|"((?:[^"$\\]|\\[\s\S])*)"|((?:[^\s;&|\\]|\\[\s\S])+))/g)) {
    const [, name, single, double, plain] = match, written = single ?? double ?? plain!;
    // As it is written, since npm prints the script, and as the program gets it: `"a\$b"` is `a$b` (queue row 668).
    pairs.push([name!, written]);
    if (single === undefined && written.includes("\\")) pairs.push([name!, written.replace(double !== undefined ? /\\([$`"\\\n])/g : /\\([\s\S])/g, (_all, one: string) => one === "\n" ? "" : one)]);
  }
  return pairs;
}

/**
 * OBS-1139: every category scans the ORIGINAL text on its own; overlapping spans then merge into one
 * span counted once under its highest-priority member — token, assignment, secret environment, benign
 * HOME/TMPDIR — so precedence never depends on which match starts first. Counts only: never a value.
 */
export function classifyGateOutput(text: string, env: NodeJS.ProcessEnv, command = "", inheritedEnv: NodeJS.ProcessEnv = process.env): { text: string; counts: RedactionCounts } {
  const benign: { value: string; label: string }[] = [];
  const secrets = new Set<string>();
  // Closed pair rule, first match wins: HOME/TMPDIR is benign when longer than one; empty is nothing;
  // length >= 8 is secret; a secret name with a flag literal (0, 1, true, false, yes, no, on, off)
  // or all ASCII digits is nothing; another short secret-named value is secret; other short values
  // are nothing. A value of several lines counts in the ways in which it is printed too. Cost: short all-digit secrets and flag literals are no longer withheld. Span
  // precedence still makes a secret equal to HOME/TMPDIR win over the benign location label.
  for (const [name, value] of gateEvidencePairs(env, command, inheritedEnv)) {
    if ((BENIGN_ENV_KEYS as readonly string[]).includes(name)) {
      if (value.length > 1) benign.push({ value, label: `$${name}` });
    } else if (!value) {
      continue;
    } else if (value.length >= 8) {
      secrets.add(value);
      if (/[\r\n]/.test(value)) {
        // A quoted value has its line breaks written out, and Node's own diffs show a long one line by line. A short line with a space,
        // such as `"project_id": "shop",` in the JSON of an account, is an ordinary one.
        if (value.length <= 10_000) secrets.add(JSON.stringify(value).slice(1, -1));
        const lines = SECRET_NAME.test(name) ? value.split(/\r?\n/).map((line) => line.trim()) : [];
        for (const line of lines.filter((one) => one.length >= (/\s/.test(one) ? 40 : 8)).slice(0, 200)) secrets.add(line);
      }
    } else if (SECRET_NAME.test(name)
      && !/^(?:0|1|true|false|yes|no|on|off)$/i.test(value) && !/^[0-9]+$/.test(value)) {
      secrets.add(value);
    }
  }
  const literal = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokens = String.raw`\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b`;
  const inAddresses = String.raw`\b[a-z][a-z0-9+.-]*://[^/\s:@"']*:[^/\s@"']+@`; // `postgres://user:password@`, however its other parts were put together
  const assignments = String.raw`(?:authorization["']?\s*[:=]\s*[\["'\s]*(?:bearer|basic|token)\b|\bbearer\s(?=\s*[^\s"']*[\d._~+/=-])|(?:api[_-]?key|token|password|secret)(?:\s*[:=]|["']\s*:\s*["']))\s*[^\s"']+`;
  // Every value scans the original text on its own: an alternation would consume the first match and
  // skip a longer overlapping value's tail, so precedence is resolved on the collected spans instead.
  const scan = (source: string, rank: number, label?: string) =>
    [...text.matchAll(new RegExp(source, "gi"))].map(m => ({ start: m.index, end: m.index + m[0].length, rank, label }));
  const spans = [
    ...scan(tokens, 0), ...scan(assignments, 1), ...scan(inAddresses, 1),
    ...[...secrets].flatMap(v => scan(literal(v), 2)),
    ...benign.flatMap(b => scan(literal(b.value), 3, b.label)),
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: typeof spans = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (!last || span.start >= last.end) { merged.push({ ...span }); continue; }
    // C-11 (D-673): a benign value nested in (or identical to) another is one location, named by the containing
    // span, which sorts first. Only a PARTIAL overlap of two different benign values is ambiguous: withhold it.
    if (last.rank === 3 && span.rank === 3 && last.label !== span.label && span.end > last.end) last.rank = 2;
    else last.rank = Math.min(last.rank, span.rank);
    last.end = Math.max(last.end, span.end);
  }
  const counts: RedactionCounts = { token: 0, assignment: 0, secretEnv: 0, benignEnv: 0 };
  let out = "", at = 0;
  for (const { start, end, rank, label } of merged) {
    counts[REDACTION_CATEGORIES[rank]!]++;
    out += text.slice(at, start) + (rank === 3 ? label! : "[REDACTED]");
    at = end;
  }
  return { text: out + text.slice(at), counts };
}

export function redactGateOutput(text: string, env: NodeJS.ProcessEnv, command = ""): string {
  return classifyGateOutput(text, env, command).text;
}

/** Material means bytes were withheld; a benign location substitution withholds nothing. */
export const redactionMaterial = (c: RedactionCounts): boolean => c.token + c.assignment + c.secretEnv > 0;

function readEvictionTombstones(root: string): EvictionTombstone[] {
  try { return parseEvictionTombstones(readFileSync(join(root, EVICTION_TOMBSTONES_FILE))); } catch { return []; }
}

/** Resolve a snapshot reference against actual bytes: eviction never fabricates a live artifact. */
export function resolveEvidenceArtifact(root: string, ref: EvidenceArtifact): EvidenceArtifact {
  if (ref.availability !== "available") return ref;
  if (ref.path.startsWith("/") || ref.path.includes("\\") || ref.path.split("/").includes("..")) return { ...ref, availability: "missing" };
  try {
    const bytes = readFileSync(join(root, ref.path));
    return bytes.length === ref.retainedBytes && createHash("sha256").update(bytes).digest("hex") === ref.sha256
      ? ref : { ...ref, availability: "missing" };
  } catch { return { ...ref, availability: "missing" }; }
}

export function beginGateEvidence(cwd: string, gate: string, command: string, opts: GateEvidenceOptions = {}, nonce?: string) {
  const invocationNonce = nonce ?? randomUUID();
  let invocationId = invocationNonce;
  let shellAttempt = 1;
  const artifactKey = (id: string) => /^[a-zA-Z0-9-]+$/.test(id) ? id : createHash("sha256").update(id).digest("hex");
  let artifactId = artifactKey(invocationId);
  let subjectCommit = opts.subjectCommit ?? null;
  if (!subjectCommit) {
    try {
      const result = gitSync(cwd, ["rev-parse", "HEAD"]);
      if (result.status === 0 && result.stdout.trim()) subjectCommit = result.stdout.trim();
    } catch { /* unknown subject */ }
  }
  const root = opts.artifactDir ?? join(tmpdir(), "tickmarkr-gate-evidence", createHash("sha256").update(cwd).digest("hex"));
  const inheritedEnv = { ...process.env };
  const evidenceEnv = { ...opts.env };
  // The scripts that the command starts can set secrets of their own.
  const told = `${command} ${secretsIn(toldLines(command, cwd))}`;
  let observed: ShellReceipt | undefined;
  let pendingId: string | undefined;
  const history: GateEvidenceReceipt[] = [];
  return {
    root, history,
    invocation(role: GateInvocationRole, configuredCommand = command): ShellOptions["gateInvocation"] {
      const hook = opts.invocationHook;
      return hook && { hook, nonce: invocationNonce, gate, role, configuredCommand };
    },
    observe(receipt: ShellReceipt) {
      if (pendingId) {
        history.push(this.finish());
        invocationId = pendingId; artifactId = artifactKey(pendingId); pendingId = undefined;
      }
      observed = receipt;
      // A shell-internal pre-spawn retry receives an id before it executes too. Keep the failed
      // attempt current until a later observation proves that the shell actually tried again.
      if (receipt.outcome === "spawn-failed") {
        pendingId = opts.invocationHook ? gateInvocationId(invocationNonce, ++shellAttempt) : randomUUID();
      }
    },
    finish(stdout = "", stderr = ""): GateEvidenceReceipt {
      const termination: GateEvidenceReceipt["termination"] = {
        kind: !observed ? "unknown" : !observed.confirmedStart ? "not-started" : observed.outcome === "timed-out" ? "timeout" : observed.signal ? "signal" : observed.exitCode != null ? "exit" : "unknown",
        exitCode: observed?.exitCode ?? null, signal: observed?.signal ?? null,
        timedOut: observed ? observed.outcome === "timed-out" : null,
      };
      const classified = [classifyGateOutput(stdout, evidenceEnv, told, inheritedEnv), classifyGateOutput(stderr, evidenceEnv, told, inheritedEnv)];
      // In JSON a value can be written in another way, which the counts do not know.
      const clean = classified.map(c => withoutSecretsOf(c.text, secretsOf(cwd, gitSync)));
      const counts: RedactionCounts = { token: 0, assignment: 0, secretEnv: 0, benignEnv: 0 };
      for (const c of classified) for (const k of Object.keys(counts) as (keyof RedactionCounts)[]) counts[k] += c.counts[k];
      const refs = clean.map((text, i): EvidenceArtifact => {
        const bytes = Buffer.from(text);
        const tail = bytes.subarray(-EVIDENCE_TAIL_BYTES);
        return { path: `gate-evidence/${artifactId}-${i === 0 ? "stdout" : "stderr"}.log`,
          availability: termination.kind === "not-started" ? "not-started" : "available",
          sha256: termination.kind === "not-started" ? null : createHash("sha256").update(tail).digest("hex"), retainedBytes: tail.length,
          droppedBytes: bytes.length - tail.length, truncated: bytes.length > tail.length };
      });
      let availability: GateEvidenceReceipt["availability"] = termination.kind === "not-started" ? "not-started" : "available";
      if (availability === "available") {
        let lock: string | undefined;
        try {
          const dir = join(root, "gate-evidence");
          mkdirSync(dir, { recursive: true });
          mkdirSync(join(dir, ".write-lock"));
          lock = join(dir, ".write-lock");
          const quota = opts.quotaBytes !== undefined && Number.isFinite(opts.quotaBytes)
            ? Math.max(0, Math.floor(opts.quotaBytes)) : EVIDENCE_RUN_QUOTA_BYTES;
          // An empty artifact costs no quota, so it is never evicted: every eviction frees bytes.
          const files = readdirSync(dir).filter(f => /^[a-zA-Z0-9-]+-(stdout|stderr)\.log$/.test(f)).map(f => ({ path: join(dir, f), stat: statSync(join(dir, f)) }))
            .filter(f => f.stat.size > 0).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.path.localeCompare(b.path));
          let total = files.reduce((sum, f) => sum + f.stat.size, 0);
          const incoming = refs.reduce((sum, ref) => sum + ref.retainedBytes, 0);
          // OBS-1140: the quota binds what is already retained too, so a resumed run at zero quota keeps
          // zero bytes. An invocation larger than the whole quota is expired at birth; older artifacts
          // are evicted only as far as the quota itself demands, never for bytes that could not fit.
          const fits = incoming <= quota;
          const evicted: EvictionTombstone[] = [];
          while (files.length && total + (fits ? incoming : 0) > quota) {
            const oldest = files.shift()!;
            const bytes = readFileSync(oldest.path);
            unlinkSync(oldest.path); total -= oldest.stat.size;
            evicted.push({ path: `gate-evidence/${basename(oldest.path)}`, sha256: createHash("sha256").update(bytes).digest("hex"), retainedBytes: bytes.length });
          }
          if (evicted.length) {
            // Identity-bound (path + hash + length) and bounded: the newest 256 survive a restart.
            const tombstones = join(root, EVICTION_TOMBSTONES_FILE);
            writeFileSync(`${tombstones}.tmp`, JSON.stringify([...readEvictionTombstones(root), ...evicted].slice(-EVICTION_TOMBSTONE_LIMIT)));
            renameSync(`${tombstones}.tmp`, tombstones);
          }
          if (!fits) {
            availability = "expired";
            for (const ref of refs) ref.availability = "expired";
          } else {
            for (const [i, ref] of refs.entries()) {
              (opts.write ?? writeFileSync)(join(root, ref.path), Buffer.from(clean[i]!).subarray(-EVIDENCE_TAIL_BYTES));
            }
          }
        } catch {
          availability = "capture-failed";
          for (const ref of refs) {
            ref.availability = "capture-failed";
            ref.sha256 = null;
            try { unlinkSync(join(root, ref.path)); } catch { /* best effort cleanup */ }
          }
        } finally {
          if (lock) { try { rmdirSync(lock); } catch { /* observational cleanup */ } }
        }
      }
      return { invocationId, ...(nonce ? { nonce } : {}),
        subject: { runId: opts.runId ?? "standalone", taskId: opts.taskId ?? null, attempt: opts.attempt ?? null, gate, subjectCommit },
        termination, availability, redaction: { material: redactionMaterial(counts), counts }, stdout: refs[0]!, stderr: refs[1]! };
    },
  };
}

export interface BaselineCommand {
  /**
   * Absent when the capture returned no verdict — see `infra`. A pre-v1.90 baseline can also lack it
   * (legacy entries read as red-at-baseline, the `?? 1` default both readers share).
   */
  exitCode?: number;
  fingerprints: string[];
  /** Vitest failures from the deciding pass. Absent when test identities could not be certified. */
  recordedTests?: RecordedTestFailure[];
  /** v2.51.0: the limits on coverage that the whole suite missed (coverage-limit.ts). */
  missedLimits?: string[];
  /** Queue row 639: Vitest stopped at a failure here, and what it names is not known to be all. */
  stoppedEarly?: true;
  /** Queue row 647: the command failed, and how each of its parts ended (command-parts.ts), if it has any. A check of the branch then runs
   * each part as well: the branch can make a chain of a command that was none. */
  parts?: Record<string, number>;
  /** v2.51.0: the file in which the branch replaces packages of the base. The base failed here, but it ran with the packages of the branch. */
  replacedPackages?: string;
  /**
   * S22: `2` when captureBaseline wrote one table-T / layout-L fingerprint per occurrence. Absent on every
   * earlier and every hand-built entry (LEGACY, compared exactly as 2.7.8 did); any other value is unreadable.
   */
  fingerprintVersion?: number;
  /** v2.50.0: the failed tests that the runner listed by name (listed-failures.ts). Absent on earlier entries, which then compare as before. */
  listedFailures?: string[];
  /** The fingerprints of what was printed apart from those tests: an error there is not an old test's message. Only beside a listed test. */
  unlistedFingerprints?: string[];
  /** v2.59.0: which readers looked for them (READERS). Absent on an entry of v2.50.0 to v2.58.0, which is compared with those of that time. */
  listedBy?: number;
  /** v2.59.0: the command failed, and this is what it said of failures (unread-output.ts), for a check whose output no reader here knows. */
  unread?: UnreadOutput;
  missingCommand?: boolean;
  /** Why a capture returned no verdict. */
  invalidCause?: "ceiling-kill" | "resource-exhaustion" | "infra";
  /** The runner's summary was green and only its teardown fingerprint followed. */
  teardownFingerprint?: true;
  /** What this command actually took at capture, on a pristine tree. Absent in pre-v1.90 baselines. */
  durationMs?: number;
  /** Sum of the per-file durations named by the runner; null when its output names none. */
  fileDurationSumMs?: number | null;
  /** Total files the runner would collect; null when unavailable. */
  fileCount?: number | null;
  /** OBS-1044: `manifest` when `fileCount` came from the runner's own listing (test-manifest.ts's
   * discovery seam) rather than a stdout summary sum. Absent on every pre-2.5.6 entry and on every
   * scripted non-runner command, whose summary count keeps the stdout deficit rule byte-identically. */
  fileCountSource?: "manifest";
  /** fileDurationSumMs / durationMs — average implied file concurrency, not a configured fork count. */
  impliedParallelism?: number | null;
  /** The slowest per-file entry named by the runner; null when per-file timing is unavailable. */
  longestFile?: Omit<BaselineFileDuration, "status"> | null;
  /** VL-1: every per-file duration the runner named, so a later per-file hang budget (test-manifest.ts)
   * can be derived per file rather than from one slowest-file number; null when unavailable. */
  fileDurations?: BaselineFileDuration[] | null;
  /** v2.6.7 close: set when fileTiming classified each duration's outcome (`failed` on a red file). A red capture
   * without it (an older binary, a cached or hand-supplied baseline) never says which files were red. */
  fileOutcomes?: true;
  /** Only completed modules observed before the shell killed the capture at its ceiling. */
  partial?: true;
  /** The ceiling that measurement implies, persisted so every later battery uses the same number. */
  ceilingMs?: number;
  /**
   * T7: the capacity this command's capture child ran under — the fork cap it received and the cores
   * that cap was divided from. Absent in every pre-T7 baseline, which is exactly what makes those
   * entries keep their current forgiveness; a MALFORMED one fails closed instead (git.ts readCapacity).
   */
  capacity?: RunCapacity;
  /**
   * The capture did not return a trustworthy verdict: it was SIGKILLed at its ceiling, or its output
   * proves the machine was exhausted while it ran. The entry therefore carries a CAUSE and no
   * verdict: no exit code, no fingerprints, nothing forgivable.
   */
  infra?: true;
  /** Runner-level exhaustion lines that invalidated a completed capture. */
  invalidatingLines?: string[];
  /** Row 570: sha256 of the command this entry measured, so a later capture knows the prior measured the same thing. */
  commandIdentity?: string;
  /** A signalled shell cannot supply a slowdown reference, even when its exit code is synthetic. False: the exit code is a
   *  signal's, but the output names what failed. */
  signalExit?: boolean;
  /** File counts for the one recovery of a manifested red capture. */
  recovery?: {
    rerunFiles: number;
    /** Previously failed files whose first-pass failures were discarded. */
    droppedFiles: number;
    /** Manifest files without a first-pass completion, or null when discovery could not finish. */
    firstPassStrandedFiles: number | null;
  };
}

export interface BaselineFileDuration {
  file: string;
  /** Absent on legacy timings scraped from the terminal. */
  project?: string;
  durationMs: number;
  /** The file was RED in this capture (× or ❯): its duration ended early and is no measure of its green runtime. */
  failed?: true;
  /** The module's first-pass reporter status. Absent when unknown. */
  status?: "passed" | "failed" | "skipped";
}

/**
 * OBS-1123: WHICH capture a forgiveness rests on — the commit it measured and when it was published.
 * Stamped by the daemon beside the measurement; absent on every baseline.json written before it, which
 * readers must render as unknown provenance and never date from any other clock.
 */
export interface BaselineProvenance {
  baseRef: string;
  capturedAt: string;
}

export interface Baseline {
  /** No command ran because the dependency inventory could not establish isolation. */
  refusal?: string;
  provenance?: BaselineProvenance;
  nodeVersions?: NodeVersions;
  /** Observational capture receipts stay outside the forgiveness-bearing command entries. */
  evidenceReceipts?: Record<string, GateEvidenceReceipt>;
  recoveryEvidenceReceipts?: Record<string, GateEvidenceReceipt>;
  commands: Record<string, BaselineCommand>;
  /** v2.51.0: `verify` compared the packages of the branch with those of the base before it kept this. 2: and the base had its own (v2.56.0), but for the ones in `replacedIn`.
   * 3: also where the main checkout is outdated (v2.57.0). */
  packagesCompared?: true | 2 | 3;
  /** v2.60.0: which files that Git does not have were given to the checkout (localFilesKey). */
  localFiles?: string;
  /** What its failed commands missed. Once this checkout has it, such a failure is nobody's old one. */
  missing?: string[];
  replacedIn?: string;
  warnings?: BaselineWarning[];
}

export type BaselineWarning = WrongEnvironmentWarning | DegradedCaptureWarning | StoppedCaptureWarning | UnreadCaptureWarning;

/** Queue row 639: the base's command stopped at a failure. While that failure is there, no later run of the command says anything of the rest. */
export interface StoppedCaptureWarning {
  kind: "stopped-early";
  commands: [string];
  reason: string;
}

/** v2.59.0: the base's command failed, and nothing that it printed says which test did, or whether one ran at all. */
export interface UnreadCaptureWarning {
  kind: "unread-failure";
  commands: [string];
  reason: string;
}

export interface WrongEnvironmentWarning {
  kind: "wrong-environment";
  commands: string[];
  reason: string;
}

/** Row 570: the capture's own figures say the host was starved while it measured. Never a gate input. */
export interface DegradedCaptureWarning {
  kind: "degraded-capture";
  commands: [string];
  reason: string;
  durationMs: number;
  /** A comparable prior's duration, or null when no comparable reference exists. */
  referenceMs: number | null;
  rerunFiles: number;
  droppedFiles: number;
  firstPassStrandedFiles: number | null;
}

export const commandIdentity = (cmd: string): string => createHash("sha256").update(cmd).digest("hex");

/** Row 570: a reference is comparable only for a valid prior of the same command identity and capacity. */
function comparableReferenceMs(prior: unknown, cmd: string, capacity: RunCapacity | undefined): number | null {
  if (prior === null || typeof prior !== "object") return null;
  const p = prior as Partial<BaselineCommand>;
  const { exitCode } = p;
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) return null;
  if (p.missingCommand === true || p.signalExit === true) return null;
  if (p.infra === true || p.invalidCause !== undefined || p.partial === true || (p.invalidatingLines?.length ?? 0) > 0) return null;
  if (p.commandIdentity !== commandIdentity(cmd)) return null;
  if (typeof p.durationMs !== "number" || !Number.isFinite(p.durationMs) || p.durationMs <= 0) return null;
  if (p.capacity === undefined || capacity === undefined) return null;
  return sameCapacity(p.capacity, capacity) ? p.durationMs : null;
}

export function degradedCaptureWarning(name: string, cmd: string, entry: BaselineCommand, durationMs: number,
  capacity: RunCapacity | undefined, prior: unknown): DegradedCaptureWarning | undefined {
  const referenceMs = comparableReferenceMs(prior, cmd, capacity);
  const { rerunFiles = 0, droppedFiles = 0, firstPassStrandedFiles = null } = entry.recovery ?? {};
  const slow = referenceMs !== null && durationMs >= HOST_STARVED_DURATION_FACTOR * referenceMs;
  if (rerunFiles <= 0 && (firstPassStrandedFiles ?? 0) <= 0 && !slow) return undefined;
  return {
    kind: "degraded-capture", commands: [name],
    reason: `degraded baseline capture for "${name}": took ${durationMs}ms against ${referenceMs === null ? "an unknown reference" : `a ${referenceMs}ms reference`}; `
      + `reran ${rerunFiles}, dropped ${droppedFiles}, stranded ${firstPassStrandedFiles ?? "unknown"} files`,
    durationMs, referenceMs, rerunFiles, droppedFiles, firstPassStrandedFiles,
  };
}

// incident #2 (run-20260709-104447): a vitest ✓ PASS line with "error" in the test NAME, wrapped in ANSI
// codes that varied between baseline and worktree runs, was reported as a "new failure". Strip ANSI first;
// a pass-marker line is never a failure. [\d;#] covers raw ANSI and digit-normalized ANSI ("\x1b[#m") from
// baselines stored by pre-hardening code.
// OBS-891 (run 3372): vitest toggles the cursor (`\x1b[?25l` / `\x1b[?25h`) around its progress
// output, and the private-mode parameter byte `?` never matched [\d;#], so an echo-block HEADER glued
// to a cursor-show sequence stayed invisible to withoutVitestEchoBlocks and its whole block leaked as
// runner evidence — seven prose-only "infra" parks in one night. Full CSI grammar: parameter bytes
// 0x30–0x3F (plus `#` for digit-normalized stored baselines), intermediates 0x20–0x2F, final 0x40–0x7E.
const ANSI_RE = /\x1b\[[0-?#]*[ -/]*[@-~]/g;
/** Without its colors and its links: `biome ci` makes a link of each file. */
const plainText = (text: string): string => text.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(ANSI_RE, "");
// ponytail: only leading ✓/✔ after optional "label:" prefixes (turbo/vitest), or tickmarkr's own run
// summary, counts as a pass line — other runners' pass markers (PASS, ok) stay fingerprintable
const PASS_LINE_RE = /^\s*(?:(?:[\w@./-]+:\s*)*[✓✔]|(?:\[tickmarkr\]\s+)?(?:tickmarkr\s+[\w.-]+:\s+)?(?:\d+|#)\s+done,\s+(?:\d+|#)\s+failed(?:,\s+(?:\d+|#)\s+awaiting human)?\b)/;
// OBS-888: tickmarkr's own operator lines (`tickmarkr: baseline capture for "test" … spawn EAGAIN`)
// are printed by this product, never by a runner about the work. When this repository's tests exercise
// the capture path they print them too, carrying errno tokens INFRA_RE would read as host evidence.
const OPERATOR_LINE_RE = /^\s*tickmarkr: /;
// HYG-08 (D-01, incident run-20260711-154920): a failing test went unnamed for 3 attempts because details
// headlined benign fingerprint-diff noise. These anchors harvest the runner's OWN failure naming from fresh
// output to headline it. \s is fine in a TS regex — the BSD [[:space:]] rule binds shell grep only.
// OBS-42: vitest's diagnostic failure headings are shared anchors for baseline and tip verification.
const FAIL_ANCHOR_RE = /^\s*(?:FAIL\s+|[^\w]*(?:Unhandled Errors|Uncaught Exception)\b)/;
// OBS-278: a failure fingerprint is a SHAPE — the way a runner reports a failure — never error/fail
// vocabulary. A status surface that draws those words (zone +N, run attempt N, "1 failed") used to
// fingerprint as a fresh failure on every attempt, rejecting a task for rendering what it was chartered
// to render. Digits are written (?:\d+|#) so a shape matches both raw and digit-normalized lines.
// Run summaries: " Tests  N failed | M passed (T)" (vitest), "# fail N" (TAP / node:test),
// "ℹ fail N" (node:test's spec reporter) and "test result: FAILED. …" (cargo / libtest).
const SUMMARY_FAIL_RE = /^\s*(?:Tests?\s+(?:Files?\s+)?(?!0\b)(?:\d+|#)\s+failed|#\s+fail\s+(?!0\b)(?:\d+|#)\b|ℹ\s+fail\s+(?!0\b)(?:\d+|#)\b|test result:\s+FAILED\b)/;
const ERROR_ANCHOR_RE = /^\s*(?:Error|[A-Za-z_$][\w$]*Error):\s+\S/;
const TSC_ERROR_RE = /^\s*\S.*\((?:\d+|#),(?:\d+|#)\):\s+error\s+[A-Z]+(?:\d+|#):/i; // tsc
const LINTER_ERROR_RE = /^\s*(?:\d+|#):(?:\d+|#)\s+error\s+\S/; // eslint stylish
// T5: package.json selecting oxlint's stylish format is this repository's local remedy because the
// existing LINTER_ERROR_RE already reads it. PATH_FIRST_LINTER_ERROR_RE is the shipped fix: it reads
// the default `path:line:column: error …` form for every user without requiring their script to change.
// Keep the path at line start — accepting a position mid-sentence turns ordinary runner prose into a
// manufactured fresh failure.
const PATH_FIRST_LINTER_ERROR_RE = /^\s*\S+:(?:\d+|#):(?:\d+|#):\s+error\b(?:\s+\S)?/;
// The failure shapes non-Vitest runners name their tests with: pytest's short summary
// (`FAILED tests/t.py::test_x - AssertionError`, `ERROR tests/t.py::fixture`), go test
// (`--- FAIL: TestFoo (0.00s)`), TAP / node:test (`not ok 1 - name`, whose summary line lands in
// SUMMARY_FAIL_RE) and python unittest's failure-block header (`FAIL: test_x (mod.Class.test_x)`,
// verbatim capture, python3 -m unittest -v). Each anchors the runner's token at line START; the
// pytest/go forms also require a file/test identifier after it (`::`, a path separator, or an
// extension) — so a surface drawing "FAILED" mid-line, or a plain sentence like "FAILED to reach
// the zone", still matches nothing. Without these a genuinely new pytest/go/TAP/unittest failure on
// an already-red baseline was forgiven as pre-existing, because only shaped lines can reject.
const RUNNER_FAIL_RE = /^\s*(?:(?:FAILED|ERROR)\s+\S*(?:::|[/\\]|\.[A-Za-z]\w*\b)|FAIL:\s+\S|---\s+FAIL:\s+\S|not ok\b)/;
// The other half of the position rule: runners that put the verdict LAST. cargo/libtest names each
// failing test as `test tests::name ... FAILED` (verbatim capture, cargo 1.95.0) and details it with
// `thread 'tests::name' (81651804) panicked at src/lib.rs:7:24:`; python unittest -v writes
// `test_x (mod.Class.test_x) ... FAIL` (and `... ERROR`) — the same rule with the runner's
// qualified-name token between identifier and separator, and the short verdict spelling (verbatim
// capture, python3 -m unittest -v). Recognition is positional, not a vendor name: an identifier, the
// runner's own separator, then the verdict ENDING the line. A drawn status strip ("│ ✗ tip-verify
// FAILED · zone +3 │") has the verdict mid-line inside chrome, so it matches nothing here — which is
// why this can generalize without re-opening OBS-278.
const TRAILING_FAIL_RE = /^\s*(?:test\s+)?\S+(?:\s+\([^)]*\))?\s+(?:\.{3}|-{3,})\s+(?:FAIL(?:ED)?|ERROR)\s*$|^\s*thread\s+'[^']*'\s+.*panicked at\s+\S/;
// node:test's spec reporter speaks glyphs, not words: a failure is named by a leading ✖ (verbatim
// capture, Node v22 `--test-reporter=spec`: `✖ old failure (0.585875ms)`, totalled as `ℹ fail 1` in
// SUMMARY_FAIL_RE) — the exact counterpart of the ✓/✔ pass markers PASS_LINE_RE drops, with the same
// optional label prefixes. Recognition is positional — the runner's own marker at line start — so any
// runner sharing the glyph protocol is read without being enumerated; a status strip drawing ✖
// mid-line inside chrome matches nothing, the same position rule as the other shapes.
const GLYPH_FAIL_RE = /^\s*(?:(?:[\w@./-]+:\s*)*)✖\s+\S/;
// vitest's default reporter draws the same glyph protocol with × (U+00D7, verbatim capture,
// GATE-FIX-4 drill: `intake-backend:test:  × GF4BE deliberate failure — probe only`). It is a
// fingerprintable SHAPE (isFailureShaped) but deliberately NOT in namesFailure: vitest prints a
// FAIL twin naming the same test, and the HYG-08 meta.failingTests pin (tests/gates/baseline.test.ts)
// keeps headline naming to one line per failure — duplicating each failure as glyph + FAIL would
// re-headline the noise HYG-08 removed, while dropping the × from the fingerprint set would shrink
// the per-test discriminators DEFECT 4 exists to harvest.
const X_GLYPH_FAIL_RE = /^\s*(?:(?:[\w@./-]+:\s*)*)×\s+\S/;
// Q137s (verbatim capture, dossier run-2 consult dossier, turbo 2.9.14 + pnpm 10): monorepo
// drivers prefix child output and summarize failures in their own grammar. Four shapes, all
// positional — `<pkg>:<task>:` prefixes reuse GLYPH_FAIL_RE's prefix idiom; `Failed:`/`ERROR`
// require the driver's own `pkg#task` identifier or its literal terminus, so prose or drawn
// chrome containing the words matches nothing (OBS-278 discipline):
//   `intake-frontend:lint:  ELIFECYCLE  Command failed with exit code 1.`
//   `Failed:    intake-frontend#lint`
//   ` ERROR  intake-frontend#lint: command (…) … exited (1)`
//   ` ERROR  run failed: command  exited (1)`
const TURBO_FAIL_RE = /^\s*(?:[\w@./-]+:\s*)*ELIFECYCLE\s+Command failed\b|^\s*Failed:\s+\S+#\S+|^\s*ERROR\s+(?:\S+#\S+:|run failed\b)/;
// GATE-FIX-4 DEFECT 4 (dossier drill, control 3): turbo prefixes every child line with
// `<pkg>:<task>:  `, so the per-test shapes above (FAIL_ANCHOR_RE etc.) — all anchored at line
// START — never fingerprinted; forgiveness compared only TURBO_FAIL_RE's package-level lines, and a
// package with one tolerated pre-existing red was blind to every NEW failure inside it (a deliberate
// failing test came back green). The counts route is closed too: normalizeLine masks digits, so
// `Tests 3 failed` vs `Tests 2 failed` is not a discriminator — per-test lines, which carry file
// paths and test names, are. This prefix is deliberately narrower than TURBO_FAIL_RE's label idiom:
// at least TWO colon-joined segments (`<pkg>:<task>:`, tasks may nest — `pkg:test:unit:`), every
// segment after the first starting with a letter — so `Error: boom` (one segment), `src/x.ts:12:`
// (digit segment) and `12:34 error` (eslint stylish) are never stripped.
const TURBO_PREFIX_RE = /^\s*[\w@./-]+(?::[A-Za-z_][\w.-]*)+:(?:\s+|$)/;
const stripTurboPrefix = (l: string): string | undefined => {
  const m = TURBO_PREFIX_RE.exec(l);
  return m ? l.slice(m[0].length) : undefined;
};
// Lines that NAME a failing test — the ones worth headlining to the operator. One list, so recognition
// and reporting cannot drift apart (a shape that blocks but never gets named cost 3 attempts once).
const namesFailure = (l: string) => FAIL_ANCHOR_RE.test(l) || RUNNER_FAIL_RE.test(l) || TRAILING_FAIL_RE.test(l) || GLYPH_FAIL_RE.test(l) || TURBO_FAIL_RE.test(l);
// The stripped form lets recognition and headlines read the runner beneath a turbo prefix.
// Classification applies the same prefix stripping before its infra/regression vetoes.
const namesFailureEitherForm = (l: string): boolean => {
  if (namesFailure(l)) return true;
  const stripped = stripTurboPrefix(l);
  return stripped !== undefined && namesFailure(stripped);
};
/** The line without its colours when it names a failing test or package, in any runner format the gate reads. */
export const failureHeadline = (raw: string): string | undefined => {
  const line = raw.replace(ANSI_RE, "");
  return namesFailureEitherForm(line) || JEST_IDENTITY_RE.test(line) ? line : undefined;
};
const isFailureShaped = (l: string) =>
  namesFailure(l) || SUMMARY_FAIL_RE.test(l) || ERROR_ANCHOR_RE.test(l)
  || TSC_ERROR_RE.test(l) || LINTER_ERROR_RE.test(l) || PATH_FIRST_LINTER_ERROR_RE.test(l) || X_GLYPH_FAIL_RE.test(l) || limitOf(l) !== undefined;
const VOCAB_RE = /\b(?:error|fail(?:ed|ure|ing)?)\b/i;

// T9 — the infra/regression discriminator. A runner that died because the MACHINE ran out of
// processes, file descriptors or memory never finished asking the question, so its nonzero exit is
// not evidence about the work. But the reverse mistake is the expensive one: a real regression that
// happens to be printed next to an errno token must never be laundered into "infra" and forgiven.
// So the errno tokens below classify a line as infra only when NOTHING on that line also names a
// test-level failure — "AssertionError after spawn EAGAIN" names one and is a regression; "spawn
// EAGAIN" and "Error: spawn EAGAIN" name none and are infra. One regression line anywhere in the
// output makes the whole output a regression, whatever else the runner printed.
// OBS-540: command-oracle startup failures are execution evidence too. These two Playwright/keyring
// shapes are emitted by the process that was asked to run the oracle; they are deliberately kept in
// this runner-output classifier rather than applied to any judge-authored reason text. A real test
// failure still dominates below because one regression-shaped line makes the whole output regression.
// OBS-791: `[vitest-worker]: Timeout calling "<method>"` is the SAME birpc mechanism one layer up.
// Vitest's bundled birpc has a fixed 60s DEFAULT_TIMEOUT with no override (fixed upstream only in
// vitest 4.x), so a suite whose tests all pass can still die at teardown when the worker->host RPC
// window closes. Public CI's proof forgives this exact fingerprint (the RPC-only rule; since v2.8.2 decided
// from the run's own record, queue rows 148 and 149) and this classifier once called it a regression — the
// product charged a worker for the failure its own release proof forgives. The METHOD NAME IS DELIBERATELY NOT PINNED: the timeout is a
// property of the RPC window, not of `onTaskUpdate`, and pinning one method would forgive a run and
// charge its sibling for the same infrastructure event. This stays a CLOSED signature — the
// `[vitest-worker]: ` prefix is vitest's own RPC layer and never user assertion text — and the
// per-line vetoes below are untouched, so one real failure anywhere still makes the whole output a
// regression.
const INFRA_RE = /\bE(?:AGAIN|MFILE|NFILE|NOMEM|NOSPC)\b|JavaScript heap out of memory|Cannot allocate memory|Resource temporarily unavailable|Token not found in system keyring|Process from config\.webServer was not able to start|\[birpc\] rpc is closed, cannot call\b|\[vitest-worker\]: Timeout calling\b/i;
// Capture invalidation is deliberately narrower than the gate's infrastructure vocabulary above:
// keyring/config-webServer startup failures remain gate concerns, while this policy is specifically
// for evidence that the capture ran while the machine was resource-starved.
const CAPTURE_EXHAUSTION_RE = /\bE(?:AGAIN|MFILE|NFILE|NOMEM|NOSPC)\b|JavaScript heap out of memory|Cannot allocate memory|Resource temporarily unavailable/i;
// A named error CLASS ("AssertionError", "TypeError", "MyDomainError") — never bare "Error", which
// is what an errno report itself is headed with (`Error: spawn EAGAIN`). The prefix is required.
const ERROR_CLASS_RE = /\b[A-Za-z][A-Za-z0-9]*Error\b/;
const isInfraLine = (l: string) =>
  (INFRA_RE.test(l) || isNpmCacheAccessDenial(l)) && !ERROR_CLASS_RE.test(l) && !namesFailure(l) && !SUMMARY_FAIL_RE.test(l);
const withNpmCacheDiagnostic = (lines: string[]): string[] => {
  const diagnostic = splitNpmCacheAccessDenial(lines.map(line => stripTurboPrefix(line) ?? line));
  return diagnostic && !lines.some(line => isNpmCacheAccessDenial(stripTurboPrefix(line) ?? line))
    ? [...lines, diagnostic] : lines;
};
const namesRegression = (l: string) => (isFailureShaped(l) || ERROR_CLASS_RE.test(l)) && !isInfraLine(l);
// Infrastructure signatures must enter the fingerprint diff too. Otherwise a signature such as
// birpc's assertion-free RPC death is classified correctly in the raw output but collapses to the
// content-free UNRECOGNIZED_FAILURE marker before the fresh-failure path can ask the same classifier.
// This does not make the vocabulary open-ended: INFRA_RE is still the one closed list, and
// classifyFailureOutput's ERROR_CLASS_RE/namesFailure vetoes still decide mixed lines.
const isFingerprintShaped = (l: string) => isFailureShaped(l) || INFRA_RE.test(l) || isNpmCacheAccessDenial(l);

/** D1's signal vocabulary, one copy for the gate battery and the tip (the daemon keeps its own). */
export const SIGNAL_EXIT_RE = /\b(?:SIGTERM|SIGKILL|signal\s+(?:9|15)|exit(?:s|ed|\s+code)?\s+(?:137|143))\b/i;
/**
 * S19m4: the first kill line of in-memory runner output — outside Vitest echo blocks, ANSI-stripped,
 * read in its turbo-stripped form: it names a signal exit, is not failure-shaped, is neither a pass nor an
 * operator line, and is not a script echo (`> ` — npm and pnpm print one before every script they run,
 * nested ones included, and the echo is the command text, never kill text).
 */
const firstKillLine = (output: string): string | undefined => withoutVitestEchoBlocks(output)
  .map((l) => { const clean = l.replace(ANSI_RE, ""); return stripTurboPrefix(clean) ?? clean; })
  .find((l) => SIGNAL_EXIT_RE.test(l) && !isFingerprintShaped(l) && !PASS_LINE_RE.test(l) && !OPERATOR_LINE_RE.test(l) && !l.startsWith("> "));

export type FailureClassification = "regression" | "infra";

/**
 * What a nonzero runner exit is evidence OF. `undefined` when the output names neither — the
 * unreadable-runner case the existing fail-closed path already owns.
 */
export function classifyFailureOutput(output: string): FailureClassification | undefined {
  // OBS-891: the gate reads the WHOLE output here when the fresh-fingerprint diff is empty, so an errno
  // token inside a test's echoed stdout/stderr block must be as invisible to this classifier as it is
  // to fingerprint(): test-owned output is never runner evidence about the work.
  const lines = withoutVitestEchoBlocks(output).map((l) => l.replace(ANSI_RE, "")).filter((l) => !PASS_LINE_RE.test(l) && !OPERATOR_LINE_RE.test(l));
  const evidence = lines.map((line) => stripTurboPrefix(line) ?? line).filter((line) => !PASS_LINE_RE.test(line) && !OPERATOR_LINE_RE.test(line));
  const infra = withNpmCacheDiagnostic(evidence).some(isInfraLine);
  if (listingOf(output).failures.length) return "regression";
  // A diagnostic section heading names no failing test. It cannot outvote the RPC death
  // beneath it, but an actual FAIL/AssertionError anywhere still takes precedence.
  if (evidence.some((line) => !(infra && UNHANDLED_HEADER_RE.test(line)) && namesRegression(line))) return "regression";
  return infra ? "infra" : undefined;
}

/**
 * Capture validity asks a different question from gate classification. At a gate, one genuine
 * regression line must outrank adjacent errno evidence so a real defect is never laundered as infra.
 * At capture, any such evidence invalidates the whole measurement: once the machine was exhausted,
 * no failure in that incomplete environment can safely become pre-existing forgiveness. Keep this
 * separate from `classifyFailureOutput` so changing capture policy cannot move gate verdicts.
 */
// OBS-888 row 1: vitest 3.2.7 heads an echo block `std{out,err} | <file> > <test>` when the log is
// attributed to a test, `stderr | unknown test` when it is not, `stderr | <file>` for file-level output
// and `stderr | <task id>` (digits and underscores) when the reporter no longer knows the task
// (dist/chunks/index.*.js, `headerText`). The stripper knew only the first form.
const VITEST_ECHO_BLOCK_RE = /^\s*std(?:out|err)\s+\|\s+(?:unknown test\s*$|\d+_[\d_]+\s*$|\S+\.(?:test|spec)\.[cm]?[jt]sx?(?:\s*$|\s+>\s+\S))/;

// Queue row 211 (D-2118): only Jest's complete, column-zero recovery warning is noise. A missing
// neighbour, changed hint, indented copy or multi-line Watchman error remains failure evidence.
const JEST_WATCHMAN_HEADER = "jest-haste-map: Watchman crawl failed. Retrying once with node crawler.";
const JEST_WATCHMAN_HINT = "  Usually this happens when watchman isn't running. Create an empty `.watchmanconfig` file in your project's root folder or initialize a git or hg repository in your project.";
const JEST_WATCHMAN_ERROR_RE = /^ {2}Error: Watchman error: [^\r\n]+\. Make sure watchman is running for this project\. See https:\/\/facebook\.github\.io\/watchman\/docs\/troubleshooting\.$/;

/** Queue row 211 (D-2118): display readers retain raw Vitest echo lines while dropping this warning. */
const withoutJestWatchmanBlocks = (output: string): string[] => {
  const kept: string[] = [];
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === JEST_WATCHMAN_HEADER && lines[i + 1] === JEST_WATCHMAN_HINT && JEST_WATCHMAN_ERROR_RE.test(lines[i + 2] ?? "")) {
      i += 2;
      continue;
    }
    kept.push(line);
  }
  return kept;
};

/** Queue row 211 (D-2118): omit the recovered Jest warning alongside Vitest's test-owned echo blocks. */
export const withoutVitestEchoBlocks = (output: string): string[] => {
  const outside: string[] = [];
  let inVitestEchoBlock = false;
  for (const line of withoutJestWatchmanBlocks(output)) {
    const clean = line.replace(ANSI_RE, "");
    const runnerLine = stripTurboPrefix(clean) ?? clean;
    if (inVitestEchoBlock) {
      if (runnerLine.trim() === "") inVitestEchoBlock = false;
      continue;
    }
    if (VITEST_ECHO_BLOCK_RE.test(runnerLine)) {
      inVitestEchoBlock = true;
      continue;
    }
    outside.push(line);
  }
  return outside;
};

const captureInvalidatingLines = (output: string): string[] => {
  const invalidating: string[] = [];
  for (const line of withoutVitestEchoBlocks(output)) {
    const clean = line.replace(ANSI_RE, "");
    if (!PASS_LINE_RE.test(clean) && !OPERATOR_LINE_RE.test(clean) && CAPTURE_EXHAUSTION_RE.test(clean)) invalidating.push(line);
  }
  return invalidating;
};

const normalizeLine = (l: string) => l.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

function fileTiming(files: BaselineFileDuration[], wallClockMs: number): Pick<BaselineCommand, "fileDurationSumMs" | "impliedParallelism" | "longestFile" | "fileDurations" | "fileOutcomes"> {
  if (!files.length) return { fileDurationSumMs: null, impliedParallelism: null, longestFile: null, fileDurations: null };
  const fileDurationSumMs = files.reduce((sum, entry) => sum + entry.durationMs, 0);
  const { status: _status, ...longestFile } = files.reduce((longest, entry) => entry.durationMs > longest.durationMs ? entry : longest);
  return {
    fileDurationSumMs,
    impliedParallelism: wallClockMs > 0 ? fileDurationSumMs / wallClockMs : null,
    longestFile,
    fileDurations: files.map(({ status, ...timing }) =>
      status === "passed" || status === "failed" || status === "skipped" ? { ...timing, status } : timing),
    fileOutcomes: true,
  };
}

/** The per-file timings a consumer may read as green runtimes. A red capture that never classified its files
 * (no fileOutcomes) marks every file failed, so each is budgeted and costed as untimed — never as the early-ending
 * time of a run that may have been red for it. */
export function classifiedFileDurations(entry: BaselineCommand | undefined): BaselineFileDuration[] | null | undefined {
  const files = entry?.fileDurations;
  if (!Array.isArray(files) || entry?.fileOutcomes || entry?.exitCode === 0) return files;
  return files.map((f) => ({ ...f, failed: true as const }));
}

// A failing command whose output holds no shape any runner here names. The marker is content-free and
// constant: downstream consumers (tip verify journals fingerprint counts) still see that the command
// failed, while no line of the output — narration, status strip, stack trace — can enter the set. Being
// constant it is identical on every attempt, so it can never surface as a fresh fingerprint either.
export const UNRECOGNIZED_FAILURE = "<unrecognized failure output>";

// OBS-278 dies here: only a failure SHAPE is fingerprintable. Vocabulary is not a shape — a surface that
// renders "zone +3 · run attempt 2 · 1 failed" (what T9 is chartered to draw) contributes nothing, with
// or without box glyphs, so it cannot manufacture a fresh-fingerprint rejection on any future attempt.
export function fingerprint(output: string): string[] {
  const lines = withNpmCacheDiagnostic(withoutVitestEchoBlocks(output).map((l) => l.replace(ANSI_RE, "")))
    .filter((l) => !PASS_LINE_RE.test(l) && !OPERATOR_LINE_RE.test(l));
  // GATE-FIX-4 DEFECT 4: every line is read twice — as printed, and with a turbo `<pkg>:<task>:`
  // prefix removed. A recognized stripped line fingerprints as its STRIPPED text, so the same
  // failure fingerprints identically whether turbo prefixed it or a bare runner printed it; the
  // prefixed form keeps fingerprinting too (baseline-recorded package-level reds stay forgivable).
  const shaped: string[] = [];
  for (const l of lines) {
    const stripped = stripTurboPrefix(l);
    if (stripped !== undefined && OPERATOR_LINE_RE.test(stripped)) continue; // OBS-888: operator prose under a turbo prefix
    if (isFingerprintShaped(l)) shaped.push(l);
    if (stripped !== undefined && !PASS_LINE_RE.test(stripped) && isFingerprintShaped(stripped)) shaped.push(stripped);
  }
  if (!shaped.length) return lines.some((l) => l.trim()) ? [UNRECOGNIZED_FAILURE] : [];
  return [...new Set(shaped.map(normalizeLine))];
}

// S22 table T (ANL-021): the ONLY whole-token shapes whose digits a v2 fingerprint canonicalizes, first
// match wins. Every other token keeps its digits verbatim — TestParse1, TS2304, 1ms.js, my/no-1ms-timeout.
const T4_PATH_POSITION_RE = /^(.*[^\d:])((?::\d+){1,2})$/;
const T5_TSC_POSITION_RE = /^(.*)\((\d+),(\d+)\)$/;
const TABLE_T: ReadonlyArray<readonly [RegExp, (m: RegExpExecArray) => string]> = [
  [/^(?:\d+h)?(?:\d+m(?!s))?(?:\d*\.)?\d+(?:ns|ps|us|µs|μs|ms|s|m|h)$/, () => "<dur>"], // T1 duration
  [/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?%?$/, () => "#"], // T2 number
  [/^\d+(?:[:.]\d+)+$/, (m) => m[0].replace(/\d+/g, "#")], // T3 position, clock, version
  [T4_PATH_POSITION_RE, (m) => m[1]! + m[2]!.replace(/\d+/g, "#")], // T4 path with position
  [T5_TSC_POSITION_RE, (m) => `${m[1]}(#,#)`], // T5 tsc position
  [/^\d+\/\d+$/, () => "#/#"], // T6 ratio
  [/^\d{4}-\d{2}-\d{2}(?:[T ]?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/, () => "<time>"], // T7 ISO date-time
  [/^([A-Za-z_][\w.-]*)=([+-]?\d+(?:\.\d+)?)$/, (m) => `${m[1]}=#`], // T8 key=number
  [/^0x[0-9a-fA-F]+$/, () => "0x#"], // T9 hex address
];
const canonical = (core: string, rows: typeof TABLE_T): string | undefined => {
  for (const [re, to] of rows) {
    const m = re.exec(core);
    if (m) return to(m);
  }
  return undefined;
};
const canonicalToken = (token: string): string => {
  const trail = /[,;:.!?]+$/.exec(token)?.[0] ?? "";
  const rest = token.slice(0, token.length - trail.length);
  const positioned = canonical(rest, [TABLE_T[4]!, TABLE_T[3]!]);
  if (positioned !== undefined) return positioned + trail;
  const lead = /^[([{"']/.exec(rest)?.[0] ?? "";
  const close = /[)\]}"']+$/.exec(rest.slice(lead.length))?.[0] ?? "";
  const core = rest.slice(lead.length, rest.length - close.length);
  const out = canonical(core, TABLE_T);
  return out === undefined ? token : lead + out + close + trail;
};
/** A v2 line: every whitespace token canonicalized by table T, joined with one space. */
const normalizeV2 = (l: string): string => l.split(/\s+/).filter(Boolean).map(canonicalToken).join(" ");

const SYSTEM_TEMP_ROOTS = String.raw`(?:/private)?/(?:tmp|var/tmp|var/folders/[^/\s]+/[^/\s]+/T)`;

/** Shared format for comparing a live runner message with a captured message. */
export function normalizeTestFailureMessage(message: string, checkout: string, tempRoot = tmpdir()): string {
  const text = message.replace(ANSI_RE, "").replace(
    new RegExp(reEscape(checkout) + String.raw`(?=[/\\\s'"\x60),:;!?]|\.(?=\s|$)|$)`, "g"), "<root>");
  const localTemp = tempRoot.replace(/[/\\]+$/, "");
  const roots = localTemp ? reEscape(localTemp) + "|" + SYSTEM_TEMP_ROOTS : SYSTEM_TEMP_ROOTS;
  const prefix = "(?:" + roots + ")" + String.raw`[/\\]`;
  // Quotes delimit paths with spaces. Bare paths may end in a display ellipsis or
  // sentence punctuation, which is kept separately from the path.
  const paths = new RegExp(String.raw`(?<![\w/\\.-])(?:(['"\x60])(file://)?` + prefix + String.raw`[^\r\n]*?\1|(file://)?`
    + prefix + String.raw`[^\s'"\x60<>()\[\]{},;]*)`, "g");
  return text.replace(paths, (path, quote, quotedUrl, bareUrl) => {
    if (quote) return quote + (quotedUrl ?? "") + "<tmp>" + quote;
    const punctuation = /(?:…|\.{3})?[.!?:]*$/.exec(path)?.[0] ?? "";
    return (bareUrl ?? "") + "<tmp>" + punctuation.replace(/^(?:…|\.{3})/, "");
  }).split(/(\s+)/).map(canonicalToken).join("");
}

// S22 layout L: when a stylish header is PROVEN for an error row. A stream is keyed by its turbo-style
// label (CONTENT keeps the runner's own indentation, unlike TURBO_PREFIX_RE); unlabelled output is one stream.
const L_LABEL_RE = /^([\w@./-]+(?::[A-Za-z_][\w.-]*)+):(?: |$)/;
const L_ROW_RE = /^\s+\d+:\d+\s+(?:error|warning)\s+\S/;
const splitLabel = (l: string): { label: string; content: string } => {
  const m = L_LABEL_RE.exec(l);
  return m ? { label: m[1]!, content: l.slice(m[0].length) } : { label: "", content: l };
};
/** Line index → proven header of every ROW inside a BLOCK (a header plus the maximal run of rows after it). */
function stylishHeaders(lines: string[]): Map<number, string> {
  const streams = new Map<string, Array<{ index: number; content: string }>>();
  lines.forEach((line, index) => {
    const { label, content } = splitLabel(line);
    const stream = streams.get(label) ?? [];
    stream.push({ index, content });
    streams.set(label, stream);
  });
  const headers = new Map<number, string>();
  for (const stream of streams.values()) {
    stream.forEach(({ content }, i) => {
      const proven = /^\S/.test(content) && !L_ROW_RE.test(content) && !isFingerprintShaped(content)
        && (i === 0 || stream[i - 1]!.content.trim() === "") && L_ROW_RE.test(stream[i + 1]?.content ?? "");
      for (let j = i + 1; proven && j < stream.length && L_ROW_RE.test(stream[j]!.content); j++) headers.set(stream[j]!.index, content);
    });
  }
  return headers;
}

/** The runner's own lines, past colours and Vitest's echo of test output, each with the package that a workspace runner puts before it. */
const labelledLines = (output: string) => withoutVitestEchoBlocks(output).map((line) => splitLabel(line.replace(ANSI_RE, "").slice(0, 8_000)));
const runnerLines = (output: string): string[] => relabelled(labelledLines(output)).map(({ content }) => content);
/** A title can hold a key or a password. The base keeps it without, and tells it from others by a digest. */
interface NamedFailure extends ListedFailure { key: string }
const keyOf = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 16);
const keptKey = (id: string): string => (id.includes("[REDACTED]") && / #([0-9a-f]{16})$/.exec(id)?.[1]) || keyOf(id);
/** The failed tests that a runner lists in a form of its own. The packages of a workspace print at the same time, so each is read by itself. */
function listingOf(output: string, since = READERS): { failures: NamedFailure[]; lines: ReadonlySet<number> } {
  const packages = new Map<string, { index: number; content: string }[]>();
  (since > 1 ? relabelled(labelledLines(output)) : labelledLines(output)).forEach(({ label, content }, index) => {
    const lines = packages.get(label) ?? [];
    lines.push({ index, content });
    packages.set(label, lines);
  });
  const failures: NamedFailure[] = [], own = new Set<number>();
  const secrets = Object.fromEntries(Object.entries(process.env).filter(([name]) => SECRET_NAME.test(name)));
  const told = (text: string): string => classifyGateOutput(text, secrets, "", {}).text;
  for (const [label, lines] of packages) {
    const read = readListing(lines.map(({ content }) => content), since);
    for (const { id, line } of read.failures) {
      const all = label ? `${label}: ${id}` : id, shown = told(all), key = keyOf(all);
      failures.push({ id: shown === all ? all : `${shown} #${key}`, line: told(line), key });
    }
    for (const at of read.lines) own.add(lines[at]!.index);
  }
  return { failures, lines: own };
}
const listedIn = (output: string): ListedFailure[] => listingOf(output).failures;
/** Whether the command stopped at a failure and left the rest out. */
export function stoppedCommand(command: string, output: string, cwd: string): StoppedEarly | undefined {
  const read = (cmd: string) => commandsOf(cmd, cwd, false, [], true);
  const packages = new Map<string, string[]>();
  for (const { label, content } of relabelled(labelledLines(output))) {
    const lines = packages.get(label);
    if (lines) lines.push(content); else packages.set(label, [content]);
  }
  for (const lines of packages.values()) {
    const stop = stoppedEarly(command, lines, read);
    if (stop) return { ...stop, line: redactGateOutput(stop.line, process.env, command) };
  }
  return undefined;
}
/** What a capture keeps of them. */
function listedEntry(output: string, red: boolean): Pick<BaselineCommand, "listedFailures" | "listedBy" | "unlistedFingerprints"> {
  const { failures, lines } = red ? listingOf(output) : { failures: [], lines: undefined };
  return { listedFailures: failures.map(({ id }) => id).sort(), ...(red ? { listedBy: READERS } : {}),
    ...(failures.length ? { unlistedFingerprints: fingerprintOccurrences(output, lines).map(({ id }) => id).filter((id) => id !== UNRECOGNIZED_FAILURE).sort() } : {}) };
}
/** v2.50.0: before, the runner listed the tests that failed; now the command ends before it has run any, so nothing is an old failure. */
const NOT_RUN = "the command failed before it had run the tests";
/** v2.59.0: which test failed cannot be told, but the base printed no such line. */
const SAID_ANEW = "tickmarkr does not know the form of this output, and it speaks of a failure that was not in it at the base";
/** v2.59.0: something else is wrong now, and nothing says what. */
const OTHER_CAUSE = "the command fails, and its output names neither a failure that it had at the base nor any other that tickmarkr can read";
/** "[3 ms]", "(1.2 s)", Maven's "[  9.123 s]" and "[01:12 min]", "Duration: < 1 ms", Gradle's "BUILD FAILED in 1m 2s": the unit changes with the number. */
const TOOK = /[[(]<? *[\d.,:]+ ?(?:ms|s|m|min|h)[\])]|\bDuration: <? ?[\d.,]+ ?\w+|\bin (?=\d)(?:\d+ ?h ?)?(?:\d+ ?m(?:in)? ?)?(?:[\d.,]+ ?(?:ms|s|sec(?:ond)?s?))?(?=\W|$)/g;
const sameLine = (line: string): string => normalizeV2(normalizeTestFailureMessage(line.replace(TOOK, ""), "\0"))
  .replace(/0x[0-9a-f]+/gi, "0x#").replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>");
/** A line or a fingerprint that only says that a command failed, as pnpm and Turborepo print it around each one. */
const onlyThatItFailed = (text: string): boolean => text === UNRECOGNIZED_FAILURE || TURBO_FAIL_RE.test(text);
/** ESLint's and Stylelint's last line, "✖ 2 problems (2 errors, 0 warnings)". It has another form where one is left, and says of none which. */
const PROBLEMS_RE = /^\s*(?:[\w@./-]+:\s*)*✖ (?:\d+|#) problems? \(/;
const saysNoMore = (text: string): boolean => onlyThatItFailed(text) || PROBLEMS_RE.test(text);
function unreadLines(raw: string, tests: boolean): OutputLine[] {
  const before = labelledLines(raw);
  // The prefix of pnpm is known here only, so what stands behind it has been read by nothing else.
  return notTheWrapper(relabelled(before).map((line, at) => {
    const known = isFingerprintShaped(line.content) && !(tests && ERROR_ANCHOR_RE.test(line.content));
    return { ...line, known, read: known && line.label === before[at]!.label };
  }).filter(({ content }) => !TURBO_FAIL_RE.test(content) && !PROBLEMS_RE.test(content) && !/^\s*\d+ errors? and \d+ warnings? potentially fixable\b/.test(content)));
}
function unreadEntry(raw: string, name: string): Pick<BaselineCommand, "unread"> {
  const kind = name === "test" || name === "tipTest" ? "tests" : name === "lint" ? "lint" : "other";
  return { unread: unreadOutput(unreadLines(raw, kind === "tests"), sameLine, kind) };
}
/** Lines for a person. Nobody has looked at them yet, and a journal keeps them. */
const shown = (lines: readonly OutputLine[]): string[] => lines.slice(0, 15).map(({ label, content }) =>
  redactGateOutput(`${label && `${label}: `}${content}`, process.env).slice(0, 500));
/** `shapes`: what else in this output was read as a failure. `compared`: a linter's findings were all there at the base, one by one. */
function unreadFailure(entry: BaselineCommand, raw: string, shapes: readonly string[]): { fresh: Occurrence[]; compared?: boolean } {
  // Beside tests a bare "Error: offline" says of none which it was: Karma and AVA name the test in a line that is not known here.
  if (entry.unread === undefined || (!entry.unread.beside && shapes.some((line) => !entry.unread?.tests || !ERROR_ANCHOR_RE.test(line)))) return { fresh: [] };
  const lines = unreadLines(raw, entry.unread.tests === true), { fresh, told, places } = saidAnew(entry.unread, lines, sameLine);
  if (fresh.length) return { fresh: [{ id: SAID_ANEW, line: [`${SAID_ANEW}:`, ...shown(fresh)].join("\n") }] };
  // What it says of failures stood beside the ones that were read: `eslint . && prettier --check .`, with the first of the two repaired.
  if (shapes.length || told || !(entry.listedFailures?.length || entry.unread.lines.length || entry.unread.warned?.length || !entry.fingerprints.every(saysNoMore))) return { fresh: [], compared: entry.unread.beside === true && places };
  return { fresh: [{ id: OTHER_CAUSE, line: [`${OTHER_CAUSE}:`, ...shown(lines.filter(({ content }) => content.trim()).slice(-15))].join("\n") }] };
}

interface Occurrence { id: string; line: string; unattributed?: true }

/**
 * S22: one identity per failure OCCURRENCE (never deduplicated), each kept beside the original line it came
 * from. Same filters as `fingerprint`; a stylish error ROW is emitted once, as its layout-L tuple.
 */
/** Jest gives the time of a slow file only, so the same old failure came with it in one run and without it in the next. */
const lineId = (line: string): string => untimed(normalizeV2(line));
const untimed = (id: string): string => id.replace(/^(FAIL \S.*\.[cm]?[jt]sx?) \(# m?s\)$/, "$1");
function fingerprintOccurrences(output: string, omit?: ReadonlySet<number>): Occurrence[] {
  const all = withNpmCacheDiagnostic(withoutVitestEchoBlocks(output).map((l) => l.replace(ANSI_RE, "")));
  const headers = stylishHeaders(all);
  const occurrences: Occurrence[] = [];
  let printed = false;
  all.forEach((l, index) => {
    const limit = limitOf(l.trimEnd()); // no word about a test, and the same limit whatever was measured
    if (limit !== undefined) { occurrences.push({ id: limit, line: l }); return; }
    if (omit?.has(index) || PASS_LINE_RE.test(l) || OPERATOR_LINE_RE.test(l)) return;
    printed ||= l.trim() !== "";
    const stripped = stripTurboPrefix(l);
    if (stripped !== undefined && OPERATOR_LINE_RE.test(stripped)) return; // OBS-888: operator prose under a turbo prefix
    const { label, content } = splitLabel(l);
    if (L_ROW_RE.test(content) && LINTER_ERROR_RE.test(content)) {
      const header = headers.get(index) ?? null;
      occurrences.push({ id: JSON.stringify(["stylish", label, header, normalizeV2(content)]), line: l, ...(header === null ? { unattributed: true as const } : {}) });
      return;
    }
    if (isFingerprintShaped(l)) occurrences.push({ id: lineId(l), line: l });
    if (stripped !== undefined && !PASS_LINE_RE.test(stripped) && isFingerprintShaped(stripped)) occurrences.push({ id: lineId(stripped), line: stripped });
  });
  if (!occurrences.length && printed) return [{ id: UNRECOGNIZED_FAILURE, line: UNRECOGNIZED_FAILURE }];
  return occurrences;
}

// The diagnostic channel for a runner we cannot read: raw output lines, never fingerprints, never a
// verdict. They exist so the operator sees SOMETHING when a green command turns red unrecognizably.
const unrecognizedEvidence = (raw: string): string =>
  withoutJestWatchmanBlocks(raw)
    .map((l) => l.replace(ANSI_RE, "").trimEnd())
    .filter((l) => VOCAB_RE.test(l))
    .slice(0, 10)
    .join("\n");

// stored baselines may predate ANSI/pass-marker hardening — renormalize at compare time so existing
// on-disk baseline.json files stay comparable without recapture (compat invariant, CLAUDE.md)
const renormalize = (fp: string) => normalizeLine(fp.replace(ANSI_RE, ""));

/** Which reading of a baseline entry decided forgiveness (S22). Only `legacy` and `v2` carry a forgivable verdict. */
export type BaselineEntryState = "missing" | "unreadable" | "legacy" | "v2" | "no-verdict";

export interface FreshFailureVerdict {
  /** Fresh failure identities, each once. */
  failing: string[];
  /** The output carried no recognizable failure shape at all. */
  unreadable: boolean;
  /** Baseline-recorded identities this output repeated, each once. */
  forgiven: string[];
  /** The ORIGINAL runner lines behind the fresh identities: classification, host-starved and diagnostics read these, never the keys. */
  failingLines: string[];
  state: BaselineEntryState;
  /** Why an `unreadable` entry could not be read. */
  why?: string;
  /** The one shared forgiveness decision both readers extend: the entry recorded a red VERDICT. */
  baselineRed: boolean;
  /** S19m4: the first kill line, when the caller read kill text (the test gate alone). A forgiven red beside one is infra. */
  killLine?: string;
}

/**
 * A line that reports only that the command failed, or how it ended (make, npm, pnpm, yarn, bun, node's `Command failed: …`).
 * A stored fingerprint has # for the number.
 */
const statusLine = (line: string, code: number): boolean => /\bterminated by signal\b|\bcommand failed\b/i.test(line)
  || new RegExp(`(?:\\b(?:exit(?:ed)?(?: with)?|code|status|errno)[ :=(]*|\\*\\*\\*.*\\bError )(?:${code}\\b|#)`, "i").test(line);
const killedWith = (code: number, failures: readonly { id: string; line: string }[]): boolean => KILLED_EXITS.has(code)
  && !failures.some(({ id, line }) => id !== UNRECOGNIZED_FAILURE && rejects(id) && !statusLine(line, code));

/**
 * A signal ended the command's child: a script in between passes that on as exit 128 + n. A linter can exit with its number of
 * errors, so this holds only where the output names nothing that failed, apart from that exit itself.
 */
export const killedChild = (code: number, output: string): boolean => killedWith(code, [...fingerprintOccurrences(output), ...listedIn(output)]);
/** The base's command was killed. An entry of an earlier version does not say so: it is read by its fingerprints. */
export const killedCapture = (entry: BaselineCommand): boolean => entry.signalExit
  ?? (Array.isArray(entry.fingerprints) && killedWith(entry.exitCode ?? 0, entry.fingerprints.map((f) => ({ id: f, line: String(f) }))));

const entryState = (entry: BaselineCommand | undefined): { state: BaselineEntryState; why?: string } => {
  if (entry === undefined) return { state: "missing" };
  if (entry === null || typeof entry !== "object") return { state: "unreadable", why: "entry is not an object" };
  const version: unknown = entry.fingerprintVersion;
  if (version !== undefined && version !== 2) return { state: "unreadable", why: `fingerprintVersion ${JSON.stringify(version)} is not 2` };
  const fps: unknown = entry.fingerprints;
  // ponytail: an absent list keeps 2.7.8's `?? []` for legacy entries; a present one must be all strings
  if ((fps !== undefined || version === 2) && !(Array.isArray(fps) && fps.every((f) => typeof f === "string"))) {
    return { state: "unreadable", why: "fingerprints is not an array of strings" };
  }
  if (entry.infra === true || killedCapture(entry)) return { state: "no-verdict" };
  return { state: version === 2 ? "v2" : "legacy" };
};

/** A red base that ran with the packages of the branch can be red because of them. It forgives nothing, and keeps what it measured. */
export const withReplacedPackages = (entry: BaselineCommand, file: string): BaselineCommand => !entry.exitCode || entry.infra ? entry
  : { ...entry, exitCode: 0, fingerprints: [], unlistedFingerprints: undefined, ...(entry.listedFailures ? { listedFailures: [] } : {}),
    recordedTests: undefined, missedLimits: undefined, unread: undefined, replacedPackages: file,
    // The program can be one of the packages that are not there, and then a task has it.
    ...(file.startsWith(OUTDATED) ? { missingCommand: undefined } : {}) };
/** v2.57.0: the same for a base that ran where what is installed is not what this lockfile names. */
export const OUTDATED = "outdated ";
/** v2.60.0: the same for a base whose checkout has not got this file. */
export const LACKS = "lacks ";
export const ranWithReplacedPackages = (file: string): string => file.startsWith(LACKS) ? `The checkout of the base has no ${file.slice(LACKS.length)}, which is in yours and not in Git. (If a command makes it, let the check run that command first. If not, name it in \`.worktreeinclude\`, and each checkout gets a copy.) What failed at the base can have failed because of that` : file.startsWith(OUTDATED) ? `The installed packages are not those that ${file.slice(OUTDATED.length)} names, so what failed at the base can have failed because of that`
  : file ? `This branch replaces packages (${file}), and the base can only run with the new ones here`
  : "The packages of this branch and of the base could not be compared, and the base can only run with the packages of the branch here";

/** The red reason a missing or unreadable entry owes in BOTH readers; undefined for every other state. */
export function baselineEntryRefusal(gate: string, verdict: Pick<FreshFailureVerdict, "state" | "why">): string | undefined {
  if (verdict.state === "missing") return `no baseline entry for ${gate}`;
  if (verdict.state === "unreadable") return `baseline entry for ${gate} is unreadable (${verdict.why})`;
  return undefined;
}

// OBS-42: diagnostic headings enrich fingerprints but cannot reject on their own.
const rejects = (f: string) => !FAIL_ANCHOR_RE.test(f) || f.startsWith("FAIL ");

/**
 * Q121s / S22: the battery's forgiveness math, exported so tip verify applies the IDENTICAL rule, and
 * the one place an entry's state is decided — each reader renders its reason, neither re-derives it.
 *
 * A LEGACY entry (no fingerprintVersion) compares exactly as 2.7.8 did: set membership over lines whose
 * every digit run is masked. A v2 entry is a MULTISET under two closed grammars (ANL-021 S22):
 * - table T: only whole tokens of a closed volatile shape (durations, numbers, positions, ratios, ISO
 *   times, key=number, hex addresses) lose their digits; every other token keeps them. Declared cost: a
 *   volatile token outside T stays verbatim, so its change reads fresh (a closed false red, not a defect).
 * - layout L: a stylish error row is keyed by its stream label and the header layout L proves (blank or
 *   nothing before it, rows right after it). Declared costs: a row outside every proven block is never
 *   forgiven, and a header printed under a realpath variant of the cwd compares as a different header.
 * f is fresh when the candidate repeats it more often than the capture recorded it.
 */
export function freshFailures(entry: BaselineCommand | undefined, raw: string, readKillText = false): FreshFailureVerdict {
  // S19m4: kill text is read here, before table T, from the in-memory output — never the redacted tail.
  const killLine = readKillText ? firstKillLine(raw) : undefined;
  const kill = killLine !== undefined ? { killLine } : {};
  const { state, why } = entryState(entry);
  const baselineRed = (state === "legacy" || state === "v2") && (entry!.exitCode ?? 1) !== 0;
  if (state === "v2") {
    const recorded = new Map<string, number>();
    for (const f of entry!.fingerprints.map(untimed)) recorded.set(f, (recorded.get(f) ?? 0) + 1);
    const occurrences = fingerprintOccurrences(raw);
    const seen = new Map<string, number>();
    for (const o of occurrences) seen.set(o.id, (seen.get(o.id) ?? 0) + 1);
    // Row by row above, a failure is a line. These are the tests themselves, where the runner lists them. What it prints about a
    // listed test decides nothing beside that: a message changes, and a run of many files prints every failure twice.
    const { failures: listed, lines: about } = entry!.listedFailures === undefined ? { failures: [], lines: undefined } : listingOf(raw, baselineRed ? entry!.listedBy ?? 1 : READERS);
    const apart = new Map<string, number>();
    for (const f of (entry!.unlistedFingerprints ?? entry!.fingerprints).map(untimed)) apart.set(f, (apart.get(f) ?? 0) + 1);
    const deciding = listed.length ? fingerprintOccurrences(raw, about) : occurrences;
    const decisive = new Map<string, number>();
    for (const o of deciding) decisive.set(o.id, (decisive.get(o.id) ?? 0) + 1);
    const sums = entry!.unread?.beside === true; // each finding behind the sum is compared by itself
    const isFresh = (o: Occurrence) => o.id !== UNRECOGNIZED_FAILURE && rejects(o.id) && !(sums && (PROBLEMS_RE.test(o.id) || (entry!.unread!.partial === true && /^(?:[\w@./-]+:)*\s*×/.test(o.id))))
      && (o.unattributed === true || decisive.get(o.id)! > (apart.get(o.id) ?? 0));
    const before = new Map<string, number>();
    for (const id of entry!.listedFailures ?? []) before.set(keptKey(id), (before.get(keptKey(id)) ?? 0) + 1);
    const newlyListed = listed.filter(({ key }) => {
      const left = before.get(key) ?? 0;
      before.set(key, left - 1);
      return left <= 0;
    });
    const notRun = entry!.listedFailures?.length && !listed.length && killLine === undefined && !ranToTheEnd(runnerLines(raw));
    // Where all that was printed is what Vitest repeats of a test's own output, nothing is known of the runner's lines, and nothing is said.
    const comparable = baselineRed && !notRun && killLine === undefined && (occurrences.length > 0 || listed.length > 0 || !raw.trim());
    const unread = comparable ? unreadFailure(entry!, raw, [...listed, ...occurrences].map(({ line }) => line).filter((line) => !saysNoMore(line))) : { fresh: [] };
    const fresh: Occurrence[] = [...deciding.filter(isFresh), ...newlyListed, ...unread.fresh,
      ...(notRun ? [{ id: NOT_RUN, line: `${NOT_RUN}:\n${runnerLines(raw).filter((l) => l.trim() && !l.startsWith("> ")).slice(0, 10).join("\n")}` }] : [])];
    return {
      failing: [...new Set(fresh.map((o) => o.id))],
      unreadable: seen.has(UNRECOGNIZED_FAILURE) && !listed.length && !notRun && !unread.compared,
      forgiven: [...new Set([...occurrences.filter((o) => o.unattributed !== true && seen.get(o.id)! <= (recorded.get(o.id) ?? 0)),
        ...listed.filter((o) => !newlyListed.includes(o))].map((o) => o.id))],
      failingLines: fresh.map((o) => o.line),
      state, baselineRed, ...kill,
    };
  }
  // OBS-534 (T2): an infra-recorded entry is a KILL, not a verdict — whatever fingerprints it carries
  // came from output flushed before the kill, over a suite that never finished. Nothing there is
  // "pre-existing", so it forgives nothing; neither does a missing or unreadable entry.
  const known = new Set(state === "legacy" ? (entry!.fingerprints ?? []).map(renormalize) : []);
  const current = fingerprint(raw);
  const fresh = current.filter((f) => !known.has(f) && rejects(f) && f !== UNRECOGNIZED_FAILURE);
  // OBS-1123: the baseline-recorded half, named so a reader never has to infer it from the fresh half.
  return { failing: fresh, unreadable: current.includes(UNRECOGNIZED_FAILURE),
    forgiven: current.filter((f) => known.has(f)), failingLines: fresh, state, ...(why ? { why } : {}), baselineRed, ...kill };
}

/** Queue row 647: a part of the command that passed at the base fails now, although nothing that it printed reads as a new failure. The
 * end of the output goes with it, as nobody knows which lines tell what is wrong. */
export function withWorsePart(verdict: FreshFailureVerdict, worse: WorsePart | undefined, raw: string): FreshFailureVerdict {
  // It says more than that the output is not known.
  if (worse === undefined || verdict.failing.some((id) => id !== SAID_ANEW && id !== OTHER_CAUSE) || !verdict.baselineRed) return verdict;
  const said = worse.tell(raw).split("\n").map((line) => line.replace(ANSI_RE, "").trimEnd()).filter((line) => line.trim() && !/^(?:npm (?:error|ERR!)|> )/.test(line)).slice(-15);
  return { ...verdict, failing: [worse.line], failingLines: [[worse.line, ...said].join("\n")] };
}
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/**
 * Operator directive 2026-08-12 (D-OBS-10): tickmarkr is package-manager agnostic.
 * The `packageManager` field is authoritative (corepack's own contract); lockfiles
 * break ties; npm is only the LAST resort. Dossier exhibit: auto-detected
 * `npm run -s test` on a repo whose engines said `"npm": "please-use-pnpm"` — turbo
 * then failed to resolve pnpm and every gate died on environment, not code.
 */
export function detectPackageManager(repoRoot: string): PackageManager {
  const pkgPath = join(repoRoot, "package.json");
  try {
    const pm = (JSON.parse(readFileSync(pkgPath, "utf8")) as { packageManager?: string }).packageManager;
    const name = pm?.split("@")[0];
    if (name === "pnpm" || name === "yarn" || name === "bun" || name === "npm") return name;
  } catch { /* no or unparseable manifest: lockfiles decide */ }
  if (existsSync(join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoRoot, "bun.lock")) || existsSync(join(repoRoot, "bun.lockb"))) return "bun";
  return "npm";
}

// Silent where the manager supports it everywhere (npm -s; pnpm's global -s), bare
// where a flag would break a major version (yarn berry rejects run -s; bun is quiet).
const RUN_PREFIX: Record<PackageManager, string> = {
  npm: "npm run -s",
  pnpm: "pnpm -s run",
  yarn: "yarn run",
  bun: "bun run",
};

export function detectGateCommands(repoRoot: string, cfg: TickmarkrConfig): Record<string, string> {
  const out: Record<string, string> = {};
  const pkgPath = join(repoRoot, "package.json");
  const scripts: Record<string, string> = existsSync(pkgPath)
    ? (JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {})
    : {};
  const runPrefix = RUN_PREFIX[detectPackageManager(repoRoot)];
  for (const name of ["build", "test", "lint"] as const) {
    if (cfg.gates[name]) out[name] = cfg.gates[name]!;
    else if (scripts[name]) out[name] = `${runPrefix} ${name}`;
  }
  if (cfg.gates.tipTest) out.tipTest = cfg.gates.tipTest;
  return out;
}

/**
 * Dossier GATE-FIX-4 §3 (2026-08-13): turbo schedules per-package tasks and ABORTS the whole
 * run at the first failing package, so every package after the abort goes unverified — and the
 * baseline gate then forgives the truncated output as "matching". The class appeared in three
 * gates and four syntaxes on one repo (turbo's scheduler, `&&`, a JS for-loop process.exit, and
 * turbo nested inside two of them). This preflight names only what it can see textually: the
 * resolved gate command, and — for the synthesized `<pm> run <script>` form — that script's own
 * body. The remedy deliberately demands a forwarding check first: the same repo's lint wrapper
 * branched on argv.length, so a blind `-- --continue` silently replaced the gate with a
 * different command (the trap their overseer caught by reading, not by symmetry).
 */
export function turboContinueFindings(repoRoot: string, cfg: TickmarkrConfig): Array<{ gate: string; detail: string }> {
  const pkgPath = join(repoRoot, "package.json");
  const scripts: Record<string, string> = existsSync(pkgPath)
    ? (JSON.parse(readFileSync(pkgPath, "utf8")).scripts ?? {})
    : {};
  const findings: Array<{ gate: string; detail: string }> = [];
  for (const [gate, cmd] of Object.entries(detectGateCommands(repoRoot, cfg))) {
    // The command text plus every package.json script it invokes by name — one level, textual.
    const referenced = Object.keys(scripts).filter((name) =>
      new RegExp(`\\brun\\s+(?:-s\\s+)?${reEscape(name)}(?:\\s|$)`).test(cmd));
    const surface = [cmd, ...referenced.map((name) => scripts[name]!)].join("\n");
    if (/\bturbo\s+run\b/.test(surface) && !surface.includes("--continue")) {
      findings.push({
        gate,
        detail: `runs turbo without --continue — turbo aborts at the first failing package, so later packages go unverified yet baseline-forgiven. Append --continue where turbo is invoked, and verify forwarding first (\`run ${gate} -- --continue --dry=text\` must echo it): wrappers that branch on argv can silently swap the gated command`,
      });
    }
  }
  return findings;
}

const shellToken = (cmd: string): string | undefined => {
  for (const raw of cmd.trim().split(/\s+/)) {
    if (!raw || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) continue;
    if (raw === "env") continue;
    return raw.replace(/^['"]|['"]$/g, "");
  }
  return undefined;
};

const reEscape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function missingConfiguredCommand(cmd: string, result: { code: number; stdout: string; stderr: string }): boolean {
  if (result.code !== 127) return false;
  const token = shellToken(cmd);
  if (!token) return false;
  const output = `${result.stdout}\n${result.stderr}`;
  return new RegExp(`(?:^|[:\\s])${reEscape(token)}:\\s+(?:command not found|No such file or directory)`, "i").test(output);
}

/**
 * How much longer than the baseline a battery may legitimately take. Gate batteries run inside a
 * worktree beside up to `concurrency` siblings, so the same suite is genuinely slower than its
 * pristine-tree capture — 3× is the headroom, not a performance budget.
 */
const CEILING_SLACK = 3;

/**
 * The ceiling a battery runs under: whichever is larger of the shipped constant and the slack applied
 * to what this command actually measured. A pre-v1.90 baseline (no measurement) gets exactly the
 * shipped constant, so nothing regresses on an existing on-disk baseline.json — the same read-old
 * compat rule the fingerprint renormalizer follows.
 */
export const effectiveCeilingMs = (entry?: Pick<BaselineCommand, "durationMs" | "ceilingMs">): number =>
  entry?.ceilingMs ?? Math.max(DEFAULT_SHELL_TIMEOUT_MS, CEILING_SLACK * (entry?.durationMs ?? 0));

/**
 * The ONLY producer of a `ceiling-kill` gate result. It is gated on `timedOut`, which git.ts sets in
 * exactly one place — inside the timer callback that issues the SIGKILL — so a process that exited on
 * its own can never reach this text however it exited: a slow red suite, an unreadable runner, exit
 * 137 from a kill somebody ELSE sent. Returning `undefined` rather than a result keeps that structural:
 * every caller must go on to the ordinary verdict path, it cannot fall through into this one.
 *
 * A kill is not a verdict. The battery was still running when the machine took it away, so its exit
 * code is evidence about the ceiling and nothing about the work — which is why this reports `infra`
 * and never enters baseline forgiveness (there is no runner output to forgive).
 */
export function ceilingKillResult(gate: string, r: ShResult, ceilingMs: number): GateResult | undefined {
  if (r.timedOut !== true) return undefined;
  // no measurement only when a caller synthesized the result; a real kill fires AT the ceiling
  const durationMs = r.durationMs ?? ceilingMs;
  return stampStructuredInfra({
    gate,
    pass: false,
    details: `ceiling-kill: the command did not end, and was stopped after ${lasted(durationMs)} (${durationMs}ms, at a limit of ${ceilingMs}ms${r.timeout?.gap ? `: ${describeTimeout(r.timeout)}` : ""}). So this gate verified nothing`,
    meta: { classification: "infra" satisfies FailureClassification, infra: true, kind: "ceiling-kill", durationMs, ceilingMs, ...(r.timeout ? { timeout: r.timeout } : {}) },
  });
}

const lasted = (ms: number): string => ms < 120_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} minutes`;
/**
 * v3.1.3: tests that passed and left a server open look like tests that never ran. So the last words of a command that was stopped are shown, and how
 * long it took before the commit. Nothing is judged by them. `secrets`: as for `redactGateOutput`.
 */
function lastWords(gate: string, r: ShResult, secrets: string, before?: number): string {
  // Behind the name of a secret the rest of the line is not shown, however it is written: `DB_PASS=a b`, `"DB_PASS": "a b"`. `pass=9 fail=0` is a count, and `auth: 9 passed` and `--- PASS: TestA` are no settings.
  const unnamed = (line: string): string => {
    const secret = [...line.matchAll(/(?<!\w)([A-Za-z_]\w*)(?:\\*["'])?\s*([=:])\s*(?=(\S.{0,30}))/g)].find(([, name, sign, value]) => SECRET_NAME.test(name!) && !(/^pass$/i.test(name!) && (sign === ":" ? !/^\\*["'`]/.test(value!) : /^\d{1,9}[,;)]?(?:\s+\w+\s*=|\s*$)/.test(value!)))
      && (sign === "=" || /^\\*["'`]/.test(value!) || name === name!.toUpperCase() || /passw|passphrase|secret|api_?key|credential/i.test(name!)));
    return secret ? `${line.slice(0, secret.index + secret[0].length)}...` : line;
  };
  // `set -x` prints each command with all that it gets, a password too. So only the first word of such a line is shown (zsh: `+run.sh:3> `); a value can go over several lines.
  const untraced = (text: string): string => text.replace(/^(\++(?:[^\n>]*:\d+>)? (?:[\w./-]+=?)?)((?:\\.|'[^']*'|[^\n])*)/gm, (_all, start: string, rest: string) => rest.trim() ? `${start.trimEnd()}${start.endsWith("=") ? "" : " "}...` : start);
  // eslint-disable-next-line no-control-regex
  const last = (text: string): string[] => redactGateOutput(untraced(text.replace(/\x1b\[[0-9;]*m/g, "")).split("\n").map(unnamed).join("\n"), process.env, secrets).split("\n").map((line) => line.trimEnd()).filter((line) => line.trim()).slice(-6);
  // Which of the two came last is not known: the warnings of a start can stand on the one, and "9 tests passed" on the other.
  const lines = [...last(r.stdout), ...last(r.stderr)];
  return [...(before === undefined ? [] : [`Before the commit it ended after ${lasted(before)}.`]),
    ...(lines.length ? ["It printed last:", ...lines.map((line) => `  ${line.slice(0, 200)}`)] : ["It printed nothing."]),
    ...(gate === "test" && lines.length ? ["If that says that the tests passed, something that they opened may still be open, such as a server, a connection or a timer: close it when the tests end. Or a step behind the tests takes that long."] : [])].join("\n");
}

/** Signal evidence belongs to the runner result. A diagnostic heading can label output as a
 * regression without supplying a fresh failure identity. */
export function signalExitResult(gate: string, run: ShResult, verdict: FreshFailureVerdict, classification: FailureClassification | undefined, output?: string): GateResult | undefined {
  // Behind a red base, a killed command of the branch looks like the old failure. Its own exit line is no new one.
  if (output !== undefined && verdict.baselineRed && !run.signalExit && killedChild(run.code, output)) {
    return signalExitResult(gate, { ...run, signalExit: true }, { ...verdict, failing: [] }, classification);
  }
  const test = gate === "test";
  const signalStatus = test && (run.code === 137 || run.code === 143);
  // A red baseline's forgiveness path retains the matched fingerprints beside the kill.
  const killLine = test && run.code !== 0 && !verdict.baselineRed ? verdict.killLine : undefined;
  if (!run.signalExit && !signalStatus && killLine === undefined) return undefined;
  const freshRegression = classification === "regression" && (verdict.failing.length > 0 || (!test && !verdict.baselineRed));
  if (classification === "infra" || freshRegression) return undefined;
  const reason = run.signalExit ? "terminated by signal" : signalStatus ? `exits ${run.code}` : "reported a runner kill";
  return stampStructuredInfra({ gate, pass: false, details: `infra; ${gate} ${reason} without a fresh failure verdict`,
    meta: { classification: "infra", infra: true, retryable: false, kind: "signal-exit" } });
}

/**
 * OBS-612: the capture gets its OWN thirty-minute floor, separate from the shell default.
 *
 * `captureBaseline` used to call `sh(cmd, cwd)` with no ceiling argument, so it inherited
 * `DEFAULT_SHELL_TIMEOUT_MS` (600s) — while every CONSUMER of the result sizes its ceiling with
 * `effectiveCeilingMs`. A repo whose suite runs longer than ten minutes therefore had its capture
 * SIGKILLed every single time, recording `{infra: true, fingerprints: []}`, and `freshFailures`
 * correctly forgives nothing for an infra entry. The result is a baseline that forgives nothing on a
 * repo that has pre-existing failures — every task gate reds on failures the diff did not cause.
 *
 * Measured before it was fixed: EIGHT consecutive runs of this repository, 2026-08-20 to 2026-08-25,
 * every one killed within 325ms of 600000ms on a suite that needs ~700s. That tight a cluster is a
 * hard timeout, not variable failure. Each of those captures dutifully computed and stored
 * `ceilingMs ≈ 1800000` — the right answer — which the next run never read.
 *
 * A capture is a MEASUREMENT of how long the suite takes; giving it the same ceiling as an ordinary
 * shell asks it to finish faster than the thing it is measuring. A prior measurement can raise
 * this floor, bounded by CAPTURE_HARD_MAX_MS below.
 */
export const CAPTURE_CEILING_MS = 1_800_000;
export const CAPTURE_HARD_MAX_MS = 4 * 60 * 60 * 1_000;

/** Persisted measurements are untrusted. Validate the field effectiveCeilingMs will read before
 * applying its slack, then bound capture independently of the unchanged battery ceiling rules. */
export function captureCeilingMs(prior?: unknown): number {
  if (prior === null || typeof prior !== "object") return CAPTURE_CEILING_MS;
  const entry = prior as Pick<BaselineCommand, "durationMs" | "ceilingMs">;
  const measurement = entry.ceilingMs ?? entry.durationMs;
  if (typeof measurement !== "number" || !Number.isFinite(measurement) || measurement < 0) return CAPTURE_CEILING_MS;
  return Math.min(CAPTURE_HARD_MAX_MS, Math.max(CAPTURE_CEILING_MS, effectiveCeilingMs(entry)));
}

const invalidCaptureEntry = (
  durationMs: number,
  invalidCause: BaselineCommand["invalidCause"],
  invalidatingLines: string[] = [],
): BaselineCommand => ({
  infra: true,
  invalidCause,
  fingerprints: [],
  durationMs,
  fileDurationSumMs: null,
  fileCount: null,
  impliedParallelism: null,
  longestFile: null,
  ceilingMs: effectiveCeilingMs({ durationMs }),
  ...(invalidatingLines.length ? { invalidatingLines } : {}),
});

// OBS-1044: a vitest command's count is the manifest discovery seam's (the same listing the gate
// asks the report to certify), never a sum of every summary line in stdout — tests that spawn
// nested runners echo their own summaries through the filter and inflated a baseline by two files,
// so any diff that changed the nested echo read as a deficit. Any other command keeps the stdout sum.
const captureFileCount = async (cwd: string, gate: string, cmd: string, raw: string, evidence?: GateEvidenceOptions): Promise<Pick<BaselineCommand, "fileCount" | "fileCountSource">> => {
  if (!isVitestTestCommand(cmd, cwd)) return { fileCount: runnerFileCount(raw) };
  const fileCount = await manifestFileCount(cmd, cwd, evidence, gate);
  return fileCount === null ? { fileCount } : { fileCount, fileCountSource: "manifest" };
};

/** OBS-1044: a cached vitest entry whose count is a stdout sum may be inflated; only a manifest-derived
 * count is safe to apply as a deficit floor. A null count compares nothing and is safe as-is. */
export function staleFileCountCommands(baseline: Baseline, commands: Record<string, string>, cwd: string): string[] {
  return Object.entries(commands)
    .filter(([name, cmd]) => {
      const entry = baseline.commands[name];
      return entry?.fileCount != null && entry.fileCountSource !== "manifest" && isVitestTestCommand(cmd, cwd);
    })
    .map(([name]) => name);
}

/** v2.50.0, and v2.59.0 for more runners: a red test entry of an earlier version says nothing of the failed tests its runner listed, so a newly broken one would pass as an
 * old one. Vitest is read through its report and lists nothing here. */
export const unlistedCommands = (baseline: Baseline, commands: Record<string, string>, cwd: string): string[] => Object.keys(commands).filter((name) => {
  const entry = baseline.commands[name];
  if (name !== "test" && name !== "tipTest") return !!entry?.exitCode && entry.unread === undefined; // v2.59.0
  return commands[name] !== undefined && !!entry?.exitCode && (entry.listedFailures === undefined || entry.listedBy !== READERS) && !isVitestTestCommand(commands[name], cwd);
});

export interface BaselineReceiptOptions {
  evidence?: GateEvidenceOptions;
  onReceipt?: ShellOptions["onReceipt"];
  /** Only comparison's build command may carry task-build identity; capture never does. */
  taskBuildAttribution?: ShellOptions["receiptAttribution"];
}

declare module "./test-manifest.js" {
  interface TestReport {
    fileDurations?: Record<string, BaselineFileDuration>;
  }
}

/** Use the same supported Vitest invocation as manifest discovery. A shell program that cannot
 * forward reporter options still runs exactly as configured and yields no per-module measurements. */
export function vitestArgumentBase(cmd: string, cwd: string): string | undefined {
  try { return singleForkRetryCommand(cmd, cwd, [], []).trimEnd(); }
  catch { return undefined; }
}

/** Whether an earlier run left worktrees here. */
const holdsWorktrees = (cwd: string): boolean => { try { return readdirSync(join(cwd, ".tickmarkr", WORKTREES_DIR)).length > 0; } catch { return false; } };
async function runCapture(name: string, cmd: string, cwd: string, ceilingMs: number, opts: BaselineReceiptOptions, env: NodeJS.ProcessEnv | undefined, reporterBase?: string) {
  const nonce = reporterBase ? randomUUID() : undefined;
  const evidence = beginGateEvidence(cwd, name, cmd, opts.evidence, nonce);
  const run = async (command: string, parts?: Parts) => {
    const result = await sh(command, cwd, ceilingMs, {
      env: parts?.env ?? env, ...(parts?.runs === undefined ? {} : { runs: parts.runs }), gateInvocation: evidence.invocation("scripted"),
      onReceipt: receipt => { evidence.observe(receipt); opts.onReceipt?.(receipt); },
    });
    return { receipt: evidence.finish(result.stdout, result.stderr), result: hidden(result, cwd, gitSync) };
  };
  if (!reporterBase || !nonce) {
    const parts = inParts(cmd, cwd, env);
    try { return { ...await run(cmd, parts), report: undefined, parts: { stopped: parts?.stopped(), results: parts?.results() ?? {} } }; } finally { parts?.dispose(); }
  }
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-capture-"));
  try {
    const path = join(dir, "report.json");
    const reporter = join(dir, "reporter.mjs");
    writeFileSync(reporter, testReporterSource({ path, nonce }));
    // Keep the runner's ordinary output for the existing verdict and fingerprint readers.
    const invocation = await run(`${reporterBase} --reporter=default --reporter=${shq(reporter)}`);
    hideIn(path, cwd, gitSync);
    const report = readTestReport(path);
    return { ...invocation, report: report?.nonce === nonce ? report : undefined, parts: undefined };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const reportDiagnostics = (report: TestReport | undefined): string =>
  Array.isArray(report?.certificate?.diagnostics) ? report.certificate.diagnostics.join("\n") : "";

const captureInfraLines = (output: string): string[] => withoutVitestEchoBlocks(output).filter(line => {
  const clean = line.replace(ANSI_RE, "");
  const evidence = stripTurboPrefix(clean) ?? clean;
  return !PASS_LINE_RE.test(evidence) && !OPERATOR_LINE_RE.test(evidence) && isInfraLine(evidence);
});

export function normalizeRecordedTests(failures: RecordedTestFailure[], checkout: string, env: NodeJS.ProcessEnv): RecordedTestFailure[] {
  return failures.map(failure => ({
    ...failure, messages: failure.messages.map(message => normalizeTestFailureMessage(message, checkout, env.TMPDIR || tmpdir())),
  }));
}

function recordedCaptureTests(failures: RecordedTestFailure[] | undefined, cwd: string, env: NodeJS.ProcessEnv): Pick<BaselineCommand, "recordedTests"> {
  return failures ? { recordedTests: normalizeRecordedTests(failures, failures.length ? realpathSync(cwd) : cwd, env) } : {};
}

export function captureCanRecordTests(result: ShResult, output: string): boolean {
  return !result.cancelled && !result.signalExit && !result.timedOut && !result.timeout && !result.reapedGroup && !result.reapError
    && !firstKillLine(output) && !captureInfraLines(output).length;
}

async function recoverRedCapture(name: string, cmd: string, cwd: string, first: TestReport, firstResult: ShResult, firstNonce: string | undefined,
  durationMs: number, remainingMs: () => number,
  opts: BaselineReceiptOptions, env: NodeJS.ProcessEnv): Promise<{ entry: BaselineCommand; receipt?: GateEvidenceReceipt }> {
  const failed = new Set(Object.keys(first.completed).filter(file => first.completed[file]!.status === "failed"));
  // A later project may have overwritten the completion for the same path. The reporter keeps
  // each project's measured outcome, including the failed one.
  for (const timing of Object.values(first.fileDurations ?? {})) {
    if (timing.failed) failed.add(timing.file);
  }
  const listingBudget = remainingMs();
  const manifest = listingBudget > 0 ? await captureTestManifest(cmd, cwd, { env, remainingMs: listingBudget, evidence: opts.evidence, gate: name }) : null;
  const stranded = manifest?.filter(file => !Object.hasOwn(first.completed, file));
  const recovery = { rerunFiles: 0, droppedFiles: failed.size, firstPassStrandedFiles: stranded?.length ?? null };
  const count = manifest ? { fileCount: ownFileCount(manifest), fileCountSource: "manifest" as const } : { fileCount: null };
  const invalid = (cause: BaselineCommand["invalidCause"] = "infra", lines?: string[]) =>
    ({ ...invalidCaptureEntry(durationMs, cause, lines), ...count, recovery, ...(first.certificate?.interrupted ? { stoppedEarly: true as const } : {}) });
  if (!manifest || !stranded || [...failed].some(file => !manifest.includes(file))) return { entry: invalid() };
  const firstOutput = firstResult.stdout + "\n" + firstResult.stderr;
  const limits = missedLimits(firstOutput), missed = limits.map((line) => limitOf(line)!);
  // Only a limit on coverage was missed: there is no failed file to look at again.
  if (onlyMissedLimits(first.certificate?.exitCode, firstResult.code, firstOutput) && captureCanRecordTests(firstResult, firstOutput) && first.certificate?.interrupted !== true
    && verifyManifestReport({ manifest, nonce: firstNonce ?? "", exitCode: firstResult.code, report: first, missed: limits }).kind === "work") {
    return { entry: { ...count, exitCode: 1, fingerprintVersion: 2, fingerprints: fingerprintOccurrences(firstOutput.split(cwd).join("")).map(o => o.id).sort(),
      recordedTests: [], missedLimits: missed } };
  }
  const selected = [...new Set([...failed, ...stranded])].sort();
  if (!selected.length) return { entry: invalid() };
  let invocation: Awaited<ReturnType<typeof runCapture>>;
  try {
    const targets = new Set(selected);
    // One live fork, even where the projects set their own fork limits. A limit on coverage is one on the whole suite.
    const retry = `${singleForkRetryCommand(cmd, cwd, selected, manifest.filter(file => !targets.has(file))).trimEnd()}${oneWorker(cmd, cwd)}${withoutCoverage(cmd, cwd)}${withoutBail(cmd, cwd)}`;
    const timeout = remainingMs();
    if (timeout <= 0) return { entry: invalid() };
    recovery.rerunFiles = selected.length;
    invocation = await runCapture(name, cmd, cwd, timeout, opts, env, retry);
  } catch (error) {
    if (error instanceof GateInvocationRefusal || executionSignal()?.aborted) throw error;
    return { entry: invalid() };
  }

  const { result, report, receipt } = invocation;
  if (result.timedOut) return { entry: invalid("ceiling-kill"), receipt };
  const output = result.stdout + "\n" + result.stderr;
  const exhaustion = captureInvalidatingLines(output + "\n\n" + reportDiagnostics(report));
  if (exhaustion.length) return { entry: invalid("resource-exhaustion", exhaustion), receipt };
  const infrastructure = captureInfraLines(output);
  // A part of the suite says nothing about a limit on the coverage of all of it.
  const code = onlyMissedLimits(report?.certificate?.exitCode, result.code, output) ? 0 : result.code;
  if (result.signalExit || result.code === 137 || result.code === 143 || result.reapedGroup || result.reapError
    || firstKillLine(output) || infrastructure.length || remainingMs() <= 0
    || !provesBaselineRerun(report, receipt.nonce, selected, code, ownPool(cmd, cwd))) {
    return { entry: invalid("infra", infrastructure), receipt };
  }

  recovery.droppedFiles = [...failed].filter(file => report.completed[file]!.status === "passed").length;
  const raw = output.split(cwd).join("");
  const recordedTests = sameCapacity(firstResult.capacity, result.capacity) && sameCapacity(result.capacity, firstResult.capacity)
    && captureCanRecordTests(firstResult, firstOutput)
    && reportedTestFailures(first, firstNonce, firstResult.code, { allowStranded: true })
    && !result.cancelled ? reportedTestFailures(report, receipt.nonce, code) : undefined;
  return {
    entry: {
      // A test that passes the second time leaves a limit that the whole suite missed.
      ...count, recovery, exitCode: code || (missed.length ? 1 : 0), fingerprintVersion: 2,
      fingerprints: code === 0 ? missed : fingerprintOccurrences(raw).map(o => o.id).sort(),
      ...listedEntry(raw, code !== 0 || missed.length > 0),
      ...(code !== 0 || missed.length ? unreadEntry(raw, name) : {}),
      ...recordedCaptureTests(recordedTests, cwd, env),
      ...(missed.length ? { missedLimits: missed } : {}),
      ...(leftTestsOut(report) ? { stoppedEarly: true as const } : {}),
    },
    receipt,
  };
}

/** Vitest before 3 is judged by its exit. Its bare name still means the one in the project, as it does for later versions. */
export const ownRunnerEnv = (name: string, cmd: string, cwd: string, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined =>
  (name === "test" || name === "tipTest") && vitestMajor(cwd) < 3 && reachesVitest(cmd, cwd) ? manifestChildEnv(cwd, env) : env;

/** Queue row 639: said before any work starts, and kept with the baseline. */
function stoppedCapture(name: string, stop: StoppedEarly): StoppedCaptureWarning {
  const reason = `the base's "${name}" command stopped at a failure and left the rest out (${stop.line}), so no work can pass this gate while that failure is there. ${runToTheEnd(name, stop)}`;
  console.error(`tickmarkr: ${reason}`);
  return { kind: "stopped-early", commands: [name], reason };
}

function unreadCapture(name: string, cmd: string, cwd: string, code: number, raw: string): UnreadCaptureWarning {
  const line = shown(notTheWrapper(labelledLines(raw)).filter(({ content }) => content.trim()).slice(0, 1))[0], first = line && withoutSecrets(redactGateOutput(line, process.env, cmd), toldLines(cmd, cwd)).trim().slice(0, 200);
  const reason = `the base's "${name}" command fails (exit ${code}), and tickmarkr cannot tell from its output what failed${name === "test" || name === "tipTest" ? ", or whether any test ran" : ""}`
    + `${first === undefined ? "; it printed nothing" : ` (it starts with: ${first})`}. Work is red where that output says something new of a failure, and the last check of a run stays red while the command fails. Repair it at the base first.`;
  console.error(`tickmarkr: ${reason}`);
  return { kind: "unread-failure", commands: [name], reason };
}

export async function captureBaseline(cwd: string, commands: Record<string, string>, opts: BaselineReceiptOptions & { priors?: Record<string, unknown>; /** What a failed command misses that another checkout has (missingHere). */ lacks?: (output: string) => string | undefined } = {}): Promise<Baseline> {
  const base: Baseline = { commands: {}, nodeVersions: nodeVersions(readNodeRuntimes(cwd, opts.evidence?.env)) };
  const measured: Record<string, { durationMs: number; capacity?: RunCapacity; signalExit?: boolean }> = {};
  const stopped: BaselineWarning[] = [], lacking = new Map<string, string>();
  const refusal = dependencyLinkRefusal(cwd);
  if (refusal) {
    base.refusal = refusal;
    for (const name of Object.keys(commands)) {
      base.commands[name] = { infra: true, invalidCause: "infra", fingerprints: [], invalidatingLines: [refusal] };
    }
    return base;
  }
  for (const [name, cmd] of Object.entries(commands)) {
    if (name === "tipTest" && commands.test !== undefined && cmd === commands.test) {
      continue;
    }
    // v3.1.3: the script of the base can wait for changes where that of the branch does not any more.
    const waiting = name === "test" || name === "tipTest" ? watches(cmd, cwd, opts.evidence?.env) : undefined;
    if (waiting) {
      console.error(`tickmarkr: baseline capture for "${name}" was not started, since ${waiting.says} waits for changes and never ends by itself. Nothing is forgiven for this command.`);
      base.commands[name] = invalidCaptureEntry(0, "infra", [`${waiting.says} waits for changes and never ends by itself`]);
      continue;
    }
    // Queue row 104 (D-1644): a manifested test command is captured under the test gate's own runner environment
    // (node_modules/.bin first), so a bare repo-local runner resolves here exactly as it does in the gate — built on the
    // caller's own evidence environment when it supplies one (D-1659), never in place of it.
    const vitest = (name === "test" || name === "tipTest") && isVitestTestCommand(cmd, cwd);
    const env = vitest ? manifestChildEnv(cwd, opts.evidence?.env) : ownRunnerEnv(name, cmd, cwd, opts.evidence?.env);
    let ceilingMs = captureCeilingMs(opts.priors?.[name]);
    // v2.60.0: a run can begin beside the worktrees that an earlier one kept, and their tests are not the project's (discoverTestManifest).
    const own = vitest && holdsWorktrees(cwd) ? await withoutOwnTests(cmd, cwd, { env, evidence: opts.evidence, gate: name }) : cmd, reporterBase = vitest ? vitestArgumentBase(own, cwd) : undefined;
    let startedAt = performance.now();
    let capture = await runCapture(name, own, cwd, ceilingMs, opts, env, reporterBase);
    // Queue row 631 (R241), closed rerun table: C1 settles a completed first capture as before.
    // C2 reruns a floor kill once at its own measured ceiling (R241 implied 5400114ms).
    // C3 settles a kill above the floor. Only C2 changes the armed ceiling, and its rerun settles.
    if (capture.result.timedOut === true && ceilingMs === CAPTURE_CEILING_MS) {
      const killed = invalidCaptureEntry(Math.round(capture.result.activeDurationMs ?? capture.result.durationMs ?? ceilingMs), "ceiling-kill");
      const rerunCeilingMs = captureCeilingMs(killed);
      console.error(`tickmarkr: baseline capture for "${name}" was killed at its ${ceilingMs}ms ceiling — rerunning once at ${rerunCeilingMs}ms.`);
      ceilingMs = rerunCeilingMs;
      startedAt = performance.now();
      capture = await runCapture(name, own, cwd, ceilingMs, opts, env, reporterBase);
      if (capture.result.timedOut !== true) {
        console.error(`tickmarkr: baseline capture rerun for "${name}" completed at its ${ceilingMs}ms ceiling with exit code ${capture.result.code}.`);
      }
    }
    const { result: r, report, receipt } = capture;
    (base.evidenceReceipts ??= {})[name] = receipt;
    const files = Object.values(report?.fileDurations ?? {});
    // ponytail: strip the executing cwd so repo-root capture and worktree compare fingerprint identically; /private-vs-/tmp symlink variance is out of scope
    // ponytail: a capture that was itself killed records the ceiling as its "measurement", which
    // scales the next ceiling up — the right direction for a suite that never finished once.
    const durationMs = Math.round(r.activeDurationMs ?? r.durationMs ?? (r.timedOut === true ? ceilingMs : 0));
    measured[name] = { durationMs, capacity: r.capacity, signalExit: r.signalExit };
    const combinedOutput = r.stdout + "\n" + r.stderr;
    const lacked = r.code !== 0 ? opts.lacks?.(`${combinedOutput}\n${reportDiagnostics(report)}`) : undefined;
    if (lacked !== undefined) lacking.set(name, lacked);
    const raw = combinedOutput.split(cwd).join("");
    // OBS-534 (T2): a capture SIGKILLed at its ceiling never returned a verdict, so `r.code` is the
    // kill and not evidence about the command. Run 1501 recorded `test: {durationMs: 600007,
    // exitCode: 1}` for exactly this — a kill written down as a red baseline. There the accident
    // helped (the inflated ceiling is why every task gate passed); the same accident can mark a
    // GREEN command permanently red-at-baseline and hand every later gate free forgiveness for
    // failures the diff really did cause. So record the cause and nothing forgivable: no exit code,
    // and no fingerprints from partial output. The elapsed time and completed module prices survive.
    // `timedOut` is set in exactly one place (git.ts's kill timer), so no ordinary exit reaches here.
    if (r.timedOut === true) {
      // OBS-612: SAY SO. An unbaselinable command is invisible on every surface — `status` reports
      // gates and supervision, never "your baseline forgives nothing" — so eight runs of this repo
      // passed through here in silence while every later gate paid for it. The operator reads this
      // line at run start, BEFORE any task gate reds, which is the whole point: the failure is
      // otherwise indistinguishable from a repo that simply has flaky tests.
      console.error(
        `tickmarkr: baseline capture for "${name}" was killed at its ${ceilingMs}ms ceiling — `
        + `it recorded NO fingerprints, so nothing is forgiven and every gate will treat a pre-existing `
        + `failure as a fresh one. Raise the ceiling or shorten the command.`,
      );
      base.commands[name] = {
        ...invalidCaptureEntry(durationMs, "ceiling-kill"), partial: true, ...fileTiming(files, durationMs),
        ...(r.capacity ? { capacity: r.capacity } : {}), ...await captureFileCount(cwd, name, cmd, raw, opts.evidence),
      };
      continue;
    }
    // Run 2137: the child exited and printed ordinary FAIL/AssertionError lines, so the gate-side
    // discriminator correctly called the mixed output a regression. But the same output also said
    // `spawn EAGAIN`: the machine had run out of processes while the pristine-tree measurement was
    // being taken. A capture cannot know which red lines predated that shortage and which it caused,
    // so none may become a fingerprint every later task gets to forgive.
    const invalidatingLines = captureInvalidatingLines(combinedOutput + "\n\n" + reportDiagnostics(report));
    if (invalidatingLines.length) {
      console.error(
        `tickmarkr: baseline capture for "${name}" completed with process/resource-exhaustion evidence — `
        + `it recorded NO exit-code verdict and NO fingerprints, so nothing is forgiven for this command; `
        + `the measurement cannot distinguish a pre-existing failure from one caused by exhaustion. `
        + `First invalidating line: ${invalidatingLines[0]}`,
      );
      base.commands[name] = { ...invalidCaptureEntry(durationMs, "resource-exhaustion", invalidatingLines), ...await captureFileCount(cwd, name, cmd, raw, opts.evidence) };
      continue;
    }
    if (env && report && r.code !== 0) {
      const firstFinishedAt = performance.now();
      const deadline = Math.min(startedAt + ceilingMs, firstFinishedAt + ceilingMs - durationMs);
      const recovered = await recoverRedCapture(name, own, cwd, report, r, receipt.nonce, durationMs, () => Math.floor(deadline - performance.now()), opts, env);
      if (recovered.receipt) (base.recoveryEvidenceReceipts ??= {})[name] = recovered.receipt;
      if (report.certificate?.interrupted) stopped.push(stoppedCapture(name, VITEST_STOP));
      base.commands[name] = {
        ...recovered.entry, durationMs, ...fileTiming(files, durationMs), ceilingMs: effectiveCeilingMs({ durationMs }),
        ...(r.capacity ? { capacity: r.capacity } : {}),
      };
      continue;
    }
    // OBS-966: a worker RPC timeout is infra even beside an all-green summary.
    // Capture and both gate readers share this discriminator; genuine test failures still dominate.
    const runnerVerdict = classifyRunnerOutput(raw, r.code);
    const missingReport = vitest && !report;
    if (missingReport || runnerVerdict === "infra") {
      const reason = missingReport ? "has no valid invocation-bound report" : "carries runner-infrastructure evidence";
      console.error(`tickmarkr: baseline capture for "${name}" ${reason} — it recorded NO verdict; nothing is forgiven for this command`);
      base.commands[name] = { ...invalidCaptureEntry(durationMs, "infra", withoutVitestEchoBlocks(combinedOutput).filter((line) => isInfraLine(line.replace(ANSI_RE, "")))), ...await captureFileCount(cwd, name, cmd, raw, opts.evidence) };
      continue;
    }
    const stop = r.code === 0 || runnerVerdict === "green-teardown" ? undefined : stoppedCommand(cmd, raw, cwd) ?? capture.parts?.stopped;
    if (stop !== undefined) stopped.push(stoppedCapture(name, stop));
    const entry: BaselineCommand = {
      exitCode: runnerVerdict === "green-teardown" ? 0 : r.code,
      ...(capture.parts && r.code !== 0 ? { parts: capture.parts.results } : {}),
      ...(runnerVerdict === "green-teardown" ? { teardownFingerprint: true as const } : {}),
      // a command that exits 0 has no failures to fingerprint — recording any would be a lie the
      // compare step then has to forgive. S22: one v2 identity per occurrence, sorted.
      fingerprints: r.code === 0 || runnerVerdict === "green-teardown" ? [] : fingerprintOccurrences(raw).map((o) => o.id).sort(),
      fingerprintVersion: 2,
      ...(name === "test" || name === "tipTest" ? listedEntry(raw, r.code !== 0 && runnerVerdict !== "green-teardown") : {}),
      ...(r.code !== 0 && runnerVerdict !== "green-teardown" ? unreadEntry(raw, name) : {}),
      ...(KILLED_EXITS.has(r.code) ? { signalExit: killedChild(r.code, raw) } : {}),
      ...(env && vitest && captureCanRecordTests(r, combinedOutput)
        ? recordedCaptureTests(reportedTestFailures(report, receipt.nonce, r.code), cwd, env) : {}),
      missingCommand: missingConfiguredCommand(cmd, r),
      durationMs,
      ...fileTiming(files, durationMs),
      ...await captureFileCount(cwd, name, cmd, raw, opts.evidence),
      ceilingMs: effectiveCeilingMs({ durationMs }),
      // T7: the world this measurement was taken in, so a later reader can ask whether its own world
      // is the same one. Recorded from THIS command's own shell result, never re-derived here.
      ...(r.capacity ? { capacity: r.capacity } : {}),
    };
    base.commands[name] = entry;
    if (stop === undefined && entry.exitCode && !entry.missingCommand && !killedCapture(entry) && !entry.listedFailures?.length && entry.fingerprints.every(onlyThatItFailed) && !unreadFailure(entry, raw, []).compared) {
      stopped.push(unreadCapture(name, cmd, cwd, entry.exitCode, raw));
    }
  }
  const names = Object.keys(commands).filter((name) => !(name === "tipTest" && commands.test !== undefined && commands[name] === commands.test));
  const missing = names.filter((name) => base.commands[name]?.missingCommand === true);
  const degraded: BaselineWarning[] = [...stopped];
  for (const [name, { durationMs, capacity, signalExit }] of Object.entries(measured)) {
    const entry = base.commands[name]!;
    entry.commandIdentity = commandIdentity(commands[name]!);
    if (signalExit) entry.signalExit = true;
    const warning = degradedCaptureWarning(name, commands[name]!, entry, durationMs, capacity, opts.priors?.[name]);
    if (warning) degraded.push(warning);
  }
  if (degraded.length) base.warnings = degraded;
  for (const [name, file] of lacking) base.commands[name] = withReplacedPackages(base.commands[name]!, `${LACKS}${file}`);
  if (names.length > 0 && missing.length === names.length) {
    base.warnings = [...base.warnings ?? [], {
      kind: "wrong-environment",
      commands: missing,
      reason: `wrong environment: every configured baseline command was missing (${missing.join(", ")})`,
    }];
  }
  return base;
}

export interface VacuousOracleWarning {
  kind: "vacuous-oracle";
  taskId: string;
  oracles: string[];
  reason: string;
}

// Tier A #3 (2026-07-21 repo-scan reconciliation): a command oracle that already exits 0 before any
// work exists cannot falsify the work — surface it at baseline capture. Observational only: journaled
// warning, never a gate input, and an oracle that fails at baseline changes nothing. Judge oracles
// (including plain-string compat judges) are never executed; test oracles stay gate-only (they need
// the detected runner and the worker's diff to mean anything).
export async function detectVacuousOracles(
  cwd: string,
  tasks: ReadonlyArray<{ id: string; acceptance: AcceptanceItem[] }>,
): Promise<VacuousOracleWarning[]> {
  const out: VacuousOracleWarning[] = [];
  for (const t of tasks) {
    const vacuous: string[] = [];
    for (const a of t.acceptance) {
      if (typeof a !== "object" || a.oracle !== "command") continue;
      if ((await sh(a.command, cwd)).code === 0) vacuous.push(a.command);
    }
    if (vacuous.length) {
      out.push({
        kind: "vacuous-oracle",
        taskId: t.id,
        oracles: vacuous,
        reason: `vacuous acceptance oracle on ${t.id}: already passes before any work exists — ${vacuous.map((c) => `$ ${c}`).join("; ")}`,
      });
    }
  }
  return out;
}

// HYG-08 (D-01): headline the runner's own failure naming; demote the fingerprint diff to a secondary
// section. Extracts from `raw` — the SAME cwd-stripped, per-line ANSI_RE-stripped string that was
// fingerprinted, digits UN-normalized (Pitfall 2: normalization mangles test names, and the diff set could
// drop a FAIL line that fingerprint-collides with baseline noise). No headline anchors → byte-identical
// fallback to today's text (non-vitest runners lose nothing). RED-pinned by tests/gates/baseline.test.ts
// "HYG-08: details headlines the failing test, not the noise".
// Queue row 224(a) (D-2118): Jest identities and their first message are display-only; Console and
// column-zero validation bullets are not identities. Keep the existing metadata extraction separate.
const JEST_IDENTITY_RE = /^ {2}● (?!Console\s*$)\S.*$/;

/** v3.1.0: what a failed test said, from the block below its `not ok` line (TAP, the output of `node --test` in Node 22). */
function tapMessage(lines: readonly string[], at: number): string | undefined {
  // Behind a prefix such as `api:test:` the lines have lost their indentation. A test marked TODO may fail.
  const own = (line: string): string => stripTurboPrefix(line) ?? line, [, indent, name] = /^( *)not ok \d+\b(.*)/.exec(own(lines[at]!)) ?? [];
  if (indent === undefined || /# (?:TODO|SKIP)\b/i.test(name!) || own(lines[at + 1] ?? "").trim() !== "---") return undefined;
  for (let i = at + 2; i < lines.length && i < at + 60 && own(lines[i]!).trim() !== "..."; i++) {
    const [, said] = /^ *error: (.*)$/.exec(own(lines[i]!)) ?? [];
    if (said === undefined) continue;
    const text = /^[|>][-+]?$/.test(said) ? lines.slice(i + 1, i + 12).map((line) => own(line).trim()).find(Boolean) : said;
    return text && !/^['"]?\d+ subtests? failed['"]?$/.test(text) ? `${indent}  ${text}` : undefined;
  }
  return undefined;
}

function headlineDetails(raw: string, fresh: string[], freshLines: string[]): { details: string; meta?: { failingTests: string[] } } {
  const namedHeadlines = raw
    .split("\n")
    .map((l) => l.replace(ANSI_RE, ""))
    .filter((l) => namesFailureEitherForm(l) || SUMMARY_FAIL_RE.test(l));
  const outputLines = withoutJestWatchmanBlocks(raw).map((l) => l.replace(ANSI_RE, ""));
  let inVitestEchoBlock = false;
  const headlines = outputLines.flatMap((line, index) => {
    const runnerLine = stripTurboPrefix(line) ?? line;
    const echoed = inVitestEchoBlock || VITEST_ECHO_BLOCK_RE.test(runnerLine);
    if (inVitestEchoBlock) {
      if (runnerLine.trim() === "") inVitestEchoBlock = false;
    } else if (echoed) inVitestEchoBlock = true;
    // Queue row 224(a) (D-2118): preserve raw FAIL/summary headlines; only Jest identities exclude echoes.
    if (namesFailureEitherForm(line) || SUMMARY_FAIL_RE.test(line)) return [line, ...[tapMessage(outputLines, index)].filter((said) => said !== undefined)];
    if (echoed || !JEST_IDENTITY_RE.test(line)) return [];
    const message = withoutVitestEchoBlocks(outputLines.slice(index + 1).join("\n")).find((l) => l.trim() !== "");
    return message === undefined ? [line] : [line, message];
  });
  // S22: the ORIGINAL runner lines behind v2 comparison keys are the diagnostic; the keys are secondary.
  // A legacy entry's lines ARE its keys, so its details stay byte-identical.
  const lines = [...new Set(freshLines)].join("\n");
  const keys = `new failure fingerprints vs baseline (secondary):\n${fresh.join("\n")}`;
  const same = lines === fresh.join("\n");
  const limits = missedLimits(freshLines.join("\n"));
  if (!headlines.length) return { details: same ? `new failures vs baseline:\n${lines}` : `new failures vs baseline:\n${lines}\n\n${keys}`,
    ...(limits.length ? { meta: { failingTests: limits } } : {}) };
  return {
    details: `failing tests:\n${headlines.join("\n")}\n\n${same ? "" : `new failure lines vs baseline:\n${lines}\n\n`}${keys}`,
    ...(namedHeadlines.length ? { meta: { failingTests: [...namedHeadlines.filter(namesFailureEitherForm), ...limits] } } : {}),
  };
}

export interface RetryOptions {
  authorizeRetry?: (cause: "infra" | "host-starved") => boolean;
}

// Row 557: each fresh result is stamped where produced, so its infra class comes from structured fields only.
export async function compareToBaseline(...args: Parameters<typeof compareToBaselineFresh>): Promise<GateResult[]> {
  return (await compareToBaselineFresh(...args)).map(stampStructuredInfra);
}

async function compareToBaselineFresh(
  cwd: string,
  commands: Record<string, string>,
  baseline: Baseline,
  enabled: string[],
  opts: RetryOptions & BaselineReceiptOptions & { rerunOf?: HostStarvedRerun; infraRerun?: HostStarvedRerun; selected?: readonly string[]; /** Where the baseline does not say which commit it measured. */ baseRef?: string; /** Each part of a chain runs, though the base was green. */ eachPart?: boolean } = {},
): Promise<GateResult[]> {
  const results: GateResult[] = [];
  const rerunOf = opts.rerunOf;
  for (const name of enabled) {
    const cmd = commands[name];
    if (!cmd) {
      // nothing detected for this gate in the target repo — journal an explicit skip instead of
      // vanishing silently (a lint gate with no lint script rendered as forever-open in status)
      const reason = `no ${name} command detected`;
      const outcome = { kind: "skipped", reason } satisfies GateOutcome;
      results.push({
        gate: name,
        pass: true,
        details: `${reason} — skipped`,
        meta: { skipped: true, outcome },
      });
      continue;
    }
    const entry = baseline.commands[name];
    const entryRead = entryState(entry);
    const refusal = baselineEntryRefusal(name, entryRead);
    const ceilingMs = effectiveCeilingMs(entry);
    const evidence = beginGateEvidence(cwd, name, cmd, opts.evidence);
    const env = ownRunnerEnv(name, cmd, cwd, opts.evidence?.env), parts = entry?.parts || opts.eachPart ? inParts(cmd, cwd, env, entry?.parts) : undefined;
    let r: ShResult;
    let partStop: StoppedEarly | undefined, worse: WorsePart | undefined, lost: WorsePart | undefined, asked: { text: string; folder: string; shown?: string }[] = [{ text: cmd, folder: cwd }], unseen = false;
    try {
      r = await sh(cmd, cwd, ceilingMs, {
        env: parts?.env ?? env, ...(parts?.runs === undefined ? {} : { runs: parts.runs }),
        gateInvocation: evidence.invocation("scripted"),
        onReceipt: receipt => { evidence.observe(receipt); opts.onReceipt?.(receipt); },
        ...(name === "build" ? { receiptAttribution: opts.taskBuildAttribution } : {}),
      });
      partStop = parts?.stopped();
      worse = parts?.worse(entry?.parts ?? {});
      lost = parts?.worse({});
      asked = parts?.failed() ?? asked;
      unseen = parts?.seen() === false;
    } catch (error) {
      if (error instanceof GateInvocationRefusal) throw error;
      const evidenceReceipt = evidence.finish();
      // A launch refusal is infrastructure; cancellation and other thrown control flow still unwind.
      if (evidenceReceipt.termination.kind !== "not-started" || executionSignal()?.aborted) throw error;
      results.push({ gate: name, pass: false, details: `infra; command failed to launch: ${String(error)}`,
        meta: { classification: "infra", infra: true }, evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt] });
      continue;
    } finally { parts?.dispose(); }
    const evidenceReceipt = evidence.finish(r.stdout, r.stderr);
    r = hidden(r, cwd, gitSync);
    if (evidenceReceipt.termination.kind === "not-started") {
      results.push({ gate: name, pass: false, details: `infra; command failed to launch: ${r.stderr}`,
        meta: { classification: "infra", infra: true }, evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt] });
      continue;
    }
    // T7: every verdict below carries the capacity ITS OWN command ran under, taken off the shell
    // result rather than re-derived after the fact. The skip row above ran no command and therefore
    // states no capacity — a row that never divided the machine must not claim that it did.
    let recoveryBlocked: string | undefined, beside = "";
    const record = (g: GateResult): void => {
      g = { ...g, details: g.pass || !beside ? g.details : `${g.details}\n\n${beside}`, evidenceReceipt, evidenceReceipts: [...evidence.history, evidenceReceipt] };
      // S22: every red that read this command's output names a missing or unreadable entry, once, beside
      // its own cause (infra, deficit, fresh). A ceiling kill is read before the output and forgives
      // nothing either way; the tip's kill clause is queue row 19's, so neither reader appends it there.
      if (!g.pass && refusal && g.meta?.kind !== "ceiling-kill") {
        g = { ...g, details: g.details.includes(refusal) ? g.details : `${g.details}\n\n${refusal}`, meta: { ...g.meta, baselineEntry: entryRead.state } };
      }
      if (recoveryBlocked) g = { ...g, meta: { ...g.meta, recoveryBlocked } };
      const withReap = r.reapedGroup ? { ...g, meta: { ...g.meta, reapedGroup: true } } : g;
      const withReapError = r.reapError ? { ...withReap, meta: { ...withReap.meta, reapError: r.reapError } } : withReap;
      const withRerun = rerunOf ? {
        ...withReapError,
        details: `${g.meta?.classification === "infra" ? "infra; " : ""}${hostStarvedRerunNote(rerunOf)}: ${withReapError.details.replace(/^infra; /, "")}`,
        meta: { ...withReapError.meta, hostStarvedRerun: rerunOf },
      } : withReapError;
      const final = opts.infraRerun ? {
        ...withRerun,
        details: `${g.meta?.classification === "infra" ? "infra; " : ""}runner-infra rerun after waiting ${opts.infraRerun.waitedMs}ms for a calm load window: ${withRerun.details.replace(/^infra; /, "")}`,
        meta: { ...withRerun.meta, runnerInfraRerun: opts.infraRerun },
      } : withRerun;
      const withSelected = name === "test" && opts.selected
        ? {
            ...final,
            meta: {
              ...final.meta,
              ...(Array.isArray(opts.selected) ? { selectedTests: [...opts.selected] } : {}),
            },
          }
        : final;
      results.push(r.capacity ? { ...withSelected, capacity: r.capacity } : withSelected);
    };
    // …and whether the entry that would forgive this command was measured in the same world. A
    // baseline captured under a different fork cap forgives nothing: its fingerprints describe a
    // machine divided by a different number. Absent capacity (every pre-T7 baseline) still forgives
    // exactly as it does today; a malformed one fails closed (git.ts sameCapacity).
    const comparable = sameCapacity(entry?.capacity, r.capacity);
    // Q24: the kill is read BEFORE the exit code is interpreted at all. A SIGKILLed battery has
    // whatever partial output it had flushed — typically no failure shape — so every path below
    // would otherwise turn a timeout into a claim about the work: "no recognizable failure lines"
    // when the baseline was green, or a forgiven pre-existing red when it was not. Neither is true.
    const killed = ceilingKillResult(name, r, ceilingMs);
    if (killed) {
      // The same command, to its own end: a few selected files are not compared with the whole suite.
      const ended = entry && !entry.infra && !entry.invalidCause && !entry.signalExit && !entry.missingCommand && (entry.exitCode ?? 127) < 126 && !opts.selected ? entry.durationMs : undefined;
      record({ ...killed, details: `${killed.details}\n${lastWords(name, r, secretsIn(toldLines(cmd, cwd)), ended)}` });
      continue;
    }
    const runner = shellToken(cmd) ?? name;
    // A signal from this invocation is evidence the runner launched, even if the capture lacked it.
    if ((!r.signalExit && entry?.missingCommand === true) || r.code === 127) {
      const cause = entry?.missingCommand === true && r.code !== 127
        ? "the baseline capture recorded this runner as missing"
        : `the head command exited 127${/\bENOENT\b/i.test(`${r.stdout}\n${r.stderr}`) ? " (spawn ENOENT)" : ""}`;
      record({
        gate: name,
        pass: false,
        details: r.code === 127 && worse ? `unreadable — ${worse.line}` : `unreadable — ${cause}; runner ${JSON.stringify(runner)} did not produce a trustworthy verdict`,
        meta: { unreadable: true, runner },
      });
      continue;
    }
    const printed = (r.stdout + "\n" + r.stderr).split(cwd).join(""), own = name === "lint" && r.code !== 0 ? inOwnFiles(printed, cwd, [...scriptLines(cmd, cwd), ...asked.flatMap(({ text, folder }) => scriptLines(text, folder))]) : undefined;
    // Only what a linter prints that was tried here: another tool can fail without a word that is known.
    const started = ({ text, folder }: { text: string; folder: string }) => commandsOf(text, folder, false, [], true);
    const others = own ? asked.filter((part) => !onlyLinters(started(part), own.summed)) : [], known = own !== undefined && !others.length && onlyLinters(asked.flatMap(started), own.summed);
    const raw = known ? own!.rest : printed;
    const deficit = fileCountDeficit(entry, raw, { name, selected: opts.selected, cwd, base: baseline.provenance?.baseRef ?? opts.baseRef });
    if (deficit) {
      record({ gate: name, pass: false, details: deficit, meta: { classification: "infra", infra: true } });
      continue;
    }
    if (r.code === 0) {
      const count = name === "test" ? testCount(printed) : undefined;
      const said = (text: string): string => redactGateOutput(text, process.env);
      record({ gate: name, pass: true, details: "exit 0", ...(count?.ran === false ? { meta: { noTests: { said: said(count.said), times: count.times } } }
        : count?.failed !== undefined ? { meta: { saidFailed: { said: said(count.failed.said), last: count.failed.last } } }
        : name === "test" && count === undefined && cannotFail(cmd, cwd) ? { meta: { cannotFail: true } } : {}) });
      continue;
    }
    // OBS-885/887: the same classifier the capture applied names a completed green suite on both sides.
    const runnerVerdict = classifyRunnerOutput(raw, r.code);
    if (runnerVerdict === "green-teardown" && !r.signalExit && worse === undefined) {
      record({ gate: name, pass: true, details: `exit ${r.code} after a green suite summary; only the runner's teardown fingerprint followed it`, meta: { teardownFingerprint: true } });
      continue;
    }
    if (own) {
      // `eslint . && tsc` stopped at a finding that is none, so what stands behind it has to run as well.
      const chain = parts || opts.eachPart ? undefined : inParts(cmd, cwd, env);
      chain?.dispose();
      if (chain) {
        results.push(...(await compareToBaseline(cwd, { [name]: cmd }, baseline, [name], { ...opts, eachPart: true })).map(row => ({ ...row, evidenceReceipts: [...evidence.history, evidenceReceipt, ...(row.evidenceReceipts ?? [])] })));
        continue;
      }
      if (own.alone && known && r.code === 1 && !r.signalExit && !lost && !partStop && !unseen) {
        record({ gate: name, pass: true, details: `exit ${r.code}, but ${ownFilesTold(own, cmd, cwd)}`, meta: { ownFiles: own.count } });
        continue;
      }
      const told = ownFilesTold({ ...own, alone: false }, cmd, cwd), failed = [...new Set(others.flatMap(({ shown }) => shown ?? []))];
      beside = `${failed.length ? `${failed.join(" and ")} failed.\n\n` : ""}${told[0]!.toUpperCase()}${told.slice(1)}`;
    } else if (name === "lint" && ownPath(printed, cwd)) beside = `The linter read files of tickmarkr itself, such as ${ownPath(printed, cwd)}. ${keptOut(cmd, cwd)}`;
    else if (name === "test" && r.code !== 0 && ownPath(printed, cwd)) beside = `The test run read files of tickmarkr itself, such as ${ownPath(printed, cwd)}. Keep \`.tickmarkr/\` out of what the runner collects; for Jest and Vitest \`tickmarkr doctor --fix\` does that.`;
    // OBS-278: only a failure SHAPE is a verdict — everything fingerprint() keeps is one, except the
    // unrecognized-output marker, which is evidence for the operator and never grounds to reject.
    // v2.59.0: where the output holds no shape above and the baseline is already red, its lines about
    // a failure are laid beside the base's own (unreadFailure), and a new one is red. Forgiveness that
    // rests on the marker still SAYS so below. A runner is best taught to listed-failures.ts; loosening
    // the shapes to vocabulary re-opens OBS-278.
    const verdict = withWorsePart(freshFailures(entry, raw, name === "test"), worse, raw);
    const { failing, unreadable, forgiven, failingLines, baselineRed, killLine } = verdict;
    // OBS-1123: which baseline-recorded fingerprints this verdict carried, and the capture that
    // recorded them. Observational only — nothing below reads it to decide a verdict.
    const provenance = baseline.provenance ? { baselineProvenance: baseline.provenance } : {};
    // T9: classify the FRESH diff before charging it. The complete runner output can legitimately
    // contain a baseline-recorded assertion beside a newly introduced infrastructure death; letting
    // that known assertion outvote the fresh birpc line turns machine failure into a worker defect.
    // `classifyRunnerOutput` remains the single discriminator. When there is no fresh fingerprint,
    // retain the whole-output read so a repeated infra abort can never be baseline-forgiven as green.
    const classification = classifyFreshRunnerOutput(entry, raw, r.code);
    const signalled = signalExitResult(name, r, verdict, classification, raw);
    if (signalled) {
      record(signalled);
      continue;
    }
    if (name === "test" && classification === "infra" && !rerunOf && !opts.infraRerun) {
      const waitedMs = await waitForCalmWindow(executionSignal());
      if (opts.authorizeRetry && !calmWindowReady()) {
        recoveryBlocked = "calm window unavailable within the existing wait ceiling";
      } else if (opts.authorizeRetry && !opts.authorizeRetry("infra")) {
        recoveryBlocked = "infrastructure retry allowance exhausted or subject unavailable";
      } else {
        const provenance = { durationMs: r.durationMs ?? 0, referenceMs: entry?.durationMs ?? 0, waitedMs };
        results.push(...(await compareToBaseline(cwd, { [name]: cmd }, baseline, [name], { ...opts, infraRerun: provenance })).map(row => ({ ...row, evidenceReceipts: [...evidence.history, evidenceReceipt, ...(row.evidenceReceipts ?? [])] })));
        continue;
      }
    }
    // OBS-896: every fresh failure must be timeout-class, and the suite must take at least twice its
    // own baseline measurement. The first read buys one calm rerun here, never a worker repair.
    if (name === "test" && classification !== "infra" && failing.length && !rerunOf && !opts.infraRerun
      && hostStarved(failingLines.join("\n"), r.durationMs ?? 0, entry?.durationMs)) {
      const waitedMs = await waitForCalmWindow(executionSignal());
      if (opts.authorizeRetry && !calmWindowReady()) {
        recoveryBlocked = "calm window unavailable within the existing wait ceiling";
      } else if (opts.authorizeRetry && !opts.authorizeRetry("host-starved")) {
        recoveryBlocked = "verification retry allowance exhausted or subject unavailable";
      } else {
        // Compatibility with OBS-896, not an infrastructure reclassification: a persistent
        // timeout remains the ordinary conservative verdict after the single bounded remeasure.
        const provenance = { durationMs: r.durationMs ?? 0, referenceMs: entry?.durationMs ?? 0, waitedMs };
        results.push(...(await compareToBaseline(cwd, { [name]: cmd }, baseline, [name], { ...opts, rerunOf: provenance })).map(row => ({ ...row, evidenceReceipts: [...evidence.history, evidenceReceipt, ...(row.evidenceReceipts ?? [])] })));
        continue;
      }
    }
    if (classification === "infra") {
      const evidence = failingLines.length
        ? failingLines.slice(0, 10).join("\n")
        : unrecognizedEvidence(raw) || withoutJestWatchmanBlocks(raw).join("\n").trim().split("\n").slice(0, 10).join("\n");
      record({
        gate: name,
        pass: false,
        details: `infra; exit ${r.code}; the fresh failures carry infrastructure evidence alone — the runner never completed a suite, so this gate verified nothing:\n${evidence}`,
        meta: { classification, infra: true },
      });
      continue;
    }
    // OBS-534 (T2): only a recorded VERDICT can be forgiven. A green baseline has no red to forgive,
    // and neither has a capture that was killed at its ceiling — it recorded a cause instead, so it
    // fails closed on the same branch rather than reading as "only pre-existing failures". Legacy
    // entries with no exitCode keep the `?? 1` red default both readers share (freshFailures'
    // baselineRed); S22: a missing or unreadable entry forgives nothing and says so.
    if (!failing.length && !baselineRed) {
      const recordedCause = entry?.invalidCause === "infra"
        ? "was invalidated by its recorded runner-infrastructure cause"
        : entry?.invalidCause === "resource-exhaustion" || entry?.invalidatingLines?.length
        ? `was invalidated by its recorded process/resource-exhaustion cause${entry.invalidatingLines?.[0] ? ` (${entry.invalidatingLines[0]})` : ""}`
        : "was killed at its ceiling";
      const closed = refusal
        ? `exit ${r.code}; ${refusal} — nothing is forgiven, failing closed`
        : entry && killedCapture(entry)
        ? `the command was killed while it ran on the baseline and recorded no verdict, so nothing here is forgivable — it now exits ${r.code} with no recognizable failure lines — failing closed`
        : entry?.infra === true
        ? `the baseline capture for this command ${recordedCause} and recorded no verdict, so nothing here is forgivable — it now exits ${r.code} with no recognizable failure lines — failing closed`
        : entry?.replacedPackages !== undefined
        ? `${ranWithReplacedPackages(entry.replacedPackages)}, so nothing here is forgivable — it exits ${r.code} with no recognizable failure lines — failing closed`
        : `command was green at baseline but now exits ${r.code} with no recognizable failure lines — failing closed`;
      // Prettier's "[warn] a.ts" has no word of a failure, and is one.
      const evidence = unrecognizedEvidence(raw) || (name === "lint" ? shown(saidAnew({ lines: [], counts: {} }, unreadLines(raw, false), sameLine).fresh).slice(0, 10).join("\n") : "");
      record({
        gate: name,
        pass: false,
        details: evidence ? `${closed}\nunrecognized output:\n${evidence}` : closed,
        ...(classification ? { meta: { classification } } : {}),
      });
      continue;
    }
    if (failing.length) {
      const headlined = headlineDetails(raw, failing, failingLines);
      // A fresh red beside baseline-recorded ones names both halves, so no reader shows the new one as forgiven.
      const meta = { ...headlined.meta, ...(classification ? { classification } : {}),
        ...(forgiven.length ? { freshFingerprints: failing, forgivenFingerprints: forgiven, ...provenance } : {}) };
      // Biome gives the file above its "× Formatter would have printed …", and that line alone does not say where.
      const places = name === "lint" ? placesOf(entry, raw).filter((line) => !headlined.details.includes(line)) : [], shownDetails = places.length ? `${headlined.details}\n\nwhere:\n${places.join("\n")}` : headlined.details;
      const details = entry?.replacedPackages === undefined ? shownDetails
        : `${shownDetails}\n\n${ranWithReplacedPackages(entry.replacedPackages)}, so every failure counts as new.`;
      record({ gate: name, pass: false, details, ...(Object.keys(meta).length ? { meta } : {}) });
      continue;
    }
    // T7: everything below this line is forgiveness, and forgiveness is the one verdict that reads a
    // record from another session. The failures are all baseline-recorded — but recorded under a
    // capacity this command did not run under, so they are not evidence that these failures
    // pre-existed the diff. A red does not become a green on fingerprints from a world it was not
    // measured in; the operator gets both worlds named.
    if (!comparable) {
      record({
        gate: name,
        pass: false,
        details: `exit ${r.code}; every failure is recorded in the baseline, but that capture ran under `
          + `${describeCapacity(entry?.capacity)} and this command ran under ${describeCapacity(r.capacity)} — `
          + `forgiveness across a changed capacity is not evidence, so this fails closed`,
        meta: { capacityMismatch: true, ...(classification ? { classification } : {}) },
      });
      continue;
    }
    // S19m4: a killed test runner completed no suite, so its familiar failures are no verdict to forgive.
    if (killLine !== undefined) {
      record({
        gate: name,
        pass: false,
        details: `infra; exit ${r.code}; every failure is recorded in the baseline, but the runner printed kill text — `
          + `it never completed a suite, so nothing is forgiven: ${killLine}`,
        meta: { classification: "infra", infra: true, retryable: false, kind: "signal-exit", forgivenFingerprints: forgiven, ...provenance },
      });
      continue;
    }
    const stop = stoppedCommand(cmd, raw, cwd) ?? partStop;
    if (stop !== undefined) {
      record({
        gate: name, pass: false, details: stoppedEarlyDetails(name, r.code, stop),
        meta: { classification: "infra", infra: true, retryable: false, kind: "stopped-early", forgivenFingerprints: forgiven, ...provenance },
      });
      continue;
    }
    record({
      gate: name,
      pass: true,
      details: `exit ${r.code} but only pre-existing failures (forgiven)${
        !unreadable ? "" : entry?.unread ? " — no failure shape recognized in this output; beside the base's, it has no new line about a failure"
          : " — no failure shape recognized in this output, so a new failure from this runner is invisible to the baseline gate"
      }${unseen ? ` — ${UNSEEN_PARTS}` : ""}`,
      meta: { ...(classification ? { classification } : {}), forgivenFingerprints: forgiven, ...provenance, ...(name === "test" ? { killTextRead: true } : {}) },
    });
  }
  return results;
}

/** Biome's findings that were not there at the base, each with its file. */
const placesOf = (entry: BaselineCommand | undefined, raw: string): string[] =>
  shown(saidAnew(entry?.unread ?? { lines: [], counts: {} }, unreadLines(plainText(raw), false).map(({ label, content }) => ({ label, content })), sameLine).fresh.filter(({ content }) => /^\S+: \S+ [×✖✘] /.test(content))).slice(0, 10);
/** What a linter found in them. */
function inOwnFiles(printed: string, cwd: string, scripts: readonly string[]): OwnFindings | undefined {
  const own = printed.includes(".tickmarkr/") ? ownFilesOf(cwd) : undefined, output = printed.split("\n");
  return own && ownFindings(output, relabelled(output.map((line) => splitLabel(plainText(line).slice(0, 8_000)))), (file) => own(file) !== undefined, scripts);
}
/** One of them that is named in output of another form, as in ESLint's JSON. */
function ownPath(printed: string, cwd: string): string | undefined {
  const own = printed.includes(".tickmarkr/") ? ownFilesOf(cwd) : undefined;
  return own && plainText(printed).replaceAll("/private/.tickmarkr/", "/.tickmarkr/").match(/(?<![\w-]\/?)\.tickmarkr\/[\w./@-]+/g)?.map((file) => own(file)).find((file) => file !== undefined && existsSync(join(cwd, file)));
}
function keptOut(cmd: string, cwd: string): string {
  const ignores = ignoresFor(scriptLines(cmd, cwd));
  return ignores.length ? `To keep ${ignores.map(({ name }) => name).join(" and ")} out of them when you run it, add ${ignores.map(({ how }) => how).join(", and ")}.` : "To keep the linter out of them when you run it, add `.tickmarkr/` to what it ignores.";
}
function ownFilesTold({ count, files, alone }: OwnFindings, cmd: string, cwd: string): string {
  const one = count === 1;
  return `${alone ? one ? "its only finding is" : `all of its ${count} findings are` : one ? "one finding is" : `${count} findings are`} in files of tickmarkr itself, such as ${files[0]}, and not in this change. ${keptOut(cmd, cwd)}`;
}

export interface HostStarvedRerun { durationMs: number; referenceMs: number; waitedMs: number }
/** Queue row 291 (D-2174): the rerun's provenance, one wording. A published behavioral red's details drop it so its
 * fingerprint matches the fresh red's; the operator report and the repair brief render it from the metadata instead. */
export function hostStarvedRerunNote(rerun: unknown): string | undefined {
  return rerun && typeof rerun === "object" && "waitedMs" in rerun && typeof rerun.waitedMs === "number"
    ? `host-starved rerun after waiting ${rerun.waitedMs}ms for a calm load window` : undefined;
}
const SUMMARY_LINE_RE = /^[^\S\n]*Test Files[^\S\n]+(.+)$/m;
const TEARDOWN_RE = /\[birpc\] rpc is closed, cannot call\b/;
const UNHANDLED_HEADER_RE = /^\s*[^\w]*(?:Unhandled Errors|Uncaught Exception)\b/;
export type RunnerVerdict = FailureClassification | "green-teardown" | undefined;

/** One interpretation of runner bytes, shared by baseline capture and every gate consumer. */
export function classifyRunnerOutput(raw: string, code: number): RunnerVerdict {
  if (code === 0) return undefined;
  const lines = withoutVitestEchoBlocks(raw).map((l) => l.replace(ANSI_RE, ""));
  const text = lines.join("\n");
  if (withNpmCacheDiagnostic(lines).some((line) => !PASS_LINE_RE.test(line) && !OPERATOR_LINE_RE.test(line)
    && (/\[vitest-worker\]: Timeout calling\b/.test(line) || isNpmCacheAccessDenial(stripTurboPrefix(line) ?? line)))) {
    return classifyFailureOutput(text);
  }
  const summary = SUMMARY_LINE_RE.exec(text);
  if (summary) {
    const failed = [...summary[1]!.matchAll(/\b(\d+)\s+failed\b/g)].map((match) => Number(match[1]));
    const summaryGreen = failed.every((count) => count === 0);
    const summaryLine = text.slice(0, summary.index).split("\n").length - 1;
    const teardownLine = lines.findIndex((line, index) => index > summaryLine && TEARDOWN_RE.test(line));
    const otherFailure = lines.some((line, index) => {
      if (index === summaryLine || TEARDOWN_RE.test(line)) return false;
      if (PASS_LINE_RE.test(line) || OPERATOR_LINE_RE.test(line)) return false;
      if (index > summaryLine && UNHANDLED_HEADER_RE.test(line)) return false;
      return namesRegression(line);
    });
    if (summaryGreen && teardownLine > summaryLine && !otherFailure) return "green-teardown";
  }
  return classifyFailureOutput(text);
}

const TIMEOUT_CLASS_RE = /\b(?:Test|Hook) timed out in (?:\d+|#) ?ms\b|\bexceeded (?:\d+|#) ?(?:ms|s|seconds)\b|\btimed out after (?:\d+|#)/i;
const ERROR_HEAD_RE = /^\s*(?:[A-Za-z][A-Za-z0-9]*Error|Error):\s/;
export const HOST_STARVED_DURATION_FACTOR = 2;

/** Every fresh failure head is timeout-class and the suite took twice its own baseline measurement. */
export function hostStarved(fresh: string, durationMs: number, referenceMs: number | undefined): boolean {
  if (!referenceMs || durationMs < HOST_STARVED_DURATION_FACTOR * referenceMs) return false;
  const heads = fresh.split("\n").map((line) => line.replace(ANSI_RE, "")).filter((line) => ERROR_HEAD_RE.test(line));
  return heads.length > 0 && heads.every((line) => TIMEOUT_CLASS_RE.test(line));
}

interface CalmWindow { pollMs: number; maxWaitMs: number; loadProvider: () => number; calmLoad: () => number }
const DEFAULT_CALM: CalmWindow = {
  pollMs: process.env.VITEST ? 10 : 5_000,
  maxWaitMs: process.env.VITEST ? 50 : 600_000,
  loadProvider: () => loadavg()[0] ?? 0,
  calmLoad: () => availableParallelism() / 2,
};
let calm: CalmWindow = DEFAULT_CALM;
export function setCalmWindowForTests(over: Partial<CalmWindow>): void { calm = { ...calm, ...over }; }
export function resetCalmWindowForTests(): void { calm = DEFAULT_CALM; }
export function calmWindowReady(): boolean { return calm.loadProvider() <= calm.calmLoad(); }

export async function waitForCalmWindow(signal?: AbortSignal): Promise<number> {
  const started = Date.now();
  while (calm.loadProvider() > calm.calmLoad() && Date.now() - started < calm.maxWaitMs) {
    signal?.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, signal ? Math.min(calm.pollMs, 100) : calm.pollMs));
  }
  signal?.throwIfAborted();
  return Date.now() - started;
}

/** Summary totals survive digit-normalized fingerprints and exclude test-owned echoed output. */
export function runnerFileCount(raw: string): number | null {
  const counts = withoutVitestEchoBlocks(raw).flatMap((line) => {
    const clean = line.replace(ANSI_RE, "");
    const match = /^\s*Test Files\s+.*\((\d+)\)\s*$/.exec(stripTurboPrefix(clean) ?? clean);
    return match ? [Number(match[1])] : [];
  });
  return counts.length ? counts.reduce((sum, count) => sum + count, 0) : null;
}

/** How many test files the work since `base` took away. The runner then rightly reports fewer. */
function removedTestFiles(cwd: string, base: string): number {
  const r = gitSync(cwd, ["diff", "--name-status", "--no-renames", "-z", base, "HEAD", "--"]);
  if (r.status !== 0) return 0;
  const parts = r.stdout.split("\0");
  return parts.filter((path, i) => i % 2 === 1 && parts[i - 1] === "D" && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)).length;
}

export function fileCountDeficit(
  entry: BaselineCommand | undefined,
  raw: string,
  opts?: { name?: string; selected?: readonly string[]; cwd?: string; base?: string },
): string | undefined {
  // OBS-985: only a real, named selected-test run of the TEST gate is exempt — a truthy flag or an
  // empty list named no selection and let a full-suite call opt itself out of the deficit guard.
  if (opts?.name === "test" && opts.selected !== undefined && opts.selected.length > 0) return undefined;
  const actual = runnerFileCount(raw);
  return entry?.fileCount != null && actual !== null && actual < entry.fileCount
    && actual < entry.fileCount - (opts?.cwd && opts.base ? removedTestFiles(opts.cwd, opts.base) : 0)
    ? `infra; runner reported ${actual} test files, below baseline ${entry.fileCount} — suite incomplete`
    : undefined;
}

/** Both readers classify fresh evidence first, retaining the whole-output guard against infra forgiveness. */
export function classifyFreshRunnerOutput(entry: BaselineCommand | undefined, raw: string, code: number): FailureClassification | undefined {
  if (classifyRunnerOutput(raw, code) === "green-teardown") return undefined;
  const { failingLines } = freshFailures(entry, raw);
  const verdict = classifyRunnerOutput(failingLines.length ? failingLines.join("\n") : raw, code);
  return verdict === "infra" || verdict === "regression" ? verdict : undefined;
}
