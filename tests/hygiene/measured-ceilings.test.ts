import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { createVitestConfig } from "../../vitest.config.js";

/**
 * Queue row 508 (a) (D-2187 add.395, add.403), observer ruling R15 (add.481).
 * The pin reads a closed table of forms for the measured titles below.
 *
 * 1. Names: test, it and describe may each be declared once, as an unaliased Vitest named value import.
 * 2. Registration: bare test or it calls as statements at module level or directly in an accepted
 *    describe callback, at any depth. An accepted describe takes a string literal and an inline
 *    function, optionally followed by a decimal integer timeout.
 * 3. Title: a string literal or a template literal without substitutions.
 * 4. Arguments: (title, function), (title, function, timeout) or (title, options, function).
 *    The function is an inline arrow or function expression. A timeout is a decimal integer literal
 *    with optional digit separators. Inline options have exactly one property with the identifier
 *    key timeout and a decimal integer literal value.
 * 5. Once: exactly one accepted registration with that title and no other call anywhere in the file
 *    whose first argument is a string or no-substitution template literal with that title.
 * 6. File: no identifier or whole string literal reads only, setConfig or resetConfig.
 *
 * Check the declared timeout, falling back to the nearest enclosing describe's timeout, the
 * file's leaf ceiling and then its project default.
 * It must be at least ten times the measurement and at most 2,147,483,647 ms. Runtime-generated titles
 * and runtime changes outside these six forms, including effects of imported helpers, are outside
 * the pin's claim. Add a form to the table with passing and failing probes before supporting it.
 */

const ROOT = join(__dirname, "..", "..");

interface Measured { file: string; title: string; ms: number }

const REVIEW_RETRY = "tests/gates/review-retry.test.ts";
const FLEET_AND_GATES = "tests/run/daemon/fleet-and-gates.test.ts";
const PROCESS_LIVENESS = "tests/run/process-liveness.test.ts";
const CI_SHARDED = "tests/scripts/ci-sharded.test.ts";
const GRADE_CI = "tests/scripts/grade-ci.test.ts";
const TEST_MANIFEST = "tests/gates/test-manifest.test.ts";
const ROW_508_SUITES = new Set<string>([FLEET_AND_GATES, PROCESS_LIVENESS, CI_SHARDED]);

