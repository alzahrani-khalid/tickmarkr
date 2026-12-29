import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { captureBaseline, fingerprint, type Baseline } from "../../src/gates/baseline.js";
import { computeVerificationIdentity, getVerdictStore } from "../../src/gates/cache.js";
import * as gitTools from "../../src/run/git.js";
import { COMMAND_LEASE_TOKEN_ENV, readHolder, runWithCommandLease } from "../../src/run/lease.js";
import { acquireApprovalSerialization, acquireRunLock, releaseRunLock } from "../../src/run/lock.js";
import { qualifyStackRefBackend, settleStackRefPreparation } from "../../src/run/stack-ref-transaction.js";
import { createStackProofReader } from "../../src/run/stack-proof.js";
import { buildChain, moveStackRef, ownedScratchMove, readRawStackCommit, stackScratchRef, verifyCandidate, type CandidateVerification, type VerifyCandidateOptions } from "../../src/run/stack-verify.js";
import { EXACT_CANDIDATE_WITNESS, sha256 } from "../../src/run/verification-checkout.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const runner = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const list = args.includes("list");
const retry = args.some(arg => arg.startsWith("--exclude="));
const phase = retry ? (list ? "continuation-discovery" : "continuation") : (list ? "discovery" : "first-pass");
const files = ["tests/one.test.js", "tests/two.test.js"];
const scenario = process.env.FIXTURE_SCENARIO;
const continuation = scenario.startsWith("continuation");
const expected = retry ? files.slice(1) : continuation ? files : files.slice(0, 1);
const mode = process.env.FIXTURE_MODE;
appendFileSync(process.env.FIXTURE_TRACE, phase + "\\n");
if (readFileSync("tracked", "utf8") !== "raw\\n") process.exit(2);
if (mode === phase + "-dirty") writeFileSync("tracked", "drift\\n");
if (list) {
  console.log(JSON.stringify(expected.map(file => ({ file }))));
} else {
  const stranded = continuation && !retry;
  const finished = stranded ? expected.slice(0, 1) : expected;
  const red = scenario.startsWith("red");
  const diagnostics = stranded ? ['Error: [vitest-worker]: Timeout calling "onTaskUpdate"'] : [];
  const certificate = scenario === "partial" ? {} : {
    certificate: { at: 3, exitCode: expectedExit(), errors: diagnostics.length, suiteErrors: 0, diagnostics },
  };
  function expectedExit() { return stranded || red ? 1 : 0; }
  writeFileSync(process.env.TICKMARKR_TEST_REPORT, JSON.stringify({
    nonce: process.env.TICKMARKR_TEST_NONCE, requested: expected,
    started: Object.fromEntries(finished.map(file => [file, 1])),
    completed: Object.fromEntries(finished.map(file => [file, {
      at: 2, status: red ? "failed" : "passed",
      tests: { passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0 },
      recordedTests: red ? [{ project: "", file, title: "recorded-baseline", messages: [] }] : [],
      ...(red ? { failures: ["FAIL recorded-baseline"] } : {}),
    }])),
    scheduling: Object.fromEntries(expected.map(file => [file, { pool: "forks", singleFork: file === files[1] }])),
    ...certificate,
  }));
  if (red) console.log("FAIL recorded-baseline");
  const uncovered = scenario.endsWith("uncovered");
  if (uncovered) console.error("ERROR: Coverage for lines (50%) does not meet global threshold (90%)");
  if (mode === "teardown") console.error("error during close Error: teardown failed");
  process.exitCode = uncovered ? 1 : expectedExit();
}
`;

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

function fixture(repo = makeRepo({
  tracked: "raw\n", "tests/one.test.js": "", "tests/two.test.js": "", "vitest.mjs": runner,
  ".gitignore": "ignored\n",
})) {
  const state = join(repo, ".tickmarkr");
  const runDir = join(state, "runs", randomUUID());
  const proofDirectory = join(runDir, "proof");
  mkdirSync(proofDirectory, { recursive: true });
  const trace = join(runDir, "trace");
  const rawS = git(repo, "rev-parse", "HEAD");
  const job = { runId: basename(runDir), taskId: "T1", attempt: 1, rawS, engagementKey: "engagement",
    joinKey: "join", closeKey: "close", jobKey: "job", engineVersion: "test" };
  const lines = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
  const mark = (text: string) => `printf '%s\\n' ${shq(text)} >> ${shq(trace)}`;
  const manifest = (scenario = "clean", mode = "clean") =>
    `FIXTURE_MODE=${mode} FIXTURE_SCENARIO=${scenario} FIXTURE_TRACE=${shq(trace)} node ./vitest.mjs run`;
  const lint = `${mark("lint")}; printf 'raw\\n' > tracked`;
  const run = (commands: Record<string, string>, options: Partial<VerifyCandidateOptions> = {}) => {
    writeFileSync(join(runDir, "journal.jsonl"), JSON.stringify({ event: "run-start", data: { commands, baseRef: rawS } }) + "\n");
    return verifyCandidate({ repo, runDir, proofDirectory, job, ...options });
  };
  return { repo, state, runDir, proofDirectory, trace, rawS, job, run, mark, lines, lint, manifest };
}

function proved(result: CandidateVerification) {
  if (!("proofs" in result)) throw new Error(`${result.kind}: ${result.details}`);
  return result.proofs;
}

function baseline(rawS: string, command: string): Baseline {
  return { provenance: { baseRef: rawS, capturedAt: "2026-10-02T00:00:00Z" }, commands: {
    test: { exitCode: 1, commandIdentity: sha256(command), fingerprints: fingerprint("FAIL recorded-baseline") },
    tipTest: { exitCode: 0, fingerprints: [], fileCount: 500 },
  } };
}

test("test: candidate script and manifest use the recorded task command and baseline with zero verdict store calls beside a primed same-tree store", async () => {
  for (const manifested of [false, true]) {
    const f = fixture();
    const testCommand = manifested ? f.manifest("red") : `${f.mark("script")}; echo 'FAIL recorded-baseline'; exit 1`;
    const taskBaseline = baseline(f.rawS, testCommand);
    if (manifested) Object.assign(taskBaseline.commands.test!, {
      capacity: gitTools.resolvedCapacity(),
      recordedTests: [{ project: "", file: "tests/one.test.js", title: "recorded-baseline", messages: [] }],
    });
    const store = getVerdictStore(f.state);
    const identity = await computeVerificationIdentity({
      worktree: f.repo, gate: "test", scope: "tip", tree: git(f.repo, "rev-parse", "HEAD^{tree}"),
      command: testCommand, baseline: taskBaseline,
    });
    expect(store.set(identity, { gate: "test", pass: true, details: "primed same-tree verdict",
      capacity: identity?.envParts?.capacity })).toBe(true);
    expect(store.get(identity)?.pass).toBe(true);
    const initialFiles = readdirSync(store.dir);
    const sentinel = join(f.runDir, "cache-touched");
    const preload = join(f.runDir, "guard.cjs");
    writeFileSync(preload, `
