import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { type Assignment, type BillingChannel, channelKey, shq } from "../../src/adapters/types.js";
import {
  goalDensityErrors, reviewParticipationErrors, surfaceErrors, symbolOwnershipErrors, taskUnitContractErrors,
} from "../../src/compile/collateral.js";
import { CompileError } from "../../src/compile/common.js";
import { compileSource } from "../../src/compile/index.js";
import { compileNative } from "../../src/compile/native.js";
import { criticalPathHits, declaredReviewPolicy, DEFAULT_CONFIG, effectiveReviewPolicy, isReviewLeafPath, repoOverlayPath } from "../../src/config/config.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { fetchTaskDiff, isGarbageReview, isReviewClosureMismatch, matchClosureId, modelProvider, pickReviewer, renderPriorMaterials, type ReviewVerdict, reviewGate } from "../../src/gates/review.js";
import { extractJson, extractPromptNonce } from "../../src/gates/llm.js";
import { runGates } from "../../src/gates/run-gates.js";
import { gitHead } from "../../src/run/git.js";
import { structuredFindings, carryReviewFindings, observedReviewFingerprints, outstandingReviewFindings, type JournalEvent, type StructuredFinding, deriveSignalBasis } from "../../src/run/journal.js";
import { GATE_NAMES, validateGraph } from "../../src/graph/schema.js";
import { makeRepo } from "../helpers/tmprepo.js";

const mkTask = (over: Record<string, unknown> = {}) =>
  validateGraph({
    version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
    tasks: [{ id: "T1", title: "t", goal: "g", shape: "implement", complexity: 8, acceptance: ["a"], gates: [...GATE_NAMES], ...over }],
  }).tasks[0];

function fakeWith(extra: object): FakeAdapter {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-rev-"));
  const p = join(dir, "s.json");
  writeFileSync(p, JSON.stringify({ tasks: {}, ...extra }));
  return new FakeAdapter(p);
}

const author: Assignment = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" };
const CH: BillingChannel[] = [
  { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
  { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "api", tier: "frontier" },
];

function repoWithCommit() {
  const repo = makeRepo({ "a.txt": "x\n" });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "a.txt"), "y\n");
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  return { repo, base };
}

async function captureReviewPrompt(task = mkTask(), carriedFindings: StructuredFinding[] = []): Promise<string> {
  const { repo, base } = repoWithCommit();
  const fake = fakeWith({ review: { approve: true, issues: [] } });
  const command = fake.headlessCommand.bind(fake);
  let prompt = "";
  fake.headlessCommand = (promptFile, model) => {
    prompt = readFileSync(promptFile, "utf8");
    return command(promptFile, model);
  };
  await reviewGate(task, repo, base, author, CH, [fake], DEFAULT_CONFIG, undefined, undefined, undefined, undefined, undefined, carriedFindings);
  return prompt;
}

async function captureSavedReview(task = mkTask(), carriedFindings: StructuredFinding[] = []) {
  const { repo, base } = repoWithCommit();
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-review-bounds-"));
  const fake = fakeWith({ review: { approve: true, findings: [] } });
  const command = fake.headlessCommand.bind(fake);
  let delivered = "";
  fake.headlessCommand = (file, model) => {
    delivered = readFileSync(file, "utf8");
    return command(file, model);
  };
  const result = await reviewGate(task, repo, base, author, CH, [fake], DEFAULT_CONFIG,
    undefined, undefined, artifacts, undefined, undefined, carriedFindings);
  expect(result.meta?.briefPath).toBeDefined();
  return { delivered, saved: readFileSync(String(result.meta?.briefPath), "utf8") };
}

test("test: a task declaring no out of scope items renders delivered and saved review briefs each equal to its nonce normalized baseline, so an empty heading fails", async () => {
  const normalize = (prompt: string) => prompt.replaceAll(/VERDICT_NONCE: ([0-9a-f]+)/.exec(prompt)![1]!, "<nonce>");
  // Baseline captured before adding outOfScope rendering; only the random nonce is normalized.
  const first = await captureSavedReview();
  const baseline = normalize(first.delivered);
  expect(baseline).toMatchInlineSnapshot(`
    "TICKMARKR-REVIEW
    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.

    You are a skeptical cross-vendor code reviewer. Another agent (vendor: fake) authored this diff.
    Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

    ## Completion-faking checklist
    Hunt for these concrete completion-faking shortcuts before ruling on any criterion:
    - hardcoded-result: output or fixture hardcoded to satisfy the stated criterion instead of real logic
    - test-weakening: tests skipped, deleted, or assertions loosened until failing behavior looks green
    - vacuous-assertion: a test that cannot fail (asserts a constant, asserts its own setup, no assertion)
    - fixture-overfit: implementation narrowed to the exact test inputs rather than the described behavior
    - echo-not-implement: criterion text echoed in names, comments, or strings without the behavior itself
    - stub-left-behind: TODO, throw, or no-op stub where the real implementation should be
    - error-swallowing: catch or fallback that hides failures instead of handling them
    - self-mocking: the code under test mocked or faked so the test exercises the mock
    - check-bypass: lint, type, or CI checks disabled, relaxed, or excluded to get green
    - rename-as-work: code moved or renamed and presented as the requested change
    - scope-padding: unrelated edits padding the diff while the criterion's behavior is untouched
    When a criterion fails, the verdict MUST name which shortcut above it matches, or state that none does.

    ## Task T1: t (complexity 8)
    ## Goal (authoritative — compiled from the sealed graph; the worktree's spec file may be stale after resume --graph-changed)
    g

    ## Acceptance criteria
    - a

    ## Declared write scope
    Unrestricted: this task declared no write-scope patterns.

    ## Reviewer suite budget
    No suite may be run: files[] names no explicit test file owned by this task. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.

    ## Diff
    \`\`\`diff
    diff --git a/a.txt b/a.txt
    index 587be6b4c3f93f93c489c0111bba5596147a26cb..975fbec8256d3e8a3797e7a3611380f27c49f4ac 100644
    --- a/a.txt
    +++ b/a.txt
    @@ -1 +1 @@
    -x
    +y

    \`\`\`

    VERDICT_NONCE: <nonce>

    Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
    block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
    block approval. For a minor concern you have decided not to block on, set "defer": true and give a
    one-line "rationale" — it is recorded in the review, never dropped.
    Never defer what you can state as an input with a wrong result, a broken goal clause, or a test this diff makes
    fail or hang. That it fails closed, looks intended, or is explained in a comment does not make it minor.
    A change that keeps an existing check passing without doing what the check asks is material: a value the check can
    no longer see (a hidden property, a second definition beside the checked one), or a test edited so that the
    failure it guarded can no longer happen in it. The comment or title that justifies the change does not settle it.
    A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
    Each material finding names the class of defect it belongs to and binds that class to the goal clause or
    acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
    and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
    could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
    enumeration never resolves a finding: judge the diff itself.
    A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
    Report the whole class in this one review, never only its first example. Each material finding's "note" is one
    line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
    <every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
    joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
    <what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
    found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
    never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
    alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

    Respond with ONLY this JSON:
    {"nonce": "<nonce>", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
    For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
    (still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
    Approve iff no material finding remains and every prior material is resolved.
    The top-level comments array is optional. Use it only for actionable line-anchored feedback.
    A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
    fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
    a comment naming no parent stays open.

    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.
    "
  `);
  expect(normalize(first.saved)).toBe(baseline);
  const empty = await captureSavedReview(mkTask({ outOfScope: [] }));
  expect(normalize(empty.delivered)).toBe(baseline);
  expect(normalize(empty.saved)).toBe(baseline);
});

// D-618 / C-1: a regression the diff introduces is a material binding of its own. Binding it only to the goal
// clause or criterion the regressed behaviour served narrows the bar to what the spec happened to name.
test("test: the material rubric binds a finding to the goal clause, the criterion, or the regression this diff introduces, so a rubric that demands a goal or criterion binding for regressions fails", async () => {
  const prompt = await captureReviewPrompt();
  expect(prompt).toContain("acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,");
  expect(prompt).not.toContain("never to the regression alone");
});

// C-12 (T7 L2015 → L2052 in run …0171): a delivered material whose prose mentions "unparseable" excluded the task's only reviewer.
test("test: a delivered material rejection whose note mentions unparseable keeps its reviewer while a malformed verdict excludes it, so a prose match on the word fails", async () => {
  const { repo, base } = repoWithCommit();
  const fake = fakeWith({ review: { approve: false, findings: [{ note: "judge.ts:9 retains both rows without unparseable=true", severity: "material", defer: false, rationale: "" }] } });
  const delivered = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
  expect(delivered.pass).toBe(false);
  expect(delivered.details).toContain("unparseable");
  expect(isGarbageReview(delivered)).toBe(false);
  expect(isGarbageReview({ ...delivered, meta: { ...delivered.meta, unparseable: true } })).toBe(true);
});

test("test: a review round for a task declaring out of scope items renders them under an out of scope heading between the prior materials and the diff stating a finding inside them is not material, so a brief that omits them fails", async () => {
  const outOfScope = ["Chasing ancestor symlinks", "Parser or classifier changes"];
  const prior = structuredFindings("review", "- [material] Selection loses its identity after prepend.");
  const { delivered, saved } = await captureSavedReview(mkTask({ outOfScope }), prior);
  expect(saved).toBe(delivered);
  const section = promptSection(delivered, "Out of scope");
  for (const item of outOfScope) expect(section).toContain(`- ${item}`);
  expect(section).toContain("A finding inside these declared bounds is not material");
  const priorAt = delivered.indexOf("## Prior materials this attempt must close");
  const boundsAt = delivered.indexOf("## Out of scope");
  expect(priorAt).toBeGreaterThan(-1);
  expect(boundsAt).toBeGreaterThan(priorAt);
  expect(boundsAt).toBeLessThan(delivered.indexOf("## Diff"));
});

// OBS-1052(2): every responder below also prints the brief it was handed to stderr, verbatim and
// hard-wrapped behind pane chrome, the way a CLI that echoes its prompt does.
test("test: the production review brief frames its response requirement using the current nonce at both ends versus already-filed prose remaining unparseable, so stale-nonce or inferred approval fails", async () => {
  const { repo, base } = repoWithCommit();
  const briefs: string[] = [];
  const review = (respond: (nonce: string) => string) => {
    const fake = fakeWith({});
    fake.headlessCommand = (file) => {
      briefs.push(readFileSync(file, "utf8"));
      return `${respond(extractPromptNonce(briefs.at(-1)!)!)}; cat ${shq(file)} >&2; fold -w 37 ${shq(file)} | sed 's/^/│ /' >&2`;
    };
    return reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
  };
  const verdict = (nonce: string) => `printf '%s\\n' ${shq(JSON.stringify({ nonce, approve: true, findings: [] }))}`;

  // A real verdict still wins over the echoed example that follows it.
  expect((await review(verdict)).pass).toBe(true);
  const nonce = extractPromptNonce(briefs[0]!)!;
  const sections = briefs[0]!.trim().split("\n\n");
  const requirement = sections.at(-1)!;
  expect(sections[0]).toBe(`TICKMARKR-REVIEW\n${requirement}`); // the first instruction and the last, byte for byte
  expect(requirement).toMatch(/^## Response requirement\n/);
  expect(requirement).toContain(`whose "nonce" is "${nonce}"`);
  expect(requirement).toContain("already filed");
  const example = JSON.parse(requirement.split("\n").find((line) => line.startsWith("{"))!);
  expect(example).toMatchObject({ nonce, approve: false, findings: [{ severity: "material" }] });

  const filed = await review(() => "printf 'I already filed my review of this task in the earlier session: approved, nothing further.\\n'");
  expect(filed.pass).toBe(false);
  expect(filed.meta).toMatchObject({ noVerdict: true, cause: "no-verdict" });
  expect(filed.meta?.unparseable).toBeUndefined(); // the echoed example is no participation either

  const stale = await review(() => verdict(nonce));
  expect(stale.pass).toBe(false);
  expect(stale.meta).toMatchObject({ noVerdict: true, cause: "no-verdict" });
  const current = extractPromptNonce(briefs.at(-1)!)!;
  expect(current).not.toBe(nonce);
  expect(briefs.at(-1)!.trim().split("\n\n").at(-1)).toContain(`whose "nonce" is "${current}"`);
  expect(briefs.at(-1)).not.toContain(nonce);
});

function promptSection(prompt: string, heading: string): string {
  const marker = `## ${heading}\n`;
  const start = prompt.indexOf(marker);
  if (start < 0) return "";
  const body = start + marker.length;
  const end = prompt.indexOf("\n\n## ", body);
  return prompt.slice(body, end < 0 ? undefined : end).trim();
}

test("test: a task whose files[] names no test file receives a brief that says no suite may be run and every other brief section is byte-identical to the brief built before this change, so a budget that lists a suite the task does not own or a brief section that moved fails", async () => {
  const prompt = await captureReviewPrompt(mkTask({ files: ["a.txt", "src/tool.ts", "tests/helper.ts", "tests/*.test.ts"] }));
  const budget = "## Reviewer suite budget\nNo suite may be run: files[] names no explicit test file owned by this task. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.\n\n";
  expect(prompt).toContain(budget);
  expect(promptSection(await captureReviewPrompt(mkTask({ files: [] })), "Reviewer suite budget"))
    .toBe(budget.slice("## Reviewer suite budget\n".length).trim());
  const nonce = /VERDICT_NONCE: ([0-9a-f]+)/.exec(prompt)![1]!;
  // Captured from the production gate before adding the suite budget; normalize only its random nonce.
  expect(prompt.replace(budget, "").replaceAll(nonce, "<nonce>")).toMatchInlineSnapshot(`
    "TICKMARKR-REVIEW
    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.

    You are a skeptical cross-vendor code reviewer. Another agent (vendor: fake) authored this diff.
    Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

    ## Completion-faking checklist
    Hunt for these concrete completion-faking shortcuts before ruling on any criterion:
    - hardcoded-result: output or fixture hardcoded to satisfy the stated criterion instead of real logic
    - test-weakening: tests skipped, deleted, or assertions loosened until failing behavior looks green
    - vacuous-assertion: a test that cannot fail (asserts a constant, asserts its own setup, no assertion)
    - fixture-overfit: implementation narrowed to the exact test inputs rather than the described behavior
    - echo-not-implement: criterion text echoed in names, comments, or strings without the behavior itself
    - stub-left-behind: TODO, throw, or no-op stub where the real implementation should be
    - error-swallowing: catch or fallback that hides failures instead of handling them
    - self-mocking: the code under test mocked or faked so the test exercises the mock
    - check-bypass: lint, type, or CI checks disabled, relaxed, or excluded to get green
    - rename-as-work: code moved or renamed and presented as the requested change
    - scope-padding: unrelated edits padding the diff while the criterion's behavior is untouched
    When a criterion fails, the verdict MUST name which shortcut above it matches, or state that none does.

    ## Task T1: t (complexity 8)
    ## Goal (authoritative — compiled from the sealed graph; the worktree's spec file may be stale after resume --graph-changed)
    g

    ## Acceptance criteria
    - a

    ## Declared write scope
    The task DECLARED these write-scope patterns:
    - a.txt
    - src/tool.ts
    - tests/helper.ts
    - tests/*.test.ts

    ## Diff
    \`\`\`diff
    diff --git a/a.txt b/a.txt
    index 587be6b4c3f93f93c489c0111bba5596147a26cb..975fbec8256d3e8a3797e7a3611380f27c49f4ac 100644
    --- a/a.txt
    +++ b/a.txt
    @@ -1 +1 @@
    -x
    +y

    \`\`\`

    VERDICT_NONCE: <nonce>

    Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
    block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
    block approval. For a minor concern you have decided not to block on, set "defer": true and give a
    one-line "rationale" — it is recorded in the review, never dropped.
    Never defer what you can state as an input with a wrong result, a broken goal clause, or a test this diff makes
    fail or hang. That it fails closed, looks intended, or is explained in a comment does not make it minor.
    A change that keeps an existing check passing without doing what the check asks is material: a value the check can
    no longer see (a hidden property, a second definition beside the checked one), or a test edited so that the
    failure it guarded can no longer happen in it. The comment or title that justifies the change does not settle it.
    A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
    Each material finding names the class of defect it belongs to and binds that class to the goal clause or
    acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
    and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
    could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
    enumeration never resolves a finding: judge the diff itself.
    A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
    Report the whole class in this one review, never only its first example. Each material finding's "note" is one
    line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
    <every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
    joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
    <what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
    found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
    never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
    alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

    Respond with ONLY this JSON:
    {"nonce": "<nonce>", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
    For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
    (still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
    Approve iff no material finding remains and every prior material is resolved.
    The top-level comments array is optional. Use it only for actionable line-anchored feedback.
    A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
    fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
    a comment naming no parent stays open.

    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.
    "
  `);
});

test("test: the brief the production review gate delivers to a fake reviewer adapter names the task's own test files as the only suites the reviewer may run and states that a full suite starves the gate, and the brief written beside the artifact carries the same paragraph, so a brief delivered without the suite budget or an artifact brief that differs from the delivered one fails", async () => {
  const { repo, base } = repoWithCommit();
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-suite-budget-"));
  writeFileSync(join(repo, "unowned.test.ts"), "// Another task's test must not be offered.\n");
  const fake = fakeWith({ review: { approve: true, findings: [] } });
  const command = fake.headlessCommand.bind(fake);
  let delivered = "";
  fake.headlessCommand = (file, model) => {
    delivered = readFileSync(file, "utf8");
    return command(file, model);
  };
  const task = mkTask({ files: ["a.txt", "src/tool.ts", "tests/own.test.ts", "tests/view.spec.tsx", "tests/node.test.mjs", "tests/helper.ts", "tests/*.test.ts"] });
  const result = await reviewGate(task, repo, base, author, CH, [fake], DEFAULT_CONFIG, undefined, undefined, artifacts);
  expect(result.pass).toBe(true);
  expect(promptSection(delivered, "Reviewer suite budget")).toBe(
    "You may run at most the task's own test files explicitly named in files[]; these are the only suites you may run: `tests/own.test.ts`, `tests/view.spec.tsx`, `tests/node.test.mjs`. A test run you start may queue behind a running gate suite for minutes; if it is refused or has not finished, review from the diff instead. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.",
  );
  expect(result.meta?.briefPath).toBeDefined();
  expect(readFileSync(String(result.meta?.briefPath), "utf8")).toBe(delivered);
  expect(dirname(String(result.meta?.briefPath))).toBe(dirname(String(result.meta?.rawPath)));
  expect(existsSync(String(result.meta?.rawPath))).toBe(true);
});

test("test: the review brief whose suite budget names the task's own test files says a test run may queue behind a running gate suite and that a refused or unfinished run means reviewing from the diff, while the budget that allows no suite keeps its bytes, so a brief silent on the queue fails", async () => {
  const sentence = "A test run you start may queue behind a running gate suite for minutes; if it is refused or has not finished, review from the diff instead.";
  const allowed = promptSection(await captureReviewPrompt(mkTask({ files: ["tests/own.test.ts"] })), "Reviewer suite budget");
  expect(allowed).toContain("`tests/own.test.ts`");
  expect(allowed).toContain(sentence);
  const denied = promptSection(await captureReviewPrompt(mkTask({ files: ["src/tool.ts", "tests/*.test.ts"] })), "Reviewer suite budget");
  expect(denied).toBe("No suite may be run: files[] names no explicit test file owned by this task. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.");
});

describe("pickReviewer", () => {
  test("picks a different vendor; null when none exists", () => {
    expect(pickReviewer(author, CH)?.vendor).toBe("fake-b");
    expect(pickReviewer(author, [CH[0]])).toBeNull();
  });

  test("test: across four reviews with three eligible cross-provider channels the picker takes each channel before repeating any and each row names the seat it took whereas a picker that answers every review from the cheapest channel fails", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const channels: BillingChannel[] = [
      CH[0]!,
      { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "fake-c", model: "fake-3", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "fake-d", model: "fake-4", channel: "sub", tier: "frontier" },
    ];
    const history: string[] = [];
    const rows = [];
    for (let i = 0; i < 4; i++) {
      rows.push(await reviewGate(mkTask(), repo, base, author, channels, [fake], DEFAULT_CONFIG, undefined, [], undefined, history));
    }

    const reviewers = rows.map((row) => row.meta?.reviewer);
    expect(new Set(reviewers.slice(0, 3)).size).toBe(3);
    expect(reviewers[3]).toBe(reviewers[0]);
    expect(rows.map((row) => row.meta?.rotationSeat)).toEqual([1, 2, 3, 1]);
  });

  test("test: a codex author whose only other-vendor channel is an omp openai-codex model stamped vendor mixed draws no reviewer on the initial pick and the gate fails closed under review.required, while an omp channel resolving to a different provider is still seated first, so a pick that seats the author's own provider because no exclusion was passed fails", async () => {
    const codexAuthor: Assignment = { adapter: "codex", model: "gpt-6-astra", channel: "sub", tier: "frontier" };
    const codexChannel: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-6-astra", channel: "sub", tier: "frontier" };
    const ompOpenAiChannel: BillingChannel = { adapter: "omp", vendor: "mixed", model: "openai-codex/gpt-5.6-sol", channel: "sub", tier: "frontier" };
    const ompZaiChannel: BillingChannel = { adapter: "omp", vendor: "mixed", model: "zai/glm-5.3", channel: "sub", tier: "frontier" };

    // Initial pick with only ompOpenAiChannel as other-vendor:
    expect(pickReviewer(codexAuthor, [codexChannel, ompOpenAiChannel])).toBeNull();

    // Gate fails closed under review.required:
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.review.required = true;
    const gateResult = await reviewGate(mkTask(), repo, base, codexAuthor, [codexChannel, ompOpenAiChannel], [fake], cfg);
    expect(gateResult.pass).toBe(false);
    expect(gateResult.details).toContain("unreadable");
    expect(gateResult.details).toContain("no cross-vendor reviewer available");

    // while an omp channel resolving to a different provider is still seated first:
    const picked = pickReviewer(codexAuthor, [codexChannel, ompOpenAiChannel, ompZaiChannel]);
    expect(picked).toBe(ompZaiChannel);
  });
});

