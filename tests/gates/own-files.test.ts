import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { type Baseline, captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { linterFinding } from "../../src/gates/own-files.js";
import { evaluateManifestedTest } from "../../src/gates/test-manifest.js";
import { verifySummary } from "../../src/cli/verify-summary.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v2.60.0. What Prettier 3, Biome 2, ESLint 10, markdownlint-cli2 and Flake8 printed in a checkout with `.tickmarkr/`, for a file of a run
// and for one of the project. The stand-in has the name of the linter, prints what lies in `output.txt`, and fails when that is not empty.
const LINE = "━".repeat(40);
const biome = (file: string, how = "format") => `${file} ${how} ${LINE}\n\n  × Formatter would have printed the following content:\n  \n    1   │ - const·a···=·1;\n      1 │ + const·a·=·1;\n    2 2 │   \n  \n\n`;
/** Stands for the folder of the project, which `put` writes in its place. */
const HERE = "/where/it/is";
const LINTERS: Record<string, (...files: string[]) => string> = {
  prettier: (...files) => `Checking formatting...\n${files.map((file) => `[warn] ${file}\n`).join("")}[warn] Code style issues found in ${files.length > 1 ? `${files.length} files` : "the above file"}. Run Prettier with --write to fix.\n`,
  biome: (...files) => `${files.map((file) => biome(file)).join("")}Checked 5 files in 32ms. No fixes applied.\nFound ${files.length} error${files.length > 1 ? "s" : ""}.\nformat ${LINE}\n\n  × Some errors were emitted while running checks.\n  \n\n`,
  eslint: (...files) => `\n${files.map((file) => `${HERE}/${file}\n  1:1  error  Unexpected 'debugger' statement         no-debugger\n\n`).join("")}✖ ${files.length} problem${files.length > 1 ? "s" : ""} (${files.length} error${files.length > 1 ? "s" : ""}, 0 warnings)\n\n`,
  "markdownlint-cli2": (...files) => `markdownlint-cli2 v0.25.0 (markdownlint v0.42.2)\nFinding: **/*.md !node_modules\nLinting: 3 files\nSummary: ${files.length === 1 ? "1 issue in 1 file" : `${files.length} issues in ${files.length} files`}\n${files.map((file) => `${file}:1:1 error MD018/no-missing-space-atx No space after hash on atx style heading [Context: "#Bad heading"]\n`).join("")}`,
  flake8: (...files) => files.map((file) => `./${file}:1:1: F401 'os' imported but unused\n`).join(""),
};
const MINE = ".tickmarkr/runs/run-1/prompt.md", OTHER = ".tickmarkr/worktrees.noindex/run--T1/b.js";
const STAND_IN = "#!/usr/bin/env node\nconst { existsSync, readFileSync } = require('fs'), mine = process.argv[1].split('/').pop() + '.txt';\nconst said = readFileSync(existsSync(mine) ? mine : 'output.txt', 'utf8').replaceAll(process.env.PLACE || '\\0', require('path').resolve());\nprocess.stdout.write(said);\nprocess.exitCode = said ? 1 : 0;\n";

function project(lint: string, files: Record<string, string> = {}): string {
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "demo", scripts: { lint } }), "output.txt": "", ".gitignore": "node_modules\n", ...files });
  mkdirSync(join(repo, "node_modules/.bin"), { recursive: true });
  for (const name of Object.keys(LINTERS)) writeFileSync(join(repo, "node_modules/.bin", name), STAND_IN, { mode: 0o755 });
  for (const file of [".tickmarkr/.gitignore", MINE, OTHER]) { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), "*\n"); }
  return realpathSync(repo);
}
const quiet = async <T>(run: () => Promise<T>): Promise<T> => { const said = vi.spyOn(console, "error").mockImplementation(() => {}); try { return await run(); } finally { said.mockRestore(); } };
const put = (repo: string, output: string) => writeFileSync(join(repo, "output.txt"), output.replaceAll(`${HERE}`, repo));
const based = (repo: string, output = "") => { put(repo, output); return quiet(() => captureBaseline(repo, { lint: "npm run -s lint" })); };
const gate = async (repo: string, baseline: Baseline, output: string) => { put(repo, output); return (await compareToBaseline(repo, { lint: "npm run -s lint" }, baseline, ["lint"]))[0]!; };

