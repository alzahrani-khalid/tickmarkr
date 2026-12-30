import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as registry from "../../src/adapters/registry.js";
import { verify, VERIFY_HELP } from "../../src/cli/commands/verify.js";
import { usualTestCommand } from "../../src/cli/verify-answer.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeTestTempDir, T } from "../helpers/tmprepo.js";

// v3.0.0. A project whose tests nobody ran was GREEN with exit 0: each Python, Go or Rust project without a setting. A person or an agent
// that reads one word has to be able to rely on it.

const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
/** A project with one commit on main and one on a branch. */
function branch(files: Record<string, string>, change: Record<string, string>): string {
  const cwd = makeTestTempDir("honest-"), git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  git("init", "-q", "-b", "main"); git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  put(cwd, { ".gitignore": ".tickmarkr/\n", ...files }); git("add", "-A"); git("commit", "-qm", "base");
  git("switch", "-qc", "change");
  put(cwd, change); git("add", "-A"); git("commit", "-qm", "change");
  return cwd;
}
const pkg = (scripts: Record<string, string>): string => JSON.stringify({ name: "demo", version: "1.0.0", scripts });
const TEST = "const t = require('node:test'), a = require('node:assert');\nt('adds', () => a.equal(require('./sum.cjs')(1, 2), 3));\n", SUM = "module.exports = (a, b) => a + b;\n", BROKEN = "module.exports = (a, b) => a - b;\n";
const NODE = { "package.json": pkg({ test: "node --test sum.test.cjs" }), "sum.cjs": SUM, "sum.test.cjs": TEST }, BARE = { "sum.cjs": SUM }, HARMLESS = { "note.txt": "x\n" };
/** The text, the JSON and the exit code have to say the same. */
async function asked(cwd: string, ...args: string[]) {
  const text = await verify(args, cwd), json = await verify([...args, "--json"], cwd), doc = JSON.parse(json.out);
  const word = /^verify (\w+) — /.exec(text.out)?.[1];
  expect(json.code).toBe(text.code);
  expect(doc.verdict).toBe(word);
  expect(doc.green).toBe(word === "GREEN");
  expect(text.code).toBe({ GREEN: 0, RED: 2, INCOMPLETE: 3 }[word!]);
  expect(JSON.parse(readFileSync(doc.artifactPath, "utf8"))).toMatchObject({ verdict: word, green: doc.green, notRun: doc.notRun });
  return { word, out: text.out, notRun: (doc.notRun as { gate: string }[]).map(({ gate }) => gate) };
}
beforeEach(() => { const home = makeTestTempDir("honest-home-"); vi.stubEnv("HOME", home); vi.stubEnv("XDG_CONFIG_HOME", home); vi.stubEnv("TICKMARKR_FAKE_SCRIPT", undefined); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("one word that holds", () => {
  test("the tests ran and passed: green; a broken change: red", async () => {
    expect(await asked(branch(NODE, HARMLESS), "--local")).toMatchObject({ word: "GREEN", notRun: [] });
    expect(await asked(branch(NODE, { "sum.cjs": BROKEN }), "--local")).toMatchObject({ word: "RED", notRun: [] });
  }, 120_000);

  test("no test command is never green, and the answer names the usual one", async () => {
    const python = await asked(branch({ ...BARE, "pyproject.toml": "[project]\nname = 'demo'\n" }, HARMLESS), "--local");
    expect(python).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
    expect(python.out).toContain("Did not run: test — this project names no test command, so nothing ran this code. Its tests may run with: tickmarkr verify --test 'pytest'");
    expect(python.out).toContain("not everything ran, so this commit is not checked yet (exit 3)");
    expect(python.out).not.toContain("address the failed check");
    const none = await asked(branch(BARE, HARMLESS), "--local");
    expect(none.out).toContain("Name one with --test '<command>'. To keep it, set gates.test in .tickmarkr/config.yaml, or gates.noTests: true if there are no tests");
  }, 120_000);

  test("the empty test script of npm is none: it fails before and after, and passed as an old failure", async () => {
    const files = { "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }), ...BARE };
    const said = await asked(branch(files, { "sum.cjs": BROKEN }), "--local");
    expect(said).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
    expect(said.out).toContain("the test script in package.json is the empty one of npm");
  }, 60_000);

  test("a criterion that passes does not stand in for the tests, and one that fails is red", async () => {
    const criteria = join(makeTestTempDir("criteria-"), "criteria.txt"), cwd = branch(NODE, { "package.json": pkg({}) });
    writeFileSync(criteria, "command: node -e \"require('node:assert').equal(require('./sum.cjs')(1, 2), 3)\"\n");
    expect(await asked(cwd, "--local", "--criteria", criteria)).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
    writeFileSync(criteria, "command: exit 1\n");
    expect(await asked(cwd, "--local", "--criteria", criteria)).toMatchObject({ word: "RED" });
  }, 120_000);

  test("a commit cannot say for itself that there are no tests", async () => {
    const DECLARED = { ".gitignore": "x\n", ".tickmarkr/config.yaml": "gates: { noTests: true }\n" };
    const said = await asked(branch({ ...NODE, ".gitignore": "x\n" }, { ...DECLARED, "package.json": pkg({}) }), "--local");
    expect(said).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
    expect(said.out).toContain("this change itself says that the project has no tests (gates.noTests in .tickmarkr/config.yaml). If that is so, say it on the target branch first");
    expect(await asked(branch({ ...BARE, ...DECLARED }, HARMLESS), "--local")).toMatchObject({ word: "GREEN", notRun: [] });
    // Each way to write it in YAML is the same setting.
    for (const spelled of ["gates:\n  noTests: True\n", "gates: { \"noTests\": true }\n", "common: &common { noTests: true }\ngates:\n  <<: *common\n"]) {
      const cwd = branch({ ...NODE, ".gitignore": "x\n" }, { ".tickmarkr/config.yaml": spelled, "package.json": pkg({}) });
      const said = await verify(["--local", "--json"], cwd).then(({ out }) => JSON.parse(out).verdict as string, (error: Error) => `refused: ${error.message}`);
      expect(said, spelled).not.toBe("GREEN");
    }
    // Nor for one package of a larger repository, when it is checked from its own folder.
    const app = { "packages/app/package.json": pkg({ test: "node --test sum.test.cjs" }), "packages/app/sum.cjs": SUM, "packages/app/sum.test.cjs": TEST, ".gitignore": "x\n" };
    const inner = join(branch(app, { "packages/app/.tickmarkr/config.yaml": "gates: { noTests: true }\n", "packages/app/package.json": pkg({}), "packages/app/sum.cjs": BROKEN }), "packages/app");
    expect(await asked(inner, "--local")).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
    // The settings of the whole hold for a package that has none of its own.
    const whole = join(branch(app, { ".tickmarkr/config.yaml": "gates: { noTests: true }\n", "packages/app/package.json": pkg({}), "packages/app/sum.cjs": BROKEN }), "packages/app");
    expect(await asked(whole, "--local")).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
  }, 120_000);

  test("criteria that the settings leave out are not green", async () => {
    const criteria = join(makeTestTempDir("criteria-"), "criteria.txt"), cwd = branch(NODE, HARMLESS);
    writeFileSync(criteria, "command: exit 1\n");
    put(cwd, { ".tickmarkr/config.yaml": "gates:\n  byShape:\n    implement: { acceptance: false }\n" });
    const said = await asked(cwd, "--local", "--criteria", criteria);
    expect(said).toMatchObject({ word: "INCOMPLETE", notRun: ["acceptance"] });
    expect(said.out).toContain("the settings switch it off (gates.byShape.implement), so nobody looked at the criteria. To leave them out: --no-acceptance");
    // A task of a compiled spec brings its criteria along.
    saveGraph(cwd, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1", { files: ["**"], acceptance: [{ oracle: "command", text: "exit 1", command: "exit 1" }] })] }));
    expect(await asked(cwd, "--local", "--task", "T1")).toMatchObject({ word: "INCOMPLETE", notRun: ["acceptance"] });
    expect(await asked(cwd, "--local", "--task", "T1", "--no-acceptance")).toMatchObject({ word: "GREEN", notRun: [] });
    // A review that the settings leave out is as with --no-review: no gap, and the answer says so.
    put(cwd, { ".tickmarkr/config.yaml": "gates:\n  byShape:\n    implement: { review: false }\n" });
    vi.spyOn(registry, "probeAll").mockResolvedValue({ installed: {} } as never);
    vi.spyOn(registry, "rolePools").mockReturnValue({ judge: [], review: [] } as never);
    const alone = await asked(cwd, "--author", "human");
    expect(alone).toMatchObject({ word: "GREEN", notRun: [] });
    expect(alone.out).toContain("review (switched off by gates.byShape in the settings)");
    expect(alone.out).not.toContain("No result");
    expect(JSON.parse((await verify(["--author", "human", "--json"], cwd)).out).switchedOff).toEqual(["review"]);
    expect((await asked(cwd, "--author", "human", "--require", "review")).out).toContain("Did not run: review — it is required, and the settings switch it off (gates.byShape)");
  }, 120_000);

  test("--test names the command for this time; noTests: true says that there are none", async () => {
    const cwd = branch({ "sum.cjs": SUM, "sum.test.cjs": TEST }, { "sum.cjs": BROKEN });
    expect(await asked(cwd, "--local", "--test", "node --test sum.test.cjs")).toMatchObject({ word: "RED", notRun: [] });
    put(cwd, { ".tickmarkr/config.yaml": "gates:\n  noTests: true\n" });
    const said = await asked(cwd, "--local");
    expect(said).toMatchObject({ word: "GREEN", notRun: [] });
    expect(said.out).toContain("SKIP test — unconfigured proof");
    // Then a criterion is all that can speak for the code.
    const criteria = join(makeTestTempDir("criteria-"), "criteria.txt"), adds = "command: node -e \"require('node:assert').equal(require('./sum.cjs')(1, 2), 3)\"\n";
    writeFileSync(criteria, adds);
    expect(await asked(cwd, "--local", "--criteria", criteria)).toMatchObject({ word: "RED", notRun: [] });
    put(cwd, { "sum.cjs": `${SUM}// whole numbers\n` }); execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qam", "fix"], { cwd });
    expect(await asked(cwd, "--local", "--criteria", criteria, "--require", "acceptance")).toMatchObject({ word: "GREEN", notRun: [] });
    await expect(verify(["--local", "--test", " "], cwd)).rejects.toThrow("--test needs a command");
    await expect(verify(["--test", "true", "--record", "run-1", "--task", "T1"], cwd)).rejects.toThrow("--test cannot replace the test command that a run recorded");
  }, 120_000);
});

describe("a model that is not there", () => {
  test("the checks that need none run, and the answer says that nobody reviewed", async () => {
    vi.spyOn(registry, "probeAll").mockResolvedValue({ installed: {} } as never);
    vi.spyOn(registry, "rolePools").mockReturnValue({ judge: [], review: [] } as never);
    const fine = await asked(branch(NODE, HARMLESS));
    expect(fine).toMatchObject({ word: "INCOMPLETE", notRun: ["review"] });
    expect(fine.out).toContain("PASS test");
    expect(fine.out).toContain("Did not run: review — no model is logged in that may review this.");
    expect(fine.out).not.toContain("review (disabled)");
    expect(await asked(branch(NODE, { "sum.cjs": BROKEN }))).toMatchObject({ word: "RED", notRun: ["review"] });
  }, 120_000);

  test("--local asks none, and refuses what needs one before it starts", async () => {
    const probe = vi.spyOn(registry, "probeAll").mockRejectedValue(new Error("asked for a model")), cwd = branch(NODE, HARMLESS), criteria = join(makeTestTempDir("criteria-"), "criteria.txt");
    expect((await verify(["--local"], cwd)).code).toBe(0);
    writeFileSync(criteria, "command: true\nit reads well\njudge: it is fast\n");
    await expect(verify(["--local", "--criteria", criteria], cwd)).rejects.toThrow("--local asks no model, and 2 of the criteria need one.");
    await expect(verify(["--local", "--author", "codex:gpt-5"], cwd)).rejects.toThrow("--local asks no model, so it takes no --record, --reviewer or --author");
    expect(probe).not.toHaveBeenCalled();
  }, 60_000);
});

describe("--require", () => {
  test("a required check has to run and to pass by itself", async () => {
    const cwd = branch(NODE, HARMLESS);
    expect(await asked(cwd, "--local", "--require", "evidence,test")).toMatchObject({ word: "GREEN", notRun: [] });
    const lint = await asked(cwd, "--local", "--require", "lint,scope,test");
    expect(lint).toMatchObject({ word: "INCOMPLETE", notRun: ["lint", "scope"] });
    expect(lint.out).toContain("Did not run: lint — it is required, and it did not run: no lint command detected");
    // Said twice, both count.
    expect(await asked(cwd, "--local", "--require", "lint", "--require", "test")).toMatchObject({ word: "INCOMPLETE", notRun: ["lint"] });
    const old = branch({ ...NODE, "sum.cjs": BROKEN }, HARMLESS);
    expect(await asked(old, "--local")).toMatchObject({ word: "GREEN" });
    expect(await asked(old, "--local", "--require", "test")).toMatchObject({ word: "INCOMPLETE", notRun: ["test"] });
  }, 120_000);

  test("an unknown one is refused, and so is one that this call leaves out", async () => {
    const cwd = branch(NODE, HARMLESS);
    await expect(verify(["--local", "--require", "tests"], cwd)).rejects.toThrow("--require tests: the checks are build, test, lint, evidence, scope, acceptance, review");
    await expect(verify(["--local", "--require", ""], cwd)).rejects.toThrow("--require needs a check");
    await expect(verify(["--local", "--require", "review"], cwd)).rejects.toThrow("--require review needs a review");
    await expect(verify(["--require", "test", "--record", "run-1", "--task", "T1"], cwd)).rejects.toThrow("--require is for a check of its own");
  });
});

test("the usual test command is said for what lies in the folder, and nothing is guessed for the rest", () => {
  const said = (files: Record<string, string>) => { const dir = makeTestTempDir("usual-"); put(dir, files); return usualTestCommand(dir); };
  expect([{ "go.mod": "" }, { "Cargo.toml": "" }, { "requirements-dev.txt": "" }, { "Makefile": "build:\n\ntest: build\n", "go.mod": "" }, { "Makefile": "build:\n" }, { "a.sln": "" }, { "README.md": "" }].map((one) => said(one as Record<string, string>)))
    .toEqual(["go test ./...", "cargo test", "pytest", "make test", undefined, "dotnet test", undefined]);
  expect(VERIFY_HELP).toContain("INCOMPLETE (exit 3: none failed, but one did not run)");
});
