import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { writeDoctor } from "../../src/adapters/registry.js";
import { approve } from "../../src/cli/commands/approve.js";
import { verify, verifyStateDir } from "../../src/cli/commands/verify.js";
import { DEFAULT_DIFF_CAP, type VerifyOverlayRecord } from "../../src/config/config.js";
import * as llm from "../../src/gates/llm.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { foldOwedChecks, Journal, owedSubject } from "../../src/run/journal.js";
import { authedModels, makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const RUN = "run-overlay";
const args = ["--author", "human", "--json"];
const valid = "gates: { diffCap: 110000 }\nreview: { timeoutMs: 12345 }\n";
const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const git = (repo: string, ...argv: string[]) => execFileSync("git", argv, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
const commit = (repo: string, message: string) => git(repo, "commit", "--no-gpg-sign", "-am", message);
const flags = (path: string) => ["--config-overlay", path];
const audit = (bytes: string, cap: VerifyOverlayRecord["gates.diffCap"], timeout: VerifyOverlayRecord["review.timeoutMs"]): VerifyOverlayRecord =>
  ({ sha256: digest(bytes), "gates.diffCap": cap, "review.timeoutMs": timeout });
const scoped = audit(valid, { value: 110000, source: "overlay" }, { value: 12345, source: "overlay" });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function fixture(options: { repoConfig?: string; globalConfig?: string; subject?: string; owed?: boolean } = {}) {
  const { repoConfig = "", globalConfig = "", subject = "base\nfeature\n", owed = false } = options;
  const repo = makeRepo({
    ".gitignore": "/local-overlay.yaml\n/ignored/\n",
    ".tickmarkr/config.yaml": "gates: { build: 'true', noTests: true" + repoConfig + " }\n",
    "src.txt": "base\n",
  });
  const xdg = makeTestTempDir("overlay-xdg-");
  mkdirSync(join(xdg, "tickmarkr"));
  writeFileSync(join(xdg, "tickmarkr", "config.yaml"), globalConfig);
  vi.stubEnv("XDG_CONFIG_HOME", xdg);
  const dir = makeTestTempDir("overlay-input-");
  const script = join(dir, "fake.json");
  writeFileSync(script, JSON.stringify({ tasks: {}, review: { approve: true, issues: [] } }));
  vi.stubEnv("TICKMARKR_FAKE_SCRIPT", script);
  writeDoctor(repo, { fake: { installed: true, authed: true, models: [], modelAuth: authedModels(["fake-1", "fake-2"]) } });
  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", { files: ["src.txt"] })] }));
  const gitBranch = owed ? `tickmarkr/${RUN}--T1` : "feature";
  if (owed) git(repo, "branch", `tickmarkr/${RUN}`, "main");
  const base = git(repo, "rev-parse", "main");
  git(repo, "checkout", "-b", gitBranch);
  writeFileSync(join(repo, "src.txt"), subject);
  commit(repo, "feature");
  const head = git(repo, "rev-parse", "HEAD");
  const overlay = join(dir, "overlay.yaml");
  writeFileSync(overlay, valid);
  return { repo, base, head, dir, overlay };
}

async function oweReview() {
  const f = fixture({ owed: true, repoConfig: ", diffCap: 42", globalConfig: "review: { timeoutMs: 23456 }\n" });
  const { repo, base, head } = f;
  git(repo, "checkout", "main");
  const journal = Journal.create(repo, RUN);
  copyFileSync(join(repo, ".tickmarkr", "graph.json"), join(journal.dir, "graph.json"));
  journal.append("run-start", undefined, { baseRef: "main" });
  journal.append("task-dispatch", "T1", { attempt: 0, assignment: { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } });
  journal.append("gate-result", "T1", { gate: "review", pass: false, commit: owedSubject(repo, base, head) });
  journal.append("task-human", "T1", { kind: "gate-fail", reason: "operator decision" });
  await approve([RUN, "T1", "--waive", "--by", "operator", "--reason", "review unavailable"], repo);
  const check = foldOwedChecks(journal.read(), repo).outstanding[0]!;
  expect(check).toMatchObject({ base, head, gate: "review" });
  git(repo, "checkout", "--detach", head);
  journal.append("run-end", undefined, { done: ["T1"], failed: [], human: [], blocked: [], pending: [] });
  return { ...f, journal, check, recordArgs: ["--record", RUN, "--task", "T1", "--base", base, "--no-acceptance", "--json"] };
}

type VerifyResult = Awaited<ReturnType<typeof verify>>;
function report(result: VerifyResult, code = 0) {
  expect(result.code, result.out).toBe(code);
  return JSON.parse(result.out);
}

function expectAudit(result: VerifyResult, expected: VerifyOverlayRecord) {
  const doc = report(result);
  expect(doc.configOverlay).toEqual(expected);
  const bytes = readFileSync(doc.artifactPath);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(doc.artifactSha256);
  expect(JSON.parse(bytes.toString()).configOverlay).toEqual(expected);
  return doc;
}

test("test: verify with a config overlay uses its diff cap and review limit on a clean checkout", async () => {
  const { repo, overlay, head } = fixture({
    repoConfig: ", diffCap: 42",
    globalConfig: "gates: { diffCap: 5 }\nreview: { timeoutMs: 5 }\n",
  });
  const review = vi.spyOn(llm, "runLlmDetailed");
  const ignored = join(repo, "local-overlay.yaml");
  copyFileSync(overlay, ignored);
  const doc = expectAudit(await verify([...args, ...flags("local-overlay.yaml")], repo), scoped);
  expect(doc.head).toBe(head);
  expect(doc.results).toContainEqual(expect.objectContaining({ gate: "review", pass: true }));
  expect(review.mock.calls.map((call) => call[5])).toEqual([12345]);

  const plain = await verify(["--author", "human", ...flags(overlay)], repo);
  expect(plain.code, plain.out).toBe(0);
  expect(plain.out).toContain("gates.diffCap 110000 (overlay), review.timeoutMs 12345 ms (overlay)");
  expect(plain.out).toContain(scoped.sha256);
  const timeoutOnly = "review: { timeoutMs: 12345 }\n";
  writeFileSync(ignored, timeoutOnly);
  expectAudit(await verify(["--task", "T1", "--no-review", "--no-acceptance", "--json", ...flags(ignored)], repo),
    audit(timeoutOnly, { value: 42, source: "repo" }, { value: 12345, source: "overlay" }));
  const anchored = "gates: { diffCap: &limit 12345 }\nreview: { timeoutMs: *limit }\n";
  writeFileSync(ignored, anchored);
  expectAudit(await verify(["--no-review", "--json", ...flags(ignored)], repo),
    audit(anchored, { value: 12345, source: "overlay" }, { value: 12345, source: "overlay" }));
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(readFileSync(join(repo, ".tickmarkr", "config.yaml"), "utf8")).toContain("diffCap: 42");
}, 60_000);

test("test: an overlay with a key outside the two allowed ones is refused naming that key and the allowed list before a capture or a seat starts and the same file without that key is used", async () => {
  const { repo, overlay } = fixture();
  const seat = vi.spyOn(FakeAdapter.prototype, "headlessCommand");
  for (const [yaml, key] of [
    ["gates: { diffCap: 10, build: 'true' }\n", "gates.build"],
    ["review: { timeoutMs: 10, prefer: [fake] }\n", "review.prefer"],
    ["review: { floor: worker }\n", "review.floor"],
    ["routing: { deny: { models: [fake] } }\n", "routing"],
    ["gates: { diffCap: { extra: 1 } }\n", "gates.diffCap.extra"],
    ["review: { <<: { timeoutMs: 10 } }\n", "review.<<"],
    ["'gates.diffCap': 10\n", "gates.diffCap"],
  ]) {
    writeFileSync(overlay, yaml!);
    await expect(verify([...args, ...flags(overlay)], repo)).rejects.toThrow(
      `disallowed key "${key}"; allowed keys: gates.diffCap, review.timeoutMs`,
    );
    expect(existsSync(verifyStateDir(repo))).toBe(false);
    expect(seat).not.toHaveBeenCalled();
  }
  writeFileSync(overlay, valid);
  expectAudit(await verify([...args, ...flags(overlay)], repo), scoped);
}, 60_000);

test("test: a missing or malformed or duplicate-key or wrong-type or linked or tracked overlay file is refused naming its fault before a capture or a seat starts", async () => {
  const { repo, dir, overlay } = fixture();
  const seat = vi.spyOn(FakeAdapter.prototype, "headlessCommand");
  const refuse = async (file: string, fault: string) => {
    await expect(verify([...args, ...flags(file)], repo)).rejects.toThrow(fault);
    expect(existsSync(verifyStateDir(repo))).toBe(false);
    expect(seat).not.toHaveBeenCalled();
  };
  await refuse(join(dir, "missing"), "missing file");
  await refuse(dir, "directory");
  for (const [bytes, fault] of [
    ["# comment\n", "empty"],
    ["---\n", "empty"],
    ["gates: [\n", "malformed YAML"],
    ["gates: {}\n---\nreview: {}\n", "malformed YAML"],
    ["gates: {}\ngates: {}\n", "duplicate key"],
    ["review: { timeoutMs: 1, timeoutMs: 2 }\n", "duplicate key"],
    ["review: { timeoutMs: '123' }\n", "wrong type for review.timeoutMs"],
    ["review: { timeoutMs: 0 }\n", "positive whole number"],
    ["gates: { diffCap: 1.5 }\n", "positive whole number"],
    ["gates: { diffCap: 9007199254740992 }\n", "positive whole number"],
    ["gates: []\n", "wrong type for gates"],
    ["[1, 2]\n", "wrong type"],
  ]) {
    writeFileSync(overlay, bytes!);
    await refuse(overlay, fault!);
  }
  writeFileSync(overlay, Buffer.from([0xff]));
  await refuse(overlay, "invalid UTF-8");
  writeFileSync(overlay, valid);
  if (process.getuid?.() !== 0) {
    chmodSync(overlay, 0);
    try { await refuse(overlay, "unreadable file"); }
    finally { chmodSync(overlay, 0o600); }
  }
  const link = join(dir, "link");
  symlinkSync(overlay, link);
  await refuse(link, "symbolic link");
  const ordinary = join(repo, "ordinary.yaml");
  copyFileSync(overlay, ordinary);
  await refuse(ordinary, "untracked file inside the checkout is not ignored");
  rmSync(ordinary);

  const tracked = join(repo, "local-overlay.yaml");
  copyFileSync(overlay, tracked);
  git(repo, "add", "-f", "local-overlay.yaml");
  commit(repo, "track an ignored overlay");
  expect(git(repo, "status", "--porcelain")).toBe("");
  await refuse(tracked, "tracked file");
  const parent = join(makeTestTempDir("overlay-parent-"), "symlink");
  symlinkSync(dir, parent);
  expectAudit(await verify([...args, ...flags(join(parent, "overlay.yaml"))], repo), scoped);
}, 60_000);

test("test: a recorded review or discharge or supersede carries the effective values and their sources and the digest of the bytes read at the start and an already closed check appends nothing", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const bytes = "# recorded settings\r\ngates: { diffCap: 95000 }\r\n";
  const effective = audit(bytes, { value: 95000, source: "overlay" }, { value: 23456, source: "global" });
  const review = vi.spyOn(llm, "runLlmDetailed");
  expect(review).not.toHaveBeenCalled();

  for (const mode of ["record", "discharge", "reviewer", "supersede"]) {
    const f = await oweReview();
    const { repo, overlay, journal, check } = f;
    if (mode === "supersede") {
      writeFileSync(join(repo, "src.txt"), "base\nfixed\n");
      commit(repo, "fix");
    }
    const target = mode === "record" ? Journal.create(repo, "run-audit-only") : journal;
    if (mode === "record") target.append("run-start", undefined, { baseRef: "main" });
    const modeArgs = mode === "record"
      ? ["--task", "T1", "--record", target.runId, "--no-acceptance", ...args]
      : [...f.recordArgs, ...(mode === "reviewer" ? ["--reviewer=fake:fake-2"] : []),
        ...(mode === "supersede" ? ["--supersede", check.id, "--author", "human"] : [])];
    const journalPath = join(target.dir, "journal.jsonl");
    writeFileSync(overlay, bytes);
    let changed = false;
    stderr.mockImplementation((line: unknown) => {
      if (!changed && String(line).includes("verify: → review")) {
        writeFileSync(overlay, valid);
        changed = true;
      }
    });
    review.mockClear();
    const invocation = [...modeArgs, ...flags(overlay)];
    const doc = expectAudit(await verify(invocation, repo), effective);
    expect(changed, mode).toBe(true);
    expect(review.mock.calls.map((call) => call[5])).toEqual([23456]);
    const rows = target.read();
    const reviewRow = rows.find((row) => row.event === "review-leg2");
    expect(reviewRow?.data.configOverlay, mode).toEqual(effective);
    if (mode === "record") continue;

    const event = mode === "supersede" ? "owed-check-superseded" : "owed-check-discharged";
    const closure = rows.find((row) => row.event === event);
    expect(closure?.data.configOverlay, mode).toEqual(effective);
    expect(closure?.data.artifactSha256).toBe(doc.artifactSha256);
    expect(readFileSync(join(target.dir, String(closure?.data.artifactPath))).equals(readFileSync(doc.artifactPath))).toBe(true);
    expect(foldOwedChecks(rows, repo)).toMatchObject({ known: true, debt: 0 });

    const before = readFileSync(journalPath);
    expect(readFileSync(overlay, "utf8")).toBe(valid);
    const replay = report(await verify(invocation, repo));
    expect(replay.configOverlay, mode).toEqual(effective);
    expect(replay.artifactSha256).toBe(doc.artifactSha256);
    expect(replay.owed.debt).toBe(0);
    expect(report(await verify(modeArgs, repo)).configOverlay, mode).toEqual(effective);
    expect(readFileSync(journalPath)).toEqual(before);
    expect(review).toHaveBeenCalledTimes(1);
  }
}, 120_000);

test("test: verify without an overlay keeps its present result", async () => {
  const { repo, base, head } = fixture();
  const result = await verify([...args, "--no-review"], repo);
  const doc = report(result);
  expect(Object.keys(doc)).toEqual([
    "testIntent", "testProof", "base", "head", "mergeBase", "verdict", "green", "notRun", "artifactPath", "artifactSha256", "artifactAvailability", "results",
  ]);
  expect(doc).toMatchObject({ base, head, mergeBase: base, green: true, artifactAvailability: "available" });
  const artifact = JSON.parse(readFileSync(doc.artifactPath, "utf8"));
  expect(Object.keys(artifact)).toEqual(["testIntent", "testProof", "base", "head", "mergeBase", "verdict", "green", "notRun", "files", "criteria", "gateRows", "reviewFindings"]);
  expect(artifact.gateRows).toEqual(doc.results);
  const plain = await verify(["--no-review"], repo);
  expect(plain.code, plain.out).toBe(0);
  expect(plain.out).toContain("verify GREEN");
  expect(plain.out).not.toContain("overlay");
}, 60_000);

test("test: a subject over the default diff cap passes under an overlay, and the same head fails at the default cap without it", async () => {
  const { repo, head, overlay } = fixture({ subject: "base\n" + "added source text here\n".repeat(3000) });
  const bytes = "gates: { diffCap: 110000 }\n";
  writeFileSync(overlay, bytes);
  const seat = vi.spyOn(FakeAdapter.prototype, "headlessCommand");
  const passing = expectAudit(await verify([...args, ...flags(overlay)], repo),
    audit(bytes, { value: 110000, source: "overlay" }, { value: 900000, source: "defaults" }));
  expect(passing.head).toBe(head);
  expect(seat).toHaveBeenCalledTimes(1);
  const failing = report(await verify(args, repo), 2);
  expect(failing).toMatchObject({ head, green: false });
  expect(failing).not.toHaveProperty("configOverlay");
  expect(failing.results).toContainEqual(expect.objectContaining({
    gate: "review", pass: false, details: expect.stringContaining(String(DEFAULT_DIFF_CAP)),
  }));
  expect(seat).toHaveBeenCalledTimes(1);
}, 60_000);