const MEASURED: readonly Measured[] = [
  {
    file: GRADE_CI,
    title: "public CI invocation forms derive candidate-tree file and project contracts through the production wrapper so an incomplete set or a never-started built-cli project stays RED while complete RPC-only exit one keeps its narrow exception",
    // R329: slowest of five runs alone and five alongside a fork-4 suite, rounded up to a millisecond.
    ms: 13_981,
  },
  {
    file: REVIEW_RETRY,
    title: "runGates keeps a reviewer after two checkout-proof timeouts and after two ordinary launch failures, relaunching it once per round, while both pairs remain fail-closed",
    ms: 17_800,
  },
  {
    file: REVIEW_RETRY,
    title: "test: a second review round and the retry after an unparseable verdict each seat a reviewer whose tier is at or above the prior reviewer's tier and the row's meta names the resolved floor and its cause, so a retry that drops to a lower tier fails",
    ms: 4_622,
  },
  {
    file: REVIEW_RETRY,
    title: "test: production review plus resumed repair renders each current material exactly once under explicit resolved or deferred anchor dispositions versus retaining ambiguous findings as open, so duplicated stale prose or an outstanding retired anchor fails",
    ms: 6_141,
  },
  // Isolated coverage at fork cap 4. Keep the published 55,247 ms for daemon demotion.
  {
    file: FLEET_AND_GATES,
    title: "approving review re-runs an unapproved failed acceptance sibling and cannot merge it",
    ms: 3_786,
  },
  {
    file: FLEET_AND_GATES,
    title: "approving acceptance after a selected-only screen forces a full test gate before merge",
    ms: 3_443,
  },
  {
    file: FLEET_AND_GATES,
    title: "SPEND-02: usage accumulates across a failed+passing attempt (sum + meteredAttempts)",
    ms: 2_917,
  },
  {
    file: FLEET_AND_GATES,
    title: "HARD-08: daemon fails a task whose worker edits out of scope and declares it",
    ms: 4_095,
  },
  {
    file: FLEET_AND_GATES,
    title: "SPEND-02: a parked (ladder-exhausted) task carries accumulated usage on its park row",
    ms: 4_748,
  },
  {
    file: FLEET_AND_GATES,
    title: "HYG-09: consult pane closes when its verdict is read, before the next attempt dispatches",
    ms: 5_160,
  },
  {
    file: FLEET_AND_GATES,
    title: "HYG-09: done means gone — a merged task's worker pane closes on done, exactly once",
    ms: 3_446,
  },
  {
    file: FLEET_AND_GATES,
    title: "HYG-09: close only what you own — task A's done-close never closes task B's slot",
    ms: 4_277,
  },
  {
    file: FLEET_AND_GATES,
    title: "HYG-09: a superseded worker closes before its replacement launches",
    ms: 2_740,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: a narrator placement failure journals a watch-placement-failed event carrying the thrown message while a driver without a narrator journals nothing so a failed and a never-attempted board are no longer byte-identical in the journal",
    ms: 4_199,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: merge treats a review verdict of pass false with skipped true as non-failure and the task can merge",
    ms: 4_546,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: a planted red in a file only the tip command runs merges the task green and fails the tip verify naming the test gate, while the same red under a config without a tip command fails the task's own gate, so a seam that narrows the tip to the task command fails",
    ms: 10_387,
  },
  {
    file: FLEET_AND_GATES,
    title: "removing tipTest before resuming fails tip verify against recorded tipTest rather than substituting task command",
    ms: 3_401,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: a fresh run journals baseline-start then run-start then the first task-dispatch before the baseline capture completes, and a resume reads the persisted baseline with no capture, so a run whose first dispatch waits for the capture to end fails",
    ms: 4_714,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: a task whose worker finishes before the capture completes waits at its first gate with a baseline-wait row and runs no gate command before the capture ends, while a task reaching its gates after the capture journals no wait, so a battery that runs against an absent baseline fails",
    ms: 4_150,
  },
  {
    file: FLEET_AND_GATES,
    title: "test: a capture killed at its ceiling while a worker runs records its infra entry before that task's first gate reads it and a later red under it is not forgiven, so a concurrent capture whose partial entry forgives a red fails",
    ms: 4_228,
  },
  {
    file: FLEET_AND_GATES,
    title: "the production daemon confines demotion retry-ban climb recycle resume dispatches to any or ordered pool members versus allowing an external frontier channel for an unpooled task, so dispatch outside an exhausted pool fails",
    ms: 55_247,
  },
  {
    file: FLEET_AND_GATES,
    title: "resumed runDaemon retains an offered unprobed assignment when its raw key is not excluded but rejects its directly excluded key and an alias with the same probed excluded identity while keeping the eligible declared pool",
    ms: 5_068,
  },
  // Isolated coverage at fork cap 4. The r8 measurement exceeds the published 8,007 ms.
  {
    file: PROCESS_LIVENESS,
    title: "row 364: fingerprint history keeps pre-upgrade daemon kill rows chargeable without the recorded fact",
    ms: 7_613,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 1: worker print holds silent output on an ESTABLISHED connection once per attempt and completes on the later trailer",
    ms: 3_418,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 2: worker print holds silent output on accruing CPU with no connection",
    ms: 3_388,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 4: worker print holds unreadable probes until the ceiling instead of killing on missing evidence",
    ms: 3_423,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 5: worker print kills every liveness reading at the absolute hard deadline as hard-timeout",
    ms: 6_693,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8: a printed trailer releases connection, CPU and unmeasurable holds before or at the hard deadline and reaps the live group before ordinary gates",
    ms: 10_335,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8c exit cell: print and interactive workers exiting zero during the trailer drain retain their true exit and reach gates despite a quota phrase",
    ms: 3_264,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8c quota control: an unfinished print or interactive worker exiting nonzero with a quota phrase still fails over",
    ms: 4_001,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8c quota guard: a trailer-finished print or interactive worker lingering past the exit grace reaches gates without quota failover",
    ms: 3_284,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8c capacity guard: a trailer-finished print worker lingering past the exit grace reaches gates without capacity rerouting even when its trailer is truncated",
    ms: 3_307,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 r8b cell a: a print worker that flushes usage after its trailer within the exit grace finishes metered",
    ms: 3_380,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 10: dirty-tree build refusals after daemon stall and hard kills escalate without worker attribution",
    ms: 7_011,
  },
  {
    file: PROCESS_LIVENESS,
    title: "row 364 cell 11: a self-exited worker leaving a dirty tree retains worker-attributed escalation",
    ms: 2_999,
  },
  // One executed run each, the file alone, coverage on, fork cap 4; each row is the higher of
  // two such runs (this worker's and the review's: 11,863 / 3,605 / 41,704 / 4,080 ms).
  {
    file: CI_SHARDED,
    title: "test: the grader grades a recorded twelve-job sharded run GREEN job by job with each OS group built from its four shard records and its single-fork record, expected equal to actual, and each merge record equal to its shards' union, and reads UNREADABLE when a shard job is absent (S-P1 S-F3)",
    ms: 13_080,
  },
  {
    file: CI_SHARDED,
    title: "test: an OS proof group holding a file excluded from every shard, a file in two shards, or the aggregate's merge-replay record counted into it reads RED, never GREEN (S-F1 S-F2 S-F5)",
    ms: 3_714,
  },
  {
    file: CI_SHARDED,
    title: "test: the workflow's declared aggregate merge and floors commands, run over real shard blobs of a scratch production tree, read the floors GREEN when every shard covered its module and RED when one shard's coverage is lost, and a missing blob or one shard's files dropped from the merge record read RED through the proof reader's merge check (S-F4)",
    ms: 51_269,
  },
  {
    file: CI_SHARDED,
    title: "test: the parsed workflow expands to exactly the grader's twelve sharded jobs, and its shard commands run through the production wrapper on a scratch production tree split that tree into four disjoint shards covering it once, whose serial and sharded records and merged coverage at one head the exact parity command reads GREEN with every file's covered and total counts equal and nonzero in all four metrics, a partially covered branch and a module one shard calls and another shard only imports included (S-P2 local half)",
    ms: 5_418,
  },
  // Row 478: tests/gates/test-manifest.test.ts alone. Each row is the larger of the spec's measurement
  // (orientation, by base line) and this worker's run (file alone, fork cap 4); "base line N" names the case.
  // base line 181: spec 23,138 ms, worker 18,452 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates the repository's installed vitest run with the gate's reporter passes on exit zero when its report carries the gate's nonce, succeeds and names every manifest file exactly once, passes the same way through a package script naming a custom config and project whose listed manifest is exactly that selection, and with one failing test is a work result carrying that test's fingerprint on its nonzero exit, while a stand-in runner resolved as the worktree's vitest whose report omits one listed manifest file is an infra result naming that file though its exit is zero, and whose report carries a prior invocation's nonce, names one file twice, or lacks its terminal record fails closed naming that fault, so a gate that trusts the exit code, the stdout file count, a listing taken from different arguments, or a report without completion fails",
    ms: 23_138,
  },
  // base line 211: spec 4,278 ms, worker 3,889 ms
  {
    file: TEST_MANIFEST,
    title: "a full green with a normal exit receipt stays green when its report names a skipped SIGTERM module, including cached reuse",
    ms: 4_278,
  },
  // base line 246: worker 7,555 ms
  {
    file: TEST_MANIFEST,
    title: "verifyIntegrationTip and runGates each spawn the worktree's vitest with the gate's reporter, persist that invocation's report beside their artifacts at the path their result row names, and reach the report's verdict with the stdout deficit rule never consulted even when the runner prints fewer files than the baseline recorded, while a scripted test command that is not the runner produces the base's exact result row through both entry points, so a verify that counts files, a report left unpersisted, or a scripted command routed through the report fails",
    ms: 7_555,
  },
  // base line 278: spec 12,188 ms, worker 10,694 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a round whose diff is covered by a selected screen passes the screen on the selected manifest alone and holds until the merge-candidate full suite's report names every file the full invocation listed, and a full suite whose report lacks one file of that full manifest ends the round with its one test result an infra result naming that file, so a selected green that merges or a full manifest satisfied by the selected set fails",
    ms: 12_188,
  },
  // base line 313: spec 25,121 ms, worker 27,759 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a fixture baseline with known per-file durations yields for each timed file the larger of three times its duration and the longest usable duration capped at the battery ceiling, and the positive battery ceiling for an untimed file, a legacy longest-only baseline and when nothing usable was timed, including a baseline whose observations are all zero and a legacy baseline keeping only a zero longestFile, each budgeting at the ceiling rather than terminating at once, a stand-in runner resolved as the worktree's vitest that writes a file's started record and never completes it is killed at that file's budget with an infra hang result naming the file and the budget and the runner's process group gone, the same kill names the file when its budget equals the battery ceiling, and the same runner completing that file with a failed test is a work result, so a budget derived from the gate under test, a zero or non-finite duration used as a timing, a hang left to the battery ceiling, a hang reported as a regression, or an untimed file killed at zero fails",
    ms: 27_759,
  },
  // base line 384: worker 7,282 ms
  {
    file: TEST_MANIFEST,
    title: "test: a fast baseline's millisecond file timings no longer yield a millisecond hang budget — a 400 ms test file timed at 100 ms passes the real runner under the 10000 ms hang-budget floor, while the same round with the floor removed kills it as an infra hang at three times its own timing",
    ms: 7_282,
  },
  // base line 401: worker 5,074 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a stand-in runner resolved as the worktree's vitest whose run branch alone writes a fresh case-specific marker recording its argv, absent before the gate and never written by its list branch, proves each case executed: its report written successful beside its own nonzero exit fails closed naming both, and its zero exit with no report fails closed naming the missing report, each with that case's marker present, its argv carrying the reporter, and the result row's spawned command line beginning with the configured command verbatim, so a fixture whose runner never ran, a marker any branch or an earlier case could leave, a configured command rewritten before it is spawned, or a report that rescues a red exit fails",
    ms: 5_074,
  },
  // base line 412: worker 8,781 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a test command whose package script invokes vitest fails closed as an infra result naming the runner and the cause when the runner cannot list its files, when the runner refuses the gate's reporter, when no vitest binary exists in the worktree, and when the script body is compound with vitest followed by a second command, while none of the four is re-classified as a scripted command and the absent binary expects no execution marker, so a gate that falls back to the exit-code contract, forwards reporter arguments to a compound script's last command, or passes a zero exit with no report fails",
    ms: 8_781,
  },
  // base line 439: worker 9,974 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a vitest suite holding a module whose whole body is skipped by describe.skipIf lists that module in its file-specification manifest beside the two executed ones, its report completes it as skipped with zero executed test bodies, the passing row names two executed and one skipped module and persists the expected manifest with the exact filesOnly listing invocation beside the report, a selected screen over the changed source and the added skipped file lists exactly those two and passes on its one executed module while the merge-candidate full manifest keeps all three, a report whose only manifest module is skipped fails closed naming no executed module, a skipped record's failure prose is ignored as a passed record's is, and a completion with an unknown status or malformed counts is rejected before any verdict, so a discovery that omits skipped modules, a pass that counts a skipped module as executed, or a verdict with no executed test body fails",
    ms: 9_974,
  },
  // base line 500: worker 9,442 ms
  {
    file: TEST_MANIFEST,
    title: "through runGates a scratch checkout whose package declares pretest npm run build and whose only test imports the ignored dist that build writes passes its test gate under an explicit process-scoped npm_config_ignore_scripts=false with dist provisioned by the hook and the row recording lifecycle hooks, the same checkout with dist removed under npm_config_ignore_scripts=true fails closed as infra on a report whose lifecycle started no module beside exit one with dist still absent and the row recording lifecycle ignore-scripts, and with no explicit policy the row records the policy measured from npm's resolved config with the outcome agreeing with it, so a runner child that does not receive the process policy, a verdict that hides which lifecycle it ran under, or a provisioning claimed by anything but the hook fails",
    ms: 9_442,
  },
  // base line 553: worker 11,740 ms
  {
    file: TEST_MANIFEST,
    title: "production worktree recreation rebuilds a preserved clean tree before manifested tests under both hooks and ignore-scripts, while the unchanged checkout reuses its build receipt",
    ms: 11_740,
  },
  // base line 625: spec 6,061 ms, worker 7,093 ms
  {
    file: TEST_MANIFEST,
    title: "test: a manifested vitest run whose report is green but whose runner prints Error EAGAIN and exits 1 yields a failed test gate row retaining classification infra with a runner-level diagnostic, the available never-started and reporter error counts and the EAGAIN line, and persists the runner's stdout and stderr tail beside the manifest report while unavailable counts read unknown, so a red that records only the certificate or changes the existing verdict or classification fails",
    ms: 7_093,
  },
  // base line 652: worker 2,620 ms
  {
    file: TEST_MANIFEST,
    title: "test: a manifested run with one module that fails to load yields a certificate carrying errors 1 and a gate row whose details name that module's load error while its classification and pass verdict are exactly what the same report produced before this change, so a load error recorded without its module name or a row whose verdict moved fails",
    ms: 2_620,
  },
  // base line 672: worker 2,664 ms
  {
    file: TEST_MANIFEST,
    title: "test: through the test gate a vitest run holding one failing assertion yields a failed row whose meta carries that failure's evidence beside an unchanged regression classification, so a verdict that drops the evidence fails",
    ms: 2_664,
  },
  // base line 704: spec 9,198 ms, worker 9,759 ms
  {
    file: TEST_MANIFEST,
    title: "test: one successful plus one failed executed command each under healthy or injected failing evidence persistence through the manifested or the non manifested production call keep pass classification plus recovery decision unchanged under capture-failed evidence whereas a command that failed to launch stays infra, so a successful command turned infra by a lost tail fails",
    ms: 9_759,
  },
  // base line 870: spec 7,319 ms, worker 7,975 ms
  {
    file: TEST_MANIFEST,
    title: "test: through the gate battery a first run whose single fork files never started after a worker RPC timeout re-runs exactly those files once and passes when they pass even though a parallel file and a single fork file were skipped whole, so a gate that fails closed or re-runs the whole suite or counts a skip as a failure fails",
    ms: 7_975,
  },
  // base line 891: worker 7,138 ms
  {
    file: TEST_MANIFEST,
    title: "test: OBS-1166 under a real vitest projects config a stranded single-fork retry built from the selected screen's narrowed command lists the whole selection, whereas one built from the un-narrowed command lists exactly the stranded file through both a direct runner command and an npm script, and a full-suite retry still lists exactly the stranded file, and through the gate battery a selected screen that strands its single fork file re-runs it with the stranded file as the only positional filter, so a retry that keeps the selection's filters or a gate that hands the narrowed command to the retry fails",
    ms: 7_138,
  },
  // base line 954: worker 3,456 ms
  {
    file: TEST_MANIFEST,
    title: "a report stranding a whole parallel project is never re-run and keeps today's fail-closed verdict",
    ms: 3_456,
  },
  // base line 958: spec 7,870 ms, worker 9,451 ms
  {
    file: TEST_MANIFEST,
    title: "a report lacking the reporter's scheduling record or naming another pool is never re-run and keeps today's fail-closed verdict",
    ms: 9_451,
  },
  // base line 969: spec 13,380 ms, worker 16,297 ms
  {
    file: TEST_MANIFEST,
    title: "a report holding an unexpected lifecycle member, a stale nonce or a duplicate is never re-run and keeps today's fail-closed verdict",
    ms: 16_297,
  },
  // base line 978: worker 7,607 ms
  {
    file: TEST_MANIFEST,
    title: "a certificate exit that disagrees with the process is never re-run and keeps today's fail-closed verdict",
    ms: 7_607,
  },
  // base line 982: worker 9,691 ms
  {
    file: TEST_MANIFEST,
    title: "a failed or unfinished started file is never re-run and keeps today's fail-closed verdict",
    ms: 9_691,
  },
  // base line 986: spec 11,379 ms, worker 15,885 ms
  {
    file: TEST_MANIFEST,
    title: "a diagnostic other than a worker RPC timeout, or none, is never re-run and keeps today's fail-closed verdict",
    ms: 15_885,
  },
  // base line 996: worker 5,301 ms
  {
    file: TEST_MANIFEST,
    title: "test: a re-run whose own report fails or strands a file fails the gate naming both nonces and launches no second re-run while each invocation keeps its own receipt, so a retry that reports the first run's green or overwrites its evidence fails",
    ms: 5_301,
  },
  // base line 1025: worker 2,814 ms
  {
    file: TEST_MANIFEST,
    title: "test: tip verify of an integration tip whose first run stranded its single fork files after a worker RPC timeout re-runs only those files once and journals a passing tip row naming the retry, so a tip verify that stays red on the stall fails",
    ms: 2_814,
  },
  // base line 1042: spec 13,756 ms, worker 16,059 ms
  {
    file: TEST_MANIFEST,
    title: "test: production task and tip recovery rediscover and run exactly the stranded serial file through a symlinked fixture root versus the direct root, so an empty positional-filter discovery or completed-file rerun fails",
    ms: 16_059,
  },
  // base line 1166: worker 3,034 ms
  {
    file: TEST_MANIFEST,
    title: "test: a nested manifested Vitest fixture cancelled while its child is held records failure and reaps its recorded runner versus normal completion, so a runner outliving its owning fixture fails",
    ms: 3_034,
  },
  // base line 1259: spec 10,850 ms, worker 11,837 ms
  {
    file: TEST_MANIFEST,
    title: "test: production task/tip gates classify a 156-second wall-only jump as interruption versus thirty-one active seconds as hang against a thirty-second budget, recording equal-clock overdue gaps as unknown without subtracting them",
    ms: 11_837,
  },
  // base line 1385: worker 17,417 ms
  {
    file: TEST_MANIFEST,
    title: "production manifest evaluation still distinguishes injected 120 ms and 180 ms hangs from released work when listing setup receives the separate 60000 ms allowance",
    ms: 17_417,
  },
  // base line 1419: spec 22,748 ms, worker 23,905 ms
  {
    file: TEST_MANIFEST,
    title: "test: production verification continues exactly the rediscovered stranded set once retaining first-pass failures and both receipts while mismatched partial or second continuation evidence cannot produce green",
    ms: 23_905,
  },
];