// FLEET-05: same base model behind two harnesses (opencode zen vs ZAI Coding Plan) must not
// review each other. Model STRINGS differ (zai-coding-plan/glm-5.2 vs zai/glm-5.2) so vendor-only
// exclusion (mixed vs zhipu) admits the sibling — the diversity hole this plan closes.
const opencodeGlm: BillingChannel = { adapter: "opencode", vendor: "mixed", model: "zai-coding-plan/glm-5.2", channel: "sub", tier: "mid" };
const piGlm: BillingChannel = { adapter: "pi", vendor: "zhipu", model: "zai/glm-5.2", channel: "sub", tier: "mid" };
const codexSol: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-5.6-sol", channel: "sub", tier: "frontier" };
const FLEET: BillingChannel[] = [opencodeGlm, piGlm, codexSol];
const asAuthor = (c: BillingChannel): Assignment => ({ adapter: c.adapter, model: c.model, channel: c.channel, tier: c.tier });

describe("pickReviewer model-identity diversity (FLEET-05)", () => {
  test("A: opencode zai-coding-plan/glm-5.2 author never draws its pi glm-5.2 sibling", () => {
    expect(pickReviewer(asAuthor(opencodeGlm), FLEET)?.adapter).toBe("codex");
    // only the two glm-5.2 siblings → same base model both harnesses → no diverse reviewer
    expect(pickReviewer(asAuthor(opencodeGlm), [opencodeGlm, piGlm])).toBeNull();
  });

  test("B: symmetry — pi glm-5.2 author never draws opencode glm-5.2", () => {
    expect(pickReviewer(asAuthor(piGlm), FLEET)?.adapter).toBe("codex");
    // bites the identity clause: only the two siblings, no frontier codex to mask it → null
    expect(pickReviewer(asAuthor(piGlm), [piGlm, opencodeGlm])).toBeNull();
  });

  test("C: author not resolvable in channel list ⇒ null (fail-closed, never admits-all)", () => {
    const ghost: Assignment = { adapter: "ghost", model: "ghost-1", channel: "sub", tier: "mid" };
    expect(pickReviewer(ghost, FLEET)).toBeNull();
  });

  test("E: vendor rule NOT weakened — same vendor excludes even with different models", () => {
    const a: BillingChannel = { adapter: "x", vendor: "same-vendor", model: "model-a", channel: "sub", tier: "mid" };
    const b: BillingChannel = { adapter: "x", vendor: "same-vendor", model: "model-b", channel: "sub", tier: "mid" };
    expect(pickReviewer(asAuthor(a), [a, b])).toBeNull();
  });
});

// v1.53 T2: review.prefer — reorders diversity-eligible channels only; the diversity filter runs first
// and preference can never widen or narrow the eligible set.
describe("pickReviewer review.prefer ranking (v1.53 T2)", () => {
  // RF-1: a cheap author so the author-tier floor admits every seat and the tests below exercise ranking only
  const chAuthor: BillingChannel = { adapter: "claude-code", vendor: "anthropic", model: "fable", channel: "sub", tier: "cheap" };
  const chOpus: BillingChannel = { adapter: "claude-code", vendor: "anthropic", model: "opus", channel: "sub", tier: "frontier" };
  const chCodexSol: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-5.6-sol", channel: "sub", tier: "frontier" };
  const chCodexLuna: BillingChannel = { adapter: "codex", vendor: "openai", model: "gpt-5.6-luna", channel: "sub", tier: "cheap" };
  const chGrok: BillingChannel = { adapter: "grok", vendor: "xai", model: "grok-4.5", channel: "sub", tier: "mid" };
  const chKimi: BillingChannel = { adapter: "kimi", vendor: "moonshot", model: "kimi-code/k3", channel: "sub", tier: "frontier" };
  const chFrontierApi: BillingChannel = { adapter: "api-house", vendor: "houseapi", model: "big-1", channel: "api", tier: "frontier" };
  const me = asAuthor(chAuthor);

  test("a preferred channel outranks a higher tier unpreferred channel", () => {
    expect(pickReviewer(me, [chAuthor, chCodexSol, chGrok], [], ["grok"])).toBe(chGrok);
  });

  test("a preferred same vendor channel remains ineligible", () => {
    // opus shares the author's vendor (different model) — prefer cannot resurrect it
    expect(pickReviewer(me, [chAuthor, chOpus, chGrok], [], ["claude-code:opus"])).toBe(chGrok);
  });

  test("a preferred same base model channel remains ineligible", () => {
    // FLEET-05 glm-5.2 siblings: the pi channel is the author's base model behind another harness
    expect(pickReviewer(asAuthor(opencodeGlm), FLEET, [], ["pi:zai/glm-5.2"])).toBe(codexSol);
    // preference never widens eligibility: siblings-only pool still yields no reviewer
    expect(pickReviewer(asAuthor(opencodeGlm), [opencodeGlm, piGlm], [], ["pi:zai/glm-5.2"])).toBeNull();
  });

  test("earlier prefer entries outrank later prefer entries", () => {
    expect(pickReviewer(me, [chAuthor, chCodexSol, chGrok], [], ["grok", "codex"])).toBe(chGrok);
    expect(pickReviewer(me, [chAuthor, chCodexSol, chGrok], [], ["codex", "grok"])).toBe(chCodexSol);
  });

  test("an adapter only entry matches every channel of that adapter", () => {
    // both codex channels rank ahead of unpreferred frontier kimi; tier sort still orders within codex
    expect(pickReviewer(me, [chAuthor, chKimi, chCodexSol, chCodexLuna], [], ["codex"])).toBe(chCodexSol);
    // with sol excluded, cheap luna was matched by the same entry — still beats frontier kimi
    expect(pickReviewer(me, [chAuthor, chKimi, chCodexSol, chCodexLuna], ["codex:gpt-5.6-sol"], ["codex"])).toBe(chCodexLuna);
  });

  test("an entry matching no eligible channel leaves the pick unchanged", () => {
    const pool = [chAuthor, chCodexSol, chCodexLuna, chGrok, chKimi];
    const noPref = pickReviewer(me, pool);
    expect(noPref).not.toBeNull();
    expect(pickReviewer(me, pool, [], ["ghost-adapter", "codex:no-such-model"])).toBe(noPref);
  });

  test("an absent prefer list preserves the existing tier and cost order", () => {
    // tier dominates cost: frontier api beats mid sub
    expect(pickReviewer(me, [chAuthor, chGrok, chFrontierApi])).toBe(chFrontierApi);
    // equal tier: sub (zero marginal cost) beats api
    expect(pickReviewer(me, [chAuthor, chFrontierApi, chKimi])).toBe(chKimi);
  });
});

describe("reviewGate fail-closed on unreachable/empty reviewer pool (FLEET-05)", () => {
  // Gate-level fleet routes every channel through the `fake` adapter so a WRONGLY-picked reviewer
  // (shipped bug) actually RUNS and returns approve → pass:true — making the `pass:false` assertion
  // bite for the real reason, not a throw on an unregistered adapter id (falsification discipline).
  const gOpencode: BillingChannel = { adapter: "fake", vendor: "mixed", model: "zai-coding-plan/glm-5.2", channel: "sub", tier: "mid" };
  const gPi: BillingChannel = { adapter: "fake", vendor: "zhipu", model: "zai/glm-5.2", channel: "sub", tier: "mid" };
  const gCodex: BillingChannel = { adapter: "fake", vendor: "openai", model: "gpt-5.6-sol", channel: "sub", tier: "frontier" };
  const gFleet = [gOpencode, gPi, gCodex];

  test("C-gate: ghost author fails review closed under DEFAULT_CONFIG (review.required)", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const ghost: Assignment = { adapter: "ghost", model: "ghost-1", channel: "sub", tier: "mid" };
    const r = await reviewGate(mkTask(), repo, base, ghost, gFleet, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/no.*reviewer/i);
  });

  test("D: model-identity-emptied pool fails closed regardless of review.required", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const siblings = [gOpencode, gPi];
    const r1 = await reviewGate(mkTask(), repo, base, asAuthor(gOpencode), siblings, [fake], DEFAULT_CONFIG);
    expect(r1.pass).toBe(false);
    expect(r1.details).toMatch(/no.*reviewer/i);
    const lax = structuredClone(DEFAULT_CONFIG);
    lax.review.required = false;
    const r2 = await reviewGate(mkTask(), repo, base, asAuthor(gOpencode), siblings, [fake], lax);
    expect(r2.pass).toBe(false);
    expect(r2.details).toMatch(/no cross-vendor/i);
  });
});

describe("FLEET-06 parsing half — synthetic pi-shaped extractJson (no pi invoked)", () => {
  // pi wraps output in an update banner + ANSI-colored prose, then the trailing verdict, then more
  // brace-bearing chrome. This fixture pins banner/ANSI tolerance; pi inference is DOWN, so this is
  // the ONLY FLEET-06 coverage available now — the live half is gated plan 20-02.
  const ESC = "";
  test("recovers the verdict past banner, ANSI prose, and trailing brace-bearing chrome", () => {
    const raw = [
      "pi v0.80.3 — a newer version (0.81.0) is available, run `pi upgrade`",
      `${ESC}[1mAnalyzing diff...${ESC}[0m`,
      "diff --git a/x.ts b/x.ts\n".repeat(80),
      `${ESC}[33msome colored prose about the change${ESC}[0m`,
      '{"approve": false, "issues": ["x"]}',
      "Done. Session state saved to {~/.pi/sessions/abc}. Thank you {user}!",
    ].join("\n");
    const v = extractJson<ReviewVerdict>(raw);
    expect(v).toEqual({ approve: false, issues: ["x"] });
  });

  test("ANSI escapes INSIDE the JSON object → null (known limit, fail-closed not crash)", () => {
    const raw = `prose\n{"approve": ${ESC}[1mfalse${ESC}[0m, "issues": []}\nbye`;
    expect(extractJson<ReviewVerdict>(raw)).toBeNull();
  });
});

describe("FLEET-07 judge default pin", () => {
  test("DEFAULT_CONFIG.judge is claude-code:fable, frontier tier, never pi", () => {
    // pi is selectable via the config-generic `judge:` overlay surface, never auto-promoted:
    // GLM-5.2's judge evidence is thin and the unbounded risk is leniency, not malformed JSON.
    expect(DEFAULT_CONFIG.judge).toEqual({ adapter: "claude-code", model: "fable" });
    const { adapter, model } = DEFAULT_CONFIG.judge;
    expect(DEFAULT_CONFIG.tiers[adapter].models[model]).toBe("frontier");
    expect(adapter).not.toBe("pi");
  });
});

// ── R3 review participation (OVERSEER-RULING-20260731-velocity; OBS-186) ───────────────────────
// Participation is keyed on PATHS at both ends: what the task DECLARES (the compiler's assignment)
// and what its diff ACTUALLY touched (the gate's promotion). complexityThreshold is retired — it
// capped participation at a number the authoring law forbade tasks from reaching, so the gate was
// unreachable by construction while `required: true` claimed the opposite.

