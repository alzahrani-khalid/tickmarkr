import { markScratch, scratchRefusal, verifyStateDir } from "../../run/scratch-owner.js";
import { requireDiskSpace } from "../../run/disk-space.js";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { allAdapters, discoverChannelIdentities, discoverChannels, modelAuthExclusions, probeAll, readDoctor, rolePools, writeDoctor } from "../../adapters/registry.js";
import { channelKey, shq, type Assignment, type AuthHealth, type BillingChannel, type WorkerAdapter } from "../../adapters/types.js";
import { marginalCostRank } from "../../route/router.js";
import { globalConfigDir, loadConfigWithMode, parseVerifyOverlay, readOverlayFile, TickmarkrConfigSchema, TIER_RANK, type TickmarkrConfig, type VerifyOverlay, type VerifyOverlayRecord } from "../../config/config.js";
import { captureBaseline, commandIdentity, OUTDATED, redactGateOutput, staleFileCountCommands, unlistedCommands, withReplacedPackages, type Baseline, type GateEvidenceOptions } from "../../gates/baseline.js";
import { getVerdictStore, lockfileKeyBytes, runnerInputsHash } from "../../gates/cache.js";
import { gateReviewerFloor, modelProvider } from "../../gates/review.js";
import { runGates, testCommandForFiles } from "../../gates/run-gates.js";
import { allowedFiles } from "../allowed-files.js";
import { type OldTests, runOldTests, testsTakenOut, type TakenOut } from "../../gates/old-tests.js";
import { captureTestManifest, isVitestTestCommand, manifestChildEnv, reachesVitest, singleForkRetryCommand, withoutBail, withoutCoverage, type ManifestForgivenessBaseline } from "../../gates/test-manifest.js";
import { replacedPackages } from "../../gates/base-dependencies.js";
import type { GateResult } from "../../gates/types.js";
import { getTask, loadGraph } from "../../graph/graph.js";
import { GATE_NAMES, validateGraph, type AcceptanceItem, type GateName, type RunGraph, type Task } from "../../graph/schema.js";
import { exclusionCollector } from "../../route/preference.js";
import { effectiveReviewPool } from "../../route/seat-resolver.js";
import { executionSignal, pastStopping, throwIfStopped, withoutExecutionBudget } from "../../run/execution-budget.js";
import { assertCheckoutRefStore } from "../../run/git-trust.js";
import { addDetachedWorktree, DEFAULT_SHELL_TIMEOUT_MS, dependencyLinkRefusal, gitSync, linkNodeModules, pythonProject, reflogWitness, removeWorktree, sh, shell, shGit, shGitOk } from "../../run/git.js";
import {
  decidedOn, effectiveEvents, foldOwedChecks, integrationMapped, owedAuthors, owedCriteria, Journal, OWED_DISCHARGE_EVENT, OWED_SUPERSEDE_EVENT, parseRunId, replayScopeAmendments,
  supersedeContainment, type JournalEvent, type OwedCheck, type OwedFold, type OwedSupersede,
} from "../../run/journal.js";
import { installerOf, outdatedIn, provide, type Provided, removeInstallations } from "../../run/installation.js";
import { localFilesKey, missingHere, missingIn, onlyIn } from "../../run/local-files.js";
import { INSTALLS } from "../../run/dependency-paths.js";
import { describeLeaseWait, LeaseOrphanTimeout, REPOSITORY_LEASE_ORPHAN_BOUND_MS, REPOSITORY_LEASE_WAIT_REPEAT_MS, withRepositoryLease } from "../../run/lease.js";
import { withApprovalRecoveryLock } from "../../run/lock.js";
import { defaultBase, repositoryGap } from "../repository-gap.js";
import { LAUNCHSERVICES_PORT_ADVISORY, LAUNCHSERVICES_PORT_STOP, probeLaunchServicesPorts, recordLaunchServices } from "../../run/launchservices-check.js";
import { hasUnconfiguredTestProof, isUnconfiguredProof, UNCONFIGURED_PROOF } from "../../run/outcome.js";
import { recordedTestIntent, resolveTestIntent } from "../../run/test-intent.js";
import { withRulings } from "../../run/rulings.js";
import { leaseOrphanFailure } from "../../run/verification-job.js";
import { enabledByShape, gateVerdict, phaseSatisfied } from "../../gates/satisfaction.js";
import { watchSubject, refusedSubject, stageVerdicts } from "../verify-subject.js";
import { verifySummary } from "../verify-summary.js";
import { writersOf, type Writer } from "../written-by.js";
import { neverEnds, watches } from "../../gates/watches.js";
import { untestedPackages } from "../../gates/untested-packages.js";
import { answerOf, declaredByThisChange, EXIT_CODES, noTestRan, OLD_TESTS, oldTestsNotRun, requiredButNotRun, hidFailure, ranNoTest, requiredGates, unseated, type NotRun } from "../verify-answer.js";
import { ceilingLine, manifestedBaseline, manifestedRow, resolveManifestedCeiling, verdictlessCommands } from "../verify-speed.js";

/**
 * tickmarkr verify — the gate battery as a standalone command (OPERATING-MODEL-2026-08-11 item 3).
 *
 * Runs the existing seven-gate pipeline against `merge-base(--base, HEAD)..HEAD` of the CURRENT
 * checkout in two phases: build/lint against a captured base baseline, evidence, scope, then
 * acceptance ‖ review, all unleased; then, under the repository lease, the test suite against its
 * own base baseline (a detected manifested Vitest suite captures none, queue row 300, D-2182: after a red only its failed files run at the base). No daemon, no worktree lifecycle, no retries, no approvals, no resumable state: one
 * invocation, one immutable candidate, one machine-readable verdict. A verifier failure costs one
 * rerun. Same fail-closed guarantees — this is a thin caller of runGates, not a second pipeline.
 */

// "- test: x" / "test: x" → typed oracle; plain lines → judge criterion (native.ts's exact grammar).
const ORACLE_LINE = /^(command|test|judge):\s*(.+)$/;

export function parseCriteria(text: string): AcceptanceItem[] {
  return text
    .split("\n")
    .map((l) => l.trim().replace(/^-\s+/, ""))
    .filter((l) => l && !l.startsWith("#"))
    .map((l): AcceptanceItem => {
      const m = ORACLE_LINE.exec(l);
      if (!m) return l;
      const body = m[2]!.trim();
      return m[1] === "command" ? { oracle: "command", command: body }
        : m[1] === "test" ? { oracle: "test", test: body }
        : { oracle: "judge", text: body };
    });
}

// The human-author sentinel: pickReviewer resolves the author IN the channel list and excludes that
// vendor (fail-closed when unresolvable). A human/plain-session diff has no vendor to exclude, so
// verify models the author as a "human" vendor channel — resolvable, excludes nothing real.
export const HUMAN_CHANNEL: BillingChannel = { adapter: "human", vendor: "human", model: "human", channel: "sub", tier: "frontier" };
export const HUMAN_AUTHOR: Assignment = { adapter: "human", model: "human", channel: "sub", tier: "frontier" };

/** The checkout of the merge-base could not be given the installed packages. */
class NoPackages extends Error {}

// The battery's own dirty-worktree refusal, mirrored from run-gates.ts:220-232 — that check lives in
// a closure this command cannot reach, and verify may not reshape it. run-gates stays the authority:
// it re-checks at round entry and after every gate command, so a copy that ever drifted could only
// refuse EARLY with a stale sentence — never let a dirty tree through.
const DIRTY_WHY = `refusing to gate a dirty worktree: the shell gates run against the working tree while `
  + `evidence, scope and the merge read commits, so these uncommitted changes would be gated `
  + `and never merged (and the committed diff would never be run)`;

export { verifyStateDir };

const STATE_FILES = ["graph.json", "doctor.json", "config.yaml"] as const;
const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"] as const;

/**
 * Row 339 (D-2181 D5): verify's ONE own-git seam. Under --supersede (`noLazy`) every read verify makes — rev-parse,
 * the HEAD reflog witness, merge-base, rev-list, status — carries GIT_NO_LAZY_FETCH=1 on the protected own-git entry, so
 * a missing promisor object fails the read (unreadable history) and never runs a transport. Ordinary verify is unchanged.
 */
const ownGit = (cmd: string, cwd: string, noLazy: boolean) => shGit(`${noLazy ? "GIT_NO_LAZY_FETCH=1 " : ""}${cmd}`, cwd);
const ownGitOk = (cmd: string, cwd: string, noLazy: boolean) => shGitOk(`${noLazy ? "GIT_NO_LAZY_FETCH=1 " : ""}${cmd}`, cwd);
/** HEAD's reflog witness through the seam; ordinary verify keeps reflogWitness, whose command this restates. */
async function headWitness(cwd: string, noLazy: boolean): Promise<{ code: number; lines: string[]; stderr?: string }> {
  // ponytail: restates reflogWitness's one command because src/run/git.ts is outside row 339's files[]; an env
  // parameter on reflogWitness removes this copy.
  if (!noLazy) return reflogWitness(cwd, "HEAD");
  const r = await ownGit("git reflog show --no-abbrev --format=%H HEAD", cwd, true);
  return { code: r.code, lines: r.stdout.split("\n").map((line) => line.trim()).filter(Boolean), stderr: r.stderr };
}

function readVerifyOverlay(file: string, cwd: string, noLazy: boolean): VerifyOverlay {
  const fault = (why: string) => new Error(`--config-overlay ${JSON.stringify(file)}: ${why}`);
  if (!file) throw fault("missing file path");
  // Resolve parents in filesystem order, including a '..' following a symlink.
  const input = isAbsolute(file) ? file : `${cwd}${sep}${file}`;
  let bytes: Buffer;
  let path: string;
  try {
    const stat = lstatSync(input);
    if (stat.isSymbolicLink()) throw fault("symbolic link");
    if (stat.isDirectory()) throw fault("directory");
    if (!stat.isFile()) throw fault("expected a regular file");
    path = realpathSync.native(input);
    const fd = openSync(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) throw fault("expected a regular file");
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw fault("file changed while opening");
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    if (!cause.code) throw error;
    if (cause.code === "ENOENT" || cause.code === "ENOTDIR") throw fault(`missing file (${cause.code})`);
    if (cause.code === "ELOOP") throw fault("symbolic link");
    throw fault(`unreadable file (${cause.code})`);
  }
  const gitOptions = noLazy ? { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } } : undefined;
  const top = gitSync(cwd, ["rev-parse", "--show-toplevel"], gitOptions);
  if (top.status !== 0) throw fault("cannot locate the checkout");
  const root = realpathSync.native(top.stdout.replace(/\n$/, ""));
  const rel = relative(root, path);
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    const tracked = gitSync(root, ["--literal-pathspecs", "ls-files", "-z", "--", rel], gitOptions);
    if (tracked.status !== 0) throw fault("cannot check whether the file is tracked");
    if (tracked.stdout) throw fault("tracked file inside the checkout");
    const ignored = gitSync(root, ["check-ignore", "-q", "--", `./${rel}`], gitOptions);
    if (ignored.status === 1) throw fault("untracked file inside the checkout is not ignored");
    if (ignored.status !== 0) throw fault("cannot check whether the file is ignored");
  }
  let yaml: string;
  try { yaml = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw fault("malformed YAML (invalid UTF-8)"); }
  return { values: parseVerifyOverlay(yaml, file), sha256: createHash("sha256").update(bytes).digest("hex") };
}

function overlayLine(configOverlay: VerifyOverlayRecord): string {
  const { sha256, "gates.diffCap": cap, "review.timeoutMs": timeout } = configOverlay;
  return `config overlay sha256 ${sha256} — gates.diffCap ${cap.value} (${cap.source}), review.timeoutMs ${timeout.value} ms (${timeout.source})`;
}

function originalClosure(events: JournalEvent[], cwd: string, id: string, superseded?: OwedSupersede): JournalEvent | undefined {
  if (superseded) {
    return events.find((row) => row.event === OWED_SUPERSEDE_EVENT
      && Array.isArray(row.data.ids) && row.data.ids[0] === id
      && row.data.artifactPath === superseded.artifactPath && row.data.artifactSha256 === superseded.artifactSha256);
  }
  // The fold exposes discharge IDs. Find the row that actually closed this ID: an earlier attempted discharge can have
  // named it but failed the fold's proof checks, or closed it for a task that has changed since.
  const closed = (end: number) => foldOwedChecks(events.slice(0, end), cwd).discharged.includes(id);
  return events.filter((row, index) => row.event === OWED_DISCHARGE_EVENT
    && Array.isArray(row.data.ids) && row.data.ids.includes(id) && closed(index + 1) && !closed(index)).at(-1);
}

const isScopedClosure = (row: JournalEvent) => Boolean(row.data.configOverlay)
  && (row.event === OWED_SUPERSEDE_EVENT || row.event === OWED_DISCHARGE_EVENT);

function closureEvidence(row: JournalEvent | undefined): { artifactPath?: unknown; artifactSha256?: unknown; configOverlay?: VerifyOverlayRecord } {
  if (!row) return {};
  const { artifactPath, artifactSha256, configOverlay } = row.data;
  return { artifactPath, artifactSha256, ...(configOverlay ? { configOverlay: configOverlay as VerifyOverlayRecord } : {}) };
}

/** Linked worktrees share operational state with the repository that owns the common git dir. */
export async function verifyStateRoot(cwd: string, noLazy = false): Promise<string> {
  const commonDir = resolve(cwd, (await ownGitOk("git rev-parse --git-common-dir", cwd, noLazy)).trim());
  const commonRoot = realpathSync(dirname(commonDir));
  if (commonRoot === realpathSync(cwd)) return cwd;
  const localState = join(cwd, ".tickmarkr");
  const commonState = join(commonRoot, ".tickmarkr");
  return STATE_FILES.some((file) => !existsSync(join(localState, file)) && existsSync(join(commonState, file)))
    ? commonRoot
    : cwd;
}