type Kind = "test" | "it" | "describe";
const isRegistrationName = (name: string): name is Kind => name === "test" || name === "it" || name === "describe";
const FILE_MARKERS = new Set(["only", "setConfig", "resetConfig"]);
const MAX_TIMER_MS = 2_147_483_647;

// Use the compiler's syntactic declaration classification, including names inside binding patterns.
const { isDeclarationName } = ts as typeof ts & { isDeclarationName(node: ts.Node): boolean };

type Got<T> = { ok: true; value: T } | { ok: false; why: string };
const got = <T>(value: T): Got<T> => ({ ok: true, value });
const lost = (why: string): Got<never> => ({ ok: false, why });

/** Row 1 exact (R17): a direct, unmodified, attribute-free top-level named value import from "vitest". */
function isVitestImport(name: ts.Identifier): boolean {
  const specifier = name.parent;
  if (!ts.isImportSpecifier(specifier)) return false;
  const clause = specifier.parent.parent as ts.ImportClause & { phaseModifier?: ts.SyntaxKind };
  const declaration = clause.parent;
  const { moduleSpecifier } = declaration;
  return ts.isImportDeclaration(declaration) && ts.isSourceFile(declaration.parent)
    && !declaration.modifiers?.length && !declaration.attributes
    && !clause.isTypeOnly && !clause.phaseModifier && !clause.name
    && clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)
    && !specifier.propertyName && !specifier.isTypeOnly
    && ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === "vitest";
}