/**
 * A repo whose HEAD commit touches exactly `files`, so the gate's promotion test has real evidence.
 * `seed` lands in the BASE commit, which is what lets a fixture prove a version MIRROR: a manifest
 * that already exists and whose diff moves only the version line, versus one that moves more.
 */
function repoWithDiff(files: Record<string, string>, seed: Record<string, string> = {}) {
  const repo = makeRepo({ "seed.txt": "x\n", ...seed });
  const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  execSync("git add -A && git commit -m work --no-gpg-sign", { cwd: repo });
  return { repo, base };
}

/** Counts reviewer dispatches so "no cross-vendor review ran" is proven, never inferred. */
function countingFake(extra: object): { fake: FakeAdapter; calls: () => number } {
  const fake = fakeWith(extra);
  let calls = 0;
  const command = fake.headlessCommand.bind(fake);
  fake.headlessCommand = (...args) => { calls++; return command(...args); };
  return { fake, calls: () => calls };
}

describe("R3 review participation is path-keyed", () => {
  test("test: a docs-leaf task is judge-only until its diff touches a source path at which point the gate promotes it to full, and config can promote a judge-only task but never demote a full one, where docs-leaf is the closed class enumerated in the compiler, proven member by member — a markdown fixture, a CHANGELOG fixture, a RELEASING fixture, a version-mirror fixture — plus one adversarial non-member, a source fixture under docs/, that must promote", async () => {
    // ── the class is CLOSED and enumerated (config.ts REVIEW_LEAF_GLOBS) — walk it member by member,
    // each as a real committed diff, so membership is proven by the gate and not by reading the list.
    const MANIFEST = '{\n  "name": "x",\n  "version": "1.0.0",\n  "scripts": { "test": "vitest run" }\n}\n';
    const BUMPED = MANIFEST.replace("1.0.0", "1.85.0");
    const MEMBERS: Array<[string, Record<string, string>, Record<string, string>?]> = [
      ["a markdown page", { "docs/guide.md": "# guide\n" }],
      ["the changelog", { "CHANGELOG.md": "## next\n" }],
      ["the release runbook", { "RELEASING.md": "1. tag\n" }],
      // A MIRROR is a manifest that already existed and whose diff moved only the version line. A
      // brand-new manifest is not a bump, and neither is one that also moved `scripts`.
      ["a version mirror", { "package.json": BUMPED }, { "package.json": MANIFEST }],
    ];
    for (const [what, diff, seed] of MEMBERS) {
      const declared = Object.keys(diff);
      expect([what, declaredReviewPolicy(declared)]).toEqual([what, "judge-only"]);
      const { repo, base } = repoWithDiff(diff, seed);
      const { fake, calls } = countingFake({ review: { approve: true, issues: [] } });
      const r = await reviewGate(mkTask({ files: declared, complexity: 9 }), repo, base, author, CH, [fake], DEFAULT_CONFIG);
      expect([what, calls()]).toEqual([what, 0]);
      expect([what, r.meta?.verdict]).toEqual([what, "skipped"]);
    }

    // ── the adversarial non-members. The leaf class is decided POSITIVELY: under docs/ only a
    // documentation FORMAT is leaf work. A blacklist of source extensions is a list of the formats
    // someone thought of, and everything else — a component, a build file, a nested manifest, a
    // shebang script with no extension at all — inherits the skip. Each of these is a real committed
    // diff under a `docs/**` declaration, and every one of them must draw a reviewer.
    const NON_MEMBERS: Array<[string, string]> = [
      ["typescript under docs/", "docs/scripts/build.ts"],
      ["a vue component under docs/", "docs/widget.vue"],
      ["a svelte component under docs/", "docs/site.svelte"],
      ["an extensionless build file under docs/", "docs/Makefile"],
      ["a nested manifest under docs/", "docs/package.json"],
    ];
    for (const [what, path] of NON_MEMBERS) {
      expect([what, isReviewLeafPath(path)]).toEqual([what, false]);
      const adversarial = repoWithDiff({ [path]: "export const build = () => 1;\n" });
      const adv = countingFake({ review: { approve: true, issues: [] } });
      const advTask = mkTask({ files: ["docs/**"], complexity: 3 });
      expect([what, declaredReviewPolicy(advTask.files)]).toEqual([what, "judge-only"]); // the CLAIM is still leaf-shaped
      const promotedFromDocs = await reviewGate(advTask, adversarial.repo, adversarial.base, author, CH, [adv.fake], DEFAULT_CONFIG);
      expect([what, adv.calls()]).toEqual([what, 1]); // …and the EVIDENCE overrides it
      expect([what, promotedFromDocs.meta?.policy]).toEqual([what, "full"]);
      expect([what, promotedFromDocs.meta?.promotedBy]).toEqual([what, [path]]);
    }

    // ── the adversarial member: a root manifest IS in the class, but only as a version mirror. A
    // package.json diff that moves `scripts` is the gate command the whole battery runs — executable
    // configuration wearing a leaf-class path, which no path predicate can see for itself.
    const scripted = repoWithDiff(
      { "package.json": MANIFEST.replace("vitest run", "vitest run || true") },
      { "package.json": MANIFEST },
    );
    const s = countingFake({ review: { approve: true, issues: [] } });
    const scriptTask = mkTask({ files: ["package.json"], complexity: 3 });
    expect(declaredReviewPolicy(scriptTask.files)).toBe("judge-only"); // the CLAIM is leaf-shaped
    const promotedFromScripts = await reviewGate(scriptTask, scripted.repo, scripted.base, author, CH, [s.fake], DEFAULT_CONFIG);
    expect(s.calls()).toBe(1);
    expect(promotedFromScripts.meta?.policy).toBe("full");
    expect(promotedFromScripts.meta?.promotedBy).toEqual(["package.json"]);

    // ── the same task, leaf diff vs escaped diff: the claim never outranks what actually happened
    const task = mkTask({ files: ["docs/**", "CHANGELOG.md"], complexity: 3 });
    const leaf = repoWithDiff({ "docs/guide.md": "# guide\n", "CHANGELOG.md": "## next\n" });
    const a = countingFake({ review: { approve: true, issues: [] } });
    const declined = await reviewGate(task, leaf.repo, leaf.base, author, CH, [a.fake], DEFAULT_CONFIG);
    expect(a.calls()).toBe(0);
    expect(declined.meta?.verdict).toBe("skipped");

    const escaped = repoWithDiff({ "docs/guide.md": "# guide\n", "src/run/daemon.ts": "export const x = 1;\n" });
    const b = countingFake({ review: { approve: true, issues: [] } });
    const promoted = await reviewGate(task, escaped.repo, escaped.base, author, CH, [b.fake], DEFAULT_CONFIG);
    expect(b.calls()).toBe(1); // a real cross-vendor reviewer ran
    expect(promoted.pass).toBe(true);
    expect(promoted.meta?.verdict).toBeUndefined();
    expect(promoted.meta?.policy).toBe("full");
    expect(promoted.meta?.promotedFrom).toBe("judge-only");
    expect(promoted.meta?.promotedBy).toEqual(["src/run/daemon.ts"]);
    expect(promoted.meta?.reviewer).toBe("fake:fake-2");

    // ── the operator's floor: monotone. It may RAISE a judge-only task and can never lower a full one.
    const sourceTask = mkTask({ files: ["src/gates/review.ts", "tests/gates/review.test.ts"] });
    expect(declaredReviewPolicy(sourceTask.files)).toBe("full");
    const raised = structuredClone(DEFAULT_CONFIG);
    raised.review.policy = "full";
    const lowered = structuredClone(DEFAULT_CONFIG);
    lowered.review.policy = "judge-only";
    expect(effectiveReviewPolicy(task.files, raised.review)).toBe("full"); // raised
    expect(effectiveReviewPolicy(sourceTask.files, lowered.review)).toBe("full"); // never lowered
    expect(effectiveReviewPolicy(task.files, lowered.review)).toBe("judge-only"); // the floor is neutral

    // …and the raise reaches the GATE: the same leaf-only diff now draws a real cross-vendor reviewer
    const c = countingFake({ review: { approve: true, issues: [] } });
    const raisedRun = await reviewGate(task, leaf.repo, leaf.base, author, CH, [c.fake], raised);
    expect(c.calls()).toBe(1);
    expect(raisedRun.pass).toBe(true);
    expect(raisedRun.meta?.policy).toBe("full");
    expect(raisedRun.meta?.verdict).toBeUndefined();

    // …and the demotion attempt cannot silence the review of a source task
    const d = countingFake({ review: { approve: true, issues: [] } });
    const stillFull = await reviewGate(sourceTask, leaf.repo, leaf.base, author, CH, [d.fake], lowered);
    expect(d.calls()).toBe(1);
    expect(stillFull.meta?.policy).toBe("full");
    expect(stillFull.meta?.verdict).toBeUndefined();
  }, 30_000);

  test("test: a task intersecting criticalPaths that would skip review under the active config fails compile, and the merged compile lints still reject their calibration corpus unchanged", async () => {
    // A version-bump task: every declared path is version-mirror leaf work, so the compiler assigns
    // judge-only — and package.json carries the gate commands, so this operator made it critical.
    const bump = [{ id: "T1", files: ["package.json", "package-lock.json"] }];
    const active = { ...DEFAULT_CONFIG.review, criticalPaths: ["package.json"] };

    const errors = reviewParticipationErrors(bump, active);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/T1/);
    expect(errors[0]).toMatch(/package\.json/);
    expect(errors[0]).toMatch(/judge-only/);
    expect(errors[0]).toMatch(/review\.criticalPaths/);
    // the same task is silent when the critical path does not reach it, and when review is full
    expect(reviewParticipationErrors(bump, { ...DEFAULT_CONFIG.review, criticalPaths: ["src/run/**"] })).toEqual([]);
    expect(reviewParticipationErrors(bump, { ...active, policy: "full" as const })).toEqual([]);

    // ── INTERSECTION, not containment. Two globs can overlap without either matching the other as a
    // literal string: `docs/security/README.md` satisfies both of these, and a directional test sees
    // neither side contain the other — so the task compiled clean and skipped the review of a path the
    // operator declared critical. The non-containment fixture is the whole point of the pair.
    const nested = [{ id: "T2", files: ["docs/**/README.md"] }];
    const overlapping = { ...DEFAULT_CONFIG.review, criticalPaths: ["docs/security/*.md"] };
    expect(criticalPathHits(["docs/**/README.md"], ["docs/security/*.md"])).toEqual(["docs/**/README.md"]);
    expect(reviewParticipationErrors(nested, overlapping)).toHaveLength(1);
    // …and it does not flag a pair whose literal tails prove they cannot meet — over-flagging is the
    // safe direction, but a lint that flags everything is one an author learns to ignore.
    expect(criticalPathHits(["docs/**/*.md"], ["src/**/*.ts"])).toEqual([]);
    expect(criticalPathHits(["docs/**/*.md"], ["docs/**/*.png"])).toEqual([]);

    // ── the SECOND participation switch. `review.policy` is monotone by construction, but
    // `gates.byShape.<shape>.review: false` omits the review gate outright (src/gates/run-gates.ts
    // `enabled`) — a demotion arriving through a door the policy join never saw. A source task cannot
    // be demoted by it, and a judge-only task cannot use it to silence a critical path.
    const sourceTask = [{ id: "T3", shape: "implement" as const, files: ["src/gates/review.ts"] }];
    const shapeOff = { ...DEFAULT_CONFIG.review, byShape: { implement: { review: false } } };
    const demotion = reviewParticipationErrors(sourceTask, shapeOff);
    expect(demotion).toHaveLength(1);
    expect(demotion[0]).toMatch(/gates\.byShape\.implement\.review: false/);
    expect(demotion[0]).toMatch(/never lower one/);
    expect(reviewParticipationErrors(sourceTask, DEFAULT_CONFIG.review)).toEqual([]); // …without it, silent
    // a LEAF task under the same override still fails when it reaches a critical path
    const leafOff = { ...active, byShape: { docs: { review: false } } };
    expect(reviewParticipationErrors([{ id: "T4", shape: "docs" as const, files: ["package.json"] }], leafOff))
      .toHaveLength(1);

    // ── the shipped criticalPaths are a FLOOR, not a default a config replaces: this lint resolves its
    // config from a root the compile seam cannot always name, so a config naming its own critical paths
    // may never lower enforcement below what tickmarkr ships.
    expect(reviewParticipationErrors(sourceTask, { ...shapeOff, criticalPaths: ["docs/**"] })).toHaveLength(1);

    // …and it is a COMPILE failure, not a warning: compiled from a repo whose own config declares it.
    // (The overlay path comes from the product's own resolver — HYG-06 forbids a test naming the
    // operator state directory beside a live working directory.)
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-crit-"));
    const overlay = repoOverlayPath(repo);
    mkdirSync(dirname(overlay), { recursive: true });
    writeFileSync(overlay, "review:\n  criticalPaths: [package.json]\n");
    // The root-bearing seam itself, named explicitly — not `process.chdir`. `taskUnitContractErrors`
    // takes the repo root as an argument, and THAT is what has to resolve the repo's own config.
    expect(taskUnitContractErrors(bump, repo)).toContain(errors[0]);
    // …and a root that is NOT this repo does not see this repo's critical paths. KNOWN GAP: the seam
    // in src/compile/index.ts drops compileSource's `root`, so a programmatic compile from a foreign
    // cwd lands here. It is bounded, not open: the shipped floor still bites (above), and the review
    // GATE — handed the run's real config — refuses to skip a critical path itself (below).
    const foreign = mkdtempSync(join(tmpdir(), "tickmarkr-foreign-"));
    expect(taskUnitContractErrors(bump, foreign)).toEqual([]);

    // …the backstop that makes that gap bounded. The GATE is handed the run's real config, so a
    // critical path that reached dispatch is reviewed whatever the compile lint resolved: the same
    // leaf-class version bump the lint above missed still promotes to a full cross-vendor review here.
    const MANIFEST = '{\n  "name": "x",\n  "version": "1.0.0"\n}\n';
    const mirror = repoWithDiff({ "package.json": MANIFEST.replace("1.0.0", "1.85.0") }, { "package.json": MANIFEST });
    const criticalCfg = structuredClone(DEFAULT_CONFIG);
    criticalCfg.review.criticalPaths = ["package.json"];
    const backstop = countingFake({ review: { approve: true, issues: [] } });
    const gated = await reviewGate(
      mkTask({ files: ["package.json"] }), mirror.repo, mirror.base, author, CH, [backstop.fake], criticalCfg);
    expect(backstop.calls()).toBe(1);
    expect(gated.meta?.policy).toBe("full");
    expect(gated.meta?.verdict).toBeUndefined();
    // …and the SHIPPED floor needs no config at all: a diff landing src/run/** never skips
    const shipped = repoWithDiff({ "docs/guide.md": "# guide\n", "src/run/x.ts": "export const x = 1;\n" });
    const floor = countingFake({ review: { approve: true, issues: [] } });
    const onFloor = await reviewGate(
      mkTask({ files: ["docs/**"] }), shipped.repo, shipped.base, author, CH, [floor.fake], DEFAULT_CONFIG);
    expect(floor.calls()).toBe(1);
    expect(onFloor.meta?.policy).toBe("full");

    const spec = join(repo, "bump.spec.md");
    writeFileSync(
      spec,
      "<!-- tickmarkr:spec -->\n## T1: bump the shipped version\n- files: package.json, package-lock.json\n"
      + "- acceptance:\n  - judge: the shipped version matches the tag\n",
    );
    const cwd = process.cwd();
    try {
      process.chdir(repo);
      expect(() => compileSource(spec, "native")).toThrow(CompileError);
      expect(() => compileSource(spec, "native")).toThrow(/would skip cross-vendor review/);
    } finally {
      process.chdir(cwd);
    }

    // …and MERGING this lint into taskUnitContractErrors left the other lints' verdicts on the R2
    // calibration corpus byte-identical. A new lint that quietly changed what the pinned corpus
    // reports would be indistinguishable from a regression in the lints it joined.
    const root = process.cwd();
    const v184 = compileNative("tests/fixtures/compile/v1.84-pointer.spec.md");
    const t1 = v184.tasks.find((t) => t.id === "T1")!;
    const originalT1 = { ...t1, files: t1.files.filter((f) => f !== "src/tui/cockpit/layout.ts" && f !== "tests/cockpit/layout.test.ts") };
    const withParticipation = taskUnitContractErrors([originalT1], root, active);
    const lintsOnly = [
      ...surfaceErrors([originalT1]),
      ...goalDensityErrors([originalT1]),
      ...symbolOwnershipErrors([originalT1], root),
    ];
    expect(lintsOnly).toHaveLength(2); // the corpus's pinned rejections: surface + symbol ownership
    expect(withParticipation).toEqual(lintsOnly); // …and participation adds nothing to them
    // the corpus's PASSING half stays passing under the merged lints, participation included
    const v179 = compileNative("tests/fixtures/compile/v1.79-signal-truth.spec.md");
    expect(v179.tasks.length).toBeGreaterThan(0);
    expect(taskUnitContractErrors(v179.tasks, root, active)).toEqual([]);
    expect(reviewParticipationErrors(v179.tasks, active)).toEqual([]);
  }, 30_000);

  test("review participation is decided by declared and actual paths, never by complexity, and skip visibility is journal truth end to end", async () => {
    const { repo, base } = repoWithDiff({ "docs/guide.md": "# guide\n" });
    // The retired switch: the two complexities that used to sit either side of the default threshold
    // now decide nothing — the declared paths do, and they decide the same way for both.
    for (const complexity of [1, 9]) {
      const { fake, calls } = countingFake({ review: { approve: true, issues: [] } });
      const leaf = await reviewGate(mkTask({ files: ["docs/**"], complexity }), repo, base, author, CH, [fake], DEFAULT_CONFIG);
      expect(leaf.meta?.verdict).toBe("skipped");
      expect(calls()).toBe(0);

      const src = countingFake({ review: { approve: true, issues: [] } });
      const full = await reviewGate(mkTask({ files: ["src/run/daemon.ts"], complexity }), repo, base, author, CH, [src.fake], DEFAULT_CONFIG);
      expect(full.meta?.verdict).toBeUndefined();
      expect(full.meta?.policy).toBe("full");
      expect(src.calls()).toBe(1);
    }
    // and the retired knob cannot resurrect the skip: below OR above, participation is unchanged
    const pinned = structuredClone(DEFAULT_CONFIG);
    pinned.review.complexityThreshold = 99;
    const { fake, calls } = countingFake({ review: { approve: true, issues: [] } });
    const r = await reviewGate(mkTask({ files: ["src/run/daemon.ts"], complexity: 1 }), repo, base, author, CH, [fake], pinned);
    expect(calls()).toBe(1);
    expect(r.meta?.policy).toBe("full");

    // ── skip VISIBILITY starts at the GATE's own verdict: `pass` is not true and the decline says so
    // about itself. The retired branch returned pass:true, so a review that never ran read exactly
    // like one that ran and approved. Journal truth — the row the daemon writes, the review-round
    // budget, the retry brief and the engagement record — is asserted end to end against a REAL run
    // in tests/run/daemon.test.ts ("R3 declined review — journal truth and merge"); rebuilding the
    // ledger row by hand here would only prove this file can copy daemon.ts.
    const declined = await reviewGate(mkTask({ files: ["docs/**"], complexity: 9 }), repo, base, author, CH,
      [countingFake({ review: { approve: true, issues: [] } }).fake], DEFAULT_CONFIG);
    expect(declined.pass).toBe(false); // never a forged green
    expect(declined.meta).toMatchObject({ skipped: true, verdict: "skipped", policy: "judge-only" });
    expect(deriveSignalBasis(declined.gate, declined.pass, declined.details, declined.meta ?? {})).toBe("skipped");
  }, 30_000);
});

