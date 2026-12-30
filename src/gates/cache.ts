import { nodeVersions, readNodeRuntimes, sameNodeVersions, type NodeVersions } from "../run/node-runtime.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Baseline } from "./baseline.js";
import type { GateResult } from "./types.js";
import { checkoutIncarnation, describeCapacity, gitSync, inPlainShell, inventoryDependencyLinks, KILLED_EXITS, type RunCapacity, pythonWorktreeExport, resolvedCapacity, sameGateCapacity, shGit, type VerificationProtocol, verificationProtocol } from "../run/git.js";
import { shq } from "../adapters/types.js";
import { trustedCommonDir } from "../run/git-trust.js";
import { titleEnvironment } from "../run/title-environment.js";
import { isInterruptedResult } from "../run/recovery.js";
import { filesKeyOf } from "../run/local-files.js";

export const DEFAULT_VERDICT_CACHE_BOUND = 128;
let testCacheBound: number | undefined;

export function setVerdictCacheBoundForTests(bound: number | undefined): void {
  testCacheBound = bound;
}

export function resetVerdictCacheBoundForTests(): void {
  testCacheBound = undefined;
  globalStoreSequence = 0;
}

export const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

// Queue rows 122 and 645: a version-only bump rewrites an npm v2/v3 lockfile's root `version` and the `version` of the project's
// own parts (`packages[""]`, `packages["packages/web"]`, and not `packages["../other"]`, a project beside it) and nothing a dependency resolves from, so those leave the key; every other byte keys as written. Other lockfile kinds, a
// v1 or unversioned npm lockfile, and an unparseable one key on their raw bytes, which can only miss, never falsely hit.
export function lockfileKeyBytes(file: string, bytes: Buffer): Buffer | string {
  if (file !== "package-lock.json" && file !== "npm-shrinkwrap.json") return bytes;
  let lock: unknown;
  try { lock = JSON.parse(bytes.toString("utf8")); } catch { return bytes; }
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) return bytes;
  const { version: _version, ...rest } = lock as Record<string, unknown>;
  if (rest.lockfileVersion !== 2 && rest.lockfileVersion !== 3) return bytes;
  const packages = rest.packages;
  if (packages && typeof packages === "object" && !Array.isArray(packages)) {
    rest.packages = Object.fromEntries(Object.entries(packages).map(([path, entry]) => {
      if (/(?:^|\/)node_modules\/|^\.\.(?:\/|$)/.test(path) || !entry || typeof entry !== "object" || Array.isArray(entry)) return [path, entry];
      const { version: _ownVersion, ...ownRest } = entry as Record<string, unknown>;
      return [path, ownRest];
    }));
  }
  return canonicalJson(rest);
}

export function lockfileHash(worktree: string): string {
  const hash = createHash("sha256");
  let found = false;
  for (const file of LOCKFILES) {
    const p = join(worktree, file);
    if (existsSync(p)) {
      found = true;
      try {
        hash.update(file).update("\0").update(lockfileKeyBytes(file, readFileSync(p))).update("\0");
      } catch {
        hash.update(file).update("\0unreadable\0");
      }
    }
  }
  return found ? hash.digest("hex").slice(0, 16) : "no-lockfile";
}

export function canonicalJson(obj: unknown): string {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson((obj as Record<string, unknown>)[k])).join(",") + "}";
}

export function baselineIdentity(baseline?: Baseline): string {
  if (!baseline) return "none";
  // Measurements control execution budgets, not which failures the baseline forgives.
  const commands = Object.fromEntries(Object.entries(baseline.commands).map(([gate, entry]) => {
    const {
      durationMs: _duration, fileDurationSumMs: _sum, impliedParallelism: _parallelism,
      longestFile: _longest, fileDurations: _files, fileOutcomes: _outcomes, ceilingMs: _ceiling, ...evidence
    } = entry;
    return [gate, evidence];
  }));
  return createHash("sha256").update(canonicalJson(commands)).digest("hex").slice(0, 16);
}