const hashParts = (parts: Array<string | Buffer>): string => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex").slice(0, 12);
};

/** Repository content plus the effective runner inputs the daemon hashes; never a checkout path. `replaced` is the key of the packages
 * that the branch replaces (replacedPackages): the root lockfiles alone miss a package.json without one, and those of a part. */
export function baselineCachePath(cwd: string, baseSha: string, commands: Record<string, string>, replaced?: string): string {
  // Queue row 646: a base measured before 2.52.0 could have run the Python code of the branch.
  const lockParts: Array<string | Buffer> = [...(replaced === undefined ? [] : ["replaced", replaced]), ...(pythonProject(cwd) ? ["python-worktree"] : []),
    // Row 647: before 2.53.0 a base did not say how the parts of its command ended.
    "parts"];
  for (const file of LOCKFILES) {
    const path = join(cwd, file);
    lockParts.push(file, existsSync(path) ? lockfileKeyBytes(file, readFileSync(path)) : "<absent>");
  }
  const commandParts = Object.entries(commands).sort(([a], [b]) => a.localeCompare(b)).map(([name, command]) => `${name}\0${command}\0`);
  return join(realpathSync(tmpdir()), "tickmarkr-verify", "cache",
    `baseline-${baseSha.slice(0, 12)}-${hashParts(lockParts)}-${hashParts(commandParts)}-${runnerInputsHash()}.json`);
}

/** Timing can cross bases and lockfiles; forgiveness cannot. Match the command subset and runner
 * hashes, then take each command's newest capture or verdictless marker by publication time. */
function capturePriors(cachePath: string, names: string[]): Record<string, unknown> {
  const dir = dirname(cachePath);
  const suffix = cachePath.slice(cachePath.lastIndexOf("-", cachePath.lastIndexOf("-") - 1));
  const candidates = readdirSync(dir).filter(file => file.startsWith("baseline-")
    && (file.endsWith(suffix) || file.endsWith(`${suffix}.verdictless`))).flatMap(file => {
    try { return [{ file, modified: statSync(join(dir, file)).mtimeMs }]; } catch { return []; }
  }).sort((a, b) => b.modified - a.modified || b.file.localeCompare(a.file));
  const priors: Record<string, unknown> = {};
  for (const { file } of candidates) {
    try {
      const record = JSON.parse(readFileSync(join(dir, file), "utf8"));
      const measurements = file.endsWith(".verdictless") ? record?.measurements : record?.commands;
      if (!measurements || typeof measurements !== "object") continue;
      for (const name of names) {
        if (!Object.hasOwn(priors, name) && Object.hasOwn(measurements, name)) priors[name] = measurements[name];
      }
    } catch { /* A torn or removed cache entry supplies no measurement. */ }
  }
  return priors;
}

export function excludeAuthorProvider(channels: BillingChannel[], author: BillingChannel): BillingChannel[] {
  const provider = modelProvider(author.model, author.vendor);
  return [author, ...channels.filter((candidate) => candidate !== author && modelProvider(candidate.model, candidate.vendor) !== provider)];
}

/**
 * G (D-874): `--author` names who wrote the diff so review can EXCLUDE it — it never asks for a seat. So
 * it resolves against installed identities (an installed adapter's doctor-listed or configured model),
 * not against the review pool, whose role allow/deny, model-auth and tier gates say nothing about
 * authorship. A pool member resolves to itself, unchanged. Anything else is an author-only identity: its
 * vendor is the configured declaration (the model's override, else the adapter entry's; the adapter's own
 * only when config has no entry), never inferred, and an unseeded model carries no tier of its own — it
 * holds the human sentinel's frontier floor, so the reviewer floor is never lowered. Same-vendor, so it
 * can never be seated. An identity nothing declares refuses by name.
 */
export function authorIdentity(claim: string, cfg: TickmarkrConfig, adapters: WorkerAdapter[], health: Record<string, AuthHealth>, pool: BillingChannel[]): BillingChannel {
  const [adapter = "", ...rest] = claim.split(":");
  const model = rest.join(":");
  const member = pool.find((c) => c.adapter === adapter && c.model === model);
  if (member) return member;
  const a = adapters.find((x) => x.id === adapter);
  const h = health[adapter];
  const seeded = a?.channels(cfg).find((c) => c.model === model);
  const entry = cfg.tiers[adapter];
  const vendor = seeded?.vendor ?? (entry ? entry.modelOverrides?.[model]?.vendor ?? entry.vendor : a?.vendor);
  const why = !a ? `no registered adapter "${adapter}"`
    : !h?.installed ? `doctor does not record ${adapter} as installed`
    : !seeded && !h.models?.includes(model) ? `${adapter} neither lists "${model}" in doctor nor configures it`
    : !vendor ? `no vendor is declared for ${adapter}:${model}`
    : undefined;
  if (why) {
    throw new Error(`--author ${claim} does not name a discoverable author identity (${why}) — name an installed adapter's doctor-listed or configured model as <adapter>:<model>, or human`);
  }
  return seeded ?? { adapter, vendor: vendor!, model, channel: entry?.modelOverrides?.[model]?.channel ?? entry?.channel ?? "sub", tier: "frontier" };
}

/** Review proof must resolve against the declaration frozen with the obligation. */
function declaredSeat(owed: OwedCheck, seat: BillingChannel): boolean {
  const vendors = new Set(owed.declared.filter((fact) => fact.key === channelKey(seat)).map((fact) => fact.vendor));
  return !!seat.vendor && seat.vendor !== "unknown" && vendors.size === 1 && vendors.has(seat.vendor);
}

function explicitReviewSeat(
  key: string, cfg: TickmarkrConfig, adapters: WorkerAdapter[], health: Record<string, AuthHealth>,
  owed: OwedCheck, tasks: Task[], identities: BillingChannel[], authors: BillingChannel[], author: Assignment,
): BillingChannel | string {
  const adapter = adapters.find((a) => key.startsWith(a.id + ":") && a.channels(cfg).some((c) => channelKey(c) === key));
  if (!adapter) return "unknown reviewer channel";
  const seat = identities.find((c) => channelKey(c) === key);
  const h = health[adapter.id];
  if (!h?.installed) return `${adapter.id} is unavailable (doctor does not record it as installed)`;
  if (!h.authed) return `${adapter.id} is unavailable (doctor records it as unauthenticated)`;
  const model = key.slice(adapter.id.length + 1);
  if (!seat || h.modelAuth?.[model]?.authed !== true) {
    return `model unavailable: ${h.modelAuth?.[model]?.reason ?? "doctor does not have a usable authenticated model"}`;
  }

  // Read only the global deny from its own layer. A repository replacement or tombstone
  // must never mask it, and other global settings may depend on repository declarations.
  const overlay = readOverlayFile(join(globalConfigDir(), "config.yaml"));
  const routing = overlay.routing as { deny?: unknown } | undefined;
  const deny = TickmarkrConfigSchema.shape.routing.shape.deny.parse(routing?.deny ?? undefined);
  const denied = exclusionCollector(seat, { ...cfg.routing, allow: undefined, deny }, "review")[0];
  if (denied) return `denied by global ${denied.path} (${denied.entry})`;
  if (!declaredSeat(owed, seat)) return "reviewer has no matching known vendor in the owed check's declarations";

  const floor = tasks.map((task) => gateReviewerFloor(task, cfg, author, [seat]).floor)
    .reduce((a, b) => TIER_RANK[a] >= TIER_RANK[b] ? a : b);
  const resolution = effectiveReviewPool({
    role: "review", pool: [seat], prefer: [key], author, authors: authors.map(channelKey), authorChannels: authors,
    floor, cfg: { ...cfg, routing: { ...cfg.routing, allow: undefined, deny: undefined } }, adapters, health,
  });
  const skip = resolution.skips[0];
  return resolution.pick ?? skip?.detail ?? "reviewer is ineligible";
}

function recordedMerges(repoRoot: string): Array<{ runId: string; taskId: string; commit: string }> {
  const runs = join(repoRoot, ".tickmarkr", "runs");
  if (!existsSync(runs)) return [];
  const rows: Array<{ runId: string; taskId: string; commit: string }> = [];
  for (const runId of readdirSync(runs).filter((name) => name.startsWith("run-")).sort().reverse()) {
    const path = join(runs, runId, "journal.jsonl");
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
      try {
        const row = JSON.parse(line) as { event?: string; taskId?: string; data?: { commit?: string } };
        if (row.event === "merge" && row.taskId && row.data?.commit) rows.push({ runId, taskId: row.taskId, commit: row.data.commit });
      } catch { /* torn journal tail is not a merge record */ }
    }
  }
  return rows;
}

async function warnWideTaskRange(cwd: string, stateRoot: string, taskId: string, mergeBase: string, noLazy: boolean): Promise<void> {
  const inRange = new Set((await ownGitOk(`git rev-list --merges '${mergeBase}..HEAD'`, cwd, noLazy)).trim().split("\n").filter(Boolean));
  const merges = recordedMerges(stateRoot).filter((row) => inRange.has(row.commit));
  const own = merges.find((row) => row.taskId === taskId);
  const others = own ? merges.filter((row) => row.taskId !== taskId) : [];
  if (own && others.length) {
    console.error(`verify: WARNING --task ${taskId} range also carries merge commit(s) for ${others.map((row) => `${row.taskId} ${row.commit.slice(0, 12)}`).join(", ")}; ${taskId}'s own merge ${own.commit} is the intended HEAD`);
  }
}

export const SUPERSEDE_RECOVERY = "compile the run's spec as it was when the check was waived, so the current graph carries the task, then run supersede again";

/** The waiver a check is owed for: the same work can be waived again after its task changed, for the same check, and the last one that counts is it. */
const waiverOf = (id: string, events: readonly JournalEvent[]): JournalEvent | undefined =>
  effectiveEvents(events).filter((e) => e.event === "task-approved" && (e.data.obligation as { id?: unknown } | undefined)?.id === id).at(-1);

/**
 * Row 339 (D-2181 D5): the owed task's definition from the FIRST source whose criteria digest AND files equal the
 * obligation's — the run's start snapshot with its journal's approved scope amendments replayed, then the current
 * compiled graph. A source never relaxes the match; each that fails is named. Returns the task, or every failure.
 * A waiver that named its task's definition is matched on that too: its goal and rulings are what the check owes.
 */
function supersedeSource(o: OwedCheck, journal: Journal, graphRoot: string, events: readonly JournalEvent[]): Task | string[] {
  const snapshot = join(journal.dir, "graph.json");
  const sources: Array<[string, () => RunGraph]> = [
    [`run snapshot ${snapshot} (approved scope amendments replayed)`, () => {
      if (!existsSync(snapshot)) throw new Error("missing");
      let graph: RunGraph;
      try { graph = validateGraph(JSON.parse(readFileSync(snapshot, "utf8"))); } catch (error) { throw new Error(`unreadable or invalid (${String(error).split("\n")[0]})`); }
      return replayScopeAmendments(graph, journal.read());
    }],
    ["current compiled graph", () => loadGraph(graphRoot)],
  ];
  const failures: string[] = [];
  const waiver = waiverOf(o.id, events);
  for (const [name, read] of sources) {
    let task: Task | undefined;
    try { task = read().tasks.find((t) => t.id === o.taskId); } catch (error) { failures.push(`${name}: ${(error as Error).message.split("\n")[0]}`); continue; }
    const why = !task ? `no task ${o.taskId}` : [owedCriteria(task.acceptance) !== o.criteria ? "criteria digest differs" : "",
      JSON.stringify(task.files) !== JSON.stringify(o.files) ? "files differ" : "",
      waiver && !decidedOn(waiver, task, events) ? "it is not the task the check was waived for" : ""].filter(Boolean).join(" and ");
    if (task && !why) return task;
    failures.push(`${name}: ${why}`);
  }
  return failures;
}

/** The owed endpoints and the one-line owed-head-branch recipe; the owed values and the fixer are shell-quoted. */
const supersedeRecipe = (o: OwedCheck, author: string): string[] => [
  `owed check ${o.id} (${o.runId} ${o.taskId} ${o.gate}): owed base ${o.base}, owed head ${o.head}`,
  `recover: git switch -c <branch> ${shq(o.head)}; commit the in-scope fix there; run tickmarkr verify --record ${shq(o.runId)} --task ${shq(o.taskId)} --base ${shq(o.base)} --supersede ${shq(o.id)} --author ${shq(author)} on that branch; then merge that branch into the integration branch`,
];

export const VERIFY_HELP = `usage: tickmarkr verify [--base <ref>] [--criteria <file> | --task <id>] [--local] [--test <command>] [--require <checks>] [--config-overlay <file>] [--verbose] [--json]
       tickmarkr verify --record <runId> --task <taskId> --base <ref> --supersede <checkId> --author <adapter:model|human> [--reviewer <adapter:model>]
       tickmarkr verify --record <runId> --task <taskId> --base <owed-base> --reviewer <adapter:model>
The answer is GREEN (exit 0: every check that was asked for ran and passed), RED (exit 2: one failed) or INCOMPLETE (exit 3: none failed, but one did not run).
--local asks no model: it checks with commands alone, and refuses criteria that need one.
--test names the command that runs the tests, for this time. --require names checks that have to run and pass by themselves, such as evidence,scope,acceptance,test.
Tests that the commit changed or removed run once more as they were before, on the new code. Those that passed before and fail there are named under "Old tests:". With --require old-tests they make the answer INCOMPLETE, and so do old tests that could not run.
--verbose shows progress, receipt diagnostics and full gate details.
--reviewer selects an independent seat for one exact owed review or a supersede. For a supersede it must also be independent of --author.
--supersede closes one owed check of the run with a verified fix on a range containing it; --author names who wrote the fix.
--config-overlay reads one ignored or external YAML file for this verification. It overrides only gates.diffCap and review.timeoutMs (positive whole numbers).
The final verdict and JSON result are written to stdout; progress and diagnostics are written to stderr.
Do not merge stdout and stderr (for example with 2>&1): doing so corrupts the verdict stream.`;