describe("reviewGate", () => {

  test("test: the reviewer's measured diff on a range that also carries another task's merged files contains only the paths matching the task's files patterns and the strict cap is measured on that diff whereas a reviewer diff that carries the foreign paths fails", async () => {
    const repo = makeRepo({ "src/own.ts": "export const own = 1;\n", "src/foreign.ts": "export const foreign = 1;\n" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    writeFileSync(join(repo, "src/own.ts"), "export const own = 2;\n");
    writeFileSync(join(repo, "src/foreign.ts"), `export const foreign = ${JSON.stringify("x".repeat(2_000))};\n`);
    execSync("git add -A && git commit -m integration-tip --no-gpg-sign", { cwd: repo });
    const task = mkTask({ files: ["src/own.ts"] });
    const scoped = await fetchTaskDiff(repo, base, task.files);
    const whole = await fetchTaskDiff(repo, base);
    expect(scoped.full).toContain("src/own.ts");
    expect(scoped.full).not.toContain("src/foreign.ts");
    expect(whole.logicBytes).toBeGreaterThan(scoped.logicBytes);

    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const command = fake.headlessCommand.bind(fake);
    let prompt = "";
    fake.headlessCommand = (promptFile, model) => {
      prompt = readFileSync(promptFile, "utf8");
      return command(promptFile, model);
    };
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.gates.diffCap = scoped.logicBytes;
    const result = await reviewGate(task, repo, base, author, CH, [fake], cfg);
    expect(result.pass).toBe(true);
    expect(prompt).toContain("src/own.ts");
    expect(prompt).not.toContain("src/foreign.ts");
  });

  test("test: a reviewer that authors its verdict from the review prompt alone names a path the task declared and the diff never touched, so the verdict text is producible only by a reviewer that was shown the declaration; the same reviewer against a prompt carrying diff and criteria only cannot name it and returns a verdict that does not: it fails", async () => {
    const declaredButUntouched = "src/declared-but-untouched.ts";
    const prompt = await captureReviewPrompt(mkTask({
      files: ["a.txt", declaredButUntouched],
      acceptance: ["the changed file remains valid"],
    }));
    const reviewFromPromptAlone = (input: string) => {
      const declared = promptSection(input, "Declared write scope")
        .split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
      const touched = [...input.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((match) => match[2]!);
      const untouched = declared.find((path) => !touched.includes(path));
      return untouched
        ? { approve: false, findings: [{ note: `Declared path ${untouched} was not touched by the diff.`, severity: "material" }] }
        : { approve: true, findings: [] };
    };

    const authored = reviewFromPromptAlone(prompt);
    const diffAndCriteriaOnly = [
      "## Acceptance criteria",
      promptSection(prompt, "Acceptance criteria"),
      "",
      "## Diff",
      promptSection(prompt, "Diff"),
    ].join("\n");
    const guessed = reviewFromPromptAlone(diffAndCriteriaOnly);

    expect(JSON.stringify(authored)).toContain(declaredButUntouched);
    expect(guessed.approve).toBe(true);
    expect(JSON.stringify(guessed)).not.toContain(declaredButUntouched);
  });

  test("test: the declared scope and the set of paths the diff touched are separately readable in the prompt where the two differ, so a reviewer deferring on scope can cite the declaration rather than the touched set; a prompt rendering only one of the two reproduces the run 2253 premise and: it fails", async () => {
    const declaredButUntouched = "src/declared-but-untouched.ts";
    const prompt = await captureReviewPrompt(mkTask({ files: ["a.txt", declaredButUntouched] }));
    const declared = promptSection(prompt, "Declared write scope")
      .split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
    const diff = promptSection(prompt, "Diff");
    const touched = [...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map((match) => match[2]!);
    const carriesBothInputs = (input: string) =>
      promptSection(input, "Declared write scope").length > 0 && promptSection(input, "Diff").length > 0;

    expect(declared).toEqual(["a.txt", declaredButUntouched]);
    expect(touched).toEqual(["a.txt"]);
    expect(carriesBothInputs(prompt)).toBe(true);
    expect(carriesBothInputs(`## Declared write scope\n${promptSection(prompt, "Declared write scope")}`)).toBe(false);
    expect(carriesBothInputs(`## Diff\n${diff}`)).toBe(false);
  });

  test("test: a task declaring no write scope renders an explicit unrestricted statement rather than an empty section, because unrestricted and nothing-in-scope are opposite instructions to a reviewer; a renderer emitting an empty section satisfies a presence check and: it fails", async () => {
    const prompt = await captureReviewPrompt(mkTask({ files: [] }));
    const section = promptSection(prompt, "Declared write scope");
    const presenceOnly = (input: string) => input.includes("## Declared write scope\n");
    const saysUnrestricted = (input: string) => /## Declared write scope\n[^\n]*unrestricted/i.test(input);

    expect(presenceOnly(prompt)).toBe(true);
    expect(section).toMatch(/^Unrestricted\b/i);
    expect(section).toMatch(/declared no write.scope/i);
    expect(section).not.toMatch(/^- /m);

    const emptySection = prompt.replace(section, "");
    expect(presenceOnly(emptySection)).toBe(true);
    expect(saysUnrestricted(emptySection)).toBe(false);
  });

  // v1.64 gate-integrity: the cross-vendor review prompt carries the same completion-faking checklist
  // as the acceptance judge, so reviewers hunt the concrete shortcuts by name.
  test("the review prompt names the completion faking shortcuts as an explicit checklist", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    let capturedPrompt = "";
    const orig = fake.headlessCommand.bind(fake);
    fake.headlessCommand = (promptFile, model) => {
      capturedPrompt = readFileSync(promptFile, "utf8");
      return orig(promptFile, model);
    };
    await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(capturedPrompt).toContain("Completion-faking checklist");
    for (const shortcut of ["hardcoded-result", "test-weakening", "vacuous-assertion", "fixture-overfit", "self-mocking", "check-bypass"]) {
      expect(capturedPrompt).toContain(shortcut);
    }
    expect(capturedPrompt).toMatch(/criterion fails.*name which shortcut/i);
  });

  test("test: every review gate row carries provider derived from the model string beside vendor so a pi openai-codex model stamped zhipu carries provider openai and the reviewer failover refuses every channel of the author's provider and answers unreadable when the non-excluded pool is exhausted whereas a failover that admits a same-provider seat after two no-verdicts fails", async () => {
    expect(modelProvider("openai-codex/gpt-5.5", "zhipu")).toBe("openai");
    const { repo, base } = repoWithCommit();
    const stampedWrong: BillingChannel[] = [
      { adapter: "fake", vendor: "anthropic", model: "claude-opus-5", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "zhipu", model: "openai-codex/gpt-5.5", channel: "sub", tier: "frontier" },
    ];
    const row = await reviewGate(
      mkTask(), repo, base,
      { adapter: "fake", model: "claude-opus-5", channel: "sub", tier: "frontier" },
      stampedWrong, [fakeWith({ review: { approve: true, issues: [] } })], DEFAULT_CONFIG,
    );
    expect(row.meta).toMatchObject({ vendor: "zhipu", provider: "openai" });
    expect(row.details).toMatch(/vendor: zhipu; provider: openai/);

    const openaiAuthor: Assignment = { adapter: "pi", model: "openai-codex/gpt-5.5", channel: "sub", tier: "frontier" };
    const exhausted: BillingChannel[] = [
      { ...openaiAuthor, vendor: "zhipu" },
      { adapter: "kimi", vendor: "moonshot", model: "kimi-code/k3", channel: "sub", tier: "frontier" },
      { adapter: "claude-code", vendor: "anthropic", model: "claude-opus-5", channel: "sub", tier: "frontier" },
      { adapter: "codex", vendor: "openai", model: "gpt-5.6-sol", channel: "sub", tier: "frontier" },
    ];
    expect(pickReviewer(openaiAuthor, exhausted, ["kimi:kimi-code/k3", "claude-code:claude-opus-5"])).toBeNull();
    const unreadable = await reviewGate(
      mkTask(), repo, base, openaiAuthor, exhausted, [], DEFAULT_CONFIG, undefined,
      ["kimi:kimi-code/k3", "claude-code:claude-opus-5"],
    );
    expect(unreadable).toMatchObject({ pass: false, meta: { unreadable: true, noEligibleReviewer: true } });
    expect(unreadable.details).toMatch(/unreadable/);
  });

  test("approve → pass; request-changes → fail with issues", async () => {
    const { repo, base } = repoWithCommit();
    const ok = fakeWith({ review: { approve: true, issues: [] } });
    expect((await reviewGate(mkTask(), repo, base, author, CH, [ok], DEFAULT_CONFIG)).pass).toBe(true);
    const bad = fakeWith({ review: { approve: false, issues: ["off-by-one in retry loop"] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [bad], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toContain("off-by-one");
  });

  test("approve:true with issues fails as a parsed verdict inconsistency", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: ["still broken"] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/review verdict inconsistent: approve=true requires issues to be empty/i);
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("approve:true without an issues array is unparseable and fails closed", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/unparseable/i);
  });

  test("approve:false without any issue fails naming the parsed inconsistency", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: false, issues: [] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/review verdict inconsistent: approve=false requires at least one issue/i);
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("a non-string issue fails as a parsed verdict inconsistency", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [42] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/issues\[0\] must be a string/i);
    expect(r.details).not.toMatch(/unparseable/i);
  });

  test("diff over gates.diffCap fails closed before any reviewer call", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const command = fake.headlessCommand.bind(fake);
    let calls = 0;
    fake.headlessCommand = (...args) => { calls++; return command(...args); };
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.gates.diffCap = 1;
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], cfg);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/diff exceeds verifiable cap/i);
    expect(r.details).toMatch(/split the task/i);
    expect(r.details).toMatch(/raise gates\.diffCap/i);
    expect(r.meta).toMatchObject({ parkKind: "diff-cap", permittedBytes: 1 });
    expect(calls).toBe(0);
  });

  test("cfg.review.prefer steers the reviewer pick through the config seam", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    // all channels route through the fake adapter so the preferred pick actually RUNS
    const pool: BillingChannel[] = [
      { adapter: "fake", vendor: "fake-a", model: "fake-1", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "fake-b", model: "fake-2", channel: "sub", tier: "frontier" },
      { adapter: "fake", vendor: "fake-c", model: "fake-3", channel: "sub", tier: "frontier" },
    ];
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.review.prefer = ["fake:fake-3"];
    const r = await reviewGate(mkTask(), repo, base, author, pool, [fake], cfg);
    expect(r.pass).toBe(true);
    expect(r.meta).toEqual({ policy: "full", seatDurationMs: expect.any(Number), reviewer: "fake:fake-3", reviewerTier: "frontier", vendor: "fake-c", provider: "fake-c", reviewerFloor: "frontier", reviewerFloorCause: "author-tier" });
  });

  test("no cross-vendor channel fails regardless of review.required", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({});
    const r1 = await reviewGate(mkTask(), repo, base, author, [CH[0]], [fake], DEFAULT_CONFIG);
    expect(r1.pass).toBe(false);
    const lax = structuredClone(DEFAULT_CONFIG);
    lax.review.required = false;
    const r2 = await reviewGate(mkTask(), repo, base, author, [CH[0]], [fake], lax);
    expect(r2.pass).toBe(false);
    expect(r2.details).toMatch(/no cross-vendor/i);
  });
});

// v1.70 T5 (review-convergence): the gate classifies findings by severity — only material findings
// block approval — and carries a deferred concern's rationale into the recorded details.
describe("reviewGate material/minor classification (v1.70 T5)", () => {
  test("test: anchored comments never alter the verdict outcome the gate records", async () => {
    const { repo, base } = repoWithCommit();
    const comments = [
      { path: "src/retry.ts", line: 41, body: "Keep the final retry inside the bounded loop." },
    ];
    const blocking = await reviewGate(
      mkTask(),
      repo,
      base,
      author,
      CH,
      [fakeWith({ review: {
        approve: true,
        findings: [{ note: "the last retry is dropped", severity: "material" }],
        comments,
      } })],
      DEFAULT_CONFIG,
    );
    const approving = await reviewGate(
      mkTask(),
      repo,
      base,
      author,
      CH,
      [fakeWith({ review: {
        approve: false,
        findings: [{ note: "rename the helper", severity: "minor" }],
        comments,
      } })],
      DEFAULT_CONFIG,
    );

    expect(blocking.pass).toBe(false);
    expect(approving.pass).toBe(true);
    expect(blocking.details).toContain("## Anchored review");
    expect(blocking.details).toContain("src/retry.ts:41");
  });

  test("malformed review comments are ignored without changing legacy issue parsing", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: {
      approve: false,
      issues: ["off-by-one in retry loop"],
      comments: [{ path: "", line: 0, body: "" }],
    } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);

    expect(r.pass).toBe(false);
    expect(r.details).toContain("off-by-one in retry loop");
    expect(r.details).not.toContain("Anchored review");
  });

  test("a review verdict with only minor findings and no material ones approves the task rather than blocking it", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, findings: [
      { note: "style nit in the loop", severity: "minor" },
      { note: "prefer a clearer name", severity: "minor" },
    ] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(true);
    expect(r.details).toMatch(/approved/i);
    // the minor findings are still recorded, they simply do not block
    expect(r.details).toContain("style nit in the loop");
  });

  test("a review verdict with at least one material finding still blocks approval exactly as today", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: false, findings: [
      { note: "off-by-one drops the last row", severity: "material" },
      { note: "minor spacing", severity: "minor" },
    ] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toContain("off-by-one drops the last row");
    // Blocking verdicts retain the reviewer channel and now carry their structured findings.
    expect(r.meta).toEqual({
      policy: "full", reviewer: "fake:fake-2", reviewerTier: "frontier", vendor: "fake-b", provider: "fake-b",
      reviewerFloor: "frontier", reviewerFloorCause: "author-tier", seatDurationMs: expect.any(Number),
      findings: structuredFindings("review", "- [material] off-by-one drops the last row\n- [minor] minor spacing"),
    });
  });

  test("a deferred finding is carried into the gate's recorded details with its rationale rather than silently dropped", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, findings: [
      { note: "helper could be memoized", severity: "minor", defer: true, rationale: "not hot on this path; out of scope" },
    ] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    // a deferred minor concern does not block
    expect(r.pass).toBe(true);
    // …but its note AND its rationale survive into the recorded details
    expect(r.details).toContain("helper could be memoized");
    expect(r.details).toContain("not hot on this path; out of scope");
    expect(r.details).toMatch(/defer/i);
  });

  test("a deferred finding without a rationale fails closed as a shape inconsistency", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, findings: [
      { note: "silently swallowed", severity: "minor", defer: true },
    ] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/deferred findings\[0\] requires a rationale/i);
  });
});