describe.each(Object.entries(LINTERS))("%s reads .tickmarkr/ of the checkout", (name, print) => {
  test("its findings there are none of this change, and one of the project is", async () => {
    const repo = project(name), baseline = await based(repo);
    const own = await gate(repo, baseline, print(MINE, OTHER));
    expect(own, own.details).toMatchObject({ pass: true, meta: { ownFiles: 2 } });
    expect(own.details).toMatch(/^exit 1, but all of its 2 findings are in files of tickmarkr itself, such as \.tickmarkr\/runs\/run-1\/prompt\.md, and not in this change\. To keep \S+ out of them when you run it, add /);
    expect((await gate(repo, baseline, print(MINE))).details).toContain("its only finding is in files of tickmarkr itself");
    const both = await gate(repo, baseline, print(MINE, "src/new.js", OTHER));
    expect(both).toMatchObject({ pass: false, details: expect.stringContaining("src/new.js") });
    expect(both.details).toContain("2 findings are in files of tickmarkr itself");
    expect(await gate(repo, baseline, print("src/new.js"))).toMatchObject({ pass: false, details: expect.not.stringContaining("tickmarkr itself") });
  });

  test("beside an old finding of the project", async () => {
    const repo = project(name), baseline = await based(repo, print("src/old.js"));
    const again = await gate(repo, baseline, print(MINE, OTHER, "src/old.js"));
    expect(again.pass, again.details).toBe(true);
    expect(await gate(repo, baseline, print(MINE, OTHER, "src/old.js", "src/new.js"))).toMatchObject({ pass: false, details: expect.stringContaining("src/new.js") });
    // The old one is repaired, and only these are left.
    expect(await gate(repo, baseline, print(MINE))).toMatchObject({ pass: true, meta: { ownFiles: 1 } });
  });

  test("a file there that is committed is the project's", async () => {
    const repo = project(name), baseline = await based(repo);
    execFileSync("git", ["add", "-f", MINE], { cwd: repo });
    execFileSync("git", ["commit", "--no-gpg-sign", "-qm", "kept"], { cwd: repo });
    expect(await gate(repo, baseline, print(MINE))).toMatchObject({ pass: false });
  });
});

test("what stands behind the linter in the script runs as well, and is judged", async () => {
  const repo = project("prettier --check . && node check.js", { "check.js": "process.exit(0);\n" }), baseline = await based(repo), print = LINTERS.prettier!(MINE);
  expect(await gate(repo, baseline, print)).toMatchObject({ pass: true, meta: { ownFiles: 1 } });
  for (const said of ["", "check failed", "  Error: offline", "one thing is not right"]) {
    writeFileSync(join(repo, "check.js"), `console.log(${JSON.stringify(said)});\nprocess.exit(1);\n`);
    const red = await gate(repo, baseline, print);
    expect(red, said).toMatchObject({ pass: false });
    expect(red.details).toMatch(/node check\.js.* failed\.\n\nOne finding is in files of tickmarkr itself/);
  }
}, 120_000);

test("a chain with an old finding of the project", async () => {
  const repo = project("eslint . && node check.js", { "check.js": "" }), baseline = await based(repo, LINTERS.eslint!("src/old.js")), print = (...files: string[]) => gate(repo, baseline, LINTERS.eslint!(...files));
  const again = await print(MINE, OTHER, "src/old.js");
  expect(again.pass, again.details).toBe(true);
  expect(await print(MINE, "src/old.js", "src/new.js")).toMatchObject({ pass: false, details: expect.stringContaining("src/new.js") });
  writeFileSync(join(repo, "check.js"), "process.exit(1);\n");
  expect(await print(MINE, "src/old.js")).toMatchObject({ pass: false });
}, 120_000);

test("the words that a command adds to its script count too", async () => {
  // `--quiet` leaves a warning unsaid, for which `--max-warnings 0` fails.
  const repo = project("node check.js && eslint .", { "check.js": "" }), lint = "npm run lint -- --quiet --max-warnings 0";
  const baseline = await quiet(() => captureBaseline(repo, { lint }));
  put(repo, LINTERS.eslint!(MINE));
  expect((await compareToBaseline(repo, { lint }, baseline, ["lint"]))[0]).toMatchObject({ pass: false });
  expect(await gate(repo, await based(repo), LINTERS.eslint!(MINE))).toMatchObject({ pass: true });
}, 120_000);