// The tree the command actually ran against: HEAD plus every tracked change and ordinary untracked
// path (a fixture that flips an uncommitted package.json changes the verdict). Built through a
// disposable index, as preserveWorktree does, so the checkout's real index is never touched.
export async function getWorktreeTree(worktree: string): Promise<string> {
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-verdict-index-"));
  const withIndex = (cmd: string) => `GIT_INDEX_FILE=${shq(join(scratch, "index"))} ${cmd}`;
  try {
    const read = await shGit(withIndex("git read-tree HEAD"), worktree);
    if (read.code !== 0) return "";
    const add = await shGit(withIndex("git add -A -- ."), worktree);
    if (add.code !== 0) return "";
    const tree = await shGit(withIndex("git write-tree"), worktree);
    return tree.code === 0 ? tree.stdout.trim() : "";
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** OBS-635: environment inputs a runner child reads that capacity and lifecycle do not already bind.
 * ponytail: a named list, not the whole env (pids and terminal vars would defeat every reuse); extend
 * it when another variable is shown to change what a runner executes. */
export const RUNNER_ENV_KEYS = ["PATH", "NODE_OPTIONS", "NODE_PATH", "NODE_ENV", "TZ"] as const;

/** A2: NODE_OPTIONS is hashed as the child RECEIVES it (shell appends the Darwin title preload), plus the
 * preload's content identity, so a replaced preload, the opt-out or a refused preflight never reuses a
 * verdict or baseline measured under another mode. Native mode hashes the pre-A2 inputs less any inherited
 * managed preload, which shell removes from that child too. */
export function runnerInputsHash(env: NodeJS.ProcessEnv = process.env): string {
  const title = titleEnvironment(env);
  const inputs: Record<string, string | null> = Object.fromEntries(RUNNER_ENV_KEYS.map((k) =>
    [k, (k === "NODE_OPTIONS" ? title.nodeOptions : env[k]) ?? null]));
  if (title.mode === "preload") inputs.titlePreload = title.identity;
  // v2.51.0: an exported one lowers the number of workers (workerLimits), and tests that disturb each other pass alone.
  if (env.VITEST_MAX_WORKERS) inputs.VITEST_MAX_WORKERS = env.VITEST_MAX_WORKERS;
  return createHash("sha256").update(canonicalJson(inputs)).digest("hex").slice(0, 16);
}

export interface GateEnvironmentInput {
  nodeRuntime?: string;
  gateNodeVersion?: string;
  /** the runner inputs hash; defaults to this process's (runnerInputsHash) */
  runner?: string;
  lockfile?: string;
  worktree?: string;
  capacity?: RunCapacity;
  selectedSet?: readonly string[];
  scope?: VerificationScope;
  /** v2.57.0: how the installed packages differ from those that the lockfile names. A verdict with them holds for no others. */
  installed?: string;
  /** R41: the verification protocol + runner lifecycle policy; defaults to this process's. */
  verification?: VerificationProtocol;
}

export interface EnvironmentParts {
  nodeRuntime: string;
  gateNodeVersion: string;
  runner: string;
  lockfile: string;
  capacity: RunCapacity;
  selectedSet?: readonly string[];
  verification: VerificationProtocol;
}

export function environmentFingerprint(env: GateEnvironmentInput): { fingerprint: string; parts: EnvironmentParts } {
  const nodeRuntime = env.nodeRuntime ?? process.version;
  const gateNodeVersion = env.gateNodeVersion ?? readNodeRuntimes(env.worktree ?? process.cwd()).gate.version;
  const runner = env.runner ?? runnerInputsHash();
  const lockfile = env.lockfile ?? (env.worktree ? lockfileHash(env.worktree) : "no-lockfile");
  const cap = env.capacity ?? resolvedCapacity();
  const capacity: RunCapacity = { forkCap: cap.forkCap, cores: cap.cores };
  const selectedSet = env.selectedSet ? [...env.selectedSet].sort() : undefined;
  const verification = env.verification ?? verificationProtocol(process.env, env.worktree ?? process.cwd());
  // Admitted links still affect resolution. Normalize against the classified root so relocating
  // an otherwise identical checkout (including its dependency store) preserves the identity.
  const resolution = env.worktree ? inventoryDependencyLinks(env.worktree).map(({ link, place, classification }) => ({ link, classification, target: place })).sort((a, b) => a.link < b.link ? -1 : a.link > b.link ? 1 : 0) : [];

  // R41: the protocol and the EFFECTIVE lifecycle are IN the hashed payload, so every entry written
  // before this stamp — green or red — keys differently and is never answered; no store surgery is
  // needed. `source` is provenance (kept in parts, printed on the row) and never enters the key: an
  // explicit `false` and an npmrc `false` are the same policy for the child that ran.
  const givenFiles = env.worktree ? filesKeyOf(env.worktree, gitSync) : undefined;
  const payload = canonicalJson({
    nodeRuntime,
    gateNodeVersion,
    runner,
    lockfile,
    capacity,
    resolution,
    selectedSet: selectedSet ?? null,
    scope: env.scope ?? "battery",
    verification: { protocol: verification.protocol, lifecycle: verification.lifecycle },
    // A login shell and a plain one can hand a command different tools, so neither answers for the other.
    ...(inPlainShell() ? { shell: "plain" } : {}),
    // Queue row 646: before 2.52.0, Python in a worktree could test the code of the main checkout.
    ...(env.worktree && pythonWorktreeExport(env.worktree) ? { python: "worktree" } : {}),
    // Until 2.56.0 nobody knew. So no verdict from then is used again.
    installed: env.installed ?? "as named",
    // v2.60.0: a changed `.env` of the main checkout can change what a command says.
    ...(givenFiles === undefined ? {} : { files: givenFiles }),
  });
  const fingerprint = createHash("sha256").update(payload).digest("hex").slice(0, 16);
  return {
    fingerprint,
    parts: { nodeRuntime, gateNodeVersion, runner, lockfile, capacity, selectedSet, verification },
  };
}

export type VerificationScope = "battery" | "tip" | "standalone";

export interface VerificationIdentity {
  /** the gate the verdict answers — build/lint/test may share one command and are still three verdicts */
  gate?: string;
  /** which verifier produced it: a battery gate row or an integration-tip row (own report, own forgiveness rule) */
  scope?: VerificationScope;
  /** Checkout location is diagnostic metadata; build outputs additionally require an incarnation. */
  worktree?: string;
  tree: string;
  /** The final check of a run that publishes tested commits answers for a commit, not for every commit with its files. */
  commit?: string;
  /** Build success also promises local outputs, which die with the checkout. */
  checkoutIncarnation?: string;
  command: string;
  baseline: string;
  environment: string;
  envParts?: EnvironmentParts;
}

export async function computeVerificationIdentity(params: {
  worktree: string;
  gate: string;
  scope?: VerificationScope;
  command: string;
  baseline?: Baseline;
  selectedSet?: readonly string[];
  installed?: string;
  capacity?: RunCapacity;
  tree?: string;
  lockfile?: string;
  nodeRuntime?: string;
  gateNodeVersion?: string;
  verification?: VerificationProtocol;
}): Promise<VerificationIdentity | undefined> {
  const tree = params.tree ?? (await getWorktreeTree(params.worktree));
  if (!tree) return undefined;
  const incarnation = params.gate === "build" ? checkoutIncarnation(params.worktree) : undefined;
  if (params.gate === "build" && !incarnation) return undefined;
  const head = inPlainShell() ? await shGit("git rev-parse HEAD", params.worktree) : undefined;
  if (head && head.code !== 0) return undefined;
  const baseline = baselineIdentity(params.baseline);
  const env = environmentFingerprint({
    worktree: params.worktree,
    selectedSet: params.selectedSet,
    capacity: params.capacity,
    lockfile: params.lockfile,
    nodeRuntime: params.nodeRuntime,
    gateNodeVersion: params.gateNodeVersion,
    scope: params.scope,
    installed: params.installed,
    verification: params.verification,
  });

  return {
    gate: params.gate,
    scope: params.scope ?? "battery",
    worktree: realpathSync(params.worktree),
    tree,
    ...(head ? { commit: head.stdout.trim() } : {}),
    ...(incarnation ? { checkoutIncarnation: incarnation } : {}),
    command: params.command,
    baseline,
    environment: env.fingerprint,
    envParts: env.parts,
  };
}

export function verificationIdentityKey(id: VerificationIdentity): string {
  const cmdHash = createHash("sha256").update(id.command).digest("hex").slice(0, 16);
  const gate = id.gate ?? "gate";
  // Lint/test remain content-addressed. Builds also promise outputs in this physical checkout.
  // Scope continues to separate each verifier's evidence policy.
  const workingTree = createHash("sha256").update(id.tree)
    .update(id.gate === "build" ? `\0checkout:${id.checkoutIncarnation ?? "unbound"}` : "")
    .update(id.commit ? `\0commit:${id.commit}` : "").digest("hex");
  return `${id.scope ?? "battery"}-${gate}-${workingTree}-${cmdHash}-${id.baseline}-${id.environment}`;
}

export function formatReusedDetails(originalDetails: string, id: VerificationIdentity): string {
  const unadorned = originalDetails.replace(/^reused verdict \(identity: [^)]+\):\s*/, "");
  const envDesc = id.envParts
    ? ` [node=${id.envParts.nodeRuntime}, gateNode=${id.envParts.gateNodeVersion}, runner=${id.envParts.runner}, lockfile=${id.envParts.lockfile}, capacity=${describeCapacity(id.envParts.capacity)}${id.envParts.selectedSet ? `, selected=${id.envParts.selectedSet.join(",")}` : ""}, protocol=${id.envParts.verification.protocol}, lifecycle=${id.envParts.verification.lifecycle} (${id.envParts.verification.source})]`
    : "";
  const gate = id.gate ?? "gate";
  const prefix = `reused ${id.scope === "tip" ? "tip " : ""}verdict (identity: gate=${gate} tree=${id.tree}${id.worktree ? ` worktree=${id.worktree}` : ""} command=${id.command} baseline=${id.baseline} env=${id.environment}${envDesc})`;
  return `${prefix}: ${unadorned}`;
}

/** Row 557: a fresh verdict uses structured infra evidence. The stamp belongs to the result,
 * including a scripted pass with no gate metadata of its own. */
export interface StructuredInfraStamp {
  infraStructured?: true;
}

declare module "./types.js" {
  interface GateResult extends StructuredInfraStamp {
    originRunRoot?: string;
  }
}

export interface CachedVerdict extends StructuredInfraStamp {
  evidenceReceipt?: GateResult["evidenceReceipt"];
  evidenceReceipts?: GateResult["evidenceReceipts"];
  originRunRoot?: string;
  gate: string;
  pass: boolean;
  details: string;
  exitCode?: number;
  meta?: Record<string, unknown>;
  capacity?: RunCapacity;
  capacityStamp?: GateResult["capacityStamp"];
}

// A reused GREEN names the reuse in its details. A reused RED keeps the fresh verdict's details
// byte-for-byte: the daemon's fingerprint cap (identicalGateFailures) compares normalized details
// across attempts, so a red whose details carried a reuse note would never read as the identical
// failure it is and would buy a free retry — the reuse is named on the row's meta and on the
// gate-reused-verdict note run-gates emits beside it, which the daemon journals as its own row.
export function formatReusedRow(cached: CachedVerdict, id: VerificationIdentity): GateResult {
  const reusedDetails = formatReusedDetails(cached.details, id);
  return {
    gate: id.gate ?? cached.gate,
    pass: cached.pass,
    ...(cached.infraStructured === true ? { infraStructured: true } : {}),
    details: cached.pass ? reusedDetails : cached.details,
    capacity: cached.capacity,
    ...(Object.hasOwn(cached, "capacityStamp") ? { capacityStamp: cached.capacityStamp } : {}),
    ...(cached.evidenceReceipt ? { evidenceReceipt: cached.evidenceReceipt } : {}),
    ...(cached.evidenceReceipts ? { evidenceReceipts: cached.evidenceReceipts } : {}),
    ...(cached.originRunRoot ? { originRunRoot: cached.originRunRoot } : {}),
    meta: {
      ...cached.meta,
      reused: true,
      reusedDetails,
      verificationIdentity: reusedIdentity(id),
    },
  };
}

/** Row 337 (D-2181 D3): the run, task, attempt and gate subject (a subject digest, never a git commit id)
 * a stored verdict was EXECUTED for, written once at the store seam. A reused row keeps its record's origin,
 * never the current attempt; an older record without a well-formed one has unknown origin. */
export interface VerdictOrigin { runId: string; taskId: string; attempt: number; subject: string }
export function verdictOrigin(meta: Record<string, unknown> | undefined): VerdictOrigin | undefined {
  const o = meta?.origin as Record<string, unknown> | undefined;
  return typeof o === "object" && o !== null && typeof o.runId === "string" && typeof o.taskId === "string"
    && typeof o.subject === "string" && o.subject !== "" && Number.isInteger(o.attempt) && (o.attempt as number) >= 0
    ? { runId: o.runId, taskId: o.taskId, attempt: o.attempt as number, subject: o.subject } : undefined;
}

export function reusedIdentity(id: VerificationIdentity): Record<string, unknown> {
  return {
    gate: id.gate ?? "gate",
    scope: id.scope ?? "battery",
    tree: id.tree,
    ...(id.checkoutIncarnation ? { checkoutIncarnation: id.checkoutIncarnation } : {}),
    ...(id.worktree ? { worktree: id.worktree } : {}),
    command: id.command,
    baseline: id.baseline,
    environment: id.environment,
    key: verificationIdentityKey(id),
  };
}

export function stampStructuredInfra<T extends { pass: boolean }>(result: T): T & { infraStructured: true } {
  return { ...result, infraStructured: true };
}

export function isInfraResult(result: GateResult | (StructuredInfraStamp & { pass?: boolean; meta?: Record<string, unknown>; details?: string; cause?: string; exitCode?: number })): boolean {
  if (result.meta?.infra === true) return true;
  // Row 337 (D-2181 D1): an interrupted red is inconclusive infrastructure even when its raw
  // classification still reads regression — a pre-upgrade disk verdict included.
  if (isInterruptedResult(result)) return true;
  if (result.meta?.classification === "infra") return true;
  if (result.meta?.kind === "ceiling-kill" || result.meta?.kind === "hang") return true;
  if ("cause" in result && result.cause === "infra") return true;
  if (result.infraStructured === true) {
    const { cause, noVerdict } = result.meta ?? {};
    return noVerdict === true || cause === "no-verdict" || cause === "empty-output"
      || cause === "transport" || cause === "seat-launch-failed";
  }
  // Historical rows can predate the gate-owned fields. Only those rows need the prose fallback.
  if (typeof result.details === "string") {
    const d = result.details.toLowerCase();
    if (d.startsWith("infra;") || d.startsWith("infra: ") || d.includes("infrastructure blocked execution")) {
      return true;
    }
  }
  return false;
}

export function resolveStateDir(worktree: string, artifactDir?: string): string {
  if (artifactDir) {
    const idx = artifactDir.lastIndexOf("/.tickmarkr");
    if (idx !== -1) {
      return artifactDir.slice(0, idx + "/.tickmarkr".length);
    }
  }
  const idx = worktree.lastIndexOf("/.tickmarkr");
  if (idx !== -1) {
    return worktree.slice(0, idx + "/.tickmarkr".length);
  }
  if (existsSync(join(worktree, ".tickmarkr"))) {
    return join(worktree, ".tickmarkr");
  }
  try {
    const commonRoot = realpathSync(dirname(trustedCommonDir(worktree)));
    if (existsSync(join(commonRoot, ".tickmarkr"))) {
      return join(commonRoot, ".tickmarkr");
    }
  } catch {
    // ignore
  }
  return join(worktree, ".tickmarkr");
}

export function resolveVerdictStoreDir(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true });
  const gi = join(stateDir, ".gitignore");
  if (!existsSync(gi)) {
    try {
      writeFileSync(gi, "*\n");
    } catch {
      // ignore
    }
  }
  const dir = join(stateDir, "verdicts");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface StoredVerdictRecord {
  /** A command that ended with a failure was asked whether it ran to its end (`true`, 2.52.0), and each of its parts (2, 2.53.0). */
  stopRead?: true | 2;
  /** v3.1.1: the output of a passed test command was asked whether a test ran. */
  testsRead?: true;
  nodeVersions?: NodeVersions;
  key: string;
  identity: VerificationIdentity;
  verdict: CachedVerdict;
  timestamp: number;
  sequence: number;
}