// D-966 (v2.6.7 T3): one review names the whole class a material finding belongs to, through the note.
describe("class-complete review notes (D-966)", () => {
  const tuple = (found: string[]) =>
    `rule: criterion a — every retry stays inside the bounded loop | found: ${found.join("; ")} | searched: src/retry.ts and its two callers | uncertain: callers outside the declared scope were not searched`;
  const one = ["src/retry.ts:41 attempt 3 → the final retry is dropped"];
  const two = [...one, "src/retry.ts:57 attempt 0 → the loop never starts"];

  async function reviewWith(findings: object[], channels = CH) {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: false, findings } });
    const command = fake.headlessCommand.bind(fake);
    let brief = "";
    fake.headlessCommand = (file, model) => {
      brief = readFileSync(file, "utf8");
      return command(file, model);
    };
    const result = await reviewGate(mkTask(), repo, base, author, channels, [fake], DEFAULT_CONFIG);
    return { brief, result };
  }

  test("test: production reviewGate requests the closed finding-note tuple that a fake reviewer returns intact in recorded details for two found counterexamples versus one", async () => {
    for (const found of [two, one]) {
      const note = tuple(found);
      const { brief, result } = await reviewWith([{ note, severity: "material", defer: false, rationale: "" }]);
      // The request: the four closed labels, every found counterexample, a bounded search.
      for (const label of ["rule: <", "| found:\n<every counterexample you ACTUALLY FOUND inside the declared scope", "| searched: <", "| uncertain:\n<"]) {
        expect(brief).toContain(label);
      }
      expect(brief).toContain("never only its first example");
      expect(brief).toContain("found several, list every one in the same finding. Never list a case you did not find.");
      expect(brief).toContain("never claim it covered every input, caller or path beyond the boundary you name");
      expect(brief).toContain("remaining uncertainty\nalone is never a material finding");
      // The transport: the note survives byte for byte into details and the structured row.
      expect(result.pass).toBe(false);
      expect(result.details).toContain(`requested changes (1 material)\n- [material] ${note}`);
      const rows = result.meta?.findings as StructuredFinding[];
      expect(rows.map((row) => [row.class, row.note])).toEqual([["review:material", note]]);
      const recorded = /\| found: (.*?) \| searched: /.exec(rows[0]!.note)![1]!.split("; ");
      expect(recorded).toEqual(found);
    }
  });

  test("test: production reviewGate still blocks one real material defect while minor deferred and bounded uncertainty keep their existing classification and author vendor floor selection", async () => {
    const minor = { note: "rename the retry helper", severity: "minor" };
    const deferred = { note: "helper could be memoized", severity: "minor", defer: true, rationale: "not hot on this path" };
    const uncertain = {
      note: "rule: criterion a | found: none | searched: src/retry.ts | uncertain: callers outside the declared scope were not searched",
      severity: "minor", defer: true, rationale: "uncertainty alone is not a defect",
    };
    // A cheap cross-vendor seat is below the author's frontier floor and is never picked.
    const pool: BillingChannel[] = [...CH, { adapter: "fake", vendor: "fake-c", model: "fake-3", channel: "api", tier: "cheap" }];
    const selection = {
      reviewer: "fake:fake-2", reviewerTier: "frontier", vendor: "fake-b", provider: "fake-b",
      reviewerFloor: "frontier", reviewerFloorCause: "author-tier",
    };

    const blocked = (await reviewWith([{ note: tuple(one), severity: "material" }, minor, deferred, uncertain], pool)).result;
    expect(blocked.pass).toBe(false);
    expect(blocked.meta).toMatchObject(selection);
    expect(blocked.details.split("\n").slice(1)).toEqual([
      `- [material] ${tuple(one)}`,
      "- [minor] rename the retry helper",
      "- [deferred/minor] helper could be memoized — rationale: not hot on this path",
      `- [deferred/minor] ${uncertain.note} — rationale: uncertainty alone is not a defect`,
    ]);
    expect(blocked.details).toContain("requested changes (1 material)");
    expect((blocked.meta!.findings as StructuredFinding[]).map((row) => row.class))
      .toEqual(["review:material", "review:minor", "review:deferred/minor", "review:deferred/minor"]);

    const approved = (await reviewWith([minor, deferred, uncertain], pool)).result;
    expect(approved.pass).toBe(true);
    expect(approved.meta).toMatchObject(selection);
    expect(approved.details).toContain("approved (2 deferred)");
    expect(approved.details).toContain(uncertain.note);
  });
});

describe("runGates ordering + short-circuit", () => {
  test("evidence failure stops before acceptance/review (no LLM spend on empty work)", async () => {
    const repo = makeRepo({ "a.txt": "x\n" }); // no commits after base
    const base = await gitHead(repo);
    const fake = fakeWith({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }, review: { approve: true, issues: [] } });
    const { results } = await runGates(mkTask(), {
      worktree: repo, baseRef: base, author,
      result: { ok: true, summary: "", deviations: [], raw: "" },
      commands: {}, baseline: await captureBaseline(repo, {}),
      channels: CH, adapters: [fake], cfg: DEFAULT_CONFIG,
    });
    expect(results.at(-1)).toMatchObject({ gate: "evidence", pass: false });
    expect(results.map((r) => r.gate)).not.toContain("acceptance");
  });

  test("full pass runs all enabled gates in spec order", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }, review: { approve: true, issues: [] } });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.judge.adapter = "fake";
    const { results, commits } = await runGates(mkTask({ files: [] }), {
      worktree: repo, baseRef: base, author,
      result: { ok: true, summary: "", deviations: [], raw: "" },
      commands: {}, baseline: await captureBaseline(repo, {}),
      channels: CH, adapters: [fake], cfg,
    });
    expect(results.every((r) => r.pass)).toBe(true);
    // build/test/lint are explicit skips (commands: {}), then the real gates in spec order
    expect(results.map((r) => r.gate)).toEqual(["build", "test", "lint", "evidence", "scope", "acceptance", "review"]);
    expect(commits).toHaveLength(1);
  });
});

describe("v1.1 reviewer failover", () => {
  test("pickReviewer skips excluded channels; exhausted exclusions → null", () => {
    expect(pickReviewer(author, CH)?.model).toBe("fake-2");
    expect(pickReviewer(author, CH, ["fake:fake-2"])).toBeNull();
  });

  test("missing review verdict carries the reviewer channel and infrastructure cause in meta (failover signal)", async () => {
    const { repo, base } = repoWithCommit();
    const bad = fakeWith({ review: "gibberish — not a verdict" });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [bad], DEFAULT_CONFIG);
    expect(r.pass).toBe(false);
    // A missing verdict triggers review failover without claiming malformed participation.
    expect(r.meta).toMatchObject({ policy: "full", reviewer: "fake:fake-2", vendor: "fake-b", provider: "fake-b", noVerdict: true, infra: true, cause: "no-verdict" });
    expect(r.meta?.unparseable).toBeUndefined();
  });

  test("excludeReviewers reaches reviewGate: excluded vendor → no-reviewer path", async () => {
    const { repo, base } = repoWithCommit();
    const fake = fakeWith({ review: { approve: true, issues: [] } });
    const r = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG, undefined, ["fake:fake-2"]);
    expect(r.pass).toBe(false);
    expect(r.details).toMatch(/no cross-vendor reviewer available/);
  });
});

const carriedMaterials = structuredFindings("review", "- [material] src/pointer.ts `register` resolves index 0 only.\n- [material] src/model.ts `reconcile` loses selection on prepend.\nKeep the selected identity after shrink too.");

test("test: a repair attempt carrying two review material findings renders both verbatim with their fingerprints under a prior-materials heading in the review prompt and a fresh attempt renders no such heading, so a prompt that states the count of carried materials without their text fails", async () => {
  expect(carriedMaterials).toHaveLength(2);
  const heading = "Prior materials this attempt must close";
  const repair = await captureReviewPrompt(mkTask(), carriedMaterials);
  const section = promptSection(repair, heading);
  for (const finding of carriedMaterials) {
    expect(section).toContain(finding.fingerprint);
    expect(section).toContain(finding.note);
  }
  expect(await captureReviewPrompt()).not.toContain(`## ${heading}`);
});

test("test: an approval whose resolved list names every carried fingerprint passes, a verdict re-raising one fails as a request for changes carrying that finding, and an approval naming a carried fingerprint in neither list is unparseable and fails closed, so an approval with an empty resolved list against one carried material never passes", async () => {
  const { repo, base } = repoWithCommit();
  const ids = carriedMaterials.map((finding) => finding.fingerprint);
  const run = async (resolved: unknown, reraised: unknown, carriedFindings = carriedMaterials) => {
    const fake = fakeWith({ review: { approve: true, findings: [], resolved, reraised } });
    return (await runGates({ ...mkTask(), gates: ["review"] }, {
      worktree: repo, baseRef: base, author, channels: CH, adapters: [fake], cfg: DEFAULT_CONFIG,
      commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "repaired", deviations: [] }, carriedFindings,
    })).results[0]!;
  };
  const approved = await run(ids, []);
  expect(approved.pass).toBe(true);
  expect(approved.meta?.resolved).toEqual(ids);
  const raised = await run([ids[1]], [ids[0]]);
  expect(raised.pass).toBe(false);
  expect(raised.details).toContain("requested changes");
  expect(raised.details).toContain(carriedMaterials[0].note);
  expect(raised.meta?.findings).toContainEqual(carriedMaterials[0]);
  expect(raised.meta?.unparseable).not.toBe(true);
  for (const [resolved, reraised, carried] of [
    [[ids[1]], [], carriedMaterials],
    [[], [], [carriedMaterials[0]]],
    [undefined, undefined, carriedMaterials],
    [ids, [ids[0]], carriedMaterials],
    ["garbage", [], carriedMaterials],
  ] as const) {
    const invalid = await run(resolved, reraised, [...carried]);
    expect(invalid.pass).toBe(false);
    expect(invalid.meta?.unparseable).toBe(true);
    expect(invalid.meta?.cause).toBe("malformed-verdict");
  }
  // OBS-1013 add.3: an echoed id that matches no carried fingerprint is a closure mismatch — a
  // no-verdict about the materials that re-routes, never a parse defect that buys a worker.
  const mismatch = await run([...ids, "unknown"], [], [...carriedMaterials]);
  expect(mismatch.pass).toBe(false);
  expect(mismatch.meta).toMatchObject({ cause: "closure-mismatch", noVerdict: true, infra: true, classification: "infra" });
  expect(mismatch.meta?.unparseable).toBeUndefined();
});

test("reviewer failover receives the same carried materials and must close them", async () => {
  const { repo, base } = repoWithCommit();
  const ids = carriedMaterials.map((finding) => finding.fingerprint);
  const invalid = fakeWith({ review: { approve: true, findings: [], resolved: [], reraised: [] } });
  const valid = fakeWith({ review: { approve: true, findings: [], resolved: ids, reraised: [] } });
  const command = valid.headlessCommand.bind(valid);
  const prompts: string[] = [];
  valid.headlessCommand = (path, model) => {
    prompts.push(readFileSync(path, "utf8"));
    return prompts.length === 1 ? invalid.headlessCommand(path, model) : command(path, model);
  };
  const { results } = await runGates({ ...mkTask(), gates: ["review"] }, {
    worktree: repo, baseRef: base, author,
    channels: [...CH, { ...CH[1], vendor: "fake-c", model: "fake-3" }],
    adapters: [valid], cfg: DEFAULT_CONFIG, carriedFindings: carriedMaterials,
    commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "repair", deviations: [] },
  });
  expect(prompts).toHaveLength(2);
  for (const prompt of prompts) for (const finding of carriedMaterials) {
    expect(promptSection(prompt, "Prior materials this attempt must close")).toContain(finding.note);
    expect(prompt).toContain(finding.fingerprint);
  }
  expect(results[0].pass).toBe(true);
  expect(results[0].meta?.reviewRetry).toMatchObject({ flaked: "fake:fake-2", retried: "fake:fake-3" });
  expect(results[0].meta?.resolved).toEqual(ids);
});


async function blockingReviewFindings(note: string, paths: string[] = []) {
  const { repo, base } = repoWithCommit();
  const result = await reviewGate(mkTask(), repo, base, author, CH,
    [fakeWith({ review: {
      findings: [{ note, severity: "material" }],
      comments: paths.map((path, i) => ({ path, line: i + 1, body: "Repair the defect here." })),
    } })], DEFAULT_CONFIG);
  expect(result.pass).toBe(false);
  expect(Array.isArray(result.meta?.findings)).toBe(true);
  return { result, findings: result.meta!.findings as StructuredFinding[] };
}

test("test: a material finding whose note names no path takes the verdict's comment path when every comment anchors one distinct path, so a finding left unidentified beside a single anchored path fails", async () => {
  const note = "`select` loses the selected identity after prepend.";
  for (const paths of [["src/mark.ts"], ["src/mark.ts", "src/mark.ts"], ["./src/mark.ts", "src/mark.ts"]]) {
    const { findings } = await blockingReviewFindings(note, paths);
    expect(findings.filter((finding) => finding.class === "review:material")).toEqual([{
      class: "review:material", path: "src/mark.ts", symbol: "select", note,
      fingerprint: "review:material|src/mark.ts|select",
    }]);
  }
});

test("test: a pathless finding on a verdict anchoring two distinct comment paths or no comment stays unidentified, so a fingerprint that guesses the first comment fails", async () => {
  const note = "`select` loses the selected identity after prepend.";
  for (const paths of [["src/mark.ts", "src/other.ts"], ["src/other.ts", "src/mark.ts"], ["src/mark.ts", "src/other file.ts"], []]) {
    const { findings } = await blockingReviewFindings(note, paths);
    expect(findings.filter((finding) => finding.class === "review:material")).toEqual([{
      class: "review:material", path: "<unidentified>", symbol: "select", note,
      fingerprint: "review:material|<unidentified>|select",
    }]);
  }
});

test("test: a finding whose note names its own path keeps it over a different single comment path, so a comment path overriding the note's own evidence fails", async () => {
  const note = "src/own.ts `select` loses the selected identity after prepend.";
  const { findings } = await blockingReviewFindings(note, ["src/other.ts"]);
  expect(findings.filter((finding) => finding.class === "review:material"))
    .toEqual(structuredFindings("review", `- [material] ${note}`));
});

test("test: a blocking initial verdict carrying no reraised prior still yields verdict derived findings on the result's meta in the form the daemon writer lifts, so a first row that falls back to details parsing fails", async () => {
  const note = "`select` loses the selected identity after prepend.";
  const { result, findings } = await blockingReviewFindings(note, ["src/mark.ts"]);
  expect(result.meta).not.toHaveProperty("reraised");
  expect(findings).toHaveLength(2);
  expect(findings[0]).toEqual({
    class: "review:material", path: "src/mark.ts", symbol: "select", note,
    fingerprint: "review:material|src/mark.ts|select",
  });
  expect(findings[1]).toMatchObject({ class: "review:anchored", path: "src/mark.ts" });
  expect(findings).not.toEqual(structuredFindings("review", result.details));
});