test("a sum that is larger than what was shown, a crash and a linter that was not tried stay red", async () => {
  const repo = project("biome format ."), baseline = await based(repo), print = LINTERS.biome!(MINE);
  expect(await gate(repo, baseline, print.replace("Found 1 error.", "Found 24 errors.\nDiagnostics not shown: 4."))).toMatchObject({ pass: false });
  expect(await gate(repo, baseline, `${print}Error: out of memory\n`)).toMatchObject({ pass: false });
  const own = project("node lint.js", { "lint.js": STAND_IN }), before = await based(own);
  expect(await gate(own, before, `${MINE}:1: bad\n`)).toMatchObject({ pass: false, details: expect.stringContaining("add `.tickmarkr/` to what it ignores") });
}, 120_000);

test("where not all is known that was printed, or what printed it, the check stays red", async () => {
  const slug = "pages/[slug].js", listed = project("prettier -l ."), before = await based(listed);
  expect(await gate(listed, before, `${MINE}\n${OTHER}\n`)).toMatchObject({ pass: true, meta: { ownFiles: 2 } });
  expect(await gate(listed, before, `${MINE}\n${slug}\n`)).toMatchObject({ pass: false, details: expect.stringContaining(slug) });
  expect(await gate(listed, await based(listed, "src/old.js\n"), `${MINE}\nsrc/old.js\n${slug}\n`)).toMatchObject({ pass: false, details: expect.stringContaining(slug) });
  // Biome shows the first 20, and it counts its warnings by themselves.
  const biomes = project("biome check ."), base = await based(biomes), print = LINTERS.biome!(MINE);
  for (const sum of ["Found 1 error.\nFound 1 warning.", "The number of diagnostics exceeds the limit allowed. Use --max-diagnostics to increase it.\nDiagnostics not shown: 7.\nFound 1 error.", ""]) expect(await gate(biomes, base, print.replace("Found 1 error.", sum)), sum).toMatchObject({ pass: false });
}, 120_000);

test.each([
  ["sh -c \"prettier --check . && node check.js\"", "prettier"], ["prettier --check . ; node check.js", "prettier"], ["node both.js", "prettier"],
  ["eslint --quiet --max-warnings 0 .", "eslint"], ["eslint $MORE .", "eslint"], ["biome lint --diagnostic-level=error --error-on-warnings", "biome"],
])("%s can fail for something that it does not print", async (lint, name) => {
  const repo = project(lint, { "check.js": "process.exit(1);\n", "both.js": STAND_IN }), baseline = await based(project(name));
  expect(await gate(repo, baseline, LINTERS[name]!(MINE))).toMatchObject({ pass: false, details: expect.stringContaining("One finding is in files of tickmarkr itself") });
});

test("two linters in one script each have to say what they failed for", async () => {
  const chain = project("prettier --check . && biome format ."), before = await based(chain), print = (...names: string[]) => { for (const name of names) writeFileSync(join(chain, `${name}.txt`), LINTERS[name]!(MINE)); };
  print("prettier", "biome");
  expect(await gate(chain, before, "x")).toMatchObject({ pass: true, meta: { ownFiles: 2 } });
  // The second one fails without a word.
  writeFileSync(join(chain, "node_modules/.bin/biome"), "#!/bin/sh\nexit 1\n");
  expect(await gate(chain, before, "x")).toMatchObject({ pass: false });
  const filed = project("prettier --check . && eslint . -o lint.txt"), base = await based(filed);
  expect(await gate(filed, base, LINTERS.prettier!(MINE, OTHER))).toMatchObject({ pass: false });
}, 120_000);

test.each(["node check.js && prettier --check .", "npx --no-install prettier --check .", "node_modules/.bin/prettier --check .", "CI=1 prettier --check ."])("%s is the linter itself, also with what npm says around it", async (lint) => {
  const repo = project(lint, { "check.js": "" }), commands = { lint: "npm run lint" };
  put(repo, "");
  const baseline = await quiet(() => captureBaseline(repo, commands));
  put(repo, LINTERS.prettier!(MINE));
  const [own] = await compareToBaseline(repo, commands, baseline, ["lint"]);
  expect(own, own!.details).toMatchObject({ pass: true, meta: { ownFiles: 1 } });
});