type SupersedeOwed = { debt?: OwedFold["debt"]; discharged?: string[]; superseded?: OwedSupersede[]; refused?: string; recover?: string[] };
/** Row 339 (D-2181 D5): the JSON document of a --supersede --json exit no battery result carries. */
const supersedeDoc = (owed: SupersedeOwed, evidence: object = {}): string =>
  JSON.stringify({ ...evidence, owed: { debt: owed.debt, discharged: [], superseded: [], ...owed } }, null, 2);
const isJsonDocument = (text: string): boolean => {
  try { const doc: unknown = JSON.parse(text); return typeof doc === "object" && doc !== null; } catch { return false; }
};

/**
 * Row 339 (D-2181 D5) publication boundary: once the closure append has BEGUN, no outcome is a refusal. An error
 * during or after it (ENOSPC partway, EIO after a complete write, a torn line) or a re-read that folds no closure
 * exits nonzero saying the closure may already be recorded — never `refused`, never an empty superseded list.
 */
export function publicationUncertain(id: string, why: string, json: boolean): { out: string; code: number } {
  const said = `the closure of check ${id} may already be recorded (${why.split("\n")[0]}); re-run the same verify --supersede: it returns the existing closure or a refusal`;
  return { code: 1, out: json ? JSON.stringify({ owed: { discharged: [], superseded: "unknown", mayAlreadyBeRecorded: [id], publication: said } }, null, 2) : `verify --supersede: ${said}` };
}

interface VerifyOptions {
  evidence?: GateEvidenceOptions;
  // Internal only. A confirmed `do` may narrow standalone verification, never
  // substitute an unchecked worker result, refresh health or add a gate seat.
  routed?: {
    repo: string; head: string; base: string; mergeBase: string; criteria: string; goal?: string; adapters: WorkerAdapter[];
    judge?: string; reviewer?: string;
    validate: (cfg: TickmarkrConfig, commands: Record<string, string>) => void;
  };
}

export async function verify(argv: string[], cwd = process.cwd(), options: VerifyOptions = {}): Promise<{ out: string; code: number }> {
  if (argv.some((arg) => arg === "--help" || arg === "-h")) return { out: VERIFY_HELP, code: 0 };
  const explicit = argv.some((arg) => /^--reviewer(?:=|$)/.test(arg));
  const supersede = argv.some((arg) => /^--supersede(?:=|$)/.test(arg));
  if (!explicit && !supersede) return verifyCommand(argv, cwd, options);
  // Row 339 (D-2181 D5): with --json, EVERY --supersede exit — a parse or usage refusal, a thrown refusal, an
  // already-closed answer, a battery verdict — is exactly one JSON document on stdout naming its superseded and
  // discharged checks, never plain text. (parseArgs refuses `--json` as another option's value, so the token is the flag.)
  const json = argv.includes("--json");
  // Set once the closure append begins: from then on a throw, plain or JSON, is the publication-boundary answer.
  let publishing = undefined as string | undefined;
  let result: { out: string; code: number };
  try {
    result = await verifyCommand(argv, cwd, options, (id) => { publishing = id; });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (publishing !== undefined) {
      if (supersede) return publicationUncertain(publishing, why, json);
      const publication = `the discharge of check ${publishing} may already be recorded (${why.split("\n")[0]})`;
      return { code: 1, out: json ? JSON.stringify({ owed: { mayAlreadyBeRecorded: [publishing], publication } }) : publication };
    }
    if (!json && !explicit) throw error;
    if (!json) return { out: `verify ${supersede ? "--supersede" : "--reviewer"} refused: ${why}`, code: 1 };
    return { out: supersedeDoc({ refused: why }), code: 1 };
  }
  return !json || isJsonDocument(result.out) ? result : { out: supersedeDoc({ refused: result.out }), code: result.code };
}