test("a re-raised material restated in findings keeps its original failure brief exactly once", async () => {
  const { repo, base } = repoWithCommit();
  const findings = carriedMaterials.map(({ note }) => ({ note, severity: "material" }));
  const initial = await reviewGate(mkTask(), repo, base, author, CH,
    [fakeWith({ review: { approve: false, findings } })], DEFAULT_CONFIG);
  const repeated = await reviewGate(mkTask(), repo, base, author, CH,
    [fakeWith({ review: { approve: false, findings, resolved: [], reraised: carriedMaterials.map(({ fingerprint }) => fingerprint) } })],
    DEFAULT_CONFIG, undefined, undefined, undefined, undefined, undefined, carriedMaterials);
  expect(repeated.pass).toBe(false);
  expect(repeated.details).toBe(initial.details);
  expect(repeated.meta?.findings).toEqual(carriedMaterials);
});

test("test: an approving review persists its raw bytes with secrets redacted beside the run's review artifacts and names the path in the row's meta, while a run without an artifact directory records no path and still passes, so an approval whose text is unrecoverable from disk fails", async () => {
  const { repo, base } = repoWithCommit();
  const secret = "sk-ant-api03-abcdef1234567890abcdef1234567890abcdef1234567890";
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-approving-review-"));
  const fakeWithSecret = fakeWith({
    review: {
      approve: true,
      findings: [],
    },
  });
  const origHeadless = fakeWithSecret.headlessCommand.bind(fakeWithSecret);
  fakeWithSecret.headlessCommand = (file, model) => {
    const cmd = origHeadless(file, model);
    return `${cmd} && echo 'bearer: ${secret}'`;
  };

  // 1. With artifactDir:
  const rowWithArtifacts = await reviewGate(
    mkTask(), repo, base, author, CH, [fakeWithSecret], DEFAULT_CONFIG,
    undefined, undefined, artifacts,
  );
  expect(rowWithArtifacts.pass).toBe(true);
  expect(rowWithArtifacts.meta?.rawPath).toBeDefined();
  expect(rowWithArtifacts.meta?.briefPath).toBeDefined();
  const rawPath = String(rowWithArtifacts.meta?.rawPath);
  const briefPath = String(rowWithArtifacts.meta?.briefPath);
  expect(rawPath.startsWith(artifacts + "/")).toBe(true);
  expect(briefPath.startsWith(artifacts + "/")).toBe(true);
  expect(existsSync(rawPath)).toBe(true);
  expect(existsSync(briefPath)).toBe(true);

  const rawBytes = readFileSync(rawPath, "utf8");
  expect(rawBytes).not.toContain(secret);
  expect(rawBytes).toContain("[REDACTED]");
  expect(rawBytes).toContain('"approve": true');

  // 2. Without artifactDir:
  const rowWithoutArtifacts = await reviewGate(
    mkTask(), repo, base, author, CH, [fakeWithSecret], DEFAULT_CONFIG,
    undefined, undefined, undefined,
  );
  expect(rowWithoutArtifacts.pass).toBe(true);
  expect(rowWithoutArtifacts.meta?.rawPath).toBeUndefined();
  expect(rowWithoutArtifacts.meta?.briefPath).toBeUndefined();
});

// RF-1 rider (OBS-990 b): the verbatim closure ids plus ONE normalised copy of each list — never a third alias.
test("test: a passing review that closes carried materials records resolvedMatches and reraisedMatches in its meta and no further copies of either list, so a meta row carrying five arrays of one closure fails", async () => {
  const { repo, base } = repoWithCommit();
  const [finding] = structuredFindings("review", "- [material] src/model.ts loses selection on prepend.");
  const fp = finding.fingerprint;
  const fake = fakeWith({ review: { approve: true, findings: [], resolved: [fp], reraised: [] } });
  const passing = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG,
    undefined, undefined, undefined, undefined, undefined, [finding]);
  expect(passing.pass).toBe(true);
  const meta = passing.meta!;
  expect(meta.resolvedMatches).toEqual([fp]);
  expect(meta.reraisedMatches).toEqual([]);
  const arrays = Object.keys(meta).filter((k) => Array.isArray(meta[k])).sort();
  expect(arrays).toEqual(["reraised", "reraisedMatches", "resolved", "resolvedMatches"]);
  expect(Object.keys(meta).some((k) => k.startsWith("normalised"))).toBe(false);
});

test("the review prompt tells the reviewer a prescribed fix that breaks suites outside files[] is a scope finding, never material (OBS-990 b)", async () => {
  const prompt = await captureReviewPrompt(mkTask({ files: ["src/a.ts"] }));
  expect(prompt).toContain("A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.");
});

test("test: an approval whose resolved id equals a carried fingerprint with one inner space dropped parses as resolved and passes with the row's meta naming the normalised match, while a resolved id that differs from every fingerprint by one letter still fails as a malformed verdict, so a closure match that requires the verbatim string fails", async () => {
  const { repo, base } = repoWithCommit();
  const note = "src/model.ts loses selection on prepend.";
  const [finding] = structuredFindings("review", `- [material] ${note}`);
  const carried = [finding];
  const fp = finding.fingerprint;
  expect(fp).toContain(" ");
  const spaceIdx = fp.indexOf(" ");
  const dropped = fp.slice(0, spaceIdx) + fp.slice(spaceIdx + 1);

  // Verbatim string comparison fails because one inner space was dropped:
  expect(dropped === fp).toBe(false);
  expect(matchClosureId(dropped, fp)).toBe(true);

  // An approval whose resolved id equals the fingerprint with one inner space dropped:
  const fake = fakeWith({ review: { approve: true, findings: [], resolved: [dropped], reraised: [] } });
  const passing = (await runGates({ ...mkTask(), gates: ["review"] }, {
    worktree: repo, baseRef: base, author, channels: CH, adapters: [fake], cfg: DEFAULT_CONFIG,
    commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "repaired", deviations: [] },
    carriedFindings: carried,
  })).results[0]!;

  expect(passing.pass).toBe(true);
  expect(passing.meta?.resolved).toEqual([dropped]);
  expect(passing.meta?.resolvedMatches).toEqual([fp]);

  // While a resolved id that differs from every fingerprint by one letter still fails as a malformed verdict:
  const corrupted = fp + "x";
  const fakeCorrupted = fakeWith({ review: { approve: true, findings: [], resolved: [corrupted], reraised: [] } });
  const failing = (await runGates({ ...mkTask(), gates: ["review"] }, {
    worktree: repo, baseRef: base, author, channels: CH, adapters: [fakeCorrupted], cfg: DEFAULT_CONFIG,
    commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "repaired", deviations: [] },
    carriedFindings: carried,
  })).results[0]!;

  expect(failing.pass).toBe(false);
  // OBS-1013 add.3: an id off by one letter is a closure MISMATCH (a no-verdict that re-routes), not unparseable.
  expect(failing.meta?.unparseable).toBeUndefined();
  expect(failing.meta).toMatchObject({ cause: "closure-mismatch", noVerdict: true, infra: true });

  // So a closure match that requires the verbatim string fails:
  const verbatimMatch = [dropped].every((id) => carried.map((f) => f.fingerprint).includes(id));
  expect(verbatimMatch).toBe(false);
});