test("Biome that stops at the configuration of a worktree checked nothing", async () => {
  const repo = project("biome format ."), baseline = await based(repo), nested = ".tickmarkr/worktrees.noindex/run--T1/biome.json";
  const red = await gate(repo, baseline, `${HERE}/${nested} configuration ${LINE}\n\n  × Found a nested root configuration, but there's already a root configuration.\n  \n  i The other configuration was found in ${HERE}.\n  \n\nconfiguration ${LINE}\n\n  × Biome exited because the configuration resulted in errors. Please fix them.\n  \n\n`);
  expect(red).toMatchObject({ pass: false, details: expect.stringContaining(`One finding is in files of tickmarkr itself, such as ${nested}`) });
});

test("biome ci makes a link of each file", async () => {
  const repo = project("biome format ."), baseline = await based(repo), link = (file: string) => `\x1b]8;;file://${HERE}/${file}\x1b\\${file}\x1b]8;;\x1b\\`;
  const said = (...files: string[]) => files.reduce((text, file) => text.replaceAll(`${file} format`, `${link(file)} format`), LINTERS.biome!(...files));
  expect(await gate(repo, baseline, said(MINE))).toMatchObject({ pass: true, meta: { ownFiles: 1 } });
  const red = await gate(repo, baseline, said(MINE, "src/new.js"));
  expect(red).toMatchObject({ pass: false, details: expect.stringContaining("where:\nsrc/new.js: format ×") });
});

test("output of a form that is not read names the folder all the same", async () => {
  const repo = project("eslint -f json"), baseline = await based(repo);
  const red = await gate(repo, baseline, `[{"filePath":"${HERE}/${OTHER}","messages":[{"ruleId":"no-debugger","severity":2}]}]\n`);
  expect(red).toMatchObject({ pass: false, details: expect.stringContaining(`The linter read files of tickmarkr itself, such as ${OTHER}. To keep ESLint out of them`) });
});

describe("the tests of a run's worktree in the checkout", () => {
  const COPY = ".tickmarkr/worktrees.noindex/run--T1/a.test.js", body = (wanted: number) => `test("adds", () => { expect(1 + 1).toBe(${wanted}); });\n`;
  const suite = (files: Record<string, string> = {}) => {
    const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n", "a.test.js": body(2), "package.json": JSON.stringify({ type: "module", scripts: { test: "vitest run --globals" } }), ...files }));
    symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
    mkdirSync(dirname(join(repo, COPY)), { recursive: true });
    writeFileSync(join(repo, COPY), body(3));
    return repo;
  };
  test.each(["vitest run --globals", "npm test"])("%s leaves them out, and still runs all of the project", async (cmd) => {
    const repo = suite(), green = await evaluateManifestedTest(cmd, repo, {});
    expect(green, green.details).toMatchObject({ pass: true });
    expect(String(green.meta?.spawnedCommand)).toContain("--exclude='.tickmarkr/**'");
    writeFileSync(join(repo, "a.test.js"), body(4));
    const red = await evaluateManifestedTest(cmd, repo, {});
    expect(red).toMatchObject({ pass: false, details: expect.stringContaining("a.test.js") });
    expect(red.details).not.toContain(".tickmarkr/");
    rmSync(join(repo, ".tickmarkr"), { recursive: true });
    expect(String((await evaluateManifestedTest(cmd, repo, {})).meta?.spawnedCommand)).not.toContain("--exclude");
  }, 60_000);
  test("one that is committed runs", async () => {
    const repo = suite();
    execFileSync("git", ["add", "-f", COPY], { cwd: repo });
    execFileSync("git", ["commit", "--no-gpg-sign", "-qm", "kept"], { cwd: repo });
    expect(await evaluateManifestedTest("vitest run --globals", repo, {})).toMatchObject({ pass: false, details: expect.stringContaining(COPY) });
  }, 60_000);
  test("the base of the next run does not run them", async () => {
    const repo = suite(), { commands } = await quiet(() => captureBaseline(repo, { test: "vitest run --globals" }));
    expect(commands.test).toMatchObject({ exitCode: 0, fingerprints: [] });
    expect(JSON.stringify(commands.test)).not.toContain(".tickmarkr/");
  }, 60_000);
  test("a base that fails is measured again without them too, so its failure stays an old one", async () => {
    const repo = suite({ "a.test.js": body(4) }), cmd = { test: "vitest run --globals" }, base = async () => (await quiet(() => captureBaseline(repo, cmd))).commands.test!;
    const beside = await base();
    rmSync(join(repo, ".tickmarkr"), { recursive: true });
    const alone = await base();
    expect(beside, JSON.stringify(beside)).toMatchObject({ exitCode: 1 });
    expect(beside.fingerprints.length).toBeGreaterThan(0);
    expect([beside.fingerprints, beside.fileCount, beside.invalidCause]).toEqual([alone.fingerprints, alone.fileCount, undefined]);
  }, 120_000);
  test("another runner's red says where they are, and only for a file that is there", async () => {
    const repo = project("prettier --check .", { "test.js": STAND_IN }), cmd = { test: "node test.js" };
    const baseline = await quiet(() => captureBaseline(repo, cmd)), red = async (output: string) => { put(repo, output); return (await compareToBaseline(repo, cmd, baseline, ["test"]))[0]!; };
    expect(existsSync(join(repo, OTHER))).toBe(true);
    expect(await red(`FAIL ${OTHER}\n  ● adds\n`)).toMatchObject({ pass: false, details: expect.stringContaining(`The test run read files of tickmarkr itself, such as ${OTHER}. Keep \`.tickmarkr/\` out`) });
    for (const file of ["src/a.test.js", ".tickmarkr/none/b.js", `/tmp/other/${OTHER}`]) expect(await red(`FAIL ${file}\n  ● adds\n`), file).toMatchObject({ pass: false, details: expect.not.stringContaining("tickmarkr itself") });
  });
});