const isInlineFunction = (node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

const bareCallee = (call: ts.CallExpression): string | undefined =>
  !call.questionDotToken && ts.isIdentifier(call.expression) ? call.expression.text : undefined;

/** Walk outward through direct statements and find the first inherited describe timeout. */
function enclosingTimeout(call: ts.CallExpression, imports: ReadonlySet<Kind>): Got<number | undefined> {
  let timeout: number | undefined;
  while (ts.isExpressionStatement(call.parent)) {
    const scope = call.parent.parent;
    if (ts.isSourceFile(scope)) return got(timeout);
    if (!ts.isBlock(scope) || !isInlineFunction(scope.parent)) break;
    const fn = scope.parent;
    const owner = fn.parent;
    if (!imports.has("describe") || !ts.isCallExpression(owner) || bareCallee(owner) !== "describe") break;
    const [title, callback, argument] = owner.arguments;
    if (!title || !ts.isStringLiteral(title) || callback !== fn || owner.arguments.length > 3) break;
    if (argument) {
      const declared = decimalTimeout(argument);
      if (!declared.ok) return declared;
      timeout ??= declared.value;
    }
    call = owner;
  }
  return lost("requires a direct statement at module level or inside a supported describe callback");
}

function decimalTimeout(node: ts.Expression): Got<number> {
  if (ts.isNumericLiteral(node) && /^(?:0|[1-9](?:_?[0-9])*)$/.test(node.getText())) return got(Number(node.text));
  return lost(`requires a decimal integer literal for its timeout, found \`${node.getText()}\``);
}

function registrationTimeout(call: ts.CallExpression): Got<number | undefined> {
  const [, second, third] = call.arguments;
  if (call.arguments.length === 2 && isInlineFunction(second)) return got(undefined);
  if (call.arguments.length === 3) {
    if (isInlineFunction(second)) return decimalTimeout(third);
    if (!isInlineFunction(third)) return lost("requires an inline function after its options");
    if (ts.isObjectLiteralExpression(second) && second.properties.length === 1) {
      const [property] = second.properties;
      if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === "timeout") {
        return decimalTimeout(property.initializer);
      }
    }
    return lost("requires inline options with exactly one property named timeout using an identifier key");
  }
  return lost("requires (title, inline function), (title, inline function, timeout), or (title, options, inline function)");
}