let globalStoreSequence = 0;

export function resetGlobalStoreSequenceForTests(): void {
  globalStoreSequence = 0;
}


export class VerdictStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private initSequenceFromDisk(): void {
    if (!existsSync(this.dir)) return;
    try {
      for (const f of readdirSync(this.dir)) {
        if (f.startsWith("verdict-") && f.endsWith(".json")) {
          try {
            const raw = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as StoredVerdictRecord;
            if (raw && typeof raw.sequence === "number" && raw.sequence > globalStoreSequence) {
              globalStoreSequence = raw.sequence;
            }
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // A caller with a fully measured identity supplies the pair for its checkout.
  // Low-level callers can still use an opaque identity; new writes bind it to this runtime.
  private static runtime(id: VerificationIdentity): NodeVersions {
    return id.envParts
      ? { daemon: id.envParts.nodeRuntime, gate: id.envParts.gateNodeVersion }
      : nodeVersions(readNodeRuntimes(id.worktree ?? process.cwd()));
  }

  get(id?: VerificationIdentity): CachedVerdict | undefined {
    if (!id || !id.tree || id.envParts?.verification?.lifecycle === "unknown") return undefined;
    const key = verificationIdentityKey(id);
    const p = join(this.dir, `verdict-${key}.json`);
    if (existsSync(p)) {
      try {
        const raw = JSON.parse(readFileSync(p, "utf8")) as StoredVerdictRecord;
        // Row 337 (D-2181 D1): an interrupted verdict on disk is never an answer, whatever wrote it.
        const recorded = raw?.identity?.envParts;
        const pair = recorded ? { daemon: recorded.nodeRuntime, gate: recorded.gateNodeVersion } : raw?.nodeVersions;
        if (!sameNodeVersions(pair, VerdictStore.runtime(id))) return undefined;
        const verdict = raw?.verdict;
        if (!verdict || isInterruptedResult(verdict)) return undefined;
        // Row 607: earlier versions forgave a killed command on a red base. A pass with such an exit is measured again.
        const exit = verdict.evidenceReceipt?.termination.exitCode ?? verdict.exitCode ?? 0;
        if (verdict.pass && KILLED_EXITS.has(exit)) return undefined;
        // Row 639: earlier versions forgave a command that had stopped at an old failure as well, or called that failure a new one.
        if (exit !== 0 && raw.stopRead !== 2) return undefined;
        // v3.1.1: earlier versions passed a test command that ran no test. Only the file list of Vitest had to name what ran.
        if (id.gate === "test" && verdict.pass && raw.testsRead !== true && verdict.meta?.executedModules === undefined) return undefined;
        // The lookup key describes the intended environment. The verdict describes what ran.
        if (id.gate === "test" && !sameGateCapacity(verdict, id.envParts?.capacity)) return undefined;
        return verdict;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  set(id: VerificationIdentity | undefined, verdict: GateResult | CachedVerdict): boolean {
    if (!id || !id.tree || id.envParts?.verification?.lifecycle === "unknown" || isInfraResult(verdict)) return false;
    const runtime = VerdictStore.runtime(id);
    if (!sameNodeVersions(runtime, runtime)) return false;

    mkdirSync(this.dir, { recursive: true });
    this.initSequenceFromDisk();
    const key = verificationIdentityKey(id);
    const bound = testCacheBound ?? DEFAULT_VERDICT_CACHE_BOUND;

    const record: StoredVerdictRecord = {
      stopRead: 2,
      testsRead: true,
      key,
      identity: id,
      ...(id.envParts ? {} : { nodeVersions: runtime }),
      verdict: {
        gate: verdict.gate ?? id.gate ?? "gate",
        pass: verdict.pass,
        ...(verdict.infraStructured === true ? { infraStructured: true } : {}),
        details: verdict.details,
        ...("exitCode" in verdict ? { exitCode: verdict.exitCode } : {}),
        ...(verdict.capacity ? { capacity: verdict.capacity } : {}),
        ...(Object.hasOwn(verdict, "capacityStamp") ? { capacityStamp: verdict.capacityStamp } : {}),
        ...(verdict.meta ? { meta: verdict.meta } : {}),
        ...(verdict.evidenceReceipt ? { evidenceReceipt: verdict.evidenceReceipt } : {}),
        ...(verdict.evidenceReceipts ? { evidenceReceipts: verdict.evidenceReceipts } : {}),
        ...(verdict.originRunRoot ? { originRunRoot: verdict.originRunRoot }
          : typeof verdict.meta?.runDir === "string" ? { originRunRoot: resolve(verdict.meta.runDir) } : {}),
      },
      timestamp: Date.now(),
      sequence: ++globalStoreSequence,
    };

    const finalPath = join(this.dir, `verdict-${key}.json`);
    const tmpPath = join(this.dir, `verdict-${key}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);

    writeFileSync(tmpPath, JSON.stringify(record, null, 2) + "\n");
    try {
      renameSync(tmpPath, finalPath);
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Already renamed, or best-effort cleanup after a failed replacement.
      }
    }

    this.evictOldest(bound);
    return true;
  }


  size(): number {
    if (!existsSync(this.dir)) return 0;
    return readdirSync(this.dir).filter((f) => f.startsWith("verdict-") && f.endsWith(".json")).length;
  }

  clear(): void {
    globalStoreSequence = 0;
    if (!existsSync(this.dir)) return;
    for (const f of readdirSync(this.dir)) {
      if (f.startsWith("verdict-")) {
        try {
          unlinkSync(join(this.dir, f));
        } catch {
          // ignore
        }
      }
    }
  }

  evictOldest(bound?: number): number {
    const limit = bound ?? testCacheBound ?? DEFAULT_VERDICT_CACHE_BOUND;
    const dir = this.dir;
    if (!existsSync(dir)) return 0;
    const files = readdirSync(dir).filter((f) => f.startsWith("verdict-") && f.endsWith(".json"));
    if (files.length <= limit) return 0;

    const entries: Array<{ file: string; sequence: number; timestamp: number }> = [];
    for (const file of files) {
      const p = join(dir, file);
      try {
        const raw = JSON.parse(readFileSync(p, "utf8")) as StoredVerdictRecord;
        entries.push({
          file,
          sequence: typeof raw.sequence === "number" ? raw.sequence : 0,
          timestamp: typeof raw.timestamp === "number" ? raw.timestamp : 0,
        });
      } catch {
        entries.push({ file, sequence: -1, timestamp: -1 });
      }
    }

    entries.sort((a, b) => {
      // Each write seeds its sequence from disk, including in a fresh process.
      // Wall-clock corrections must not make the newest write the oldest entry.
      if (a.sequence !== b.sequence) return a.sequence - b.sequence;
      return a.timestamp - b.timestamp;
    });

    let evicted = 0;
    while (entries.length > limit) {
      const oldest = entries.shift()!;
      try {
        unlinkSync(join(dir, oldest.file));
        evicted++;
      } catch {
        // ignore
      }
    }
    return evicted;
  }
}

export function getVerdictStore(stateDir: string, options?: { bound?: number }): VerdictStore {
  if (options?.bound !== undefined) {
    setVerdictCacheBoundForTests(options.bound);
  }
  return new VerdictStore(resolveVerdictStoreDir(stateDir));
}