test("a passed check says it in the result", () => {
  const lines = verifySummary([{ gate: "lint", pass: true, details: "exit 1, but its only finding is in files of tickmarkr itself", meta: { ownFiles: 1 } }], { green: true, range: "a..b", verbose: false, gates: ["lint"], disabledAcceptance: false });
  expect(lines[1]).toBe("PASS lint (ran) — exit 1, but its only finding is in files of tickmarkr itself");
});

describe("doctor", () => {
  const told = (files: Record<string, string>, scripts: Record<string, string> = {}, lint: string[] = []) => {
    const dir = makeTestTempDir("own-files-");
    for (const [name, text] of Object.entries({ "package.json": JSON.stringify({ scripts }), ...files })) writeFileSync(join(dir, name), text);
    return linterFinding(dir, lint);
  };
  test("names each linter that nothing keeps out, and the line that does", () => {
    expect(told({ "biome.json": "{}" }, { lint: "biome check .", format: "prettier --check ." })).toBe("Prettier and Biome check .tickmarkr/ too when you run them here: the prompts, verdicts and worktrees of a run, which are not your code, and Biome stops at the configuration in a worktree. "
      + "Add the line `.tickmarkr/` in .prettierignore, and `\"!.tickmarkr\"` in `files.includes` of biome.json, behind `\"**\"`.");
    expect(told({}, {}, ["flake8 ."])).toMatch(/^Flake8 checks .* Add `extend-exclude = \.tickmarkr` in \.flake8\.$/);
    expect(told({ "eslint.config.js": "export default [];" }, { lint: "eslint ." })).toContain("ESLint checks");
  });
  test.each([
    ["no linter", {}, { test: "vitest" }],
    ["its own list", { ".prettierignore": "dist\n.tickmarkr/\n" }, { format: "prettier -c ." }],
    ["the project's .gitignore, which Prettier reads", { ".gitignore": ".tickmarkr/\n" }, { format: "prettier -c ." }],
    ["Biome with that file", { ".gitignore": ".tickmarkr/\n", "biome.json": '{ "vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true } }' }, { lint: "biome ci" }],
    ["ESLint with that file", { ".gitignore": ".tickmarkr/\n", "eslint.config.mjs": "export default [includeIgnoreFile(gitignorePath)];" }, { lint: "eslint" }],
    ["ESLint 8, which leaves out what begins with a dot", { ".eslintrc.json": "{}" }, { lint: "eslint ." }],
  ])("says nothing with %s", (_name, files, scripts) => { expect(told(files as Record<string, string>, scripts as Record<string, string>)).toBeUndefined(); });
  test("the project's .gitignore alone does not stop Biome", () => {
    expect(told({ ".gitignore": ".tickmarkr/\n", "biome.json": "{}" }, { lint: "biome ci" })).toContain("Biome checks");
  });
});