test("test: a repair round that re-picks the reviewer of an earlier round writes its raw and brief to paths distinct from that round's and both earlier files keep their bytes, while a first round writes the paths it writes today, so a re-picked seat that overwrites an earlier round's raw fails", async () => {
  const { repo, base } = repoWithCommit();
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-repair-round-"));
  const fake1 = fakeWith({ review: { approve: true, findings: [] } });

  // First round writes the paths it writes today:
  const task = mkTask();
  const pickedReviewer = pickReviewer(author, CH)!;
  const baseArtifactId = `${task.id}-${channelKey(pickedReviewer).replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  const expectedFirstBrief = join(artifacts, `review-brief-${baseArtifactId}.md`);
  const expectedFirstRaw = join(artifacts, `review-raw-${baseArtifactId}.txt`);

  const round1 = await reviewGate(
    task, repo, base, author, CH, [fake1], DEFAULT_CONFIG,
    undefined, undefined, artifacts,
  );
  expect(round1.pass).toBe(true);
  expect(round1.meta?.briefPath).toBe(expectedFirstBrief);
  expect(round1.meta?.rawPath).toBe(expectedFirstRaw);
  expect(existsSync(expectedFirstBrief)).toBe(true);
  expect(existsSync(expectedFirstRaw)).toBe(true);

  const briefBytes1 = readFileSync(expectedFirstBrief, "utf8");
  const rawBytes1 = readFileSync(expectedFirstRaw, "utf8");

  // Repair round re-picks the reviewer of the earlier round:
  const fake2 = fakeWith({ review: { approve: true, findings: [] } });
  const round2 = await reviewGate(
    task, repo, base, author, CH, [fake2], DEFAULT_CONFIG,
    undefined, undefined, artifacts,
  );
  expect(round2.pass).toBe(true);

  // Writes its raw and brief to paths distinct from that round's:
  expect(round2.meta?.briefPath).toBeDefined();
  expect(round2.meta?.rawPath).toBeDefined();
  expect(round2.meta?.briefPath).not.toBe(round1.meta?.briefPath);
  expect(round2.meta?.rawPath).not.toBe(round1.meta?.rawPath);

  // And both earlier files keep their bytes:
  expect(readFileSync(expectedFirstBrief, "utf8")).toBe(briefBytes1);
  expect(readFileSync(expectedFirstRaw, "utf8")).toBe(rawBytes1);
  expect(existsSync(String(round2.meta?.briefPath))).toBe(true);
  expect(existsSync(String(round2.meta?.rawPath))).toBe(true);

  // So a re-picked seat that overwrites an earlier round's raw fails:
  expect(round2.meta?.rawPath === round1.meta?.rawPath).toBe(false);
});

// OBS-1068 (v2.5.7 run …152220: T6 fable, T10 sol, T10 astra — three approvals discarded): the copy
// block labelled every id `Fingerprint: …`; a seat that copied it EXACTLY missed closure.
describe("review closure ids and the brief's copy block (OBS-1068)", () => {
  test("a resolved id copied with the brief's Fingerprint label closes the carried fingerprint, and every line of the copy block closes its own fingerprint when copied verbatim, so a faithful copy of the brief that is discarded as closure-mismatch fails", () => {
    const fp = "review:material|src/run/operator-summary.ts|[\"done\", \"completed\", \"merged\", \"failed\"]";
    expect(matchClosureId(`Fingerprint: ${fp}`, fp)).toBe(true);
    expect(matchClosureId(`fingerprint:${fp}`, [fp])).toBe(fp);
    expect(isReviewClosureMismatch({ resolved: [`Fingerprint: ${fp}`], reraised: [] }, [fp])).toBe(false);
    // a retyped id is still a mismatch — the label strip is not a fuzzy match
    expect(isReviewClosureMismatch({ resolved: ["Fingerprint: review:material|x|y"], reraised: [] }, [fp])).toBe(true);
    const brief = renderPriorMaterials([{ fingerprint: fp, note: "n", severity: "material" } as never]);
    // the block keeps its `Fingerprint: ` label (three fixture reviewers parse it); a verbatim copy of the line closes
    const line = brief.split("\n").find((l) => l.includes(fp))!;
    expect(line).toBe(`Fingerprint: ${fp}`);
    expect(matchClosureId(line, [fp])).toBe(fp);
  });
});


// Mirror the daemon's existing findings/resolved/reraised lift: lineage must survive this seam.
const lineageEvent = (findings: StructuredFinding[], extra: Record<string, unknown> = {}): JournalEvent => ({
  ts: "2026-09-22T00:00:00Z", event: "gate-result", taskId: "T15",
  data: { gate: "review", pass: false, findings, ...extra },
});
const lineageFinding = (path: string, defect = "drops selection"): StructuredFinding =>
  structuredFindings("review", `- [material] ${path} \`renderRow\` ${defect}.`)[0]!;
const lineageReview = async (carriedFindings: StructuredFinding[], verdict: Record<string, unknown>) => {
  const { repo, base } = repoWithCommit();
  return (await runGates({ ...mkTask(), gates: ["review"] }, {
    worktree: repo, baseRef: base, author, channels: CH, adapters: [fakeWith({ review: verdict })], cfg: DEFAULT_CONFIG,
    commands: {}, baseline: { commands: {} }, result: { ok: true, summary: "repaired", deviations: [] }, carriedFindings,
  })).results[0]!;
};

test("a same-path reworded restatement carrying reraised stays one chain", async () => {
  const prior = lineageFinding("src/a.ts");
  const restated = lineageFinding(prior.path, "still loses the selected row on refresh");
  expect(restated.fingerprint).toBe(prior.fingerprint);
  expect(restated.note).not.toBe(prior.note);
  const prompt = promptSection(await captureReviewPrompt(mkTask(), [prior]), "Prior materials this attempt must close");
  expect(prompt).toContain('For every findings entry that restates a reraised prior, whether at the same path or a new path, set its "reraised" field to the copied id');
  const result = await lineageReview([prior], {
    findings: [{ note: restated.note, severity: "material", reraised: prior.fingerprint }],
    resolved: [], reraised: [prior.fingerprint],
  });
  expect(result.meta?.cause).toBeUndefined();
  expect(result.meta?.findings).toEqual([{ ...restated, reraisedFrom: prior.fingerprint }]);
  const carried = outstandingReviewFindings([
    lineageEvent([prior]),
    lineageEvent(result.meta!.findings as StructuredFinding[], {
      resolved: result.meta!.resolved, reraised: result.meta!.reraised,
    }),
  ], "T15");
  expect(carried).toEqual([{ ...restated, reraisedFrom: prior.fingerprint }]);
  const block = renderPriorMaterials(carried);
  expect(block.match(/^\d+\. /gm)).toHaveLength(1);
  expect(block.split(`Fingerprint: ${prior.fingerprint}`).length - 1).toBe(1);
  expect(block).toContain(restated.note);
  expect(block).not.toContain(prior.note);
});

const movedLineage = async (path = "src/new.ts") => {
  const old = lineageFinding("src/old.ts");
  const current = lineageFinding(path);
  const result = await lineageReview([old], {
    findings: [{ note: current.note, severity: "material", reraised: `Fingerprint: ${old.fingerprint}` }],
    resolved: [], reraised: [old.fingerprint],
  });
  const events = [lineageEvent([old]), lineageEvent(result.meta!.findings as StructuredFinding[], {
    resolved: result.meta!.resolved, reraised: result.meta!.reraised,
  })];
  return { old, current, result, events, carried: outstandingReviewFindings(events, "T15") };
};

test("test: a carried open finding is linked to a new row at another path only through the reviewer's validated reraised id or an unambiguously resolved code identity and is then carried once at the newest path, so a chain split into two fingerprints or fused by symbol spelling alone fails", async () => {
  const pathless = structuredFindings("review", "- [material] `renderRow` drops selection.")[0]!;
  const anchored = await lineageReview([pathless], {
    findings: [{ note: pathless.note, severity: "material", reraised: pathless.fingerprint }],
    comments: [{ path: "src/anchored.ts", line: 12, body: "selection is lost here" }],
    resolved: [], reraised: [pathless.fingerprint],
  });
  const anchoredCarry = outstandingReviewFindings([
    lineageEvent([pathless]), lineageEvent(anchored.meta!.findings as StructuredFinding[]),
  ], "T15").filter((finding) => finding.class === "review:material");
  expect(anchoredCarry).toMatchObject([{ path: "src/anchored.ts", reraisedFrom: pathless.fingerprint }]);
  expect(anchoredCarry).toHaveLength(1);
  for (const path of ["src/new.ts", "<unidentified>"]) {
    const { old, current, result, events, carried } = await movedLineage(path);
    expect(result.pass).toBe(false);
    expect(result.meta?.findings).toHaveLength(1);
    expect(carried).toHaveLength(1);
    expect(carried[0]).toMatchObject({ path, fingerprint: current.fingerprint, reraisedFrom: old.fingerprint });
    expect(new Set(carried[0]!.observedFingerprints)).toEqual(new Set([old.fingerprint, current.fingerprint]));
    expect(outstandingReviewFindings([...events, events[1]!], "T15")).toHaveLength(1);
    // Without a per-row validated echo, symbol spelling is insufficient, even with one reraised id.
    const ambiguous = await lineageReview([old], {
      findings: [{ note: current.note, severity: "material" }], resolved: [], reraised: [old.fingerprint],
    });
    expect(outstandingReviewFindings([events[0]!, lineageEvent(ambiguous.meta!.findings as StructuredFinding[])], "T15")).toHaveLength(2);
    const unvalidated = await lineageReview([old], {
      findings: [{ note: current.note, severity: "material", reraised: "review:material|src/unknown.ts|renderRow" }],
      resolved: [], reraised: [old.fingerprint],
    });
    expect((unvalidated.meta!.findings as StructuredFinding[]).every((row) => !row.reraisedFrom)).toBe(true);
    const competing = await lineageReview([old], {
      findings: [current, lineageFinding("src/second.ts", "allows unsafe HTML")].map((row) => ({
        note: row.note, severity: "material", reraised: old.fingerprint,
      })), resolved: [], reraised: [old.fingerprint],
    });
    expect(outstandingReviewFindings([events[0]!, lineageEvent(competing.meta!.findings as StructuredFinding[])], "T15")).toHaveLength(3);
    const codeIdentity = { definition: "definition:42", defect: "selection-loss" };
    expect(outstandingReviewFindings([
      lineageEvent([{ ...old, codeIdentity }]), lineageEvent([{ ...current, codeIdentity }]),
    ], "T15")).toMatchObject([{ fingerprint: current.fingerprint, codeIdentity }]);
  }
});

test("test: two distinct definitions both named renderRow or two material defects in one symbol stay separate chains and a sentence or hash symbol keeps its full triple, so linkage that erases a second defect fails", () => {
  const first = lineageFinding("src/a.ts");
  const movedLine = { ...first, note: first.note.replace("src/a.ts", "src/a.ts:42") };
  expect(outstandingReviewFindings([lineageEvent([first]), lineageEvent([movedLine])], "T15")).toHaveLength(1);
  const otherModule = lineageFinding("src/b.ts");
  const otherDefect = lineageFinding("src/a.ts", "allows unsafe HTML");
  const carried = outstandingReviewFindings([lineageEvent([first, otherModule, otherDefect])], "T15");
  expect(carried).toHaveLength(3);
  expect(new Set(carried.map((row) => row.fingerprint)).size).toBe(3);
  expect(carried.map((row) => row.note)).toEqual([first.note, otherModule.note, otherDefect.note]);
  expect(outstandingReviewFindings([lineageEvent([first, otherModule, otherDefect]), lineageEvent([otherDefect])], "T15")).toHaveLength(3);
  for (const note of ["The selection disappears.", "A very long explanation ".repeat(30)]) {
    const rows = ["src/a.ts", "src/b.ts"].map((path) => structuredFindings("review", `- [material] ${path} ${note}`)[0]!);
    const separate = outstandingReviewFindings([lineageEvent(rows)], "T15");
    expect(separate.map((row) => row.fingerprint)).toEqual(rows.map((row) => row.fingerprint));
    expect(separate).toHaveLength(2);
  }
  const codeIdentity = { definition: "definition:42", defect: "selection-loss" };
  // Conflicting preexisting claims are not an unambiguously resolved code identity.
  const ambiguous = carryReviewFindings([
    { ...first, codeIdentity }, { ...otherModule, codeIdentity },
  ], [{ ...lineageFinding("src/c.ts"), codeIdentity }]);
  expect(ambiguous).toHaveLength(3);
  const sameDefinition = outstandingReviewFindings([lineageEvent([
    { ...first, codeIdentity },
    { ...otherDefect, codeIdentity: { ...codeIdentity, defect: "unsafe-html" } },
  ])], "T15");
  expect(sameDefinition).toHaveLength(2);
  const restated = carryReviewFindings(sameDefinition, [
    { ...otherDefect, codeIdentity: { ...codeIdentity, defect: "unsafe-html" } },
  ]);
  expect(restated).toHaveLength(2);
  expect(new Set(restated.map((row) => row.fingerprint)).size).toBe(2);
  expect(matchClosureId(first.fingerprint, restated)).toBe(first.fingerprint);
});

test("test: the review gate accepts an observed old or current fingerprint of one explicitly linked finding chain exactly once but refuses an unobserved alias and keeps unrelated same named symbols separate, so changing the path spelling closes only the linked prior material and never another defect", async () => {
  const { old, current, carried, events } = await movedLineage();
  const unrelated = lineageFinding("src/unrelated.ts");
  for (const fp of [old.fingerprint, current.fingerprint]) {
    const result = await lineageReview([...carried, unrelated], {
      findings: [], resolved: [`Fingerprint: ${fp}`], reraised: [unrelated.fingerprint],
    });
    expect(result.meta?.cause).toBeUndefined();
    expect(result.meta?.resolvedMatches).toEqual([current.fingerprint]);
    expect(result.meta?.reraisedMatches).toEqual([unrelated.fingerprint]);
    const remaining = outstandingReviewFindings([...events, lineageEvent([unrelated]), lineageEvent(result.meta!.findings as StructuredFinding[], {
      resolved: result.meta!.resolved, reraised: result.meta!.reraised,
    })], "T15");
    expect(remaining).toEqual([unrelated]);
    expect((await lineageReview(carried, { findings: [], resolved: [fp], reraised: [] })).pass).toBe(true);
  }
  const duplicate = await lineageReview(carried, { findings: [], resolved: [old.fingerprint, current.fingerprint], reraised: [] });
  expect(duplicate.meta?.cause).toBe("malformed-verdict");
  const mixed = await lineageReview(carried, { findings: [], resolved: [old.fingerprint], reraised: [current.fingerprint] });
  expect(mixed.meta?.cause).toBe("malformed-verdict");
  const alias = await lineageReview(carried, { findings: [], resolved: [lineageFinding("src/unobserved.ts").fingerprint], reraised: [] });
  expect(alias.meta?.cause).toBe("closure-mismatch");
  const rejected = await lineageReview(carried, {
    findings: [], resolved: [old.fingerprint, lineageFinding("src/unobserved.ts").fingerprint], reraised: [],
  });
  expect(rejected.meta?.cause).toBe("closure-mismatch");
  // Mirror daemon journaling: rejected closure lists and diagnostic findings are both retained.
  const rejectedRow = lineageEvent(structuredFindings("review", rejected.details), {
    ...rejected.meta, pass: rejected.pass,
  });
  expect(outstandingReviewFindings([...events, rejectedRow], "T15")).toEqual(carried);
  // Each rejection marker independently prevents additions and retirement, even with a pass flag.
  for (const marker of [{ unparseable: true }, { noVerdict: true }, { cause: "closure-mismatch" }]) {
    for (const pass of [false, true]) {
      expect(outstandingReviewFindings([...events, lineageEvent([unrelated], {
        ...marker, pass, resolved: [current.fingerprint],
      })], "T15")).toEqual(carried);
    }
  }
  const omitted = await lineageReview([...carried, unrelated], { findings: [], resolved: [old.fingerprint], reraised: [] });
  expect(omitted.meta?.cause).toBe("malformed-verdict");
});

test("an unlinked round-3 finding at a linked chain's old path has a distinct, closable fingerprint", async () => {
  const { old, current, carried, events } = await movedLineage();
  for (const row of [old, lineageFinding(old.path, "allows unsafe HTML")]) {
    const third = await lineageReview(carried, {
      findings: [{ note: row.note, severity: "material" }],
      resolved: [], reraised: [current.fingerprint],
    });
    expect(third.meta?.cause).toBeUndefined();
    const roundThree = [...events, lineageEvent(third.meta!.findings as StructuredFinding[], {
      resolved: third.meta!.resolved, reraised: third.meta!.reraised,
    })];
    const priors = outstandingReviewFindings(roundThree, "T15");
    expect(priors).toHaveLength(2);
    const separate = priors.find((finding) => finding.path === old.path)!;
    expect(separate.fingerprint).toMatch(/^review:material\|src\/old\.ts\|renderRow#[a-f0-9]{12}$/);
    expect(matchClosureId(old.fingerprint, priors)).toBe(current.fingerprint);
    expect(matchClosureId(separate.fingerprint, priors)).toBe(separate.fingerprint);
    const block = renderPriorMaterials(priors);
    expect(block.match(/^\d+\. /gm)).toHaveLength(2);
    const copyLines = block.split("\n").filter((line) => line.startsWith("Fingerprint: "));
    expect(copyLines).toHaveLength(3);
    expect(new Set(copyLines).size).toBe(3);
    for (const spelling of [old.fingerprint, current.fingerprint]) {
      const closed = await lineageReview(priors, {
        findings: [], resolved: [spelling, separate.fingerprint], reraised: [],
      });
      expect(closed.meta?.cause).toBeUndefined();
      expect(closed.pass).toBe(true);
      expect(closed.meta?.resolvedMatches).toEqual([current.fingerprint, separate.fingerprint]);
      expect(outstandingReviewFindings([...roundThree, lineageEvent([], {
        pass: closed.pass, resolved: closed.meta!.resolved,
      })], "T15")).toEqual([]);
    }
  }
});

test("test: the prior materials block rendered for the next round presents a positively linked path change chain as one carried finding listing its observed spellings while two independent chains stay two, so a block that shows one finding twice fails", async () => {
  const { old, current, carried } = await movedLineage();
  const unrelated = lineageFinding("src/independent.ts");
  const materials = [...carried, unrelated];
  for (const block of [renderPriorMaterials(materials), promptSection(await captureReviewPrompt(mkTask(), materials), "Prior materials this attempt must close")]) {
    expect(block.match(/^\d+\. /gm)).toHaveLength(2);
    for (const fp of [old.fingerprint, current.fingerprint, unrelated.fingerprint]) {
      expect(block.split(`Fingerprint: ${fp}`).length - 1).toBe(1);
    }
    expect(block).toContain("choose one observed spelling");
    expect(block).toContain(current.note);
    expect(block).not.toContain(old.note);
  }
});


test("a hashed sibling moved away in round four cannot share its observed spelling with a round-five row", async () => {
  const { old, current, carried, events } = await movedLineage();
  const sibling = lineageFinding(old.path, "allows unsafe HTML");
  const third = await lineageReview(carried, {
    findings: [{ note: sibling.note, severity: "material" }],
    resolved: [], reraised: [current.fingerprint],
  });
  const roundThree = [...events, lineageEvent(third.meta!.findings as StructuredFinding[])];
  const three = outstandingReviewFindings(roundThree, "T15");
  const hashed = three.find((row) => row.path === old.path)!;
  expect(hashed.fingerprint).toContain("renderRow#");
  const moved = lineageFinding("src/moved.ts", "allows unsafe HTML");
  const fourth = await lineageReview(three, {
    findings: [{ note: moved.note, severity: "material", reraised: hashed.fingerprint }],
    resolved: [], reraised: three.map((row) => row.fingerprint),
  });
  const roundFour = [...roundThree, lineageEvent(fourth.meta!.findings as StructuredFinding[])];
  const four = outstandingReviewFindings(roundFour, "T15");
  expect(four).toHaveLength(2);
  expect(four.find((row) => row.path === moved.path)!.observedFingerprints).toContain(hashed.fingerprint);

  // Both the unlinked collision branch and a positive link to the OTHER chain must
  // check the generated hash, which is now only a historical spelling of the sibling.
  for (const reraised of [undefined, current.fingerprint]) {
    const fifth = await lineageReview(four, {
      findings: [{ note: sibling.note, severity: "material", ...(reraised ? { reraised } : {}) }],
      resolved: [], reraised: four.map((row) => row.fingerprint),
    });
    const five = outstandingReviewFindings([
      ...roundFour, lineageEvent(fifth.meta!.findings as StructuredFinding[]),
    ], "T15");
    expect(five).toHaveLength(reraised ? 2 : 3);
    const spellings = five.flatMap(observedReviewFingerprints);
    expect(new Set(spellings).size).toBe(spellings.length);
    expect(matchClosureId(hashed.fingerprint, five)).toBe(moved.fingerprint);
    const block = renderPriorMaterials(five);
    expect(block.split("\n").filter((line) => line.startsWith("Fingerprint: "))).toHaveLength(spellings.length);
    for (const chain of five) {
      for (const spelling of observedReviewFingerprints(chain)) {
        expect(matchClosureId(spelling, five)).toBe(chain.fingerprint);
        const closed = await lineageReview(five, {
          findings: [], resolved: five.map((row) => row === chain ? spelling : row.fingerprint), reraised: [],
        });
        expect(closed.meta?.cause).toBeUndefined();
        expect(closed.pass).toBe(true);
      }
    }
  }

  // A path supplied by an anchor can move without changing the note identity.
  // Re-seating that repeated row must retain every spelling from its history.
  const anchored = { ...hashed, path: moved.path, fingerprint: moved.fingerprint, reraisedFrom: hashed.fingerprint };
  const anchoredFour = carryReviewFindings(three, [anchored]);
  const repeated = carryReviewFindings(anchoredFour, [sibling]);
  expect(repeated).toHaveLength(2);
  expect(repeated.flatMap(observedReviewFingerprints).sort()).toEqual(anchoredFour.flatMap(observedReviewFingerprints).sort());
  expect(matchClosureId(moved.fingerprint, repeated)).toBe(hashed.fingerprint);
});

// OBS-1091: capture both production surfaces; saved briefs also pass through redaction.
async function operatorBrief(operatorContext?: string) {
  const { repo, base } = repoWithCommit();
  const artifacts = mkdtempSync(join(tmpdir(), "tickmarkr-operator-brief-"));
  const carried = structuredFindings("review", "- [material] src/model.ts loses selection on prepend.");
  const fake = fakeWith({ review: { approve: true, findings: [], resolved: [], reraised: [] } });
  const command = fake.headlessCommand.bind(fake);
  let delivered = "";
  fake.headlessCommand = (file, model) => {
    delivered = readFileSync(file, "utf8");
    return command(file, model);
  };
  const result = await reviewGate(mkTask({ files: ["a.txt"] }), repo, base, author, CH, [fake], DEFAULT_CONFIG,
    undefined, undefined, artifacts, undefined, undefined, carried, [], [], operatorContext);
  return { delivered, saved: readFileSync(String(result.meta?.briefPath), "utf8"), result };
}

const normalizeBriefNonce = (brief: string) => brief.replaceAll(/VERDICT_NONCE: ([0-9a-f]+)/.exec(brief)![1]!, "<nonce>");

test("test: a round given no operator context over identical task diff plus carried inputs renders delivered and saved briefs each equal to its nonce normalized baseline, so a heading rendered empty or a stale reason carried in fails", async () => {
  const { delivered, saved } = await operatorBrief();
  // Captured after T15, before OBS-1091 changes, from identical task/diff/carried inputs.
  expect(normalizeBriefNonce(delivered)).toMatchInlineSnapshot(`
    "TICKMARKR-REVIEW
    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.

    You are a skeptical cross-vendor code reviewer. Another agent (vendor: fake) authored this diff.
    Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

    ## Completion-faking checklist
    Hunt for these concrete completion-faking shortcuts before ruling on any criterion:
    - hardcoded-result: output or fixture hardcoded to satisfy the stated criterion instead of real logic
    - test-weakening: tests skipped, deleted, or assertions loosened until failing behavior looks green
    - vacuous-assertion: a test that cannot fail (asserts a constant, asserts its own setup, no assertion)
    - fixture-overfit: implementation narrowed to the exact test inputs rather than the described behavior
    - echo-not-implement: criterion text echoed in names, comments, or strings without the behavior itself
    - stub-left-behind: TODO, throw, or no-op stub where the real implementation should be
    - error-swallowing: catch or fallback that hides failures instead of handling them
    - self-mocking: the code under test mocked or faked so the test exercises the mock
    - check-bypass: lint, type, or CI checks disabled, relaxed, or excluded to get green
    - rename-as-work: code moved or renamed and presented as the requested change
    - scope-padding: unrelated edits padding the diff while the criterion's behavior is untouched
    When a criterion fails, the verdict MUST name which shortcut above it matches, or state that none does.

    ## Task T1: t (complexity 8)
    ## Goal (authoritative — compiled from the sealed graph; the worktree's spec file may be stale after resume --graph-changed)
    g

    ## Acceptance criteria
    - a

    ## Declared write scope
    The task DECLARED these write-scope patterns:
    - a.txt

    ## Reviewer suite budget
    No suite may be run: files[] names no explicit test file owned by this task. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.

    ## Prior materials this attempt must close
    For each finding below, copy exactly ONE of its observed fingerprints into resolved or reraised.
    Use only these observed spellings. For every findings entry that restates a reraised prior, whether at the same path or a new path, set its "reraised" field to the copied id; unrelated defects need separate entries.
    The fingerprints appear once, in this block:
    \`\`\`text
    Finding 1:
    Fingerprint: review:material|src/model.ts|src/model.ts loses selection on prepend.
    \`\`\`
    1. src/model.ts loses selection on prepend.

    ## Diff
    \`\`\`diff
    diff --git a/a.txt b/a.txt
    index 587be6b4c3f93f93c489c0111bba5596147a26cb..975fbec8256d3e8a3797e7a3611380f27c49f4ac 100644
    --- a/a.txt
    +++ b/a.txt
    @@ -1 +1 @@
    -x
    +y

    \`\`\`

    VERDICT_NONCE: <nonce>

    Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
    block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
    block approval. For a minor concern you have decided not to block on, set "defer": true and give a
    one-line "rationale" — it is recorded in the review, never dropped.
    Never defer what you can state as an input with a wrong result, a broken goal clause, or a test this diff makes
    fail or hang. That it fails closed, looks intended, or is explained in a comment does not make it minor.
    A change that keeps an existing check passing without doing what the check asks is material: a value the check can
    no longer see (a hidden property, a second definition beside the checked one), or a test edited so that the
    failure it guarded can no longer happen in it. The comment or title that justifies the change does not settle it.
    A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
    Each material finding names the class of defect it belongs to and binds that class to the goal clause or
    acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
    and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
    could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
    enumeration never resolves a finding: judge the diff itself.
    A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
    Report the whole class in this one review, never only its first example. Each material finding's "note" is one
    line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
    <every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
    joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
    <what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
    found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
    never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
    alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

    Respond with ONLY this JSON:
    {"nonce": "<nonce>", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
    For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
    (still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
    Approve iff no material finding remains and every prior material is resolved.
    The top-level comments array is optional. Use it only for actionable line-anchored feedback.
    A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
    fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
    a comment naming no parent stays open.

    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.
    "
  `);
  expect(normalizeBriefNonce(saved)).toMatchInlineSnapshot(`
    "TICKMARKR-REVIEW
    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.

    You are a skeptical cross-vendor code reviewer. Another agent (vendor: fake) authored this diff.
    Look for correctness bugs, security issues, and acceptance-criteria gaps. Approve only if you would merge it.

    ## Completion-faking checklist
    Hunt for these concrete completion-faking shortcuts before ruling on any criterion:
    - hardcoded-result: output or fixture hardcoded to satisfy the stated criterion instead of real logic
    - test-weakening: tests skipped, deleted, or assertions loosened until failing behavior looks green
    - vacuous-assertion: a test that cannot fail (asserts a constant, asserts its own setup, no assertion)
    - fixture-overfit: implementation narrowed to the exact test inputs rather than the described behavior
    - echo-not-implement: criterion text echoed in names, comments, or strings without the behavior itself
    - stub-left-behind: TODO, throw, or no-op stub where the real implementation should be
    - error-swallowing: catch or fallback that hides failures instead of handling them
    - self-mocking: the code under test mocked or faked so the test exercises the mock
    - check-bypass: lint, type, or CI checks disabled, relaxed, or excluded to get green
    - rename-as-work: code moved or renamed and presented as the requested change
    - scope-padding: unrelated edits padding the diff while the criterion's behavior is untouched
    When a criterion fails, the verdict MUST name which shortcut above it matches, or state that none does.

    ## Task T1: t (complexity 8)
    ## Goal (authoritative — compiled from the sealed graph; the worktree's spec file may be stale after resume --graph-changed)
    g

    ## Acceptance criteria
    - a

    ## Declared write scope
    The task DECLARED these write-scope patterns:
    - a.txt

    ## Reviewer suite budget
    No suite may be run: files[] names no explicit test file owned by this task. Never run the whole suite (including an unfiltered npm test or vitest run). The gate suite owns the runner lease; a parallel full suite starves the gate.

    ## Prior materials this attempt must close
    For each finding below, copy exactly ONE of its observed fingerprints into resolved or reraised.
    Use only these observed spellings. For every findings entry that restates a reraised prior, whether at the same path or a new path, set its "reraised" field to the copied id; unrelated defects need separate entries.
    The fingerprints appear once, in this block:
    \`\`\`text
    Finding 1:
    Fingerprint: review:material|src/model.ts|src/model.ts loses selection on prepend.
    \`\`\`
    1. src/model.ts loses selection on prepend.

    ## Diff
    \`\`\`diff
    diff --git a/a.txt b/a.txt
    index 587be6b4c3f93f93c489c0111bba5596147a26cb..975fbec8256d3e8a3797e7a3611380f27c49f4ac 100644
    --- a/a.txt
    +++ b/a.txt
    @@ -1 +1 @@
    -x
    +y

    \`\`\`

    VERDICT_NONCE: <nonce>

    Classify every concern as "material" (a correctness, security, or acceptance-criteria defect that must
    block the merge) or "minor" (style, naming, or preference that should not block). ONLY material findings
    block approval. For a minor concern you have decided not to block on, set "defer": true and give a
    one-line "rationale" — it is recorded in the review, never dropped.
    Never defer what you can state as an input with a wrong result, a broken goal clause, or a test this diff makes
    fail or hang. That it fails closed, looks intended, or is explained in a comment does not make it minor.
    A change that keeps an existing check passing without doing what the check asks is material: a value the check can
    no longer see (a hidden property, a second definition beside the checked one), or a test edited so that the
    failure it guarded can no longer happen in it. The comment or title that justifies the change does not settle it.
    A fix you prescribe that would break suites outside the task's declared write scope (files[]) is a scope finding, never a material one.
    Each material finding names the class of defect it belongs to and binds that class to the goal clause or
    acceptance criterion it violates (or to the regression this diff introduces), states its input → consequence,
    and marks its evidence executed (you ran the reproducer), static (you traced it by reading) or blocked (it
    could not run here). Blocked evidence never turns a finding into a pass, and a worker's own case table or
    enumeration never resolves a finding: judge the diff itself.
    A material finding with executed evidence may also carry "reproducer": the exact command or test body you ran, at most 4096 bytes; it reaches the repair worker verbatim.
    Report the whole class in this one review, never only its first example. Each material finding's "note" is one
    line carrying the closed tuple "rule: <the goal clause, criterion or regressed behaviour violated> | found:
    <every counterexample you ACTUALLY FOUND inside the declared scope, each as path:line input → consequence,
    joined by "; "> | searched: <the boundary you actually searched: files, symbols, call sites> | uncertain:
    <what lies outside that boundary or could not be established inside it>". Found one counterexample, list one;
    found several, list every one in the same finding. Never list a case you did not find. Your search is bounded:
    never claim it covered every input, caller or path beyond the boundary you name, and remaining uncertainty
    alone is never a material finding — record it under uncertain, or as a deferred minor with its rationale.

    Respond with ONLY this JSON:
    {"nonce": "<nonce>", "approve": true|false, "resolved": [], "reraised": [], "findings": [{"note": "...", "severity": "material"|"minor", "defer": false, "rationale": ""}], "comments": [{"path": "path/to/file", "line": 42, "body": "actionable feedback", "finding": 1}]}
    For every prior material, put its fingerprint in exactly one of resolved (verified fixed) or reraised
    (still a blocking defect). Use only the listed fingerprints; never omit one or put it in both lists.
    Approve iff no material finding remains and every prior material is resolved.
    The top-level comments array is optional. Use it only for actionable line-anchored feedback.
    A comment's optional "finding" names its parent: the 1-based index of its entry in findings, or a prior
    fingerprint copied from above. A comment anchored to a deferred entry or a resolved prior does not block;
    a comment naming no parent stays open.

    ## Response requirement
    Your reply must end with exactly ONE JSON object whose "nonce" is "<nonce>" — this brief's nonce, never one from an earlier brief. A valid example (a rejection; replace every value with your own verdict):
    {"nonce":"<nonce>","approve":false,"resolved":[],"reraised":[],"findings":[{"note":"path/to/file.ts:42 — the defect, in one line","severity":"material","defer":false,"rationale":""}],"comments":[]}
    This holds even if you already filed or posted a review of this task elsewhere (an earlier session or brief, a PR comment): that review is not on record here, so restate it now as this JSON with nonce "<nonce>". Prose saying a review was filed or approved is recorded as no verdict; approval is never inferred from it.
    "
  `);
});

// v2.6.8 T7: an approve reason is the repair worker's standing instruction, never review input.
test("test: a review round given an operator context renders delivered and saved briefs equal to the round given none, so a reason reaching the reviewer fails", async () => {
  const reason = "Keep the explicit selection policy; verify prepend preserves it.";
  const given = await operatorBrief(reason);
  const none = await operatorBrief();
  for (const brief of [given.delivered, given.saved]) {
    expect(brief).not.toContain(reason);
    expect(brief).not.toContain("## Operator context");
    expect(normalizeBriefNonce(brief)).toBe(normalizeBriefNonce(none.delivered));
  }
});

test("test: a verdict that resolves no prior material still fails the gate when the round was given an operator reason, so a reason read as a closure fails", async () => {
  const { delivered, result } = await operatorBrief("I approve this approach; keep the design.");
  expect(delivered).not.toContain("I approve this approach; keep the design.");
  expect(result.pass).toBe(false);
  expect(result.meta).toMatchObject({ cause: "malformed-verdict", unparseable: true });
});

// E2 (T4 D-766): F1 carried three spellings, F2 and F3 one each, and only F1 was headed — so F2's and F3's
// lines read as two more spellings of F1 and a faithful seat closed F1 alone. Each verdict below is
// authored from the brief the production gate delivered, read the way a seat reads the copy block.
async function reviewFromBrief(carried: StructuredFinding[], answer: (brief: string) => Record<string, unknown>) {
  const { repo, base } = repoWithCommit();
  const out = join(mkdtempSync(join(tmpdir(), "tickmarkr-e2-")), "verdict.json");
  const fake = fakeWith({});
  let brief = "";
  fake.headlessCommand = (file) => {
    brief = readFileSync(file, "utf8");
    writeFileSync(out, JSON.stringify({ nonce: extractPromptNonce(brief), approve: true, findings: [], ...answer(brief) }));
    return `cat ${shq(out)}`;
  };
  const result = await reviewGate(mkTask(), repo, base, author, CH, [fake], DEFAULT_CONFIG,
    undefined, undefined, undefined, undefined, undefined, carried);
  return { brief, result };
}

const copyBlock = (brief: string) => /```text\n([\s\S]*?)```/.exec(brief)![1]!;
const HEADING = /^Finding \d+(?: \(choose one observed spelling\))?:$/;

/** A seat's reading of the copy block: a heading opens a finding; each Fingerprint line is one of its spellings. */
function headedSpellings(brief: string): string[][] {
  const groups: string[][] = [];
  for (const line of copyBlock(brief).split("\n")) {
    if (HEADING.test(line)) groups.push([]);
    else if (line.startsWith("Fingerprint: ")) {
      if (!groups.length) groups.push([]);
      groups.at(-1)!.push(line.slice("Fingerprint: ".length));
    }
  }
  return groups;
}

describe("E2: every prior finding is headed in the production brief", () => {
  test("test: production reviewGate renders separate F1 F2 F3 headings for three one one spellings and accepts closure of all three through its parser while closure of F1 alone is invalid", async () => {
    const f1 = {
      ...lineageFinding("src/f1.ts"),
      observedFingerprints: [lineageFinding("src/f1-old.ts").fingerprint, lineageFinding("src/f1-older.ts").fingerprint],
    };
    const f2 = lineageFinding("src/f2.ts", "allows unsafe HTML");
    const f3 = lineageFinding("src/f3.ts", "leaks the handle");
    const carried = [f1, f2, f3];
    const spellings = carried.map(observedReviewFingerprints);
    expect(spellings.map((s) => s.length)).toEqual([3, 1, 1]);

    for (const pick of [0, 1, 2]) {
      const { brief, result } = await reviewFromBrief(carried, (b) => ({
        resolved: headedSpellings(b).map((group) => group[Math.min(pick, group.length - 1)]), reraised: [],
      }));
      expect(brief).toContain("\n## Prior materials this attempt must close\nFor each finding below, copy exactly ONE");
      const lines = copyBlock(brief).split("\n").filter(Boolean);
      expect(lines.filter((line) => HEADING.test(line)))
        .toEqual(["Finding 1 (choose one observed spelling):", "Finding 2:", "Finding 3:"]);
      expect(lines.filter((line) => line.includes("Fingerprint: ")).every((line) => line.startsWith("Fingerprint: "))).toBe(true);
      expect(headedSpellings(brief)).toEqual(spellings);
      expect(result.meta?.cause).toBeUndefined();
      expect(result.pass).toBe(true);
      expect(result.meta?.resolvedMatches).toEqual([f1.fingerprint, f2.fingerprint, f3.fingerprint]);
    }

    const split = await reviewFromBrief(carried, (b) => {
      const [first, ...rest] = headedSpellings(b);
      return { resolved: [first![0]], reraised: rest.map((group) => group[0]) };
    });
    expect(split.result.meta?.cause).toBeUndefined();
    expect(split.result.pass).toBe(false);
    expect(split.result.meta?.resolvedMatches).toEqual([f1.fingerprint]);
    expect(split.result.meta?.reraisedMatches).toEqual([f2.fingerprint, f3.fingerprint]);

    const f1Only = await reviewFromBrief(carried, (b) => ({ resolved: [headedSpellings(b)[0]![0]], reraised: [] }));
    expect(f1Only.result.pass).toBe(false);
    expect(f1Only.result.meta).toMatchObject({ cause: "malformed-verdict", closureInvalid: true });
  });

  test("test: production reviewGate preserves bytes of quoted spellings containing heading-like text while a swapped F2 consequence cannot discharge F3", async () => {
    const material = (path: string, symbol: string, note: string, observed: string[] = []): StructuredFinding => ({
      class: "review:material", path, symbol, note, fingerprint: `review:material|${path}|${symbol}`,
      ...(observed.length ? { observedFingerprints: observed } : {}),
    });
    // F2 and F3 share a path and a heading-like prefix; only the consequence tells them apart.
    const f1 = material("src/f1.ts", "Finding 2:", "Finding 2: src/f1.ts drops the cursor.", [
      "review:material|src/f1-old.ts|Finding 1 (choose one observed spelling):",
      "review:material|src/f1.ts|1. drops the cursor",
    ]);
    const f2 = material("src/gate.ts", "Finding 3: returns stale rows", "Finding 3: src/gate.ts returns stale rows.");
    const f3 = material("src/gate.ts", "Finding 3: leaks the handle", "Finding 3: src/gate.ts leaks the handle.");
    const carried = [f1, f2, f3];

    const { brief, result } = await reviewFromBrief(carried, (b) => ({
      resolved: headedSpellings(b).map((group) => group.at(-1)), reraised: [],
    }));
    expect(promptSection(brief, "Prior materials this attempt must close")).toBe(`For each finding below, copy exactly ONE of its observed fingerprints into resolved or reraised.
Use only these observed spellings. For every findings entry that restates a reraised prior, whether at the same path or a new path, set its "reraised" field to the copied id; unrelated defects need separate entries.
The fingerprints appear once, in this block:
\`\`\`text
Finding 1 (choose one observed spelling):
Fingerprint: review:material|src/f1.ts|Finding 2:
Fingerprint: review:material|src/f1-old.ts|Finding 1 (choose one observed spelling):
Fingerprint: review:material|src/f1.ts|1. drops the cursor
Finding 2:
Fingerprint: review:material|src/gate.ts|Finding 3: returns stale rows
Finding 3:
Fingerprint: review:material|src/gate.ts|Finding 3: leaks the handle
\`\`\`
1. Finding 2: src/f1.ts drops the cursor.

2. Finding 3: src/gate.ts returns stale rows.

3. Finding 3: src/gate.ts leaks the handle.`);
    expect(headedSpellings(brief)).toEqual(carried.map(observedReviewFingerprints));
    expect(result.meta?.cause).toBeUndefined();
    expect(result.pass).toBe(true);
    expect(result.meta?.resolvedMatches).toEqual([f1.fingerprint, f2.fingerprint, f3.fingerprint]);

    // F3's slot spelled with F2's consequence IS F2's id: it names F2, never F3.
    const swapped = f3.fingerprint.replace("leaks the handle", "returns stale rows");
    expect(matchClosureId(swapped, carried)).toBe(f2.fingerprint);
    for (const lists of [
      { resolved: [f1.fingerprint, f2.fingerprint, swapped], reraised: [] },
      { resolved: [f1.fingerprint, f2.fingerprint], reraised: [swapped] },
      { resolved: [f1.fingerprint, swapped], reraised: [] },
    ]) {
      const swap = await reviewFromBrief(carried, () => lists);
      expect(swap.result.pass).toBe(false);
      expect(swap.result.meta).toMatchObject({ cause: "malformed-verdict", closureInvalid: true });
      expect(swap.result.meta?.resolvedMatches).toBeUndefined();
    }
  });
});