const fs = require("node:fs");
const store = ${JSON.stringify(store.dir)};
const sentinel = ${JSON.stringify(sentinel)};
const append = fs.appendFileSync;
for (const key of ["existsSync", "mkdirSync", "readFileSync", "readdirSync", "writeFileSync", "renameSync", "statSync", "lstatSync", "openSync"]) {
  const original = fs[key];
  fs[key] = function(path, ...args) {
    if (typeof path === "string" && (path === store || path.startsWith(store + "/"))) append(sentinel, key + "\\n");
    return original.call(this, path, ...args);
  };
}
require("node:module").syncBuiltinESMExports();
`);
    const previousNodeOptions = process.env.NODE_OPTIONS;
    vi.stubEnv("NODE_OPTIONS", [previousNodeOptions, `--require ${JSON.stringify(preload)}`].filter(Boolean).join(" "));
    const result = await f.run({ build: f.mark("build"), test: testCommand, lint: f.mark("lint"), tipTest: `${f.mark("tip")}; exit 99` }, { baseline: taskBaseline });
    vi.stubEnv("NODE_OPTIONS", previousNodeOptions);
    const proof = proved(result).at(-1)!;
    expect(result.kind).toBe("forgiven");
    expect(proof.opening.configuredCommand).toBe(testCommand);
    expect(proof.decision.verdict).toMatchObject({ kind: "forgiven", fingerprints: [manifested ? "FAIL tests/one.test.js > recorded-baseline" : "FAIL recorded-baseline"] });
    expect(proof.decision.manifest.kind).toBe(manifested ? "complete" : "not-required");
    expect(f.lines()).toEqual(manifested ? ["build", "discovery", "first-pass", "lint"] : ["build", "script", "lint"]);
    expect(existsSync(sentinel)).toBe(false);
    expect(readdirSync(store.dir)).toEqual(initialFiles);
  }
  const foreign = fixture();
  const testCommand = "echo 'FAIL recorded-baseline'; exit 1";
  const result = await foreign.run({ test: testCommand }, { baseline: baseline("a".repeat(40), testCommand) });
  expect(result.kind).toBe("failed");
}, 60_000);

/** Another command in a fresh checkout of the same kind. The baseline names the commit that both have. */
function fixtureAgain(first: ReturnType<typeof fixture>, command: string, base: Baseline): Promise<CandidateVerification> {
  const again = fixture();
  return again.run({ test: command.replaceAll(first.trace, again.trace) }, { register: () => {}, baseline: { ...base, provenance: { ...base.provenance!, baseRef: again.rawS },
    commands: { ...base.commands, test: { ...base.commands.test!, commandIdentity: sha256(command.replaceAll(first.trace, again.trace)) } } } });
}

test("a chain is admitted as the command that it is, and each of its parts is compared", async () => {
  for (const [code, kind] of [["0", "forgiven"], ["1", "failed"]] as const) {
    const f = fixture();
    const command = `sh -c "echo 'FAIL recorded-baseline'; exit 1" && node -e 'require("node:fs").appendFileSync(process.env.TRACE_647, "second\\n"); process.exit(Number(process.env.SECOND_PART))'`;
    vi.stubEnv("TRACE_647", f.trace);
    vi.stubEnv("SECOND_PART", "0");
    const base = { ...await captureBaseline(f.repo, { test: command }), provenance: baseline(f.rawS, command).provenance! };
    vi.stubEnv("SECOND_PART", code);
    const result = await f.run({ test: command }, { baseline: base, register: () => {} });
    expect(["details" in result ? result.details : "", result.kind]).toEqual([expect.any(String), kind]);
    expect(proved(result)[0]!.opening).toMatchObject({ role: "scripted", configuredCommand: command, actualCommand: command });
    expect(f.lines()).toEqual(["second", "second"]);
  }
}, 60_000);

test("a missed limit on coverage in the final check is an old failure where the base missed it, and else a new one", async () => {
  for (const missedLimits of [["Coverage for lines does not meet global threshold (90%)"], undefined]) {
    const f = fixture();
    const command = f.manifest("uncovered");
    const limit = "ERROR: Coverage for lines (50%) does not meet global threshold (90%)";
    const base = baseline(f.rawS, command);
    Object.assign(base.commands.test!, { capacity: gitTools.resolvedCapacity(), recordedTests: [], missedLimits });
    const result = await f.run({ test: command }, { baseline: base, register: () => {} });
    expect(result.kind).toBe(missedLimits ? "forgiven" : "failed");
    expect(proved(result).at(-1)!.decision).toMatchObject({ manifest: { kind: "complete" }, verdict: missedLimits ? { kind: "forgiven", fingerprints: [limit] } : { kind: "failed" } });

    // Vitest's global teardown comes after its word on coverage. When it fails too, nothing is settled.
    const down = f.manifest("uncovered", "teardown");
    Object.assign(base.commands.test!, { commandIdentity: sha256(down) });
    expect((await fixtureAgain(f, down, base)).kind).toBe("unproved");

    // Beside an old failure, the repair hears of the limit alone.
    const beside = f.manifest("red-uncovered");
    Object.assign(base.commands.test!, { commandIdentity: sha256(beside), recordedTests: [{ project: "", file: "tests/one.test.js", title: "recorded-baseline", messages: [] }] });
    const both = await fixtureAgain(f, beside, base);
    expect(both.kind).toBe(missedLimits ? "forgiven" : "failed");
    if (!missedLimits) expect(both.gates.at(-1)!.meta).toMatchObject({ failingTests: [limit], failingFiles: [] });
    expect(result.gates.at(-1)!.details).toContain(missedLimits ? "only 1 baseline-recorded failure occurrence(s) (forgiven)" : "the suite misses a limit on coverage that the project sets");
  }
}, 60_000);

test("test: both script/held-lease manifest controls admit test only after a clean quiescent build. Exercise discovery/first-pass/continuation drift and the opening check after parent authorization. Persistent dirt stops both test execution and lint that would restore the bytes. A clean battery completes. A real background generator is reaped before the test reads raw S or proof is refused", async () => {
  const cases = [
    { manifested: false, ambient: undefined },
    { manifested: true, ambient: "unrelated-parent-command" },
    { manifested: true, ambient: undefined },
  ];
  for (const { manifested, ambient } of cases) {
    vi.stubEnv(COMMAND_LEASE_TOKEN_ENV, ambient);
    const dirty = fixture();
    const dirtyResult = await dirty.run({ build: `${dirty.mark("build")}; printf 'drift\\n' > tracked`,
      test: manifested ? dirty.manifest() : dirty.mark("script"), lint: dirty.lint });
    expect(dirtyResult.kind).toBe("unproved");
    expect(dirty.lines()).toEqual(["build"]);

    const clean = fixture();
    const admissions: string[] = [];
    const leases: string[] = [];
    const schedulerHeld: boolean[] = [];
    let commandLeases = 0;
    let reserved = false;
    const result = await runWithCommandLease(async (_command, execute) => {
      commandLeases++;
      reserved = true;
      try { return await execute("test-command-lease"); }
      finally { reserved = false; }
    }, () => clean.run({ build: `${clean.mark("build")}; touch ignored`, test: manifested ? clean.manifest("continuation") : clean.mark("script"), lint: clean.lint }, {
      afterAuthorize(invocation) {
        admissions.push(invocation.role);
        schedulerHeld.push(reserved);
        if (invocation.role !== "scripted") leases.push(readHolder(join(clean.repo, ".git", "tickmarkr-runner.lease"))?.token ?? "");
      },
    }));
    expect(commandLeases).toBe(manifested ? 1 : 0);
    proved(result);
    expect(result.kind).toBe("green");
    expect(schedulerHeld).toEqual(manifested
      ? [false, true, true, true, true, false]
      : [false, false, false]);
    expect(admissions).toEqual(manifested
      ? ["scripted", "discovery", "first-pass", "continuation-discovery", "continuation", "scripted"]
      : ["scripted", "scripted", "scripted"]);
    if (manifested) {
      expect(leases).toHaveLength(4);
      expect(leases[0]).toBeTruthy();
      expect(new Set(leases).size).toBe(1);
    }
  }
  vi.unstubAllEnvs();

  for (const [phase, prior] of [
    ["discovery", ["discovery"]],
    ["first-pass", ["discovery", "first-pass"]],
    ["continuation-discovery", ["discovery", "first-pass", "continuation-discovery"]],
    ["continuation", ["discovery", "first-pass", "continuation-discovery", "continuation"]],
  ] as const) {
    const f = fixture();
    const result = await f.run({ build: f.mark("build"), test: f.manifest(phase.startsWith("continuation") ? "continuation" : "clean", phase + "-dirty"), lint: f.lint });
    expect(result.kind).toBe("unproved");
    expect(f.lines()).toEqual(["build", ...prior]);
  }

  for (const manifested of [false, true]) {
    const opening = fixture();
    const blocked = await opening.run({ build: opening.mark("build"), test: manifested ? opening.manifest() : opening.mark("script"), lint: opening.lint }, {
      afterAuthorize(invocation) {
        if (invocation.gate === "test") writeFileSync(join(invocation.cwd, "tracked"), "after authorization\n");
      },
    });
    expect(blocked.kind).toBe("unproved");
    expect(opening.lines()).toEqual(["build"]);
    expect(blocked.gates.find(row => row.gate === "test")?.evidenceReceipt).toBeUndefined();

    const background = fixture();
    const delayed = join(background.runDir, "generator-finished");
    const savedPid = join(background.runDir, "generator-pid");
    const result = await background.run({ build:
      `(sleep 3; printf 'drift\\n' > tracked; touch ${shq(delayed)}) </dev/null >/dev/null 2>&1 & echo $! > ${shq(savedPid)}; ${background.mark("build")}`,
      test: manifested ? background.manifest() : `test "$(cat tracked)" = raw && ${background.mark("script")}`, lint: background.lint });
    expect(existsSync(savedPid)).toBe(true);
    expect(existsSync(delayed)).toBe(false);
    if (result.kind === "green") {
      expect(proved(result).every(proof => proof.closing.quiescent)).toBe(true);
      const pid = Number(readFileSync(savedPid, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(background.lines()).toEqual(manifested ? ["build", "discovery", "first-pass", "lint"] : ["build", "script", "lint"]);
    } else {
      expect(result.kind).toBe("unproved");
      expect(background.lines()).toEqual(["build"]);
    }
  }
}, 60_000);

test("test: raw S is the only admissible checkout. A real Git replacement changes tracked bytes. Walk each raw tree path component through actual directory entries using lossless names. Require real tracked parent directories. At every opening or close refuse omitted entries or any case-folded or normalization alias or unrepresentable name. Retain allowed ignored or untracked output. Seal the exact-entry witness policy. On a case-insensitive volume merge independently checkable parents with case-distinct same-byte test names. Refuse even when HEAD, index and per-name bytes match. A genuinely distinct same-byte control completes", async () => {
  const f = fixture();
  writeFileSync(join(f.repo, "tracked"), "replacement\n");
  git(f.repo, "commit", "-qam", "replacement");
  const other = git(f.repo, "rev-parse", "HEAD");
  git(f.repo, "reset", "--hard", f.rawS);
  git(f.repo, "replace", f.rawS, other);
  // Focused verification starts its own Git commands with replacements disabled. This
  // control deliberately observes the replacement before asking the candidate to refuse it.
  const replacementEnv = { ...process.env };
  delete replacementEnv.GIT_NO_REPLACE_OBJECTS;
  expect(execFileSync("git", ["-C", f.repo, "show", `${f.rawS}:tracked`], {
    encoding: "utf8", env: replacementEnv,
  }).trim()).toBe("replacement");
  const startup = join(f.runDir, "bash-env");
  writeFileSync(startup, "unset GIT_NO_REPLACE_OBJECTS\n");
  const control = await f.run({ build: "touch ignored untracked",
    test: 'test "$GIT_NO_REPLACE_OBJECTS" = 1 && test "$(git show HEAD:tracked)" = raw && test "$(cat tracked)" = raw && test -f ignored && test -f untracked' }, {
    evidence: { env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "0", BASH_ENV: startup } },
  });
  expect(proved(control).every(proof => proof.opening.witness.policy === EXACT_CANDIDATE_WITNESS)).toBe(true);
  expect(control.kind).toBe("green");

  for (const drift of ["file", "parent", "mode", "reflog", "index"] as const) {
    const variant = fixture();
    const changed = await variant.run({ test: variant.mark("did run") }, {
      afterAuthorize({ cwd }) {
        if (drift === "file") renameSync(join(cwd, "tracked"), join(cwd, "Tracked"));
        if (drift === "mode") chmodSync(join(cwd, "tracked"), 0o755);
        if (drift === "reflog") {
          const admin = git(cwd, "rev-parse", "--absolute-git-dir");
          writeFileSync(join(admin, "logs/HEAD"), readFileSync(join(admin, "logs/HEAD"), "utf8") + "\n");
        }
        if (drift === "index") git(cwd, "update-index", "--assume-unchanged", "tracked");
        if (drift === "parent") {
          renameSync(join(cwd, "tests"), join(cwd, "untracked-tests"));
          symlinkSync("untracked-tests", join(cwd, "tests"));
        }
      },
    });
    expect(changed.kind).toBe("unproved");
    expect(variant.lines()).toEqual([]);
  }

  const symlink = fixture(makeRepo({ target: "same", other: "same" }));
  symlinkSync("target", join(symlink.repo, "link"));
  git(symlink.repo, "add", "link");
  git(symlink.repo, "commit", "-qm", "track symlink");
  const symlinkJob = { ...symlink.job, rawS: git(symlink.repo, "rev-parse", "HEAD") };
  const retargeted = await symlink.run({ test: "rm link && ln -s other link", lint: symlink.mark("lint") }, { job: symlinkJob });
  expect(retargeted.kind).toBe("unproved");
  expect(symlink.lines()).toEqual([]);

  const crlf = fixture(makeRepo({ ".gitattributes": "raw.txt text eol=crlf\n", "raw.txt": "raw\n" }));
  expect(git(crlf.repo, "cat-file", "blob", "HEAD:raw.txt")).toBe("raw");
  expect((await crlf.run({ test: crlf.mark("transformed") })).kind).toBe("unproved");
  expect(crlf.lines()).toEqual([]);

  const malformed = fixture(makeRepo({ raw: "same" }));
  const blob = git(malformed.repo, "rev-parse", "HEAD:raw");
  const invalidTree = execFileSync("git", ["-C", malformed.repo, "mktree", "-z"], {
    input: Buffer.concat([Buffer.from(`100644 blob ${blob}\tbad-`), Buffer.from([0xff, 0])]), encoding: "utf8",
  }).trim();
  const invalidS = git(malformed.repo, "commit-tree", invalidTree, "-p", malformed.rawS, "-m", "invalid path bytes");
  expect((await malformed.run({ test: malformed.mark("unrepresentable") }, { job: { ...malformed.job, rawS: invalidS } })).kind).toBe("unproved");
  expect(malformed.lines()).toEqual([]);

  for (const names of [["Case.test.js", "case.test.js"], ["café.test.js", "cafe\u0301.test.js"], ["first.test.js", "second.test.js"]]) {
    const r = makeRepo({ "anchor": "base" });
    git(r, "config", "core.ignorecase", "false");
    git(r, "config", "core.precomposeunicode", "false");
    const base = git(r, "rev-parse", "HEAD");
    const parents: string[] = [];
    for (const name of names) {
      const blob = execFileSync("git", ["-C", r, "hash-object", "-w", "--stdin"], { input: "same\n", encoding: "utf8" }).trim();
      const tests = execFileSync("git", ["-C", r, "mktree", "-z"], {
        input: Buffer.from(`100644 blob ${blob}\t${name}\0`), encoding: "utf8",
      }).trim();
      const root = execFileSync("git", ["-C", r, "mktree"], {
        input: `100644 blob ${git(r, "rev-parse", base + ":anchor")}\tanchor\n040000 tree ${tests}\ttests\n`, encoding: "utf8",
      }).trim();
      const parent = git(r, "commit-tree", root, "-p", base, "-m", name);
      git(r, "checkout", "-q", "-f", "--detach", parent);
      expect(readFileSync(join(r, "tests", name), "utf8")).toBe("same\n");
      // Each parent is independently checkable even when the two names cannot coexist on disk.
      expect(git(r, "ls-files", "tests")).toBe(git(r, "ls-tree", "-r", "--name-only", parent, "tests"));
      parents.push(parent);
    }
    const merged = git(r, "merge-tree", "--write-tree", parents[0]!, parents[1]!);
    const rawS = git(r, "commit-tree", merged, "-p", parents[0]!, "-p", parents[1]!, "-m", "independent parents");
    const rawNames = git(r, "ls-tree", "--name-only", rawS + ":tests").split("\n");
    expect(rawNames).toHaveLength(2);
    const sensitivity = makeTestTempDir("case-probe-");
    writeFileSync(join(sensitivity, names[0]!), "same\n");
    const aliases = existsSync(join(sensitivity, names[1]!)) || !readdirSync(sensitivity).includes(names[0]!);
    const mergedFixture = fixture(r);
    const testCommand = names.map(name => `test "$(cat ${shq(join("tests", name))})" = same`).join(" && ");
    let observed: { head: string; index: string[]; contents: string[]; entries: string[] } | undefined;
    const remove = gitTools.removeWorktree;
    const inspectCleanup = vi.spyOn(gitTools, "removeWorktree").mockImplementation(async (repo, path) => {
      if (aliases && repo === r && existsSync(join(path, "tests"))) {
        observed = { head: git(path, "rev-parse", "HEAD"), index: git(path, "ls-files", "tests").split("\n"),
          contents: names.map(name => readFileSync(join(path, "tests", name), "utf8")), entries: readdirSync(join(path, "tests")) };
      }
      await remove(repo, path);
    });
    const result = await mergedFixture.run({ test: testCommand }, { job: { ...mergedFixture.job, rawS } }).finally(() => inspectCleanup.mockRestore());
    if (aliases) {
      expect(result.kind).toBe("unproved");
      expect(result.gates).toEqual([]);
      if (names[0] === "Case.test.js") {
        expect(observed).toMatchObject({ head: rawS, index: names.map(name => `tests/${name}`), contents: ["same\n", "same\n"] });
        expect(observed?.entries).toHaveLength(1);
      }
    } else {
      expect(result.kind).toBe("green");
      proved(result);
    }
  }
}, 60_000);

test("test: candidate verdicts distinguish manifested completion from partial output and require fresh parent-sealed scripted completion for green or baseline forgiveness. An absent close, substituted termination or lost producer record yields no proof. Optional-tail expiry preserves a genuine completion", async () => {
  const good = fixture();
  const manifest = await good.run({ test: good.manifest() }, { evidence: { quotaBytes: 0 } });
  const phases = proved(manifest);
  const seal = phases.at(-1)!;
  expect(manifest.kind).toBe("green");
  expect(seal.decision.manifest).toMatchObject({ kind: "complete", expectedFiles: 1, completedFiles: 1 });
  const reader = createStackProofReader(good.proofDirectory);
  expect(phases.every(proof => reader.verify(proof))).toBe(true);
  const listening = phases.find(proof => proof.opening.role === "discovery")!;
  expect(existsSync(join(good.runDir, `candidate-listing-${listening.opening.nonce}.json`))).toBe(true);
  expect(manifest.gates[0]!.evidenceReceipts?.[0]?.availability).toBe("expired");

  const partial = fixture();
  const incomplete = await partial.run({ test: partial.manifest("partial"), lint: partial.lint });
  expect(incomplete.kind).toBe("unproved");
  expect(partial.lines()).toEqual(["discovery", "first-pass"]);
  expect(readdirSync(partial.proofDirectory).filter(name => name.startsWith("completion-"))).toEqual([]);

  for (const exit of [0, 1]) {
    const f = fixture();
    const cmd = `echo 'FAIL recorded-baseline'; exit ${exit}`;
    const result = await f.run({ test: cmd }, { baseline: baseline(f.rawS, cmd), evidence: { quotaBytes: 0 } });
    const proof = proved(result)[0]!;
    const recovery = createStackProofReader(f.proofDirectory);
    expect(result.kind).toBe(exit === 0 ? "green" : "forgiven");
    expect(result.gates[0]!.evidenceReceipt?.availability).toBe("expired");
    expect(recovery.read(proof.identity)).toEqual(proof);
    const substituted = structuredClone(proof);
    substituted.closing.receipt.termination.exitCode = exit === 0 ? 1 : 0;
    expect(recovery.verify(substituted)).toBe(false);
    const record = readdirSync(f.proofDirectory).find(name => name.startsWith("completion-"))!;
    rmSync(join(f.proofDirectory, record));
    expect(recovery.read(proof.identity)).toBeUndefined();
  }
  const timeout = fixture();
  const cmd = "echo 'FAIL recorded-baseline'; while :; do :; done";
  const timedBaseline = baseline(timeout.rawS, cmd);
  timedBaseline.commands.test!.ceilingMs = 80;
  expect((await timeout.run({ test: cmd }, { baseline: timedBaseline })).kind).toBe("unproved");
  expect(readdirSync(timeout.proofDirectory).filter(name => name.startsWith("completion-"))).toEqual([]);
}, 60_000);

test("a genuine unforgiven candidate failure survives optional-tail expiry", async () => {
  const red = fixture();
  const newFailure = "echo 'FAIL real-new-failure'; exit 1";
  const unforgiven = await red.run({ test: newFailure }, {
    baseline: baseline(red.rawS, newFailure), evidence: { quotaBytes: 0 },
  });
  expect(unforgiven.kind).toBe("failed");
  expect(unforgiven.gates[0]).toMatchObject({
    pass: false, exitCode: 1, evidenceReceipt: { availability: "expired" },
  });
  expect(readdirSync(red.proofDirectory).filter(name => name.startsWith("completion-"))).toEqual([]);
}, 60_000);

test("test: changed checkout cancellation and cleanup refusal yield no admissible candidate proof", async () => {
  const f = fixture();
  const changed = await f.run({ test: "printf 'changed\\n' > tracked", lint: f.lint });
  expect(changed.kind).toBe("unproved");
  expect(f.lines()).toEqual([]);

  const cancelled = fixture();
  const controller = new AbortController();
  const until = Date.now() + 10_000;
  const abort = setInterval(() => {
    if (existsSync(cancelled.trace) || Date.now() >= until) controller.abort("candidate cancelled");
  }, 20);
  try {
    const result = await cancelled.run({ test: `printf 'changed\\n' > tracked; ${cancelled.mark("started")}; while :; do :; done`, lint: cancelled.lint }, { signal: controller.signal });
    expect(result).toMatchObject({ kind: "cancelled", details: "candidate cancelled" });
    expect(cancelled.lines()).toEqual(["started"]);
    expect(readdirSync(cancelled.proofDirectory).filter(name => name.startsWith("completion-"))).toEqual([]);
  } finally { clearInterval(abort); }

  const cleanup = fixture();
  const remove = gitTools.removeWorktree;
  let denied: string | undefined;
  const spy = vi.spyOn(gitTools, "removeWorktree").mockImplementation(async (repo, path) => {
    if (repo === cleanup.repo && basename(path).startsWith("candidate-verify-") && !denied) {
      denied = path;
      throw new Error(`cleanup of ${path} through ${join(repo, ".git")} failed: rm -rf ${shq(path)} (1): Permission denied`);
    }
    await remove(repo, path);
  });
  try {
    const result = await cleanup.run({ test: "true" });
    expect(result).toMatchObject({ kind: "unproved", details: expect.stringContaining("Permission denied") });
    expect(result.gates[0]).toMatchObject({ gate: "test", pass: true });
    expect(existsSync(denied!)).toBe(true);
    expect(readdirSync(cleanup.proofDirectory).filter(name => name.startsWith("completion-"))).toEqual([]);
  } finally {
    spy.mockRestore();
    if (denied && lstatSync(denied, { throwIfNoEntry: false })) await remove(cleanup.repo, denied);
  }
}, 60_000);

test("candidate construction keeps ordered parents across two members and moves no branch", async () => {
  const repo = makeRepo({ shared: "base" });
  const expected = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "integration", expected);
  const members = ["one", "two"].map(branch => {
    git(repo, "checkout", "-qb", branch, expected);
    writeFileSync(join(repo, branch), branch);
    git(repo, "add", branch);
    git(repo, "commit", "-qm", branch);
    return { branch, gated: git(repo, "rev-parse", "HEAD"), message: `candidate for ${branch}` };
  });
  // An ordinary ancestry query now sees the first task as integrated. Raw construction still merges it.
  git(repo, "replace", expected, members[0]!.gated);
  const refs = git(repo, "for-each-ref", "refs/heads");
  const result = await buildChain(repo, { branch: "integration", expected, members });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const [first, second] = result.members;
  expect(first).toMatchObject({ kind: "candidate", parents: [expected, members[0]!.gated] });
  expect(second).toMatchObject({ kind: "candidate", commit: result.commit, parents: [first!.commit, members[1]!.gated] });
  expect(readRawStackCommit(repo, result.commit).parents).toEqual([first!.commit, members[1]!.gated]);
  expect(git(repo, "--no-replace-objects", "ls-tree", "--name-only", result.commit)).toBe("one\nshared\ntwo");
  expect(git(repo, "for-each-ref", "refs/heads")).toBe(refs);
  expect(git(repo, "rev-parse", "HEAD")).toBe(members[1]!.gated);
});

test("stack candidate commits preserve configured Git identities and use an internal identity when Git has none", async () => {
  const repo = makeRepo({ tracked: "base" });
  const expected = git(repo, "rev-parse", "HEAD");
  git(repo, "branch", "integration", expected);
  git(repo, "checkout", "-qb", "task", expected);
  writeFileSync(join(repo, "tracked"), "task");
  git(repo, "commit", "-qam", "task");
  const members = [{ branch: "task", gated: git(repo, "rev-parse", "HEAD"), message: "candidate" }];

  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_AUTHOR_NAME", undefined);
  vi.stubEnv("GIT_AUTHOR_EMAIL", undefined);
  vi.stubEnv("GIT_COMMITTER_NAME", undefined);
  vi.stubEnv("GIT_COMMITTER_EMAIL", undefined);
  git(repo, "config", "author.name", "Configured Author");
  git(repo, "config", "author.email", "author@example.test");
  git(repo, "config", "committer.name", "Configured Committer");
  git(repo, "config", "committer.email", "committer@example.test");
  const identity = async () => {
    const result = await buildChain(repo, { branch: "integration", expected, members });
    if (!result.ok) throw new Error(JSON.stringify(result));
    return git(repo, "show", "-s", "--format=%an <%ae>%n%cn <%ce>", result.commit);
  };
  expect(await identity()).toBe("Configured Author <author@example.test>\nConfigured Committer <committer@example.test>");

  for (const key of ["user.name", "user.email", "author.name", "author.email", "committer.name", "committer.email"]) {
    git(repo, "config", "--unset", key);
  }
  git(repo, "config", "user.useConfigOnly", "true");
  vi.stubEnv("GIT_AUTHOR_NAME", "");
  vi.stubEnv("GIT_COMMITTER_NAME", "");
  expect(await identity()).toBe("tickmarkr <tickmarkr@localhost>\ntickmarkr <tickmarkr@localhost>");
});

test("candidate construction distinguishes conflict moved head ancestry refusal and step failure. Scratch and verify-only checks reject symbolic same-OID refs", async () => {
  const repo = makeRepo({ tracked: "base" });
  const base = git(repo, "rev-parse", "HEAD");
  const member = (branch: string, file: string) => {
    git(repo, "checkout", "-qb", branch, base);
    writeFileSync(join(repo, file), branch);
    git(repo, "add", file);
    git(repo, "commit", "-qm", branch);
    return { branch, gated: git(repo, "rev-parse", "HEAD"), message: branch };
  };
  const integration = member("integration", "tracked");
  const conflict = member("conflict", "tracked");
  const clean = member("clean", "separate");
  const branch = integration.branch;
  const expected = integration.gated;
  const options = { branch, expected, members: [clean] };
  expect(await buildChain(repo, { ...options, members: [conflict] })).toMatchObject({
    conflict: expect.stringContaining("CONFLICT (content): Merge conflict in tracked"),
  });
  expect(await buildChain(repo, { ...options, members: [{ ...clean, gated: base }] })).toMatchObject({
    tipMoved: { gatedCommit: base, branchTip: clean.gated },
  });
  expect(await buildChain(repo, { ...options, expected: base })).toMatchObject({
    integrationMoved: { leg: "value", found: expected, stage: "check" },
  });
  expect(await buildChain(repo, { ...options, branch: "missing" })).toMatchObject({ integrationMoved: { leg: "missing" } });
  writeFileSync(join(repo, ".git", "refs/heads/unreadable"), "not an oid\n");
  expect(await buildChain(repo, { ...options, branch: "unreadable" })).toMatchObject({
    integrationMoved: { leg: "unreadable" },
  });
  expect(await buildChain(repo, { ...options, members: [{ ...clean, branch: "unreadable" }] }))
    .toMatchObject({ ok: false, conflict: expect.stringContaining("unreadable") });
  git(repo, "symbolic-ref", "refs/heads/symbolic", "refs/heads/integration");
  expect(await buildChain(repo, { ...options, branch: "symbolic" })).toMatchObject({ integrationMoved: { leg: "symbolic" } });
  expect(await buildChain(repo, { ...options, members: [{ ...clean, branch: "missing" }] })).toMatchObject({ ok: false, conflict: expect.any(String) });

  git(repo, "branch", "ancestral", base);
  const ancestral = { ...clean, branch: "ancestral", gated: base };
  const untouched = vi.fn();
  expect(await buildChain(repo, { ...options, members: [ancestral], seam: untouched })).toMatchObject({ alreadyIntegrated: { gated: base } });
  expect(await buildChain(repo, { ...options, members: [integration] })).toMatchObject({ alreadyIntegrated: { gated: expected } });
  const detachedMerge = git(repo, "commit-tree", git(repo, "rev-parse", `${expected}^{tree}`), "-p", expected, "-p", base, "-m", "unrecorded ancestry");
  expect(await buildChain(repo, { ...options, members: [{ ...ancestral, merged: [detachedMerge] }] }))
    .toMatchObject({ alreadyIntegrated: { gated: base } });
  expect(await buildChain(repo, { ...options, members: [{ ...clean, ancestorOnly: true }], seam: untouched }))
    .toMatchObject({ infra: { step: "ancestry" } });
  expect(untouched.mock.calls).toEqual([["ancestry"], ["ancestry"]]);
  for (const step of ["ancestry", "merge-tree", "commit-tree"]) {
    expect(await buildChain(repo, { ...options, seam: at => at === step ? { code: 128, stderr: "injected", stdout: "" } : undefined }))
      .toEqual({ ok: false, infra: { step, message: "injected" } });
  }

  const result = await buildChain(repo, options);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const candidate = result.commit;
  git(repo, "update-ref", "refs/heads/integration", candidate, expected);
  for (const ancestorOnly of [false, true]) {
    expect(await buildChain(repo, { ...options, expected: candidate, members: [{ ...clean, ancestorOnly, merged: [candidate] }] }))
      .toMatchObject({ ok: true, commit: candidate, members: [{ kind: "already-merged", commit: candidate }] });
  }

  const keys = { runId: "run", attemptKey: "attempt", transactionKey: "transaction" };
  const scratch = stackScratchRef(keys.runId);
  const qualification = await qualifyStackRefBackend(repo);
  const missing = { kind: "missing" } as const;
  const regular = { kind: "regular", commit: candidate } as const;
  acquireRunLock(repo, keys.runId);
  try {
    const approval = await acquireApprovalSerialization(repo, keys.runId);
    try {
      const ownership = vi.fn();
      const startWork = vi.fn();
      const hooks = { beforePrepare: ownership, prepared: startWork };
      expect(await moveStackRef(repo, qualification, keys, { kind: "verify", ref: scratch, rawS: candidate, expected: missing }, {
        beforePrepare: ownership,
        prepared() { expect(existsSync(join(repo, ".git", scratch + ".lock"))).toBe(true); },
      })).toEqual({ ok: true, kind: "verified" });
      expect(await moveStackRef(repo, qualification, keys, { kind: "scratch", expected: missing, rawS: candidate }, {
        beforePrepare() { throw new Error("ownership refused"); }, prepared: startWork,
      })).toMatchObject({ ok: false, details: expect.stringContaining("ownership refused") });
      expect(startWork).not.toHaveBeenCalled();
      await settleStackRefPreparation(repo, qualification, keys, ownedScratchMove(keys.runId, missing, candidate));
      expect(await moveStackRef(repo, qualification, keys, { kind: "scratch", expected: missing, rawS: candidate }, hooks))
        .toEqual({ ok: true, kind: "moved" });
      expect(ownership).toHaveBeenCalledWith(expect.objectContaining({ ...keys, ref: scratch, pid: expect.any(Number) }));
      expect(await moveStackRef(repo, qualification, keys, { kind: "verify", ref: scratch, rawS: candidate, expected: regular }, {
        beforePrepare: ownership,
        prepared() {
          expect(existsSync(join(repo, ".git", scratch + ".lock"))).toBe(true);
          expect(git(repo, "rev-parse", scratch)).toBe(candidate);
        },
      })).toEqual({ ok: true, kind: "verified" });
      expect(await moveStackRef(repo, qualification, keys, { kind: "scratch", expected: regular, rawS: expected }, hooks))
        .toEqual({ ok: true, kind: "moved" });
      expect(git(repo, "rev-parse", scratch)).toBe(expected);
      git(repo, "symbolic-ref", scratch, "refs/heads/integration");
      startWork.mockClear();
      for (const operation of [
        { kind: "scratch", expected: regular, rawS: expected },
        { kind: "scratch", expected: missing, rawS: expected },
        { kind: "verify", ref: scratch, rawS: candidate, expected: regular },
      ] as const) {
        expect(await moveStackRef(repo, qualification, keys, operation, hooks)).toMatchObject({
          ok: false, kind: "refused", state: { kind: "symbolic", commit: candidate },
        });
        expect(git(repo, "symbolic-ref", scratch)).toBe("refs/heads/integration");
        expect(git(repo, "rev-parse", "refs/heads/integration")).toBe(candidate);
        expect(existsSync(join(repo, ".git", scratch + ".lock"))).toBe(false);
      }
      expect(startWork).not.toHaveBeenCalled();
      git(repo, "symbolic-ref", "--delete", scratch);
      git(repo, "update-ref", "--no-deref", scratch, candidate);
      expect(await moveStackRef(repo, qualification, { ...keys, transactionKey: "symbolic-race" }, { kind: "verify", ref: scratch, rawS: candidate, expected: regular }, {
        beforePrepare() { git(repo, "symbolic-ref", scratch, "refs/heads/integration"); },
        prepared: startWork,
      })).toMatchObject({ ok: false, kind: "refused", state: { kind: "symbolic", commit: candidate } });
      expect(startWork).not.toHaveBeenCalled();
    } finally { approval.release(); }
  } finally { releaseRunLock(repo); }
}, 30_000);

test("scratch CAS and verify-only refuse symbolic same-OID refs and preserve existing raw-candidate and witness behavior", async () => {
  const f = fixture();
  const key = { runId: f.job.runId, attemptKey: f.job.joinKey, transactionKey: "symbolic-race" };
  const ref = stackScratchRef(key.runId);
  const expected = { kind: "regular", commit: f.rawS } as const;
  git(f.repo, "update-ref", "refs/heads/same-raw", f.rawS);
  const qualification = await qualifyStackRefBackend(f.repo);
  acquireRunLock(f.repo, key.runId);
  try {
    const approval = await acquireApprovalSerialization(f.repo, key.runId);
    try {
      for (const operation of [
        { kind: "scratch", expected, rawS: f.rawS },
        { kind: "verify", ref, expected, rawS: f.rawS },
      ] as const) {
        git(f.repo, "update-ref", "--no-deref", ref, f.rawS);
        const prepared = vi.fn();
        expect(await moveStackRef(f.repo, qualification, { ...key, transactionKey: operation.kind }, operation, {
          beforePrepare() { git(f.repo, "symbolic-ref", ref, "refs/heads/same-raw"); },
          prepared,
        })).toMatchObject({ ok: false, kind: "refused", state: { kind: "symbolic", commit: f.rawS } });
        expect(prepared).not.toHaveBeenCalled();
        expect(git(f.repo, "symbolic-ref", ref)).toBe("refs/heads/same-raw");
        expect(git(f.repo, "rev-parse", "refs/heads/same-raw")).toBe(f.rawS);
        expect(existsSync(join(qualification.repository, ref + ".lock"))).toBe(false);
      }
    } finally { approval.release(); }
  } finally { releaseRunLock(f.repo); }

  const result = await f.run({ test: `test "$(cat tracked)" = raw && ${f.mark("raw candidate verified")}` });
  expect(result.kind).toBe("green");
  expect(f.lines()).toEqual(["raw candidate verified"]);
  expect(proved(result)).toMatchObject([{ opening: { witness: { policy: EXACT_CANDIDATE_WITNESS, rawS: f.rawS } } }]);
}, 30_000);