async function verifyCommand(argv: string[], cwd: string, options: VerifyOptions,
  onPublish: (checkId: string) => void = () => {}): Promise<{ out: string; code: number }> {
  const { values } = parseArgs({
    args: argv,
    options: {
      base: { type: "string", default: "main" },
      criteria: { type: "string" },
      task: { type: "string" },
      files: { type: "string", multiple: true },
      author: { type: "string" },
      reviewer: { type: "string" },
      baseline: { type: "string" },
      "config-overlay": { type: "string" },
      record: { type: "string" },
      supersede: { type: "string" },
      verbose: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "no-review": { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      test: { type: "string" },
      require: { type: "string", multiple: true },
      "no-acceptance": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  // Preserve the machine and journal workflows' diagnostic streams.
  const routed = options.routed;
  const diagnostics = !routed && (values.verbose || values.json || !!values.record);
  const asks = requiredGates(values.require?.join(",")), required = asks.filter((gate): gate is GateName => gate !== OLD_TESTS);
  if (required.length && values.record) throw new Error("--require is for a check of its own; what a --record check needs, its run says");
  if (asks.includes(OLD_TESTS) && (values.record || values.baseline)) throw new Error("--require old-tests is for a check of its own; leave out --record and --baseline");
  if (values.test !== undefined && (!values.test.trim() || values.record)) throw new Error(values.record ? "--test cannot replace the test command that a run recorded" : "--test needs a command");
  if (values.local && (values.record || values.reviewer !== undefined || (values.author !== undefined && values.author !== "human"))) throw new Error("--local asks no model, so it takes no --record, --reviewer or --author");
  if (required.includes("review") && (values.local || values["no-review"])) throw new Error("--require review needs a review; leave out --local and --no-review");
  // A CI variable that is not set would else count as a person who wrote it.
  if (values.author !== undefined && !values.author.trim()) throw new Error("--author needs a value: <adapter:model>, or human");
  const reviewerKey = values.reviewer;
  if (reviewerKey !== undefined && (!/^[^:\s]+:[^\s]+$/.test(reviewerKey) || !values.record || !values.task
    || values["no-review"])) {
    throw new Error("--reviewer <adapter:model> requires --record and --task for an exact owed review or a supersede, with review enabled");
  }
  // Row 339 (D-2181 D5): a supersede names one owed check of one run's task and REQUIRES who wrote the fix.
  const noLazy = values.supersede !== undefined;
  const supersedeExit = (code: number, lines: string[], owed: SupersedeOwed, evidence?: object) =>
    ({ code, out: values.json ? supersedeDoc(owed, evidence) : lines.join("\n") });
  if (values.supersede !== undefined) {
    const missing = ([["--record <runId>", values.record], ["--task <taskId>", values.task], ["--supersede <checkId>", values.supersede],
      ["--author <adapter:model|human>", values.author]] as const).filter(([, value]) => !value).map(([flag]) => flag);
    if (missing.length) return supersedeExit(1, [`verify --supersede refused: it requires ${missing.join(", ")}`], { refused: `it requires ${missing.join(", ")}` });
  }

  const overlayPath = values["config-overlay"];
  const verifyOverlay = overlayPath === undefined ? undefined : readVerifyOverlay(overlayPath, cwd, noLazy);
  if (!routed) {
    const gap = await repositoryGap(cwd);
    if (gap) throw new Error(`${gap}. verify checks what a branch adds to another one.`);
    if (!values.record && !argv.some((arg) => arg === "--base" || arg.startsWith("--base="))) {
      const base = await defaultBase(cwd);
      if (base !== values.base) console.error(`verify: no branch main here; comparing with ${base} (--base names another)`);
      values.base = base;
    }
  }
  const portProbe = await probeLaunchServicesPorts({ requireTop: true });
  const ports = portProbe.ports;
  if (!routed && (ports.status === "read" ? ports.count >= LAUNCHSERVICES_PORT_ADVISORY : ports.status === "unknown")) {
    console.error(`verify: ports ${ports.status === "read" ? ports.count : "unknown"}`);
  }
  if (ports.status === "read" && ports.count >= LAUNCHSERVICES_PORT_STOP) {
    return { out: `verify refused: launchservicesd has ${ports.count} ports (threshold ${LAUNCHSERVICES_PORT_STOP}); log out or restart to reset launchservicesd before verifying`, code: 1 };
  }

  // A cached or supplied baseline must not skip the ref-store check made by a fresh capture.
  assertCheckoutRefStore(cwd);
  const stateRoot = routed?.repo ?? await verifyStateRoot(cwd, noLazy);
  const fileRoot = (file: typeof STATE_FILES[number]) =>
    (!routed && existsSync(join(cwd, ".tickmarkr", file))) ? cwd : stateRoot;
  const configPath = join(cwd, ".tickmarkr", "config.yaml");
  const exactReviewNomination = reviewerKey !== undefined && values.supersede === undefined;
  if (!routed && resolve(stateRoot) !== resolve(cwd)) {
    // Queue row 195 / D-2102: the fallback is no longer "read-only" — the one line names every
    // state file with the path it was read from and its origin, AND every path this invocation
    // writes: the shared verdict store always, doctor.json when present, the --record journal when given.
    const reads = STATE_FILES.map(file => {
      if (file === "config.yaml" && exactReviewNomination) {
        return existsSync(configPath) ? `config.yaml: ${configPath} (local)` : "config.yaml: global config and defaults";
      }
      return `${file}: ${join(fileRoot(file), ".tickmarkr", file)} (${fileRoot(file) === cwd ? "local" : "common root"})`;
    }).join("; ");
    const doctorPath = join(fileRoot("doctor.json"), ".tickmarkr", "doctor.json");
    const writes = [
      `verdict store ${getVerdictStore(join(stateRoot, ".tickmarkr")).dir}`,
      ...(reviewerKey === undefined && existsSync(doctorPath) ? [`doctor.json ${doctorPath}`] : []),
      ...(values.record ? [`record journal ${join(stateRoot, ".tickmarkr", "runs", parseRunId(values.record), "journal.jsonl")}`] : []),
    ].join("; ");
    console.error(`verify: linked worktree — state files resolve from ${join(stateRoot, ".tickmarkr")} (reads: ${reads}; writes: ${writes})`);
  }
  const { cfg: configured, configOverlay } = loadConfigWithMode(exactReviewNomination ? cwd : fileRoot("config.yaml"), {
    ...(exactReviewNomination ? { repoOverlayText: existsSync(configPath) ? readFileSync(configPath, "utf8") : "" } : {}),
    verifyOverlay,
  });
  let cfg = values.test === undefined ? configured : { ...configured, gates: { ...configured.gates, test: values.test } };
  const overlayEvidence = configOverlay ? { configOverlay } : {};
  const debtLine = (fold: OwedFold) => `owed checks for ${values.record}: debt ${fold.debt}`
    + (fold.outstanding.length ? ` — outstanding ${fold.outstanding.map((o) => `${o.taskId}/${o.gate} ${o.id}`).join(", ")}` : "")
    + (fold.unknown.length ? ` — unknown: ${fold.unknown.map((u) => `${u.taskId ?? "?"}${u.gate ? `/${u.gate}` : ""} ${u.reason}`).join("; ")}` : "");
  const closed = (fold: OwedFold, id: string, events: JournalEvent[], line: string, closure?: OwedSupersede) => {
    const original = verifyOverlay || events.some(isScopedClosure) ? originalClosure(events, cwd, id, closure) : undefined;
    const evidence = verifyOverlay || (original && isScopedClosure(original)) ? closureEvidence(original) : {};
    return supersedeExit(0, [line, ...(evidence.configOverlay ? [overlayLine(evidence.configOverlay)] : []), debtLine(fold)],
      closure ? { debt: fold.debt, superseded: [closure] } : { debt: fold.debt, discharged: [id] }, evidence);
  };
  // Row 339 (D-2181 D5): bind the one owed check before any seat or capture is spent. A closed check answers with its
  // own closure; anything else that cannot bind refuses with the run journal untouched.
  let sup: { journal: Journal; fold: OwedFold; o: OwedCheck; task: Task; waiver?: JournalEvent } | undefined;
  const supRefuse = (fold: OwedFold, why: string, recover: string[] = []) => supersedeExit(2, [`verify --supersede refused: ${why}`, ...recover, debtLine(fold)],
    { debt: fold.debt, refused: why, ...(recover.length ? { recover } : {}) });
  if (values.supersede !== undefined) {
    const journal = Journal.open(stateRoot, values.record!);
    const events = journal.read();
    const fold = foldOwedChecks(events, cwd);
    const refuse = (why: string) => supRefuse(fold, why);
    const o = fold.acceptedRisk.find((c) => c.id === values.supersede);
    if (!o) return refuse(`run ${values.record} records no owed check ${values.supersede}`);
    if (o.runId !== values.record || o.taskId !== values.task) return refuse(`check ${o.id} is owed by ${o.runId} task ${o.taskId}, not ${values.record} task ${values.task}`);
    const closure = fold.superseded?.find((c) => c.id === o.id);
    // An already-closed check answers with its ORIGINAL provenance — superseded or discharged, never conflated.
    if (closure) {
      return closed(fold, o.id, events, `verify --supersede: check ${o.id} is already closed — superseded from fixing head ${closure.head} (verify record ${closure.artifactPath} sha256 ${closure.artifactSha256}); nothing appended`, closure);
    }
    if (fold.discharged.includes(o.id)) {
      return closed(fold, o.id, events, `verify --supersede: check ${o.id} is already closed — discharged; nothing appended`);
    }
    if (!fold.known) return refuse("the run's owed-check debt is unknown (legacy, missing or malformed evidence)");
    if (values.files?.length) return refuse(`a supersede gates the recorded scope of ${o.taskId}; --files cannot replace it`);
    if (values.baseline) return refuse("a supersede captures its own baseline; --baseline cannot supply one");
    const source = supersedeSource(o, journal, fileRoot("graph.json"), events);
    if (Array.isArray(source)) return refuse(`no task definition binds check ${o.id}'s criteria digest and files — ${source.join("; ")}\n${SUPERSEDE_RECOVERY}`);
    sup = { journal, fold, o, task: source, waiver: waiverOf(o.id, events) };
  }
  const head = (await ownGitOk("git rev-parse HEAD", cwd, noLazy)).trim();
  // The latch reads HEAD's reflog through git as a validated witness, refuses before capture when it
  // is absent or invalid, and compares it line for line at every subject check.
  const witnessFault = (witness: { code: number; lines: string[] }, commit: string): string | undefined => {
    if (witness.code !== 0) return `exit ${witness.code}`;
    const newest = witness.lines[0];
    if (newest === undefined) return "no reflog";
    if (newest !== commit) return `newest is ${newest.slice(0, 12)}`;
    return undefined;
  };
  const capturedWitness = await headWitness(cwd, noLazy);
  // Row 339 (D-2181 D5): rev-parse HEAD reads no object, so the witness is a supersede's first read of HEAD's commit —
  // a failed read there (a never-fetched HEAD) is unreadable history, never a transport or a later dirty-tree message.
  if (sup && capturedWitness.code !== 0) {
    return supRefuse(sup.fold, `unreadable history (git reflog exit ${capturedWitness.code}: ${(capturedWitness.stderr ?? "").trim().split("\n")[0]})`);
  }
  const fault = witnessFault(capturedWitness, head);
  if (fault) {
    throw new Error(`verify refused: HEAD's reflog cannot witness the candidate (${fault}) — record HEAD moves in this checkout, then verify again`);
  }
  // Row 339 (D-2181 D5): a supersede resolves its range through the no-lazy-fetch seam — a promisor clone missing an
  // object refuses as unreadable history instead of running a transport. --base is operator text and rev-parse echoes
  // an unknown option verbatim, so the ref and its resolution are shell-quoted wherever they reach a shell.
  const baseTip = (await ownGitOk(`git rev-parse ${shq(values.base)}`, cwd, noLazy).catch(() => {
    throw new Error(`--base ${values.base} is not a resolvable ref — pass --base <ref> naming the branch this diff targets`);
  })).trim();
  let mergeBase: string;
  if (sup) {
    // Containment reads the MEASURED mergeBase and captured HEAD, never the unmeasured --base ref, and is decided
    // before the empty-range exit so a HEAD at the owed base still names the owed endpoints and the recipe.
    const measured = await ownGit(`git merge-base ${shq(baseTip)} HEAD`, cwd, true);
    mergeBase = measured.code === 0 ? measured.stdout.trim() : "";
    const contained = measured.code === 0 ? supersedeContainment(cwd, sup.o, mergeBase, head)
      : { ok: false as const, unreadable: true, reason: `unreadable history (git merge-base exit ${measured.code}: ${measured.stderr.trim().split("\n")[0]})` };
    if (!contained.ok) return supRefuse(sup.fold, contained.reason, contained.unreadable ? [] : supersedeRecipe(sup.o, values.author!));
  } else {
    mergeBase = (await ownGitOk(`git merge-base ${shq(baseTip)} HEAD`, cwd, false)).trim();
  }
  if (routed && (routed.head !== head || routed.base !== baseTip || routed.mergeBase !== mergeBase)) throw new Error("Confirmed verification range changed.");
  if (mergeBase === head) {
    throw new Error(`nothing to verify — HEAD is contained in ${values.base} (merge-base == HEAD). Commit work on a branch first.`);
  }

  // Criteria: an explicit compiled task, a criteria file, or none (deterministic gates + review only).
  let acceptance: AcceptanceItem[] = [];
  let files = values.record ? values.files ?? [] : allowedFiles(values.files ?? [], cwd, [head, mergeBase]);
  let goal = routed?.goal ?? `independent verification of the ${values.base}..HEAD diff`;
  let compiledTask: Task | undefined;
  let outOfScope: string[] | undefined; // row 419 (D-2187 add.89): every verify of a task carries its spec's outOfScope
  if (sup) {
    ({ acceptance, files, goal, outOfScope } = sup.task);
  } else if (values.task) {
    const t = compiledTask = getTask(loadGraph(fileRoot("graph.json")), values.task);
    acceptance = t.acceptance;
    if (!files.length) files = t.files;
    goal = t.goal;
    outOfScope = t.outOfScope;
  } else if (values.criteria) {
    if (routed?.criteria === undefined && !existsSync(values.criteria)) throw new Error(`--criteria ${values.criteria}: no such file`);
    acceptance = parseCriteria(routed?.criteria ?? readFileSync(values.criteria, "utf8"));
    if (!acceptance.length) throw new Error(`--criteria ${values.criteria}: no criteria found (bullets or command:/test:/judge: lines)`);
  }

  if (values.task) await warnWideTaskRange(cwd, stateRoot, values.task, mergeBase, noLazy);

  const wantAcceptance = acceptance.length > 0 && !values["no-acceptance"];
  const asked = acceptance.filter((item) => typeof item === "string" || (item.oracle !== "command" && item.oracle !== "test"));
  if (values.local && wantAcceptance && asked.length) {
    throw new Error(`--local asks no model, and ${asked.length} of the criteria need one. Write each as a line that starts with command: or test:, or leave out --local`);
  }
  const wantReview = !values["no-review"] && !values.local;
  // A gate that enforced nothing must not print a green row. `files` has exactly three sources —
  // explicit --files, a compiled task's own files[], or nothing — and only the third leaves the
  // allowlist empty, where scopeGate passes as "no file scope declared — unrestricted"
  // (scope.ts:41). An honest `details` string is no defence: the ROW is what gets quoted, and
  // quoting it launders a check that never ran. So scope filters on availability exactly as
  // acceptance and review do below — the report omits the gate rather than crediting one that
  // gated no allowlist. (Narrowing the empty allowlist to the changed set is the same green row by
  // another mechanism, and hides the same fact.)
  let gates = GATE_NAMES.filter((g): g is GateName =>
    (g !== "acceptance" || wantAcceptance) && (g !== "review" || wantReview) && (g !== "scope" || files.length > 0));

  const task: Task = {
    id: "VERIFY", title: "standalone verification", goal, shape: "implement", complexity: 5,
    deps: [], files, context: [], acceptance: acceptance.length ? acceptance : ["(deterministic verification only)"],
    gates, humanGate: false, status: "pending",
    evidence: { commits: [], artifacts: [], gateResults: [] },
    ...(outOfScope?.length ? { outOfScope } : {}),
  };
  // Row 419: only `--record <run>` binds a run, so only then does the brief carry that run's rulings for
  // the task — with or without --supersede. A task id alone never guesses a run (runs reuse task ids).
  const ruled = values.record && values.task
    ? withRulings(task, (sup?.journal ?? Journal.open(stateRoot, values.record)).read(), values.task, sup?.task ?? compiledTask) : task;

  const resolvedTest = resolveTestIntent(cwd, cfg);
  routed?.validate(cfg, resolvedTest.commands);
  // v3.1.3: such a command would hold the check for hours, at the base first and then here.
  const waiting = resolvedTest.commands.test === undefined ? undefined : watches(resolvedTest.commands.test, cwd);
  const commands = waiting ? Object.fromEntries(Object.entries(resolvedTest.commands).filter(([name]) => name !== "test")) : resolvedTest.commands;

  // PRECONDITIONS (OBS-541) — every check that can refuse this candidate, evaluated together and
  // BEFORE the baseline capture below. Both read cheap local state (one `git status`, the doctor
  // cache), and both used to be read AFTER the capture: the dirty tree by runGates' own round-entry
  // refusal, the review seat by the resolution that sat under it. That cost one full capture per
  // refusal — measured at 602s and 590s on two refusals of the same candidate — to learn something
  // knowable in 50ms. Messages, exit taxonomy and fail-closed semantics are unchanged; only the
  // order is. Anything else that can refuse before a gate runs belongs in this phase, above capture.
  // `--untracked-files=all` is load-bearing twice over: it overrides a repo/user
  // `status.showUntrackedFiles=no` (under which untracked work is INVISIBLE and a dirty tree would
  // capture and gate GREEN), and it enumerates nested files individually instead of collapsing them
  // to a bare `?? dir/`, so the refusal names every offending path. The `.tickmarkr-*` exemption is
  // unaffected — the harness's droppings are root-level files, never directories.
  const candidateDirt = async (): Promise<string | undefined> => {
    const status = await ownGit("GIT_OPTIONAL_LOCKS=0 git status --porcelain --untracked-files=all", cwd, noLazy);
    const dirt = status.code !== 0
      ? `git status failed (exit ${status.code}) — the worktree cannot be proven clean`
      : status.stdout.split("\n").map((l) => l.trimEnd())
        .filter((l) => l.trim() && !/^.. \.tickmarkr-[^/]*$/.test(l)).join("\n");
    return dirt ? `${DIRTY_WHY}:\n${dirt}` : undefined;
  };
  const dirt = await candidateDirt();
  if (dirt) throw new Error(`${dirt}\nCommit or stash changes, then rerun verify from a clean checkout.`);

  // C1: a --record into a run that owes checks is a discharge attempt, bound before any seat or
  // capture is spent. It must name the exact obligation — its run, task, immutable range (or that
  // range's validated integration merge), required gate and unchanged criteria — or it refuses with
  // exit 2 and the check stays outstanding. Unknown debt refuses outright: nothing proves it paid.
  const recordJournal = sup?.journal ?? (values.record ? Journal.open(stateRoot, values.record) : undefined);
  const recordEvents = recordJournal?.read();
  const owedBefore = sup?.fold ?? (recordEvents ? foldOwedChecks(recordEvents, cwd) : undefined);
  const refuseDischarge = (why: string) => sup || reviewerKey !== undefined ? supersedeExit(2, [`verify --record refused: ${why}`, debtLine(owedBefore!)], { debt: owedBefore!.debt, refused: why })
    : { out: `verify --record refused: ${why}\n${debtLine(owedBefore!)}`, code: 2 };
  const exactReviews = (fold: OwedFold) => fold.outstanding.filter((o) =>
    o.runId === values.record && o.taskId === values.task && o.gate === "review" && o.base === mergeBase && o.head === head);
  if (!sup && owedBefore?.known && (verifyOverlay || recordEvents?.some(isScopedClosure))) {
    const matches = (o: OwedCheck) => o.runId === values.record && o.taskId === values.task && (reviewerKey === undefined
      ? (o.base === mergeBase && o.head === head) || integrationMapped(cwd, recordEvents!, o, mergeBase, head)
      : o.gate === "review" && o.base === mergeBase && o.head === head);
    if (!owedBefore.outstanding.some(matches)) {
      const paid = owedBefore.acceptedRisk.find(matches);
      const closure = paid && owedBefore.superseded?.find((c) => c.id === paid.id);
      if (paid && (closure || owedBefore.discharged.includes(paid.id))
        && (verifyOverlay || originalClosure(recordEvents!, cwd, paid.id, closure)?.data.configOverlay)) {
        return closed(owedBefore, paid.id, recordEvents!, `verify --record: check ${paid.id} is already closed — ${closure ? "superseded" : "discharged"}; nothing appended`, closure);
      }
    }
  }
  let owed: OwedCheck[] = [];
  let mapping: "exact" | "integration" | "supersede" = "exact";
  if (sup) {
    owed = [sup.o];
    mapping = "supersede";
    if (!gates.includes(sup.o.gate)) return refuseDischarge(`check ${sup.o.id} requires the ${sup.o.gate} gate, which this invocation skips`);
  } else if (reviewerKey !== undefined) {
    if (!owedBefore?.known) return refuseDischarge("the run's owed-check debt is unknown (legacy, missing or malformed evidence)");
    const reviews = owedBefore.outstanding.filter((o) => o.runId === values.record && o.taskId === values.task && o.gate === "review");
    owed = exactReviews(owedBefore);
    if (owed.length !== 1) return refuseDischarge(owed.length > 1 ? "ambiguous owed review for this exact range"
      : reviews.length ? `owed review base or head mismatch (expected ${reviews.map((o) => `${o.base}..${o.head}`).join(", ")})`
        : "no outstanding owed review for this run and task");

    const obligation = owed[0]!;
    const waiver = effectiveEvents(recordEvents!).reverse().find((row) =>
      row.event === "task-approved" && row.data.obligation === obligation);
    const authors = waiver ? owedAuthors(recordEvents!.slice(0, recordEvents!.indexOf(waiver)), obligation.taskId, cwd, mergeBase, head) : [];
    if (!authors.length || authors.some((key) => key.startsWith("unknown"))
      || JSON.stringify(authors) !== JSON.stringify([...obligation.authors].sort())) {
      return refuseDischarge("the owed review's recorded patch authors could not all be bound to the subject");
    }
  } else if (owedBefore && (!owedBefore.known || owedBefore.outstanding.length > 0)) {
    if (!owedBefore.known) return refuseDischarge("the run's owed-check debt is unknown (legacy, missing or malformed evidence)");
    const own = owedBefore.outstanding.filter((o) => o.runId === values.record && o.taskId === values.task);
    if (!own.length) return refuseDischarge(`run ${values.record} owes no check for task ${values.task ?? "(no --task)"}`);
    owed = own.filter((o) => o.base === mergeBase && o.head === head);
    if (!owed.length) {
      const events = recordJournal!.read();
      owed = own.filter((o) => integrationMapped(cwd, events, o, mergeBase, head));
      mapping = "integration";
    }
    if (!owed.length) return refuseDischarge(`${mergeBase.slice(0, 12)}..${head.slice(0, 12)} is neither an owed check's exact range nor a validated integration merge of it (ambiguous or rewritten history is refused)`);
  }
  const owedFor = new Map<string, unknown>(); // the definition of the task that each check was waived for
  if (sup) owedFor.set(sup.o.id, sup.waiver?.data.definition);
  if (owed.length && !sup) {
    const waivers = recordEvents!;
    // The evidence is the obligation's own: its task's scope against a baseline this invocation captures.
    if (values.files?.length) return refuseDischarge(`a discharge gates the recorded scope of ${values.task}; --files cannot replace it`);
    if (values.baseline) return refuseDischarge("a discharge captures its own baseline; --baseline cannot supply one");
    for (const o of owed) {
      if (JSON.stringify(files) !== JSON.stringify(o.files)) return refuseDischarge(`check ${o.id} bound another file scope than ${values.task}'s current one`);
      if (!gates.includes(o.gate)) return refuseDischarge(`check ${o.id} requires the ${o.gate} gate, which this invocation skips`);
      if (owedCriteria(acceptance) !== o.criteria) return refuseDischarge(`check ${o.id} bound other acceptance criteria than ${values.task}'s current ones`);
      const waiver = waiverOf(o.id, waivers);
      if (waiver && !decidedOn(waiver, compiledTask, waivers)) return refuseDischarge(`check ${o.id} was waived for ${values.task} before it changed — compile the run's spec as it was then, and run this again`);
      owedFor.set(o.id, waiver?.data.definition);
    }
  }

  if (commands.test === undefined && owed.some(o => o.gate === "test")) {
    return refuseDischarge("the owed test check requires an executable test command");
  }

  // The checkout supplies executable commands. Only the named journal and a bound
  // subject can authorize the historical declaration.
  const history = reviewerKey === undefined ? recordJournal?.read() : recordEvents;
  const historicalIntent = history && recordedTestIntent(history, resolvedTest);
  const start = history?.find(row => row.event === "run-start");
  const merges = history?.filter(row => row.event === "merge");
  const merge = merges?.find(row => row.data.commit === head && (!values.task || row.taskId === values.task));
  const exactTask = values.task && history?.some((row, index) =>
    row.taskId === values.task && row.event === "gate-result"
    && hasUnconfiguredTestProof(row.data) && row.data.subjectHead === head
    && history.slice(0, index).reverse().find(prior => prior.event === "task-dispatch" && prior.taskId === values.task)?.data.base === mergeBase);
  const matchesSubject = exactTask || (merge && (values.task
    ? merge.data.from === mergeBase
    : merge === merges?.at(-1) && start?.data.baseRef === mergeBase))
    || (mapping !== "supersede" && owed.length > 0);
  const testIntent = historicalIntent
    ? historicalIntent.kind === "declared-no-tests" && !matchesSubject ? { kind: "park", reason: "subject" } : historicalIntent
    : { kind: resolvedTest.intent ?? "absent" };
  const testProof = testIntent.kind === "declared-no-tests" ? UNCONFIGURED_PROOF : undefined;

  const notRun: NotRun[] = waiting ? [{ gate: "test", why: neverEnds(waiting) }] : resolvedTest.intent === undefined ? [noTestRan(cwd)]
    : commands.test === undefined && testIntent.kind === "park" && testIntent.reason !== "subject" && testIntent.reason !== "legacy" ? [{ gate: "test", why: `${values.record} ran with another test setting than this project has now, and no test ran here` }]
    // A run of a version that kept no test setting has only what the project says now.
    : resolvedTest.intent === "declared-no-tests" && (!historicalIntent || (testIntent.kind === "park" && testIntent.reason === "legacy")) ? declaredByThisChange(cwd, mergeBase, gitSync) : [];
  const switchedOff = gates.filter((gate) => !enabledByShape(cfg, ruled.shape, gate));
  const leftOut = switchedOff.length ? { switchedOff } : {};
  // Whoever names criteria, or a task that has some, asks for an answer to them. The rest is as with --no-review: said, and no gap.
  if ((values.criteria || (values.task && !values.record)) && switchedOff.includes("acceptance")) notRun.push({ gate: "acceptance", why: `the settings switch it off (gates.byShape.${ruled.shape}), so nobody looked at the criteria. To leave them out: --no-acceptance` });
  // LLM seats only when a semantic gate will run.
  let channels: BillingChannel[] = [];
  let judgeChannels: BillingChannel[] | undefined;
  let reviewModelAuthExclusions: ReturnType<typeof modelAuthExclusions> = [];
  let author: Assignment = HUMAN_AUTHOR;
  let carriedAuthors: string[] = [];
  let recordedAuthorChannels: BillingChannel[] | undefined;
  let fixer: BillingChannel | undefined;
  // v3.0.1: without --author the commits say which agents wrote them, and no model of those makers reviews or judges its own work.
  let writers: Writer[] = [], judgedByMaker = new Set<string>(); // the makers that the commits name, where a judge can be of one
  const adapters = routed?.adapters ?? allAdapters();
  // runGates still resolves a configured adapter even for local oracles, but those
  // oracles never dispatch it. Keep identity checks for explicit agent claims and
  // run-bound evidence; an ordinary deterministic check needs no health probes.
  const localOnly = acceptance.every(item => typeof item !== "string" && (item.oracle === "command" || item.oracle === "test"))
    && !values.record && (!values.author || values.author === "human");
  if ((wantAcceptance && !localOnly) || wantReview || sup) {
    const cachedHealth = readDoctor(fileRoot("doctor.json"));
    if (reviewerKey !== undefined && !cachedHealth) return refuseDischarge("doctor health is unavailable; run tickmarkr doctor --probe");
    if (routed && !cachedHealth) throw new Error("Confirmed doctor evidence missing; no probes authorized.");
    const health = cachedHealth ?? (await probeAll(adapters));
    if (reviewerKey === undefined) {
      const pools = rolePools(cfg, adapters, health);
      judgeChannels = pools.judge;
      channels = pools.review;
      reviewModelAuthExclusions = modelAuthExclusions(cfg, adapters, health);
    } else if (wantAcceptance) {
      judgeChannels = discoverChannels(cfg, adapters, health, "judge");
    }
    const discoveredIdentities = reviewerKey !== undefined ? discoverChannelIdentities(cfg, adapters, health) : undefined;
    // Resolved before either branch so an undiscoverable claim refuses here, ahead of any capture —
    // even where recorded authors bind and the claim is otherwise ignored.
    let claimed: BillingChannel | undefined;
    try {
      claimed = (sup || reviewerKey === undefined) && values.author && values.author !== "human"
        ? authorIdentity(values.author, cfg, adapters, health, discoveredIdentities ?? channels) : undefined;
    } catch (error) {
      if (!sup) throw error;
      return refuseDischarge(`unresolved fixing author: ${(error as Error).message}`);
    }
    if (owed.length) {
      // The run's lifetime patch authors bind the reviewer's exclusions; --author never overrides
      // them. Queue row 624(b): resolve those authors before filtering review candidates.
      recordedAuthorChannels = discoveredIdentities ?? discoverChannelIdentities(cfg, adapters, health);
      carriedAuthors = [...new Set(owed.flatMap((o) => o.authors))];
      if (sup) fixer = claimed ?? HUMAN_CHANNEL;
      if (fixer && reviewerKey === undefined) {
        // Row 339 (D-2181 D5): the declared fixer of owedHead..HEAD JOINS the recorded authors in every exclusion,
        // resolved once here (human is the sentinel channel) and recorded apart from them as fixAuthors.
        const fixKey = channelKey(fixer);
        if (!carriedAuthors.includes(fixKey) || !recordedAuthorChannels.some((c) => channelKey(c) === fixKey)) {
          recordedAuthorChannels = [fixer, ...recordedAuthorChannels.filter((c) => channelKey(c) !== fixKey)];
        }
        if (!channels.some((c) => channelKey(c) === fixKey)) channels = [...channels, fixer];
        carriedAuthors = [...new Set([...carriedAuthors, fixKey])];
      } else if (!sup && values.author) console.error(`verify: --author ${values.author} ignored — ${values.record}'s recorded patch authors (${carriedAuthors.join(", ")}) bind this discharge`);
      let first = recordedAuthorChannels.find((c) => channelKey(c) === carriedAuthors[0]);
      if (reviewerKey !== undefined) {
        // Historical authors need a resolved identity, even when they can no longer run a turn.
        const configured = adapters.flatMap((adapter) => adapter.channels(cfg));
        const identities = recordedAuthorChannels;
        const authorIdentities: BillingChannel[] = [];
        for (const key of carriedAuthors) {
          const identity = identities.find((c) => channelKey(c) === key)
            ?? configured.find((c) => channelKey(c) === key);
          if (!identity || !declaredSeat(owed[0]!, identity)) return refuseDischarge(`unresolved owed author ${key}`);
          authorIdentities.push(identity);
          if (!first || TIER_RANK[identity.tier] > TIER_RANK[first.tier]) first = identity;
        }
        // The fixer joins the independence check. The owed authors still determine the reviewer floor.
        if (fixer && !carriedAuthors.includes(channelKey(fixer))) {
          carriedAuthors.push(channelKey(fixer));
          authorIdentities.push(fixer);
        }
        recordedAuthorChannels = [...identities, ...authorIdentities.filter((c) => !identities.includes(c))];
        const seat = explicitReviewSeat(reviewerKey, cfg, adapters, health, owed[0]!, [ruled, sup?.task ?? compiledTask!], identities, authorIdentities, first!);
        if (typeof seat === "string") return refuseDischarge(`reviewer ${reviewerKey}: ${seat}`);
        channels = [seat];
      }
      if (first) author = { adapter: first.adapter, model: first.model, channel: first.channel, tier: first.tier };
    } else if (claimed) {
      author = { adapter: claimed.adapter, model: claimed.model, channel: claimed.channel, tier: claimed.tier };
      channels = excludeAuthorProvider(channels, claimed);
    } else {
      if (values.author === undefined && !routed) writers = writersOf(cwd, mergeBase, head, gitSync);
      const makers = new Set(writers.flatMap(({ maker }) => maker ?? [])), other = (one: BillingChannel) => !makers.has(modelProvider(one.model, one.vendor));
      channels = [...channels.filter(other), HUMAN_CHANNEL];
      if (makers.size && judgeChannels?.length) {
        judgedByMaker = makers;
        const independent = judgeChannels.filter(other), named = judgeChannels.find((one) => channelKey(one) === channelKey(cfg.judge));
        if (independent.length) {
          judgeChannels = independent;
          // The judge of the settings is taken whatever the pool holds, so another takes its place. One that the settings also forbid stays refused.
          if (named && !other(named)) {
            const [best] = [...independent].sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier] || marginalCostRank(a) - marginalCostRank(b));
            cfg = { ...cfg, judge: { adapter: best!.adapter, model: best!.model } };
          }
        }
      }
    }
    if (routed) {
      // The author is identity evidence, not a second reviewer. Preserve it
      // for the resolver while intersecting the two dispatch pools.
      judgeChannels = judgeChannels?.filter(c => channelKey(c) === routed.judge);
      channels = channels.filter(c => channelKey(c) === routed.reviewer || channelKey(c) === channelKey(author));
      if (!channels.some(c => channelKey(c) === routed.reviewer) || (routed.judge && !judgeChannels?.length)) {
        throw new Error("Confirmed verification seat is no longer eligible.");
      }
    }
    if (wantReview && !channels.some((c) => c.vendor !== "human")) {
      if (routed || owed.length || values.supersede !== undefined) throw new Error("review gate needs at least one authed LLM channel (run `tickmarkr doctor --probe`) — or pass --no-review");
      // The checks that need no model run all the same. What did not run is said, and the answer is not green.
      if (!switchedOff.includes("review")) notRun.push({ gate: "review", why: writers.some(({ maker }) => maker)
        ? `the commits say that ${writers.map(({ name }) => name).join(" and ")} wrote this, and no model of another maker is logged in. Log in to one and run \`tickmarkr doctor --probe\`, name the writer with --author, or pass --local to check without a model`
        : "no model is logged in that may review this. Log in to one and run `tickmarkr doctor --probe`, or pass --local to check without a model" });
      gates = gates.filter((gate) => gate !== "review");
    }
  }

  // Whose model wrote this is known for all of it, or the reviewer can be of the same maker without anybody noticing.
  const unknownWriter = gates.includes("review") && values.author === undefined && owed.length === 0 && !routed && (!writers.length || writers.some(({ maker }) => !maker))
    ? `${writers.length ? `the commits name ${writers.filter(({ maker }) => !maker).map(({ name }) => name).join(" and ")}, but not whose model it used` : "no commit names an agent as its writer"}, so the reviewer can be of the same maker. Name the writer: --author <adapter:model>, or --author human`
    : undefined;
  if (unknownWriter) console.error(`verify: ${unknownWriter}`);

  // Baseline: --baseline file > cached capture for this merge-base > fresh capture on a detached
  // temp worktree of the merge-base (so pre-existing failures on base are forgiven, exactly as a run).
  // Queue row 31 / D-2134: gate-time state lives outside the repo; a validated discharge's durable
  // proof is copied into its run only after the battery's final dirty-worktree check.
  // ponytail: tmpdir means the baseline cache dies on reboot/cleanup — worst case is one re-capture.
  const stateDir = verifyStateDir(cwd);
  requireDiskSpace(stateDir, "verify");
  mkdirSync(stateDir, { recursive: true });
  const deferred: Array<[string, Record<string, unknown>]> = [];

  // T5 (D): only the full suite and its baseline need the repository's runner lease. build/lint
  // (baseline and candidate), evidence, scope and judge ‖ review run first and unleased, so a red
  // there ends verify without queueing behind another worktree's suite. Each command subset keeps
  // its own baseline cache identity; the rows of both phases fold into ONE AND verdict and ONE
  // artifact. With no test command there is no suite to lease: the skipped test row stays up front.
  // (tipTest is a tip-verify command runGates never executes here, so neither subset captures it.)
  const subsetOf = (names: readonly string[]) => Object.fromEntries(Object.entries(commands).filter(([name]) => names.includes(name)));
  const cheapCommands = subsetOf(["build", "lint"]);
  const leased = gates.filter((g) => g === "test" && commands.test !== undefined);
  // The suite's base capture rebuilds first in its own worktree: a suite that reads ignored build
  // outputs (dist/) must meet them at base as the candidate does, or its unchanged failures read as
  // new. So build belongs to the suite subset's capture — and to its cache identity.
  const suiteCommands = leased.length ? subsetOf(["build", "test"]) : {};
  // Queue row 300 / D-2182 (contract V): a detected manifested Vitest suite with no supplied baseline
  // captures no base suite; its gate reads only timing, sourced under contract C inside the lease. See failedAtBase for a red one.
  const manifested = !values.baseline && leased.length > 0 && isVitestTestCommand(commands.test!, cwd);
  const replaced = values.baseline ? undefined : replacedPackages(cwd, mergeBase, noLazy);
  // v2.57.0: the merge-base gets the packages that it names, and this checkout runs with those that are there.
  const old = Object.keys(commands).length ? outdatedIn(cwd) : undefined;
  const first = old && `${old.said}. Run ${old.command}: a check can fail or pass only because of that`;
  if (first) console.error(`verify: ${first}`);
  // A prior verdictless capture is announced before any gate runs, whichever phase will recapture it.
  if (!values.baseline) {
    for (const subset of manifested ? [cheapCommands] : [cheapCommands, suiteCommands]) {
      if (Object.keys(subset).length && existsSync(`${baselineCachePath(cwd, mergeBase, subset, replaced?.key)}.verdictless`)) {
        console.error(`verify: prior baseline recorded no verdict and was not cached; recapturing merge-base ${mergeBase.slice(0, 12)} for ${Object.keys(subset).join(", ")}`);
      }
    }
  }

  /** v2.51.0: the base ran with packages that are installed for the branch. `file` is where the branch replaces one of them. */
  const withOwnPackages = (baseline: Baseline, file: string | undefined): Baseline => file === undefined ? baseline
    : { ...baseline, commands: Object.fromEntries(Object.entries(baseline.commands).map(([name, entry]) => [name, withReplacedPackages(entry, file)])) };

  async function baselineFor(subset: Record<string, string>): Promise<Baseline> {
    if (values.baseline) return JSON.parse(readFileSync(values.baseline, "utf8")) as Baseline;
    const names = Object.keys(subset);
    if (!names.length) return { commands: {} };
    const cachePath = baselineCachePath(cwd, mergeBase, subset, replaced?.key);
    const verdictlessMarker = `${cachePath}.verdictless`;
    mkdirSync(dirname(cachePath), { recursive: true });
    const priors = capturePriors(cachePath, names), filesKey = localFilesKey(cwd, gitSync); // v2.60.0: read each time, as a build of the branch can write these files
    let cached: Baseline | undefined;
    if (existsSync(cachePath)) {
      try {
        cached = JSON.parse(readFileSync(cachePath, "utf8")) as Baseline;
      } catch {
        console.error(`verify: cached baseline at ${cachePath} is unreadable; it will be recaptured`);
      }
      const missing = cached ? verdictlessCommands(cached, subset) : [];
      if (missing.length) {
        console.error(`verify: cached baseline recorded no verdict for ${missing.join(", ")}; it was not reusable and will be recaptured`);
        cached = undefined;
      }
      // OBS-1044: a cached vitest count that is a stdout sum may be inflated by nested runner echo;
      // applying it would manufacture a deficit. Only a manifest-derived count is a floor.
      const stale = cached ? staleFileCountCommands(cached, subset, cwd) : [];
      if (stale.length) {
        console.error(`verify: cached baseline's file count for ${stale.join(", ")} is not manifest-derived; it will be recaptured`);
        cached = undefined;
      }
      const unlisted = cached ? unlistedCommands(cached, subset, cwd) : [];
      if (unlisted.length) {
        console.error(`verify: cached baseline for ${unlisted.join(", ")} was taken by an earlier version, which kept less of what failed; it will be recaptured`);
        cached = undefined;
      }
      // What it forgives, it forgives with the packages that are named.
      if (cached && old?.old && names.some((name) => cached!.commands[name]?.exitCode)) return withOwnPackages(cached, `${OUTDATED}${old.old.lockfile}`);
      const uncompared = cached && cached.packagesCompared !== 3 ? names : [];
      if (uncompared.length) {
        console.error(`verify: cached baseline for ${uncompared.join(", ")} was taken before tickmarkr compared the packages of the branch and the base; it will be recaptured`);
        cached = undefined;
      }
      if (cached && cached.localFiles !== filesKey) {
        console.error(`verify: cached baseline for ${names.join(", ")} was taken with other files that Git does not have, such as .env; it will be recaptured`);
        cached = undefined;
      }
      const made = cached?.missing && names.some((name) => cached!.commands[name]?.exitCode) ? onlyIn(cwd, undefined, cached.missing, gitSync) : undefined;
      if (made) {
        console.error(`verify: cached baseline for ${names.join(", ")} was taken when ${made} was not here; it will be recaptured`);
        cached = undefined;
      }
      if (!cached) rmSync(cachePath, { force: true });
    }
    if (cached) {
      if (!routed) console.error(`verify: reusing cached baseline for ${mergeBase.slice(0, 12)} (${names.join(", ")}${diagnostics ? `: ${cachePath}` : ""})`);
      return withOwnPackages(cached, cached.replacedIn);
    }
    if (!routed) console.error(`verify: capturing baseline at merge-base ${mergeBase.slice(0, 12)} for ${names.join(", ")}${diagnostics ? ` (cached by base, lockfile, command and effective runner hashes at ${cachePath})` : ""}`);
    return atBase(async (baseDir, { replacedIn, incomplete }) => {
      const unfound = new Set<string>();
      const baseline = await captureBaseline(baseDir, subset, { priors, lacks: (output) => {
        const names = missingIn(baseDir, output);
        for (const name of names) if (onlyIn(cwd, undefined, [name], gitSync) === undefined) unfound.add(name);
        return onlyIn(cwd, baseDir, names, gitSync);
      } });
      if (baseline.refusal) return baseline;
      throwIfStopped();
      const missing = verdictlessCommands(baseline, subset);
      if (missing.length) {
        const measurements = Object.fromEntries(missing.map(name => [name, {
          durationMs: baseline.commands[name]?.durationMs, ceilingMs: baseline.commands[name]?.ceilingMs,
        }]));
        writeFileSync(verdictlessMarker, JSON.stringify({ base: mergeBase, commands: missing, measurements }) + "\n");
        rmSync(cachePath, { force: true });
      } else {
        // Once the packages of the base can be installed again, a base that failed without them says more. What old packages say holds for no others.
        if (!old?.old && (!incomplete || Object.values(baseline.commands).every((entry) => !entry.exitCode))) writeFileSync(cachePath, JSON.stringify({ ...baseline, packagesCompared: 3, ...(filesKey === undefined ? {} : { localFiles: filesKey }), ...(unfound.size ? { missing: [...unfound].slice(0, 200) } : {}), ...(replacedIn === undefined ? {} : { replacedIn }) } satisfies Baseline, null, 2));
        rmSync(verdictlessMarker, { force: true });
      }
      return withOwnPackages(baseline, replacedIn);
    });
  }

  /** Runs something in a checkout of the merge-base and removes that checkout. `replacedIn`: the file in which the branch replaces a package that this
   * checkout has only as the branch does. `incomplete`: its own packages could not be installed now. */
  const atBase = <T>(run: (baseDir: string, packages: { replacedIn?: string; incomplete: boolean }) => Promise<T>): Promise<T> => atCommit(mergeBase, run);
  async function atCommit<T>(commit: string, run: (baseDir: string, packages: { replacedIn?: string; incomplete: boolean }) => Promise<T>): Promise<T> {
    // Unleased captures of the SAME checkout overlap, so each owns a unique base worktree and removes
    // only its own. A later sweep requires the matching local Git registration and a clean checkout.
    for (const entry of readdirSync(stateDir)) {
      const owner = /^base-[0-9a-f]{12}-(\d+)-\w{6}$/.exec(entry)?.[1];
      const stale = join(stateDir, entry);
      if (owner && !scratchRefusal(cwd, stale, "verify-base", Number(owner))) {
        await removeWorktree(cwd, stale, { registeredOnly: true });
      }
    }
    requireDiskSpace(stateDir, "baseline");
    const baseDir = mkdtempSync(join(stateDir, `base-${commit.slice(0, 12)}-${process.pid}-`));
    try {
      const added = await addDetachedWorktree(cwd, baseDir, commit);
      if (added.code !== 0) throw new Error(`command failed (${added.code}): git worktree add --detach '${baseDir}' '${commit}'\n${added.stderr || added.stdout}`);
      markScratch(cwd, baseDir, "verify-base", commit);
      // With old packages here nothing of the base is forgiven, so it needs no others.
      const outdated = old?.old && `${OUTDATED}${old.old.lockfile}`, installs = join(stateDir, INSTALLS);
      const provided: Provided = outdated || commit !== mergeBase ? { ok: false, cause: "links", error: "" } : await provide(cwd, baseDir, installerOf(cwd, installs));
      if (!provided.ok && provided.cause !== "links") console.error(`verify: the packages that merge-base ${mergeBase.slice(0, 7)} names cannot be installed, so its tests run with those of this checkout. ${provided.error}`);
      if (!provided.ok && !linkNodeModules(cwd, baseDir, { force: true })) throw new NoPackages(`the checkout of the merge-base has no installed packages: ${(dependencyLinkRefusal(baseDir) ?? "no link can be made").replace(/^.*?(?=tickmarkr could not give)/s, "")}`);
      const own = provided.ok ? provided.installation?.folders ?? [] : [];
      return await run(baseDir, { replacedIn: outdated ?? (replaced && (own.length ? replacedPackages(cwd, mergeBase, noLazy, own) : replaced)?.file), incomplete: outdated !== undefined || (!provided.ok && provided.cause === "environment") });
    } finally {
      await withoutExecutionBudget(() => removeWorktree(cwd, baseDir));
      await removeInstallations(cwd, join(stateDir, INSTALLS));
    }
  }

  /** v2.51.0: which of these tests failed before. A Vitest suite has no recorded base here, so the files with a failed test, and
   * only they, run at the merge-base. Nothing is kept of it: another commit fails in other files. */
  async function failedAtBase(files: readonly string[]): Promise<ManifestForgivenessBaseline | undefined> {
    const command = commands.test!;
    if (values.baseline) {
      const { commands: { test: entry }, provenance } = JSON.parse(readFileSync(values.baseline, "utf8")) as Baseline;
      if (entry?.recordedTests || entry?.stoppedEarly) return { entry, provenance };
      console.error("verify: the given baseline names no failed tests of this suite, so every failed test counts as new");
      return undefined;
    }
    if (!files.length) return undefined;
    return atBase(async (baseDir, { replacedIn }) => {
      if (replacedIn !== undefined) return { entry: { fingerprints: [], replacedPackages: replacedIn } };
      const there = files.filter((file) => existsSync(join(baseDir, file)));
      if (!there.length) return undefined;
      console.error(`verify: a test failed in ${files.length === 1 ? files[0] : `${files.length} files`}; running ${files.length === 1 ? "it" : there.length === files.length ? "them" : `the ${there.length} that exist there`} at merge-base ${mergeBase.slice(0, 12)} to see what failed before`);
      // The project's own script can name files or a folder too, and Vitest runs those as well unless they are left out.
      const named = testCommandForFiles(command, there, baseDir);
      const others = (await captureTestManifest(named, baseDir) ?? []).filter((file) => !there.includes(file));
      const { commands: { test: entry }, refusal } = await captureBaseline(baseDir, { ...suiteCommands,
        test: (others.length ? singleForkRetryCommand(command, baseDir, there, others) : named) + withoutCoverage(command, baseDir) + withoutBail(command, baseDir) },
      { lacks: (output) => missingHere(cwd, baseDir, output, gitSync) });
      throwIfStopped();
      if (refusal || !entry || (!entry.stoppedEarly && (entry.exitCode === undefined || (entry.exitCode !== 0 && !entry.recordedTests)))) {
        console.error("verify: the merge-base gave no clear result for that, so every failed test counts as new");
        return undefined;
      }
      // The entry answers for these files of the suite's own command.
      return { entry: { ...entry, commandIdentity: commandIdentity(command), fileCount: undefined, missedLimits: undefined } };
    });
  }

  /** v3.1.0: what the commit did to the tests that were there before. Nothing here fails a check, and a fault of its own is only told. */
  let oldTests: OldTests | undefined, takenOut: Omit<TakenOut, "before" | "named"> | undefined, looked = false;
  async function lookAtOldTests(command: string): Promise<void> {
    let before: string | undefined, named: TakenOut["named"];
    const run = (cmd: string, dir: string) => reachesVitest(command, dir) || (before !== undefined && reachesVitest(before, dir)) ? shell(cmd, dir, DEFAULT_SHELL_TIMEOUT_MS, false, { env: manifestChildEnv(dir) }) : sh(cmd, dir);
    try {
      const out = values.test === undefined ? await testsTakenOut({ repo: cwd, mergeBase, head, command, at: atCommit,
        before: (dir) => resolveTestIntent(dir, loadConfigWithMode(dir).cfg).commands.test }) : undefined;
      if (out && (out.replaced !== undefined || out.unlisted || out.edited || out.files.length)) { const { before: _command, named: _pattern, ...what } = out; takenOut = what; }
      [before, named] = [out?.before, out?.named];
    } catch (error) {
      throwIfStopped();
      console.error(`verify: cannot compare which tests run with those before this change: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
    }
    try {
      oldTests = takenOut?.nothing ? undefined : await runOldTests({ repo: cwd, mergeBase, head, command, before, named, build: commands.build, run, at: atCommit, say: (line) => { if (!routed) console.error(`verify: ${line}`); } });
    } catch (error) {
      throwIfStopped();
      oldTests = { ran: 0, failed: [], unread: [], none: redactGateOutput((error instanceof Error ? error.message : String(error)).split("\n")[0]!, process.env, command) };
    }
    throwIfStopped();
    looked = true;
  }

  let explicitReviewMissed = false;
  const reviewResult = (row: GateResult): GateResult => {
    if (reviewerKey === undefined || row.gate !== "review" || !row.pass) return row;
    const duration = row.meta?.seatDurationMs;
    // The shared review gate can parse an approving object written before the process timed out.
    // Its seat clock encloses the timeout, so require a completed review within the live ceiling.
    if (typeof duration === "number" && duration >= cfg.review.timeoutMs) {
      return { ...row, pass: false, details: `explicit reviewer exceeded the review timeout (${cfg.review.timeoutMs} ms)\n${row.details}` };
    }
    if (row.meta?.reviewer === reviewerKey && !explicitReviewMissed) return row;
    return { ...row, pass: false, details: `explicit reviewer did not return a passing verdict on its first invocation\n${row.details}` };
  };
  const gateRun = async (phaseGates: GateName[], baseline: Baseline): Promise<GateResult[]> => (await runGates({ ...ruled, gates: phaseGates }, {
    worktree: cwd, baseRef: mergeBase,
    result: { ok: true, summary: "standalone verify — no worker claims to trust", deviations: [], raw: "" },
    author, authorChannels: recordedAuthorChannels, ...(carriedAuthors.length ? { carriedAuthors } : {}), commands, baseline, channels, modelAuthExclusions: reviewModelAuthExclusions, ...(judgeChannels ? { judgeChannels } : {}), adapters, cfg,
    evidence: options.evidence,
    verificationScope: "standalone", ...(old?.old ? { installed: old.said } : {}), ...(manifested || values.baseline ? { baseTests: failedAtBase } : {}), testProof, artifactDir, stateDir: stage.stateDir,
    ...(reviewerKey !== undefined ? { reviewHead: head } : {}),
    onGate: async (e) => {
      throwIfStopped(); // before a stopped gate is announced as red
      // Every gate boundary re-validates (and latches) the subject: see subjectChange below.
      if (e.phase !== "note") {
        const changed = await subjectChange();
        if (reviewerKey !== undefined && changed && e.phase === "start") throw new Error(refusedSubject(changed));
      }
      if (e.phase === "start") {
        if (diagnostics) console.error(`verify: → ${e.gate} (${e.index}/${e.total})`);
      } else if (e.phase === "note") {
        if (reviewerKey !== undefined && e.gate === "review" && e.name === "review-no-verdict") explicitReviewMissed = true;
        if (routed || (!diagnostics && ["build-receipt", "gate-reused-verdict", "test-cost", "review-pick"].includes(e.name))) return;
        console.error(`verify: note ${e.gate} ${e.name} ${JSON.stringify(e.payload)}`);
      } else if (diagnostics) {
        const result = reviewResult(e.result);
        console.error(`verify: ${result.meta?.skipped === true ? "·" : result.pass ? "✓" : "✗"} ${result.gate} — ${result.details.split("\n")[0] ?? ""}`);
      }
    },
  })).results.map(reviewResult);
  const complete = (rows: GateResult[], expected: GateName[]) =>
    phaseSatisfied(rows, expected.filter(gate => enabledByShape(cfg, ruled.shape, gate)));

  const cheapBaseline = await baselineFor(cheapCommands);
  if (cheapBaseline.refusal) return { out: cheapBaseline.refusal, code: 1 };
  // Unleased verifies of one checkout can start in the same millisecond: the timestamp only orders
  // the directories, the exclusive suffix makes each invocation's artifact its own.
  const artifactDir = mkdtempSync(join(stateDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-`));
  const subjectChange = watchSubject(head, capturedWitness, {
    head: () => ownGitOk("git rev-parse HEAD", cwd, noLazy).then(out => out.trim(), () => undefined),
    witness: () => headWitness(cwd, noLazy), dirt: candidateDirt,
  });
  const stage = stageVerdicts(stateRoot, artifactDir, head, subjectChange);
  const cheapGates = gates.filter((g) => !leased.includes(g));
  let results: GateResult[] = [];
  let packageReason: string | undefined;
  try {
    const changedBefore = await subjectChange();
    results = changedBefore
      ? [{ gate: cheapGates[0]!, pass: false, details: refusedSubject(changedBefore), meta: { subjectChanged: changedBefore } }]
      : await gateRun(cheapGates, cheapBaseline);
    if (waiting) results = results.map((row) => row.gate === "test" && row.meta?.skipped === true ? { ...row, details: `${waiting.says} never ends by itself — not started`, meta: { ...row.meta, outcome: { kind: "skipped", reason: "the test command never ends by itself" } } } : row);
    // Latch a change before the leased phase. The final boundary withdraws all affected rows.
    const changedBetween = await subjectChange();

    if (leased.length && !changedBetween && (complete(results, cheapGates) || (results.some(unseated) && complete(results.filter((row) => !unseated(row)), cheapGates.filter((gate) => !results.some((row) => row.gate === gate && unseated(row))))))) {
      // ...and the suite must measure those same bytes: its green may only join the AND verdict if they still hold.
      const refused = (why: string) => `refusing the suite verdict: the candidate changed between semantic completion and suite completion, so no one subject carries every gate — ${why}`;
      // OBS-1042: one runner root per repository across every linked worktree — the suite baseline and
      // the candidate suite run under a reservation keyed on the common git dir; a waiter says who holds it.
      const suite = await withRepositoryLease(cwd, async (): Promise<GateResult[]> => {
        const before = await subjectChange();
        if (before) return [{ gate: "test", pass: false, details: refused(before), meta: { subjectChanged: before } }];
        let rows: GateResult[];
        if (manifested) {
          // Contract C resolves here, inside the reservation, immediately before the candidate job.
          const cachePath = baselineCachePath(cwd, mergeBase, suiteCommands);
          const ceiling = resolveManifestedCeiling(cachePath, suiteCommands, cwd);
          if (!routed) console.error(ceilingLine(ceiling));
          rows = (await gateRun(leased, manifestedBaseline(ceiling))).map((row) => manifestedRow(row, ceiling, cachePath, mergeBase));
        } else {
          const baseline = await baselineFor(suiteCommands).catch((error: unknown): Baseline => { if (error instanceof NoPackages) return { commands: {}, refusal: error.message }; throw error; });
          // The earlier gates already answered: a refused suite baseline is the test gate's red, and it
          // joins their rows in the one verdict and artifact rather than discarding them.
          if (baseline.refusal) return [{ gate: "test", pass: false, details: baseline.refusal, meta: { infra: true, classification: "infra", retryable: false, kind: "workspace-dependency" } }];
          rows = await gateRun(leased, baseline);
        }
        if (commands.test !== undefined && !values.record && !routed && !values.baseline && rows.every((row) => gateVerdict(row) === "PASS")) await lookAtOldTests(commands.test);
        if (!values.record && !notRun.some(({ gate }) => gate === "test")
            && !oldTestsNotRun(false, looked, oldTests, takenOut).length
            && !ranNoTest(rows, commands.test, cwd).length && !hidFailure(rows, commands.test, cwd).length) {
          packageReason = await untestedPackages({ cwd, head, mergeBase, command: commands.test, rows: [...results, ...rows], explicit: values.test !== undefined });
        }
        const after = await subjectChange();
        return after ? rows.map((r) => ({ ...r, pass: false, details: `${refused(after)}\n${r.details}`, meta: { ...r.meta, subjectChanged: after } })) : rows;
      }, {
        signal: executionSignal(),
        orphanBoundMs: REPOSITORY_LEASE_ORPHAN_BOUND_MS, waitRepeatMs: REPOSITORY_LEASE_WAIT_REPEAT_MS,
        onWait: (holder, blockers) => {
          console.error(`verify: waiting for the repository's runner lease ${describeLeaseWait(holder, blockers)}`);
          const wait = { holderPid: holder.pid, holderCwd: holder.cwd, ...(blockers ? { blockers } : {}), ...overlayEvidence };
          // Row 339 (D-2181 D5): a supersede's audit rows wait for its closure; a refusal leaves the journal byte-identical.
          if (sup || reviewerKey !== undefined || (verifyOverlay && owed.length)) deferred.push(["suite-wait", wait]);
          else recordJournal?.append("suite-wait", values.task ?? "VERIFY", wait);
        },
      }).catch((error: unknown): GateResult[] => {
        if (!(error instanceof LeaseOrphanTimeout)) throw error;
        return [{ gate: "test", ...leaseOrphanFailure(error) }];
      });
      results = [...results, ...suite].sort((a, b) => GATE_NAMES.indexOf(a.gate as GateName) - GATE_NAMES.indexOf(b.gate as GateName));
    }
    pastStopping(); // row 607: a stop before this publishes nothing, for a stopped gate's row is no verdict
  } catch (error) {
    stage.discard();
    throw error;
  }

  // The last boundary. A change latched anywhere above refuses every row (so nothing is discharged) and
  // publishes nothing; otherwise every gate answered for `head` on a clean tree, and this invocation's
  // fresh verdicts are published, stamped with the subject they were validated against.
  const final = await stage.finish(results);
  results = final.rows;
  notRun.push(...results.filter(unseated).map((row): NotRun => ({ gate: row.gate as GateName, why: row.details.trimEnd().split("\n").at(-1)! })));
  const [noTest, hidden] = values.record || final.changed ? [[], []] : [ranNoTest(results, commands.test, cwd), hidFailure(results, commands.test, cwd)];
  notRun.push(...requiredButNotRun(required, results, switchedOff).filter(({ gate }) => !notRun.some((one) => one.gate === gate)));
  if (!final.changed) notRun.push(...oldTestsNotRun(asks.includes(OLD_TESTS), looked || results.some((row) => gateVerdict(row) === "FAIL"), oldTests, takenOut).filter(({ gate }) => !notRun.some((one) => one.gate === gate)));
  notRun.push(...[...noTest, ...hidden].filter(({ gate }) => !notRun.some((one) => one.gate === gate)));
  if (packageReason && !final.changed && !notRun.some(({ gate }) => gate === "test")) notRun.push({ gate: "test", why: packageReason });
  const aboutOldTests = { ...(oldTests ? { oldTests } : {}), ...(takenOut ? { takenOut } : {}) };
  const ofMaker = (judge: unknown) => { const seat = [...judgeChannels ?? [], ...adapters.flatMap((adapter) => adapter.channels(cfg))].find((one) => channelKey(one) === judge); return seat !== undefined && judgedByMaker.has(modelProvider(seat.model, seat.vendor)); };
  if (judgedByMaker.size) results = results.map((row) => row.gate === "acceptance" && row.meta?.judge !== undefined && ofMaker(row.meta.judge) ? { ...row, meta: { ...row.meta, judgeIndependent: false } } : row);
  const answer = answerOf(results, complete(results, gates), !!final.changed, notRun), green = answer === "GREEN";
  const reviewRows = results.filter((result) => result.gate === "review");
  const reviewFindings = reviewRows.flatMap((result) => result.details.split("\n").flatMap((line) => {
    const match = /^- \[([^\]]+)\] (.*)$/.exec(line);
    return match ? [{ classification: match[1], note: match[2], reviewer: result.meta?.reviewer }] : [];
  }));
  const artifactPath = join(artifactDir, "verify-results.json");
  // `criteria` is the digest of the acceptance this invocation measured: a discharge's fold binds it.
  const fixAuthors = fixer ? [{ key: channelKey(fixer), vendor: fixer.vendor }] : undefined;
  const gateRows = results.map(r => isUnconfiguredProof(r.meta?.testProof)
    ? { gate: r.gate, details: r.details, meta: { testProof: UNCONFIGURED_PROOF } } : r);
  const testDisposition = {
    testIntent,
    ...(recordJournal ? { runId: recordJournal.runId } : {}),
    ...(gateRows.some(r => isUnconfiguredProof(r.meta?.testProof)) ? { testProof } : {}),
  };
  const artifactBytes = Buffer.from(JSON.stringify({ ...testDisposition, base: baseTip, head, mergeBase, verdict: answer, green, notRun, ...aboutOldTests, ...leftOut, ...(writers.length ? { writers } : {}), files, criteria: owedCriteria(acceptance), gateRows, reviewFindings,
    ...(fixAuthors ? { fixAuthors } : {}), ...overlayEvidence }, null, 2) + "\n");
  let artifactSha256: string | null = null;
  let artifactAvailability: "available" | "capture-failed" = "capture-failed";
  try {
    writeFileSync(artifactPath, artifactBytes, { flag: "wx" });
    artifactSha256 = createHash("sha256").update(artifactBytes).digest("hex");
    artifactAvailability = "available";
    if (diagnostics) console.error(`verify: artifacts written to ${artifactPath}`);
  } catch {
    console.error(`verify: evidence capture failed for ${artifactPath}`);
  }
  const review = reviewRows.at(-1);
  let recordedArtifactPath = artifactPath;
  // C1: ONE discharge row names what the fold re-reads — the artifact by hash, the range mapping, the
  // criteria and each resolved channel — and it is appended only when the fold, the single decider,
  // already accepts it: verify never writes a proof that would turn known debt into unknown debt.
  let dischargeRefusal: string | undefined;
  let priorClosure = false;
  /** Set when a check has another waiver now than the one this invocation read. */
  const waivedAgain = (events: readonly JournalEvent[]) => owed.some(({ id }) => (sup ? JSON.stringify(waiverOf(id, events)) !== JSON.stringify(sup.waiver)
    : waiverOf(id, events)?.data.definition !== owedFor.get(id))) ? `the check was waived again since, so run ${sup ? "supersede" : "this"} again` : undefined;
  let published = false;
  if (recordJournal && owed.length) {
    const facts = (key: string) => channels.find((c) => channelKey(c) === key);
    const reviewer = typeof review?.meta?.reviewer === "string" ? facts(review.meta.reviewer) : undefined;
    // A supersede keeps the original authors' proof intact; its fixer rides apart, as fixAuthors.
    const authorChannels = (sup ? sup.o.authors : carriedAuthors)
      .map((key) => recordedAuthorChannels?.find((c) => channelKey(c) === key))
      .filter((c): c is BillingChannel => c !== undefined);
    const data = {
      ids: owed.map((o) => o.id), gates: owed.map((o) => o.gate), mapping, mergeBase, head, criteria: owedCriteria(acceptance),
      ...(mapping === "integration" ? { patch: owed[0]!.patch } : {}),
      artifactPath, artifactSha256,
      ...(reviewer ? { reviewer: { key: channelKey(reviewer), vendor: reviewer.vendor } } : {}),
      authorChannels: authorChannels.map((c) => ({ key: channelKey(c), vendor: c.vendor })),
      ...(fixAuthors ? { fixAuthors } : {}),
      definitions: Object.fromEntries([...owedFor].map(([id, definition]) => [id, definition ?? null])),
      ...overlayEvidence,
    };
    const event = sup ? OWED_SUPERSEDE_EVENT : OWED_DISCHARGE_EVENT;
    const closes = (fold: OwedFold) => owed.every((o) => sup ? fold.superseded?.some((c) => c.id === o.id) : fold.discharged.includes(o.id));
    const candidate = green && artifactAvailability === "available"
      ? foldOwedChecks([...recordJournal.read(), { ts: new Date().toISOString(), event, taskId: values.task, data }], cwd)
      : undefined;
    if (!green) dischargeRefusal = "the verdict is not green";
    else if (!candidate) dischargeRefusal = "the results artifact is unavailable";
    else if (waivedAgain(recordJournal.read())) dischargeRefusal = waivedAgain(recordJournal.read());
    else if (!candidate.known || !closes(candidate)) dischargeRefusal = candidate.unknown.at(-1)?.reason ?? `the proof does not ${sup ? "supersede" : "discharge"} the check`;
    else {
      // Queue row 31 / D-2134: validate before writing under the run, then retain the exact bytes.
      // Exclusive creation accepts an identical existing proof, never overwrites different bytes.
      const relativePath = join("discharges", `${artifactSha256}.json`);
      const durablePath = join(recordJournal.dir, relativePath);
      try {
        mkdirSync(dirname(durablePath), { recursive: true });
        try {
          writeFileSync(durablePath, artifactBytes, { flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (!readFileSync(durablePath).equals(artifactBytes)) throw new Error("existing durable proof has different bytes");
        }
      } catch {
        dischargeRefusal = "durable results artifact unavailable or has different bytes";
      }
      if (!dischargeRefusal && sup) {
        const publish = () => {
          // Row 339 (D-2181 D5): re-read the current fold before publishing. A prior invocation's closure is returned,
          // never duplicated; a stale obligation or a durable proof the fold refuses publishes nothing.
          const current = recordJournal.read();
          const now = foldOwedChecks(current, cwd);
          const row = { ts: new Date().toISOString(), event, taskId: values.task, data: { ...data, artifactPath: relativePath } };
          if (now.superseded?.some((c) => c.id === sup.o.id) || now.discharged.includes(sup.o.id)) priorClosure = true;
          else if (!now.known || !now.outstanding.some((o) => o.id === sup.o.id)) dischargeRefusal = "stale final reread: the check is no longer known outstanding";
          else if (waivedAgain(current)) dischargeRefusal = `stale final reread: ${waivedAgain(current)}`;
          else if (!closes(foldOwedChecks([...current, row], cwd))) dischargeRefusal = "the durable proof does not supersede the check";
          // An interrupted earlier append left an incomplete last line: this closure would join it and read as torn, so
          // the re-run the publication boundary promises refuses here instead of publishing into it.
          else if (readFileSync(join(recordJournal.dir, "journal.jsonl")).at(-1) !== 0x0a) {
            dischargeRefusal = "the run journal ends in an incomplete line left by an interrupted append (readers ignore it); remove that line, then re-run";
          }
          else {
            recordedArtifactPath = relativePath;
            // The publication boundary: every refusal was decided above; from this append on, verify() answers a throw.
            onPublish(sup.o.id);
            published = true;
            recordJournal.append(OWED_SUPERSEDE_EVENT, values.task, row.data);
          }
        };
        if (verifyOverlay) withApprovalRecoveryLock(stateRoot, recordJournal.runId, publish);
        else publish();
      } else if (!dischargeRefusal && (reviewerKey !== undefined || verifyOverlay)) {
        withApprovalRecoveryLock(stateRoot, recordJournal.runId, () => {
          const current = recordJournal.read();
          const now = foldOwedChecks(current, cwd);
          const row = { ts: new Date().toISOString(), event, taskId: values.task, data: { ...data, artifactPath: relativePath } };
          const currentChecks = reviewerKey !== undefined ? exactReviews(now) : now.outstanding;
          const unchanged = owed.every((o) => currentChecks.some((c) => JSON.stringify(c) === JSON.stringify(o)));
          if (now.known && (closes(now) || (verifyOverlay && owed.every((o) => now.discharged.includes(o.id) || now.superseded?.some((c) => c.id === o.id))))) priorClosure = true;
          else if (!now.known || !unchanged || (reviewerKey !== undefined && currentChecks.length !== 1)) dischargeRefusal =
            reviewerKey !== undefined ? "the owed review changed before publication" : "the owed check changed before publication";
          else if (!closes(foldOwedChecks([...current, row], cwd))) dischargeRefusal = "the durable proof does not discharge the owed review";
          else if (readFileSync(join(recordJournal.dir, "journal.jsonl")).at(-1) !== 0x0a) dischargeRefusal = "the run journal ends in an incomplete line";
          else {
            recordedArtifactPath = relativePath;
            onPublish(owed[0]!.id);
            recordJournal.append(OWED_DISCHARGE_EVENT, values.task, row.data);
          }
        });
      } else if (!dischargeRefusal) {
        recordedArtifactPath = relativePath;
        recordJournal.append(OWED_DISCHARGE_EVENT, values.task, { ...data, artifactPath: recordedArtifactPath });
      }
    }
  }
  const finalEvents = recordJournal?.read();
  const owedAfter = finalEvents ? foldOwedChecks(finalEvents, cwd) : undefined;
  if (finalEvents && !sup && !dischargeRefusal) dischargeRefusal = waivedAgain(finalEvents);
  if (verifyOverlay && priorClosure && owedAfter && owed.length) {
    const id = owed[0]!.id;
    const original = owedAfter.superseded?.find((c) => c.id === id);
    return closed(owedAfter, id, finalEvents!, `verify --record: check ${id} was closed by an earlier invocation — ${original ? "superseded" : "discharged"}; nothing appended`, original);
  }
  const code = dischargeRefusal ? 2 : EXIT_CODES[answer];
  // Row 339 (D-2181 D5): a scope-red supersede names the owed endpoints and the owed-head-branch recipe.
  const scopeRed = results.some((r) => r.gate === "scope" && !r.pass);
  const closure = sup && !dischargeRefusal ? owedAfter?.superseded?.find((c) => c.id === sup.o.id) : undefined;
  // A completed append whose re-read folds no closure (a torn earlier line swallowed it) is no answer either way.
  if (sup && published && !closure) return publicationUncertain(sup.o.id, "the re-read journal folds no closure for it", values.json);
  const supLines = !sup ? [] : dischargeRefusal ? (scopeRed ? supersedeRecipe(sup.o, values.author!) : [])
    : closure ? [`superseded ${closure.id}${priorClosure ? " (closed by an earlier invocation; nothing appended)" : ""} — closed from fixing head ${closure.head} (verify record ${closure.artifactPath} sha256 ${closure.artifactSha256})`]
    : priorClosure ? [`check ${sup.o.id} was closed by an earlier invocation — discharged; nothing appended`] : [];
  const owedLines = owedAfter && (owed.length || owedAfter.acceptedRisk.length || !owedAfter.known)
    ? [...(dischargeRefusal ? [`verify --record refused ${sup ? "supersede" : "discharge"}: ${dischargeRefusal}`] : []), ...supLines, debtLine(owedAfter)] : [];
  // Row 339 (D-2181 D5): a supersede's audit rows follow its published closure, after the closure fold above is read.
  // They are appended AFTER the publication boundary, so an error writing one is the boundary's answer (verify()
  // returns publicationUncertain: nonzero, the closure may already be recorded), never a refusal and never exit 0.
  if (closure && !priorClosure) for (const [name, wait] of deferred) recordJournal!.append(name, values.task!, wait);
  const explicitClosure = exactReviewNomination && !dischargeRefusal && !priorClosure;
  if (explicitClosure && (!owedAfter?.known || !owedAfter.discharged.includes(owed[0]!.id))) {
    throw new Error("journal reread did not confirm the discharge");
  }
  if (explicitClosure) for (const [name, wait] of deferred) recordJournal!.append(name, values.task!, wait);
  if (verifyOverlay && !sup && reviewerKey === undefined && owed.length && !dischargeRefusal) {
    for (const [name, wait] of deferred) recordJournal!.append(name, values.task ?? "VERIFY", wait);
  }
  if (recordJournal && review && (sup ? closure && !priorClosure : reviewerKey === undefined || explicitClosure)) {
    recordJournal.append("review-leg2", values.task ?? "VERIFY", {
      base: baseTip, head, mergeBase, author: channelKey(author), artifactPath: recordedArtifactPath, artifactSha256, artifactAvailability,
      ...review,
      ...overlayEvidence,
    });
  }
  // A1 (D-787/D-789): one bounded launchservicesd identity read AFTER the verdict is final, so a suite
  // that restarted the daemon is caught and the verdict, exit code and retries never depend on it.
  // It rides the doctor.json verify read; with none there it creates no state file.
  const doctorRoot = fileRoot("doctor.json");
  const priorDoctor = !routed && reviewerKey === undefined ? readDoctor(doctorRoot) : null;
  const launchServices = priorDoctor ? await recordLaunchServices(priorDoctor, priorDoctor) : undefined;
  if (launchServices && launchServices.health !== priorDoctor) {
    // Evidence only, not a probe: keep doctor.json's mtime (the auth-cache freshness signal, doctorAgeMs),
    // and a failed write is an advisory diagnostic — the verdict below is returned regardless.
    const doctorFile = join(doctorRoot, ".tickmarkr", "doctor.json");
    try {
      const { atime, mtime } = statSync(doctorFile);
      writeDoctor(doctorRoot, launchServices.health);
      utimesSync(doctorFile, atime, mtime);
    } catch (e) {
      console.error(`verify: launchservicesd evidence not persisted (${e instanceof Error ? e.message : String(e)}) (advisory — verdict unchanged)`);
    }
  }
  if (launchServices?.line) console.error(`verify: ${launchServices.line}`);
  if (values.json) {
    return { out: JSON.stringify({ ...testDisposition, base: baseTip, head, mergeBase, verdict: answer, green, notRun, ...aboutOldTests, ...leftOut, ...(writers.length ? { writers } : {}), artifactPath, artifactSha256, artifactAvailability, results: gateRows, ...overlayEvidence,
      ...(owedAfter && owedLines.length ? { owed: sup
        ? { debt: owedAfter.debt, discharged: priorClosure && !closure ? [sup.o.id] : [], superseded: closure ? [closure] : [], ...(dischargeRefusal ? { refused: dischargeRefusal } : {}), ...(supLines.length && dischargeRefusal ? { recover: supLines } : {}) }
        : { debt: owedAfter.debt, discharged: dischargeRefusal ? [] : owed.map((o) => o.id), ...(dischargeRefusal ? { refused: dischargeRefusal } : {}) } } : {}),
    }, null, 2), code };
  }
  const lines = verifySummary(results, {
    answer, notRun, range: `${mergeBase.slice(0, 12)}..${head.slice(0, 12)}`,
    artifact: artifactAvailability === "available" ? artifactPath : undefined,
    verbose: values.verbose, gates, recordRefused: !!dischargeRefusal,
    disabledAcceptance: values["no-acceptance"], first, reviewAsked: wantReview, switchedOff, writers, unknownWriter, oldTests, takenOut, noTestRan: noTest.length > 0, failureHidden: hidden.length > 0,
  });
  if (configOverlay) lines.push(overlayLine(configOverlay));
  // A passing battery does not mean the requested proof was recorded. Lead with
  // the refusal and current debt rather than a successful invocation headline.
  return { out: (dischargeRefusal ? [...owedLines, ...lines] : [...lines, ...owedLines]).join("\n"), code };
}