function registrationsOf(file: string, source: string, title: string): Got<number | undefined> {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const diagnostic = (sf as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics[0];
  if (diagnostic) return lost(`has a syntax error: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);

  const imports = new Set<Kind>();
  const matches: ts.CallExpression[] = [];
  // The parser supplies scanner tokens in context, including escaped spellings and literals in template substitutions.
  const visit = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) {
      if (FILE_MARKERS.has(node.text)) return `contains ${node.text} as an identifier or whole string literal`;
      // An object property such as a gate's `test` command does not declare a local binding.
      if (isRegistrationName(node.text) && isDeclarationName(node) && !ts.isPropertyAssignment(node.parent)) {
        if (!ts.isIdentifier(node) || !isVitestImport(node) || imports.has(node.text)) {
          return `has an unsupported or duplicate binding for ${node.text}, expected one unaliased Vitest named import`;
        }
        imports.add(node.text);
      }
    }
    if (ts.isCallExpression(node)) {
      const [first] = node.arguments;
      if (first && ts.isStringLiteralLike(first) && first.text === title) matches.push(node);
    }
    return ts.forEachChild(node, visit);
  };
  const problem = visit(sf);
  if (problem !== undefined) return lost(problem);
  if (matches.length !== 1) return lost(`occurs ${matches.length} times, expected once`);

  const [call] = matches;
  const name = bareCallee(call);
  if (name !== "test" && name !== "it") return lost("requires a bare test or it callee");
  if (!imports.has(name)) return lost(`requires an unaliased Vitest named import binding for ${name}`);
  const inherited = enclosingTimeout(call, imports);
  if (!inherited.ok) return inherited;
  const declared = registrationTimeout(call);
  return declared.ok ? got(declared.value ?? inherited.value) : declared;
}

interface Ceilings { leaf: Record<string, number>; projectTimeout: number }

/** The suite project's leaf ceilings and testTimeout, as the shipped config builds them. */
function suiteCeilings(): Ceilings {
  const config = createVitestConfig(undefined, false, undefined, undefined) as {
    test: { testTimeout: number; projects: { test: { name: string; testTimeout?: number; provide?: { leafCeilings?: Record<string, number> } } }[] };
  };
  const suite = config.test.projects.find((p) => p.test.name === "suite")!;
  return { leaf: suite.test.provide?.leafCeilings ?? {}, projectTimeout: suite.test.testTimeout ?? config.test.testTimeout };
}

/** Verify the registered timeout, then fall back to the file and project ceilings. */
function measuredCeilingFindings(rows: readonly Measured[], read: (file: string) => string, ceilings: Ceilings): string[] {
  return rows.flatMap((row) => {
    const label = `${row.file}: "${row.title}"`;
    let source: string;
    try {
      source = read(row.file);
    } catch (error) {
      return [`${label} could not read suite: ${String(error)}`];
    }
    const timeout = registrationsOf(row.file, source, row.title);
    if (!timeout.ok) return [`${label} ${timeout.why}`];

    const ceiling = timeout.value ?? ceilings.leaf[row.file] ?? ceilings.projectTimeout;
    if (ceiling > MAX_TIMER_MS) return [`${label} declares ${ceiling} ms, which exceeds ${MAX_TIMER_MS} ms`];
    if (!Number.isInteger(ceiling)) return [`${label} requires an integer ceiling, found ${ceiling} ms`];
    return ceiling >= row.ms * 10 ? [] : [`${label} runs under ${ceiling} ms, under ten times its ${row.ms} ms`];
  });
}

const readRepo = (file: string): string => readFileSync(join(ROOT, file), "utf8");

describe("measured tests run under ten times their measured time", () => {
  test("the public grader contract case runs under a ceiling at least ten times its measured time", () => {
    const rows = MEASURED.filter((row) => row.file === GRADE_CI);
    expect(rows).toHaveLength(1);
    expect(measuredCeilingFindings(rows, readRepo, suiteCeilings())).toEqual([]);
  });

  test("the review-retry reviewer-keeping test runs under a ceiling at least ten times its measured time", () => {
    const ceilings = suiteCeilings();
    expect(ceilings.leaf[REVIEW_RETRY]).toBeGreaterThanOrEqual(178_000);
    expect(measuredCeilingFindings(MEASURED.filter((row) => row.file === REVIEW_RETRY), readRepo, ceilings)).toEqual([]);
  });

  test("every slow test of the three suites row 508 names runs under ten times its measured time", () => {
    const rows = MEASURED.filter((row) => ROW_508_SUITES.has(row.file));
    expect(new Set(rows.map((row) => row.file))).toEqual(ROW_508_SUITES);
    expect(measuredCeilingFindings(rows, readRepo, suiteCeilings())).toEqual([]);
  });

  test("every test-manifest case measured at two and a half seconds or more runs under a ceiling at least ten times its measured time", () => {
    const rows = MEASURED.filter((row) => row.file === TEST_MANIFEST);
    expect(rows.length).toBeGreaterThanOrEqual(25);
    expect(rows.every((row) => row.ms >= 2_500)).toBe(true);
    expect(measuredCeilingFindings(rows, readRepo, suiteCeilings())).toEqual([]);
  });

  const fixture = (body: string) => () => `import { test } from "vitest";\n${body}\n`;

  test("the measured-ceilings pin flags a test left at the twenty second default with a thirteen second measurement", () => {
    const row = { file: "tests/x.test.ts", title: "slow", ms: 13_000 };
    const findings = measuredCeilingFindings([row], fixture('test("slow", async () => {});'), { leaf: {}, projectTimeout: 20_000 });
    expect(findings).toEqual(['tests/x.test.ts: "slow" runs under 20000 ms, under ten times its 13000 ms']);
    expect(measuredCeilingFindings([row], fixture('test("slow", async () => {});'), { leaf: { "tests/x.test.ts": 130_000 }, projectTimeout: 20_000 })).toEqual([]);
  });

  test("the measured-ceilings pin flags a title its file does not hold", () => {
    const row = { file: "tests/x.test.ts", title: "renamed away", ms: 1_000 };
    const findings = measuredCeilingFindings([row], fixture('test("slow", async () => {});'), { leaf: {}, projectTimeout: 20_000 });
    expect(findings).toEqual(['tests/x.test.ts: "renamed away" occurs 0 times, expected once']);
  });

  test("the measured-ceilings pin flags an inline timeout under ten times its measurement even where a leaf ceiling is larger", () => {
    const row = { file: "tests/x.test.ts", title: "slow", ms: 13_000 };
    const leafy = { leaf: { "tests/x.test.ts": 180_000 }, projectTimeout: 20_000 };
    expect(measuredCeilingFindings([row], fixture('test("slow", async () => {}, 60_000);'), leafy))
      .toEqual(['tests/x.test.ts: "slow" runs under 60000 ms, under ten times its 13000 ms']);
    expect(measuredCeilingFindings([row], fixture('test("slow", { timeout: 60000 }, async () => {});'), leafy))
      .toEqual(['tests/x.test.ts: "slow" runs under 60000 ms, under ten times its 13000 ms']);
    expect(measuredCeilingFindings([row], fixture('test("slow", async () => {}, 130_000);'), { leaf: {}, projectTimeout: 20_000 })).toEqual([]);
  });

  const row = { file: "tests/x.test.ts", title: "slow", ms: 13_000 };
  const leafy = { leaf: { [row.file]: 180_000 }, projectTimeout: 20_000 };
  const imports = 'import { describe, test } from "vitest";';
  const plain = 'test("slow", () => {});';
  const run = (body: string, header = imports) => measuredCeilingFindings([row], () => header + "\n" + body, leafy);

  test.each([
    { name: "a plain test below a comment containing only", body: `// only\n${plain}` },
    { name: "a nested describe with an it registration", header: 'import { describe, it } from "vitest";',
      body: 'describe("outer", function () { describe("inner", () => { it("slow", function () {}); }); });' },
    { name: "a positional describe timeout inherited through a nested describe",
      body: `describe("outer", () => { describe("inner", () => { ${plain} }); }, 130_000);` },
    { name: "a leaf timeout overriding the enclosing describe timeout",
      body: 'describe("d", () => { test("slow", () => {}, 130_000); }, 60_000);' },
    { name: "a gate command key with the same name as the Vitest import", body: `const commands = { test: "true" }; ${plain}` },
    { name: "a no-substitution template title", body: 'test(`slow`, () => {});' },
    { name: "a decimal timeout in a one-property options literal", body: 'test("slow", { timeout: 130_000 }, () => {});' },
    { name: "a separate each table with another title", body: `${plain} test.each([1, 2])("other %s", () => {});` },
    { name: "a separate extend with another title", body: `${plain} const extended = test.extend({}); extended("other", () => {});` },
    { name: "a separate call with a runtime title", body: `${plain} test(titleOf(), () => {});` },
    { name: "a longer string and regular expression containing only", body: `${plain} log("only here", /only/);` },
  ])("accepts $name", ({ body, header }) => {
    expect(run(body, header)).toEqual([]);
  });

  test.each([
    { name: "a non-Vitest import", header: 'import { test } from "other";', body: plain, reason: "binding" },
    { name: "a type-only import", header: 'import type { test } from "vitest";', body: plain, reason: "binding" },
    { name: "a same-name import alias", header: 'import { test as test } from "vitest";', body: plain, reason: "binding" },
    {
      name: "a test import inside an ambient module block beside a hand-assigned global",
      header: 'import { it } from "vitest";',
      body: 'declare module "other" { import { test } from "vitest"; }\n(globalThis as Record<string, unknown>).test = () => {};\nit("other", () => {});\ntest("slow", () => {});',
      reason: "binding",
    },
    {
      name: "a describe import inside an ambient module block beside a hand-assigned global",
      header: 'import { it, test } from "vitest";',
      body: 'declare module "other" { import { describe } from "vitest"; }\n(globalThis as Record<string, unknown>).describe = () => {};\nit("other", () => {});\ndescribe("d", () => { test("slow", () => {}); });',
      reason: "binding",
    },
    {
      name: "an ambient test import whose hand-assigned global registers the title twice",
      header: 'import { it } from "vitest";',
      body: 'declare module "other" { import { test } from "vitest"; }\n(globalThis as Record<string, unknown>).test = (name: string, fn: () => void) => { it(name, fn); it(name, fn); };\ntest("slow", () => {});',
      reason: "binding",
    },
    { name: "an import inside a namespace", header: 'namespace N { import { test } from "vitest"; }', body: plain, reason: "binding" },
    { name: "an import inside a block", header: 'if (false) { import { test } from "vitest"; }', body: plain, reason: "binding" },
    { name: "an import declaration with a modifier", header: 'declare import { test } from "vitest";', body: plain, reason: "binding" },
    { name: "an import clause with a phase modifier", header: 'import defer { test } from "vitest";', body: plain, reason: "binding" },
    { name: "an import with a default name", header: 'import vitest, { test } from "vitest";', body: plain, reason: "binding" },
    { name: "an import with attributes", header: 'import { test } from "vitest" with { type: "js" };', body: plain, reason: "binding" },
    { name: "a duplicate named import", body: `import { test } from "vitest"; ${plain}`, reason: "binding" },
    {
      name: "a local binding shadowing the import",
      body: 'describe("d", () => { const test = () => {}; test("slow", () => {}); });',
      reason: "binding",
    },
    { name: "a destructured parameter shadowing the import", body: `function helper({ test }) {} ${plain}`, reason: "binding" },
    { name: "a named function expression shadowing the import", body: `const register = function test() {}; ${plain}`, reason: "binding" },
    { name: "a describe with options", body: `describe("d", { timeout: 180_000 }, () => { ${plain} });`, reason: "statement" },
    { name: "a nearer describe timeout overriding a sufficient outer timeout",
      body: `describe("outer", () => { describe("inner", () => { ${plain} }, 60_000); }, 180_000);`, reason: "under ten times" },
    { name: "a nonliteral describe timeout",
      body: `describe("d", () => { ${plain} }, 13 * 10_000);`, reason: "decimal integer literal" },
    { name: "a skipped describe", body: `describe.skip("d", () => { ${plain} });`, reason: "statement" },
    {
      name: "a missing describe import",
      header: 'import { test } from "vitest";',
      body: `describe("d", () => { ${plain} });`,
      reason: "statement",
    },
    { name: "a call in a switch case", body: `switch (1) { case 2: ${plain} }`, reason: "statement" },
    { name: "a call in a loop body", body: `for (const n of [1, 2]) ${plain}`, reason: "statement" },
    { name: "a call in a helper body", body: `const register = () => { ${plain} }; register();`, reason: "statement" },
    { name: "a runtime title alone", body: 'test(titleOf(), () => {});', reason: "occurs 0 times" },
    { name: "a template title with a substitution", body: 'test(`s${"low"}`, () => {});', reason: "occurs 0 times" },
    { name: "a positional product", body: 'test("slow", () => {}, 13 * 10_000);', reason: "decimal integer literal" },
    { name: "a positional parenthesised literal", body: 'test("slow", () => {}, (180_000));', reason: "decimal integer literal" },
    { name: "a positional constant", body: 'const limit = 180_000; test("slow", () => {}, limit);', reason: "decimal integer literal" },
    { name: "a positional hexadecimal literal", body: 'test("slow", () => {}, 0x2bf20);', reason: "decimal integer literal" },
    { name: "a positional division by zero", body: 'test("slow", () => {}, 1 / 0);', reason: "decimal integer literal" },
    { name: "an inline timeout above the timer limit", body: 'test("slow", () => {}, 3_000_000_000);', reason: "exceeds 2147483647 ms" },
    { name: "a quoted timeout key", body: 'test("slow", { "timeout": 180_000 }, () => {});', reason: "options" },
    { name: "a computed timeout key", body: 'test("slow", { ["timeout"]: 180_000 }, () => {});', reason: "options" },
    { name: "a shorthand timeout", body: 'const timeout = 180_000; test("slow", { timeout }, () => {});', reason: "options" },
    { name: "an options constant", body: 'const opts = { timeout: 180_000 }; test("slow", opts, () => {});', reason: "options" },
    { name: "an options spread", body: 'const opts = { timeout: 180_000 }; test("slow", { ...opts }, () => {});', reason: "options" },
    {
      name: "options mutated through an alias",
      body: 'const opts = { timeout: 180_000 }; const alias = opts; alias.timeout = 60_000; test("slow", opts, () => {});',
      reason: "options",
    },
    { name: "an undefined timeout option", body: 'test("slow", { timeout: undefined }, () => {});', reason: "decimal integer literal" },
    { name: "a declared function after options", body: 'function fn() {} test("slow", { timeout: 180_000 }, fn);', reason: "inline function" },
    { name: "an options skip", body: 'test("slow", { skip: true }, () => {});', reason: "options" },
    { name: "a skip registration", body: 'test.skip("slow", () => {});', reason: "callee" },
    { name: "a todo registration", body: 'test.todo("slow");', reason: "callee" },
    { name: "an aliased import as the sole match", body: 'import { it as check } from "vitest"; check("slow", () => {});', reason: "callee" },
    { name: "an aliased import as a duplicate", body: `import { it as check } from "vitest"; ${plain} check("slow", () => {});`, reason: "occurs 2 times" },
    { name: "a test copied into a constant as a duplicate", body: `const check = test; ${plain} check("slow", () => {});`, reason: "occurs 2 times" },
    { name: "namespace element access as a duplicate", body: `import * as v from "vitest"; ${plain} v["it"]("slow", () => {});`, reason: "occurs 2 times" },
    { name: "an each table with the same title", body: `${plain} test.each([1, 2])("slow", () => {});`, reason: "occurs 2 times" },
    { name: "a tagged each table with the same title", body: plain + ' test.each`a\n${1}\n${2}`("slow", () => {});', reason: "occurs 2 times" },
    { name: "a sibling only registration", body: `${plain} test.only("other", () => {});`, reason: "contains only" },
    { name: "an escaped whole string literal for only", body: String.raw`${plain} log("o\u006ely");`, reason: "contains only" },
    { name: "dot setConfig", body: `import { vi } from "vitest"; vi.setConfig({ testTimeout: 60_000 }); ${plain}`, reason: "contains setConfig" },
    { name: "bracket setConfig", body: `import { vi } from "vitest"; vi["setConfig"]({ testTimeout: 60_000 }); ${plain}`, reason: "contains setConfig" },
    { name: "dot resetConfig", body: `import { vi } from "vitest"; vi.resetConfig(); ${plain}`, reason: "contains resetConfig" },
    { name: "bracket resetConfig", body: `import { vi } from "vitest"; vi["resetConfig"](); ${plain}`, reason: "contains resetConfig" },
    { name: "a registration with a missing closing parenthesis", body: 'test("slow", () => {}', reason: "syntax error" },
  ])("flags $name", ({ body, header, reason }) => {
    const findings = run(body, header);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(`${row.file}: "${row.title}"`);
    expect(findings[0]).toContain(reason);
  });

  test("applies both bounds to the declared ceiling at every lookup level", () => {
    for (const [ms, passes] of [[129_999, false], [130_000, true], [2_147_483_647, true], [2_147_483_648, false]] as const) {
      const cases = [
        { level: "project", body: plain, ceilings: { leaf: {}, projectTimeout: ms } },
        { level: "leaf", body: plain, ceilings: { ...leafy, leaf: { [row.file]: ms } } },
        { level: "positional", body: `test("slow", () => {}, ${ms});`, ceilings: leafy },
        { level: "options", body: `test("slow", { timeout: ${ms} }, () => {});`, ceilings: leafy },
      ];
      for (const { level, body, ceilings } of cases) {
        const findings = measuredCeilingFindings([row], fixture(body), ceilings);
        expect(findings.length, `${level} ceiling of ${ms} ms`).toBe(passes ? 0 : 1);
      }
    }
  });
});
