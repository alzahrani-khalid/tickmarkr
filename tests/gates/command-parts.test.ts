import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { baselineCachePath } from "../../src/cli/commands/verify.js";
import { beginGateEvidence, captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { inParts, UNSEEN_PARTS } from "../../src/gates/command-parts.js";
import { directParts } from "../../src/gates/test-manifest.js";
import { runWithCommandLease } from "../../src/run/lease.js";
import { verifyIntegrationTip } from "../../src/run/merge.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Queue row 647: `eslint . && tsc` stops at its first part, and an old failure there hid what the next one finds.
// A machine's own settings can turn npm's `pretest` off.
beforeEach(() => { vi.stubEnv("npm_config_ignore_scripts", "false"); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const hasParts = (command: string, repo: string): boolean => { const parts = inParts(command, repo); parts?.dispose(); return parts !== undefined; };

/** A program that says its words and ends as it is told: `node say.cjs 1 lint`. */
const SAY = "console.log(process.argv.slice(3).join(' ')); process.exit(Number(process.argv[2]));";
const pkg = (scripts: Record<string, string>, more = {}) => JSON.stringify({ name: "p", version: "1.0.0", scripts, ...more });
/** npm-run-all as the real one: it starts each script with npm, and stops at a failed one unless it is told not to. */
const RUN_S = "#!/usr/bin/env node\nconst { spawnSync } = require('node:child_process'); const args = process.argv.slice(2), on = args.includes('--continue-on-error') || args.includes('-c'); let bad = 0;\n"
  + "for (const task of args.filter((a) => !a.startsWith('-'))) { const { status } = spawnSync('npm run ' + task, { shell: true, stdio: 'inherit' }); if (status) { bad = 1; if (!on) break; } } process.exit(bad);\n";
const withRunS = (repo: string): NodeJS.ProcessEnv => {
  writeFileSync(join(repo, "run-s"), RUN_S);
  spawnSync("chmod", ["+x", join(repo, "run-s")]);
  return { ...process.env, PATH: `${repo}:${process.env.PATH}` };
};
/** As npm starts a script: with the shell that it is given, and the words behind the script's name after its line. */
function ran(repo: string, command: string, env: NodeJS.ProcessEnv = process.env) {
  const parts = inParts(command, repo, env)!;
  try {
    const run = spawnSync("bash", ["-c", parts.runs ?? command], { cwd: repo, env: { ...parts.env, npm_config_loglevel: "silent" }, encoding: "utf8" });
    return { code: run.status, said: run.stdout.trim().split("\n").filter(Boolean), stopped: parts.stopped()?.line, seen: parts.seen() };
  } finally { parts.dispose(); }
}

test("a line is a chain where nothing but && joins its parts", () => {
  expect(directParts("eslint . && tsc -p 'a && b' 2>&1 && FOO=1 vitest run")).toEqual(["eslint .", "tsc -p 'a && b' 2>&1", "FOO=1 vitest run"]);
  expect(directParts("eslint src/**/*.{js,ts} && tsc -p ${TSCONFIG:-tsconfig.json}")).toEqual(["eslint src/**/*.{js,ts}", "tsc -p ${TSCONFIG:-tsconfig.json}"]);
  expect(directParts("run-s {a,b} && tsc")).toEqual(["run-s {a,b}", "tsc"]);
  expect(directParts("echo x\\ && echo last")).toEqual(["echo x\\ ", "echo last"]);
  for (const line of ["tsc", "a; b", "a || b", "a && b | c", "a && b > c", "a && echo $(b && c)", "a && `b`", "(a && b) && c", "a && { b; }", "{ a && b; }", "a &&", "a && b # c", "a &&\nb"]) expect([line, directParts(line)]).toEqual([line, undefined]);
});

test("each part runs behind a failed one, in the scripts of the package manager too, and the first failure decides the exit", () => {
  const repo = makeRepo({ "say.cjs": SAY, "web/package.json": pkg({ lint: "node ../say.cjs 4 web && node ../say.cjs 0 types" }), "package.json": pkg({
    lint: "node say.cjs 3 it\\'s && node say.cjs 5 types", all: "npm run lint && npm run last", last: "node say.cjs 0 last", good: "node say.cjs 0 a && node say.cjs 0 b",
    missing: "node say.cjs 1 a && ./no-such-program-647 && node say.cjs 0 c", unknown: "node say.cjs 1 a && no-such-program-647 && node say.cjs 0 c" }) });
  const whole = { stopped: undefined, seen: true }, own = makeTestTempDir("parts-");
  vi.stubEnv("TMPDIR", own);
  expect(ran(repo, "npm run lint")).toEqual({ ...whole, code: 3, said: ["it's", "types"] });
  expect(ran(repo, "npm run lint -- --fix 'x  y'")).toEqual({ ...whole, code: 3, said: ["it's", "types --fix x  y"] });
  expect(ran(repo, "npm run all")).toEqual({ ...whole, code: 3, said: ["it's", "types", "last"] });
  expect(ran(repo, "node say.cjs 1 a && node say.cjs 2 b")).toEqual({ ...whole, code: 1, said: ["a", "b"] });
  expect(ran(repo, "cd web && npm run lint")).toEqual({ ...whole, code: 4, said: ["web", "types"] });
  expect(ran(repo, "npm run good")).toEqual({ ...whole, code: 0, said: ["a", "b"] });
  // A shell of the user's own still starts the scripts.
  expect(ran(repo, "npm run lint", { ...process.env, npm_config_script_shell: "/bin/bash" })).toEqual({ ...whole, code: 3, said: ["it's", "types"] });
  // A missing program ends the command with its own exit, as ever.
  expect(ran(repo, "npm run missing")).toEqual({ code: 127, said: ["a"], seen: true, stopped: "`no-such-program-647` failed, so `node say.cjs 0` never ran" });
  // What only tidies up is left out where nobody can tell what it removes, and the next part runs.
  writeFileSync(join(repo, "..", "keep-647"), "");
  expect(ran(repo, "node say.cjs 1 a && rm -f ../keep-647 && node say.cjs 0 b")).toEqual({ ...whole, code: 1, said: ["a", "b"] });
  expect(existsSync(join(repo, "..", "keep-647"))).toBe(true);
  rmSync(join(repo, "..", "keep-647"));
  // One that tickmarkr does not know never runs behind a failure.
  expect(ran(repo, "npm run unknown")).toMatchObject({ code: 1, said: ["a"], stopped: "`node say.cjs 1` failed, so `no-such-program-647` and `node say.cjs 0` never ran" });
  expect(inParts("npm run last", repo)).toBeUndefined();
  expect(readdirSync(own).filter((name) => name.startsWith("tickmarkr-parts-"))).toEqual([]);
}, 60_000);

test("nothing runs behind a failed guard, and nothing that reaches outside of the checkout runs behind a failure", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ ship: "node say.cjs 0 shipped", deploy: "node say.cjs 0 deployed", ready: "test -d nowhere" }) });
  const fails = "node say.cjs 1 a";
  for (const [command, line] of [
    ["test -d nowhere && node say.cjs 0 b", "`test` failed, so `node say.cjs 0` never ran"],
    ["npm run ready && npm run ship", "`npm run ready` failed, so `npm run ship` never ran"],
    ["cd nowhere && node say.cjs 0 b", "`cd nowhere` failed, so `node say.cjs 0` never ran"],
    [`${fails} && cp -r web ../nowhere && node say.cjs 0 b`, "`node say.cjs 1` failed, so `cp` and `node say.cjs 0` never ran"],
    [`${fails} && API_TOKEN=demoSecret42 ./scripts/deploy.sh --key=demoSecret42`, "`node say.cjs 1` failed, so `deploy.sh` never ran"],
    [`${fails} && npm run deploy`, "`node say.cjs 1` failed, so `npm run deploy` never ran"],
    [`${fails} && docker compose run tests`, "`node say.cjs 1` failed, so `docker compose run` never ran"],
    [`${fails} && node say.cjs 0 b && make release`, "`node say.cjs 1` failed, so `make release` never ran"],
  ] as const) expect([command, ran(repo, command)]).toEqual([command, expect.objectContaining({ stopped: line })]);
  // What comes before such a part still runs, and a part that finds nothing wrong is not missed.
  expect(ran(repo, `${fails} && node say.cjs 0 b && make release`).said).toEqual(["a", "b"]);
  expect(ran(repo, `${fails} && rm -rf nowhere && node say.cjs 0 b`)).toMatchObject({ said: ["a", "b"], stopped: undefined });
  for (const last of ["npm publish", "git push", "docker compose down", "rm -rf /nowhere-647"]) expect([last, ran(repo, `${fails} && ${last}`)]).toEqual([last, { code: 1, said: ["a"], stopped: undefined, seen: true }]);
  for (const command of ["npm run ship", "git diff --exit-code", "tsc -p tsconfig.release.json", "cargo build --release"]) {
    const parts = inParts(`eslint . && ${command}`, repo)!;
    expect([command, parts.runs!.includes("if [ $__tickmarkr_first -ne 0 ]; then")]).toEqual([command, false]);
    parts.dispose();
  }
}, 60_000);

test("npm-run-all goes on as well, and only with scripts that may run", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ lint: "CI=1 run-s js types", js: "node say.cjs 1 js", types: "node say.cjs 0 types", all: "run-s js deploy && node say.cjs 0 behind", deploy: "node say.cjs 0 deployed",
    own: "run-s -c js types", ci: "run-s js types", look: "test -f nowhere", ready: "run-s look types", outer: "npm run ready && node say.cjs 0 behind", last: "run-s types look", clean: "node say.cjs 0 clean", tidy: "run-s js 'clean -- ../cache'", gone: "run-s js 'wipe -- ../cache'", wipe: "rimraf" }) });
  const env = withRunS(repo), never = (one: string) => `, so \`${one}\` never ran`;
  expect(ran(repo, "npm run lint", env)).toEqual({ code: 1, said: ["js", "types"], stopped: undefined, seen: true });
  expect(ran(repo, "npm run ci", env)).toMatchObject({ said: ["js", "types"], stopped: undefined });
  // What stands behind it still runs, where only a script that goes out stayed away.
  expect(ran(repo, "npm run all", env)).toMatchObject({ code: 1, said: ["js", "behind"], stopped: "`run-s js deploy` stopped at a failed script" + never("node say.cjs 0") });
  expect(ran(repo, "npm run ci -- deploy", env)).toMatchObject({ code: 1, said: ["js"], stopped: expect.stringContaining("`run-s js types` stopped at a failed script") });
  expect(ran(repo, "npm run tidy", env).said).toEqual(["js", "clean ../cache"]);
  expect(ran(repo, "npm run gone", env)).toMatchObject({ code: 1, said: ["js"], stopped: undefined });
  // A guard among its scripts stops it, and the script around it. When all of them ran, nothing is missing.
  expect(ran(repo, "npm run ready", env)).toMatchObject({ code: 1, said: [], stopped: "`run-s look types` stopped at a failed script" + never("node say.cjs 0") });
  expect(ran(repo, "npm run outer", env)).toMatchObject({ code: 1, said: [], stopped: "`npm run ready` failed" + never("node say.cjs 0") });
  expect(ran(repo, "npm run last", env)).toMatchObject({ code: 1, said: ["types"], stopped: undefined });
  expect(inParts("npm run js", repo)).toBeUndefined();
}, 120_000);
test("a new failure behind an old one is red at the gate and at the final check, and the old one alone passes", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const repo = makeRepo({ "lint.txt": "FAILED a.ts::old - unused\n", "types.txt": "", "package.json": "{}" });
  const check = (file: string) => `sh -c "cat ${file}.txt; test ! -s ${file}.txt"`;
  const commands = { lint: `${check("lint")} && ${check("types")}` };
  const measured = async () => ({ ...await captureBaseline(repo, commands), provenance: { baseRef: "HEAD", capturedAt: new Date(0).toISOString() } });
  const base = await measured();
  expect(base.commands.lint).toMatchObject({ exitCode: 1, parts: expect.any(Object) });
  expect(Object.values(base.commands.lint!.parts!)).toEqual([1, 0]);
  expect(JSON.stringify(base.commands.lint)).not.toContain("types.txt");
  const gate = async (baseline = base) => (await compareToBaseline(repo, commands, baseline, ["lint"]))[0]!;
  const tip = async (baseline = base) => (await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"), baseline))[0]!;
  expect(await gate()).toMatchObject({ pass: true });
  expect(await tip()).toMatchObject({ pass: true, forgiven: true });

  writeFileSync(join(repo, "types.txt"), "FAILED b.ts::new - wrong type\n");
  expect(await gate()).toMatchObject({ pass: false, details: expect.stringContaining("b.ts::new") });
  expect(await tip()).toMatchObject({ pass: false });
  // A run that began with an earlier version keeps its comparison: its base stopped at the first part.
  const { parts: _parts, ...earlier } = base.commands.lint!;
  expect(await gate({ ...base, commands: { lint: earlier } })).toMatchObject({ pass: true });

  // Where the next part may not run, the old failure waits for the user.
  commands.lint = `${check("lint")} && ./scripts/deploy.sh`;
  const stopped = await measured();
  const why = "`sh` failed, so `deploy.sh` never ran";
  expect(stopped.warnings).toEqual([expect.objectContaining({ kind: "stopped-early", reason: expect.stringContaining(why) })]);
  for (const red of [await gate(stopped), await tip(stopped)]) {
    expect(red).toMatchObject({ pass: false, meta: { kind: "stopped-early", retryable: false } });
    expect(red.details).toContain(`${why}\ntickmarkr goes on behind a failed part only where that is safe.`);
  }
  // A green base changes nothing: the command runs as it is written, and its first failure is the worker's.
  commands.lint = `${check("lint")} && ${check("types")}`;
  writeFileSync(join(repo, "lint.txt"), ""); writeFileSync(join(repo, "types.txt"), "");
  const green = await measured();
  expect(green.commands.lint!.parts).toBeUndefined();
  writeFileSync(join(repo, "lint.txt"), "FAILED a.ts::old - unused\n"); writeFileSync(join(repo, "types.txt"), "FAILED b.ts::new - wrong type\n");
  const red = await gate(green);
  expect([red.pass, red.details.includes("a.ts::old"), red.details.includes("b.ts::new")]).toEqual([false, true, false]);
}, 120_000);

test("a package manager with a shell of its own is told, and a base from an earlier version is measured again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  // As Bun does it: the shell that it is given is not asked.
  const repo = makeRepo({ "package.json": pkg({ lint: "echo 'FAILED a.ts::old - unused' && false && echo behind" }), "bin/bun": "#!/bin/sh\necho 'FAILED a.ts::old - unused' && false\n" });
  spawnSync("chmod", ["+x", join(repo, "bin/bun")]);
  const commands = { lint: "PATH=$PWD/bin:$PATH bun run lint" };
  const base = { ...await captureBaseline(repo, commands), provenance: { baseRef: "HEAD", capturedAt: new Date(0).toISOString() } };
  const [row] = await compareToBaseline(repo, commands, base, ["lint"]);
  expect(row).toMatchObject({ pass: true });
  expect(row!.details).toContain(UNSEEN_PARTS);
  const [tip] = await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"), base);
  expect(tip!.details).toContain(UNSEEN_PARTS);

  expect([hasParts("npm run lint", repo), hasParts("npm run other", repo)]).toEqual([true, false]);
  const cached = (command: string) => baselineCachePath(repo, "0".repeat(40), { lint: command });
  expect(cached("npm run lint").split("-").at(-3)).toBe(cached("npm run other").split("-").at(-3));
}, 60_000);

test("a script that npm-run-all ended has not finished, whatever part it was in", () => {
  // As run-p: both at once, and the first failure ends the other.
  const runP = "#!/usr/bin/env node\nconst { spawn } = require('node:child_process'); const all = process.argv.slice(2).filter((a) => !a.startsWith('-')).map((task) => spawn('npm', ['run', task], { stdio: 'inherit', detached: true })); let bad = 0;\n"
    + "for (const one of all) one.on('exit', (code) => { if (code) { bad = 1; for (const other of all) if (other !== one && other.exitCode === null) try { process.kill(-other.pid, 'SIGTERM'); } catch {} } }); process.on('exit', () => { process.exitCode = bad; });\n";
  const repo = makeRepo({ "say.cjs": SAY, "run-p": runP, "slow.cjs": "require('node:fs').writeFileSync('began', ''); setTimeout(() => {}, 20000);",
    "old.cjs": "const end = Date.now() + 15000; const look = () => require('node:fs').existsSync('began') || Date.now() > end ? process.exit(1) : setTimeout(look, 50); look();",
    "package.json": pkg({ ci: "run-p lint check", lint: "node old.cjs", check: "test -d . && node slow.cjs" }) });
  spawnSync("chmod", ["+x", join(repo, "run-p")]);
  const made = ran(repo, "npm run ci", { ...process.env, PATH: `${repo}:${process.env.PATH}`, GIT_TERMINAL_PROMPT: "0" });
  expect(made).toMatchObject({ code: 1, stopped: "`run-p lint check` stopped at a failed script, so `node slow.cjs` never finished" });
}, 60_000);

test("a script that npm-run-all starts twice has finished when both have", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ ci: "run-s 'test -- unit' guard 'test -- integration'", test: "node say.cjs 0", guard: "test -f ready" }) });
  const env = withRunS(repo);
  expect(ran(repo, "npm run ci", env)).toMatchObject({ code: 1, said: ["unit"], stopped: "`run-s test -- unit guard` stopped at a failed script, so `node say.cjs 0` never finished" });
  writeFileSync(join(repo, "ready"), "");
  expect(ran(repo, "npm run ci", env)).toMatchObject({ code: 0, said: ["unit", "integration"], stopped: undefined });
}, 60_000);

test("one script with other words is another part, whichever ends first", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ lint: "run-s 'fmt -- 0 src' 'fmt -- 1 tests'", turned: "run-s 'fmt -- 1 tests' 'fmt -- 0 src'", fmt: "node say.cjs" }) }), env = withRunS(repo);
  const results = (command: string) => {
    const parts = inParts(command, repo, env)!;
    spawnSync("bash", ["-c", command], { cwd: repo, env: parts.env });
    try { return Object.entries(parts.results()).filter(([, code], _i, all) => all.length > 2 || code >= 0).sort(); } finally { parts.dispose(); }
  };
  const [one, other] = [results("npm run lint"), results("npm run turned")];
  // The line of npm-run-all itself is another one. Both calls of `fmt` keep their keys.
  expect(one.filter(([key]) => other.some(([same]) => same === key)).map(([, code]) => code).sort()).toEqual([0, 1]);
  expect(one.filter(([key, code]) => other.some(([same, now]) => same === key && now !== code))).toEqual([]);
}, 60_000);

test("a secret that a script sets stays out of the kept evidence, and its ordinary words stay in", () => {
  const repo = makeRepo({ "package.json": pkg({ lint: "npm run check", check: "NODE_ENV=production tsc&&API_TOKEN=demoSecret42 DATABASE_URL=postgres://demo:demo1@localhost/db node check.cjs && sh -c 'API_KEY=demoKey12345 node other.cjs' && MYSQL_PWD=demoPwd12345 DB_PASS=demoPass12345 node other.cjs" }) }), artifactDir = makeTestTempDir("evidence-");
  const receipt = beginGateEvidence(repo, "lint", "npm run lint", { artifactDir }).finish("the production build used demoSecret42, postgres://demo:demo1@localhost/db and postgres://demo:demo1@localhost:5432/db demoKey12345 demoPwd12345 demoPass12345", "");
  expect(JSON.stringify(receipt)).not.toMatch(/demoSecret42|demo1/);
  const direct = makeTestTempDir("evidence-");
  beginGateEvidence(repo, "lint", "sh -c 'API_KEY=demoKey98765 node x.cjs' && tsc", { artifactDir: direct }).finish("got demoKey98765", "");
  expect(readdirSync(direct, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith("stdout.log")).map((name) => readFileSync(join(direct, name), "utf8"))).toEqual(["got [REDACTED]"]);
  expect(readdirSync(artifactDir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith("stdout.log")).map((name) => readFileSync(join(artifactDir, name), "utf8"))).toEqual(["the production build used [REDACTED], [REDACTED] and [REDACTED]localhost:5432/db [REDACTED] [REDACTED] [REDACTED]"]);
});

test("what a part really starts decides, behind npx and env and in the folder that it runs in", () => {
  const repo = makeRepo({ "say.cjs": SAY, "web/a.ts": "", "web/package.json": pkg({ ci: "tsc" }), "package.json": pkg({ deploy: "node say.cjs 0 deployed", ci: "tsc", "task:lint": "eslint .", "task:deploy": "node scripts/main.js", lint: "eslint .", types: "tsc", test: "jest", clean: "rimraf dist" }) });
  // As in a worktree: the packages are those of the main checkout.
  symlinkSync(makeTestTempDir("packages-"), join(repo, "node_modules"));
  const stays = (part: string): boolean => {
    const parts = inParts(`eslint . && ${part} && node say.cjs 0 b`, repo)!;
    parts.dispose();
    return parts.runs!.includes("if [ $__tickmarkr_first -ne 0 ]; then");
  };
  for (const part of ["sh -c 'docker compose run --rm web npm test'", "sh -c 'env -C ../web npm run clean'", "npx @playwright/test install --with-deps", "npx @angular/cli run shop:deploy", "cypress run --record --parallel", "cp -r --target-dir=../public dist", "rm -rf .git", "rm -rf .g*", "ng run shop:deploy", "ng deploy", "cp -r --target-directory=../public dist", "pnpm -C ../web exec sh -c 'rm -rf dist && vite build'", "env -C ../web npm run clean", "run-s lint task:{lint,deploy}", "sh -c 'npm run deploy'", "npx nx run-many -t release", "go run ./cmd/deploy", "pnpm -C ../web exec rimraf dist", "env --chdir=.. rm -rf dist", "docker compose run --rm web npm test", "nx run-many --target=deploy", "npx playwright install-deps chromium", "./gradlew publishReleasePublicationToMavenRepository",
    "command git push", "! git push", "rm -rf *", "rm -rf */.cache", "pnpm -C web exec run-s lint types", "npm ci", "ng deploy", "npx playwright install chromium", "npm audit fix", "run-s task:*", "/usr/bin/git commit -am ok", "npx @railway/cli up", "npx name/repo", "rm -rf node_modules/.cache", "rm -rf web/*/node_modules/x", "mix deps.get", "git -C web push",
    "cd \"$OUT\" && rm -rf dist", "cd && rm -rf dist", "pushd .. && rm -rf dist", "npm --prefix web run deploy", "npm --prefix web ci", "npm run nowhere", "yarn install", "yarn workspaces foreach run ship", "pnpm --filter web exec rimraf ../out", "npx turbo run build deploy", "cp -r dist /nowhere-647", "mkdir -p ~/x", "python -u -m pip install x", "python -m pip install -e .", ".venv/bin/pip install -r a.txt", "make release", "npx turbo run deploy", "sh -c 'rm -rf /nowhere-647'", "some-unknown-tool",
    "npx rimraf /nowhere-647", "npx --yes rimraf@5 ../out", "pnpm exec rimraf ../nowhere", "env -u CI rm -rf ../out", "npx --yes vercel deploy", "npx -y vercel@latest --prod", "env NODE_ENV=production npm run deploy",
    "cross-env A=1 npx wrangler dev", "cd .. && rm -rf dist", "cd web && rm -rf ../../dist", "rm -rf .", "rm -rf $OUT", "rm -rf ~/x"]) expect([part, stays(part)]).toEqual([part, true]);
  for (const part of ["npx cypress run --record=false", "npx @angular/cli build", "dotnet test -c Release", "go test ./internal/login/...", "pnpm -C ../web exec sh -c 'vite build'", "run-s {lint,types}", "cargo clippy --release", "nyc npm test", "c8 report", "nx run-many --target=lint", "rm -rf dist/*.map", "npm run -s lint", "npx playwright test", "run-s lint types", "npx nx run web:lint", "/usr/bin/env tsc", "prettier --check release", "npx ./scripts/check.js", "npx prettier --check .", "npx -p typescript tsc", "npx @biomejs/biome@2 check src", "python3 -m pytest -q", ".venv/bin/pytest", "uv run --frozen ruff check", "make lint", "npx turbo run lint", "sh -c 'cat a.txt; exit 1'", "./scripts/check.sh", "npm audit", "bun test", "bun run scripts/check.ts", "yarn eslint .", "pnpm --filter web exec tsc", "yarn workspace web tsc -p .", "pnpm -r exec vitest run", "npm exec -w web -- tsc", "cp a.txt b.txt", "python -u -m pytest", "cargo test", "rm -rf dist", "cd web && rm -rf ../dist", "env CI=1 vitest run", "tsc -p tsconfig.release.json"]) expect([part, stays(part)]).toEqual([part, false]);
  const lost = inParts("cd \"$OUT\" && eslint . && rm -rf dist", repo)!;
  lost.dispose();
  expect(lost.runs!.split("if [ $__tickmarkr_first -ne 0 ]; then").length).toBe(3);
  // npm-run-all is known behind npx and the like, and stops as it always did where one of its scripts goes out.
  const goesOn = (line: string): string => { const parts = inParts(line, repo)!; parts.dispose(); return parts.runs!; };
  expect(goesOn("npx --no-install run-s lint types")).toContain("npx --no-install run-s --continue-on-error lint types\n");
  expect(goesOn("pnpm exec run-p lint types")).toContain("pnpm exec run-p --continue-on-error lint types\n");
  expect(goesOn("run-s {lint,types}")).toContain("\nrun-s --continue-on-error {lint,types}\n");
  for (const line of ["run-s task:*", "run-s task:{lint,deploy}", "run-s 'task:?(lint)'"]) expect(goesOn(line)).toContain(`\n${line}\n`);
  // The program decides whether its failure ends the command, and none of its words.
  const ends = (part: string): boolean => {
    const parts = inParts(`${part} && tsc`, repo)!;
    parts.dispose();
    return parts.runs!.includes("echo 0 > ");
  };
  for (const part of ["sh -c 'cd web && cd .. && tsc'", "npx --no-install eslint .", "npx -y eslint@9 .", "npx --yes playwright test", "eslint .", "./bin/test", "npx @playwright/test", "a-linter-nobody-knows .", "pip install -e ."]) expect([part, ends(part)]).toEqual([part, false]);
  for (const part of ["test -f a", "npx is-ci", "git diff --exit-code", "cd web", "cd \"$OUT\"", "source .venv/bin/activate", ". .venv/bin/activate", "git -C web diff --quiet", "command -v docker", "! grep -q x a.txt", "sh -c 'test -f ready'", "sh -c 'test -f .env && test -n \"$DATABASE_URL\"'", "sh -c 'test -f .env.test && node scripts/seed.js'", "sh -c 'cd nowhere && node scripts/seed.js'", "sh -c 'cd web && cd ../nowhere && tsc'", "sh -c 'cd \"$API_DIR\" && npm test'", "bash -c '[[ -n \"$DATABASE_URL\" ]]'"]) expect([part, ends(part)]).toEqual([part, true]);
}, 60_000);
test("a chain of tests waits for its turn under its own name", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ test: "node say.cjs 1 'FAILED a.ts::old - unused'" }) });
  const commands = { test: "npm test && node say.cjs 0 second" }, asked: string[] = [];
  const [row] = await runWithCommandLease((command, run) => { asked.push(command); return run(); }, async () =>
    compareToBaseline(repo, commands, { ...await captureBaseline(repo, commands), provenance: { baseRef: "HEAD", capturedAt: new Date(0).toISOString() } }, ["test"]));
  expect(row).toMatchObject({ pass: true });
  expect(asked).toEqual([commands.test, commands.test]);
}, 60_000);

test("a failed guard stops the scripts around it as well", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ all: "npm run ready && npm run types", ready: "test -f nowhere && echo ready", types: "node say.cjs 0 types", late: "npm run made && npm run types", made: "node say.cjs 0 made && test -f nowhere",
    deep: "npm run inner && npm run types", inner: "npm run look", look: "test -f nowhere", two: "node say.cjs 1 old && npm run look && npm run types" }) });
  expect(ran(repo, "npm run all")).toMatchObject({ code: 1, said: [], stopped: "`npm run ready` failed, so `npm run types` never ran" });
  expect(ran(repo, "npm run late")).toMatchObject({ code: 1, said: ["made"], stopped: "`npm run made` failed, so `npm run types` never ran" });
  expect(ran(repo, "npm run deep")).toMatchObject({ code: 1, said: [], stopped: "`npm run inner` failed, so `npm run types` never ran" });
  // The guard is what stopped it, and not the failure before.
  expect(ran(repo, "npm run two")).toMatchObject({ code: 1, said: ["old"], stopped: "`npm run look` failed, so `npm run types` never ran" });
}, 60_000);
test("the same script in two packages is judged by its own package, with that package's shell", () => {
  const same = { ci: "npm run check && npm run finish" };
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ ...same, check: "node say.cjs 0 root", finish: "echo ok" }), "web/package.json": pkg({ ...same, check: "node ../say.cjs 1 web", finish: "npx vercel deploy" }),
    "web/.npmrc": "script-shell=\"/bin/bash\"\n", "shell/package.json": pkg({ test: "[[ -n abc ]] && echo $BASH" }), "shell/.npmrc": "script-shell=/bin/bash # use bash\n", ".npmrc": "script-shell = /bin/sh # as ever\n" });
  expect(ran(repo, "npm run ci && cd web && npm run ci")).toMatchObject({ code: 1, said: ["root", "ok", "web"], stopped: "`npm run check` failed, so `npm run finish` never ran" });
  expect(ran(repo, "cd shell && npm test")).toMatchObject({ code: 0, said: ["/bin/bash"] });
}, 60_000);

test("a script that npm starts before or behind another one counts", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ prelint: "node say.cjs 1 config && node say.cjs 0 types", lint: "node say.cjs 0 lint", test: "node say.cjs 1 test", posttest: "node say.cjs 0 after",
    build: "node say.cjs 1 build", postbuild: "rm -rf nowhere" }) });
  expect(hasParts("npm run lint", repo)).toBe(true);
  expect(ran(repo, "npm run lint")).toMatchObject({ code: 1, said: ["config", "types"], stopped: "`node say.cjs 1` failed, so `node say.cjs 0` never ran" });
  expect(ran(repo, "npm test")).toMatchObject({ code: 1, said: ["test"], stopped: "`node say.cjs 1` failed, so `node say.cjs 0` never ran" });
  expect(ran(repo, "npm run build")).toMatchObject({ code: 1, said: ["build"], stopped: undefined });
  expect(hasParts("npm --if-present run lint", repo)).toBe(true);
  // Without npm's hooks, nothing stands behind the test.
  vi.stubEnv("npm_config_ignore_scripts", "true");
  expect(hasParts("npm test", repo)).toBe(false);
  vi.stubEnv("npm_config_ignore_scripts", undefined);
  vi.stubEnv("NPM_CONFIG_IGNORE_SCRIPTS", "true");
  expect(hasParts("npm test", repo)).toBe(false);
  expect(hasParts("pnpm test", repo)).toBe(true); // a setting of npm alone
  vi.stubEnv("NPM_CONFIG_IGNORE_SCRIPTS", undefined);
  expect(hasParts("npm --ignore-scripts run lint", makeRepo({ "package.json": pkg({ lint: "eslint . && prettier --check ." }) }))).toBe(true);
  for (const line of ["npm run --ignore-scripts test", "npm run test --ignore-scripts", "npm run test --ignore-scripts=true", "npm --ignore-scripts=true test", "npm --prefix . run test --ignore-scripts", "npm --prefix . run test --ignore-scripts=true"]) expect(hasParts(line, repo)).toBe(false);
  vi.stubEnv("NPM_CONFIG_IGNORE_SCRIPTS", "true");
  vi.stubEnv("pnpm_config_enable_pre_post_scripts", "false");
  expect(hasParts("pnpm test", repo)).toBe(false);
  // The settings of the package that npm goes to count, and those of the project in its workspaces.
  for (const key of Object.keys(process.env).filter((name) => /^p?npm_config_(?:ignore_scripts|enable)/i.test(name))) vi.stubEnv(key, undefined);
  vi.stubEnv("HOME", makeTestTempDir("home-"));
  const web = { "say.cjs": SAY, ".npmrc": "ignore-scripts=true ; none", "web/say.cjs": SAY, "web/package.json": pkg({ build: "node say.cjs 0 build", postbuild: "docker compose up -d" }) };
  const alone = makeRepo({ ...web, "package.json": pkg({ ci: "node say.cjs 1 old && npm --prefix web run build" }) });
  for (const line of ["npm --prefix web run build", "cd web && npm run build"]) expect(ran(alone, `node say.cjs 1 old && ${line}`)).toMatchObject({ said: ["old"] });
  expect(ran(alone, "npm run ci")).toMatchObject({ said: ["old", "build"], stopped: undefined }); // npm hands its setting on
  // An option says more than a setting, here and in what the script starts.
  const both = makeRepo({ "say.cjs": SAY, "package.json": pkg({ ci: "node say.cjs 1 old && npm run build", build: "node say.cjs 0 build", postbuild: "docker compose up -d" }) });
  expect(ran(both, "npm --ignore-scripts=true run ci")).toMatchObject({ said: ["old", "build"], stopped: undefined });
  writeFileSync(join(both, ".npmrc"), "ignore-scripts=true");
  expect(ran(both, "node say.cjs 1 old && npm run build")).toMatchObject({ said: ["old", "build"] });
  for (const option of ["--ignore-scripts=false", "--no-ignore-scripts"]) expect(ran(both, `node say.cjs 1 old && npm run build ${option}`)).toMatchObject({ said: ["old"] });
  // npm does not read the settings of a workspace, and starts the script of the project itself only when it is told to.
  const inner = makeRepo({ "say.cjs": SAY, "web/say.cjs": SAY, "web/.npmrc": "ignore-scripts=true", "web/package.json": pkg({ build: "node say.cjs 0 build", postbuild: "docker compose up -d", types: "node say.cjs 0 types" }),
    "package.json": pkg({ types: "node say.cjs 0 all", posttypes: "docker compose up -d" }, { workspaces: ["web"] }) });
  expect(ran(inner, "node say.cjs 1 old && cd web && npm run build")).toMatchObject({ said: ["old"] });
  expect(ran(inner, "node say.cjs 1 old && npm run types --workspaces")).toMatchObject({ said: ["old", "types"], stopped: undefined });
  for (const option of ["--include-workspace-root", "-iwr"]) expect(ran(inner, `node say.cjs 1 old && npm run types --workspaces ${option}`)).toMatchObject({ said: ["old"] });
  const member = makeRepo({ ...web, "package.json": pkg({}, { workspaces: ["web"] }) });
  for (const line of ["npm -w web run build", "cd web && npm run build"]) expect(ran(member, `node say.cjs 1 old && ${line}`)).toMatchObject({ said: ["old", "build"], stopped: undefined });
  // And one that never runs keeps nothing out.
  vi.stubEnv("NPM_CONFIG_IGNORE_SCRIPTS", "true");
  const started = makeRepo({ "say.cjs": SAY, "package.json": pkg({ check: "node say.cjs 1 old && npm test", pretest: "docker compose up -d", test: "node say.cjs 0 test" }) });
  expect(ran(started, "npm run check")).toMatchObject({ code: 1, said: ["old", "test"], stopped: undefined });
}, 60_000);

test("what an earlier start of a script did says nothing of a later one", () => {
  const pre = makeRepo({ "say.cjs": SAY, "package.json": pkg({ pretest: "test -f .env.nowhere && cp .env.nowhere .env", test: "node say.cjs 0 test" }) });
  expect(ran(pre, "npm test")).toMatchObject({ code: 1, said: [], stopped: "`test` failed, so `cp .env.nowhere .env` and `node say.cjs 0` never ran" });
  const twice = makeRepo({ "say.cjs": SAY, "package.json": pkg({ ci: "npm run test -- unit && run-s ready 'test -- integration'", ready: "test -f .env.nowhere", test: "node say.cjs 0" }) });
  expect(ran(twice, "npm run ci", withRunS(twice))).toMatchObject({ said: ["unit"], stopped: "`run-s ready test -- integration` stopped at a failed script, so `node say.cjs 0` never ran" });
}, 60_000);

test("a shell that ends in the middle of a line has not run the rest", () => {
  const repo = makeRepo({ "say.cjs": SAY, "package.json": pkg({ check: "node say.cjs 1 a && . ./.env.nowhere && node say.cjs 0 b", setup: ". ./.env.nowhere && test -n abc", all: "npm run setup && node say.cjs 0 b",
    set: ": \"${HERE_647:?}\" && node say.cjs 0 b", twice: "HERE_647=1 npm run set && npm run set" }) });
  expect(ran(repo, "npm run check")).toMatchObject({ said: ["a"], stopped: "`. ./.env.nowhere` ended the shell, so `node say.cjs 0` never ran" });
  expect(ran(repo, "npm run all")).toMatchObject({ said: [], stopped: expect.stringContaining("`node say.cjs 0` never ran") });
  expect(ran(repo, "npm run twice")).toMatchObject({ said: ["b"], stopped: "`: ${HERE_647:?}` ended the shell, so `node say.cjs 0` never ran" });
}, 60_000);

test("a part that passed at the base is a new failure when it fails, whatever it prints, and so is a chain that the branch makes", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const old = "node say.cjs 1 'FAILED a.ts::old - unused'";
  const repo = makeRepo({ "say.cjs": SAY, "format.cjs": "", "package.json": pkg({ lint: `${old} && node format.cjs`, one: old }), "check.cjs": "require('./format.cjs');",
    "web/check.cjs": "console.log('FAILED a.ts::old - unused'); process.exit(1);", "web/package.json": pkg({ check: "node check.cjs" }) });
  const commands: Record<string, string> = { lint: "npm run lint" };
  const measured = async () => ({ ...await captureBaseline(repo, commands), provenance: { baseRef: "HEAD", capturedAt: new Date(0).toISOString() } });
  const both = async (base: Awaited<ReturnType<typeof measured>>) => [(await compareToBaseline(repo, commands, base, ["lint"]))[0]!, (await verifyIntegrationTip(repo, commands, makeTestTempDir("tip-"), base))[0]!];
  let base = await measured();
  for (const row of await both(base)) expect(row).toMatchObject({ pass: true });
  // Prettier's own lines look like no failure.
  writeFileSync(join(repo, "format.cjs"), "console.log('[warn] src/a.ts'); process.exit(1);");
  const [gate, tip] = await both(base);
  expect([gate!.pass, tip!.pass]).toEqual([false, false]);
  expect(gate!.details).toContain("`node format.cjs` passed at the base and fails now (exit 1)");
  expect(gate!.details).toContain("[warn] src/a.ts");
  expect(tip!.details).toBe("exit 1; `node format.cjs` passed at the base and fails now (exit 1)");
  // A program that is gone, or was killed, is one as well.
  for (const code of [127, 137]) {
    writeFileSync(join(repo, "format.cjs"), `process.exit(${code});`);
    for (const row of await both(base)) expect([code, row.pass]).toEqual([code, false]);
  }
  // One that is missing at the base as well has checked nothing.
  commands.lint = `${old} && ./nowhere-647`;
  const without = await measured();
  const [here, there] = await both(without);
  expect([here!.pass, there!.pass]).toEqual([false, false]);
  for (const row of [here!, there!]) expect(row.details).toContain("`nowhere-647` could not run to its end (exit 127)");
  commands.lint = "npm run lint";
  // Where the branch takes the old part away, what is left is compared as well.
  writeFileSync(join(repo, "format.cjs"), "console.log('[warn] src/a.ts'); process.exit(1);");
  const chain = readFileSync(join(repo, "package.json"), "utf8");
  writeFileSync(join(repo, "package.json"), pkg({ lint: "node format.cjs" }));
  for (const row of await both(base)) expect(row).toMatchObject({ pass: false, details: expect.stringContaining("`node format.cjs` passed at the base and fails now (exit 1)") });
  writeFileSync(join(repo, "package.json"), chain);
  // So does a single script of npm-run-all, and one that runs in two packages. What it prints is told without its secrets.
  const env = withRunS(repo);
  vi.stubEnv("PATH", env.PATH!);
  for (const line of ["run-s one format", "run-s -c one format", "cd web && npm run check && cd .. && npm run check"]) {
    writeFileSync(join(repo, "format.cjs"), "");
    writeFileSync(join(repo, "package.json"), pkg({ one: old, format: "API_TOKEN=demoSecret42 node format.cjs", check: "node check.cjs", lint: line }));
    commands.lint = "npm run lint";
    base = await measured();
    for (const row of await both(base)) expect([line, row]).toEqual([line, expect.objectContaining({ pass: true })]);
    writeFileSync(join(repo, "format.cjs"), "console.log('API_TOKEN=demoSecret42', process.env.API_TOKEN); process.exit(1);");
    const [now, end] = await both(base);
    expect([line, now!.pass, end!.pass]).toEqual([line, false, false]);
    expect(now!.details).toContain("passed at the base and fails now (exit 1)");
    expect(now!.details).not.toContain("demoSecret42");
    // npm prints the script that it starts, with everything in it.
    if (line.startsWith("run-s")) expect(readFileSync(end!.artifact!, "utf8")).not.toContain("demoSecret42");
  }
  // A value with a variable in it is told without its password too.
  writeFileSync(join(repo, "package.json"), pkg({ one: old, lint: "DATABASE_URL=\"postgres://app:demoSecret42@localhost:$PORT/db\" node format.cjs" }));
  writeFileSync(join(repo, "format.cjs"), "");
  commands.lint = "npm run lint";
  base = await measured();
  writeFileSync(join(repo, "format.cjs"), "process.exit(1);");
  const log = readFileSync((await both(base))[1]!.artifact!, "utf8");
  expect(log).toContain("postgres://app:[REDACTED]@localhost");
  expect(log).not.toContain("demoSecret42");
  // Where the project lets a script fail, a new failure of it is none. Nor is it one that something in there never ran.
  writeFileSync(join(repo, "format.cjs"), "");
  const soft = { one: old, soft: "npm run format || echo \"not formatted; going on\"", format: "node format.cjs", wait: "npm run stop || true", stop: "test -d . && test -f nowhere && node format.cjs" };
  writeFileSync(join(repo, "package.json"), pkg({ ...soft, lint: `${old} && npm run soft && npm run wait && run-s soft` }));
  commands.lint = "npm run lint";
  base = await measured();
  // What it prints counts as little, also where npm-run-all starts it.
  writeFileSync(join(repo, "format.cjs"), "console.log('FAILED c.ts::format - not formatted'); process.exit(1);");
  for (const row of await both(base)) expect(row).toMatchObject({ pass: true });
  writeFileSync(join(repo, "package.json"), pkg({ ...soft, lint: `npm run format && ${old}` }));
  for (const row of await both(base)) expect(row).toMatchObject({ pass: false });
  commands.lint = "npm run one";
  base = await measured();
  expect(base.commands.lint).toMatchObject({ exitCode: 1, parts: {} });
  for (const row of await both(base)) expect(row).toMatchObject({ pass: true });
  writeFileSync(join(repo, "package.json"), pkg({ one: `${old} && node say.cjs 1 'FAILED b.ts::new - wrong type'` }));
  const [second, last] = await both(base);
  expect(second).toMatchObject({ pass: false, details: expect.stringContaining("b.ts::new") });
  expect(last).toMatchObject({ pass: false, fingerprints: expect.arrayContaining([expect.stringContaining("b.ts::new")]) });
}, 120_000);

test("lines that change their own shell, or that nobody can read, run as they are written", () => {
  const repo = makeRepo({ "package.json": pkg({ odd: "eslint . && '" }), ".npmrc/keep": "" });
  for (const line of ["set -e && eslint . && tsc", "eslint . && exec tsc", "[[ -d src && -f package.json ]] && tsc", "npm run odd", "echo abc && echo $_"]) expect([line, inParts(line, repo)]).toEqual([line, undefined]);
  // A shell that starts its own script again is read a few times, and then no more.
  expect(hasParts("npm run x", makeRepo({ "package.json": pkg({ x: "test -f absent && sh -c 'npm run x'" }) }))).toBe(true);
  const deep = makeRepo({ "package.json": pkg(Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`s${i}`, i < 899 ? `run-s s${i + 1}` : "true"]))) });
  expect(hasParts("npm run s0", deep)).toBe(true);
  const wide = makeRepo({ "package.json": pkg(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, i < 20 ? `run-s s${i + 1} s${i + 1}` : "tsc"]))) });
  // Two million scripts: nobody can tell what they run, and nobody waits for it.
  expect(hasParts("npm run s0", wide)).toBe(false);
});

test("the project's own shell runs nothing but the command", () => {
  const repo = makeRepo({ "say.cjs": SAY, "own-shell": "#!/bin/sh\necho \"$2\" >> \"$OWN_LOG\"; exec /bin/sh \"$@\"\n", "package.json": pkg({ lint: "node say.cjs 1 a && node say.cjs 0 b" }) });
  spawnSync("chmod", ["+x", join(repo, "own-shell")]);
  writeFileSync(join(repo, ".npmrc"), `script-shell=${join(repo, "own-shell")}\n`);
  const log = join(repo, "own.log");
  const parts = inParts("npm run lint", repo, { ...process.env, OWN_LOG: log })!;
  expect(existsSync(log)).toBe(false);
  parts.dispose();
  expect(ran(repo, "npm run lint", { ...process.env, OWN_LOG: log })).toMatchObject({ code: 1, said: ["a", "b"] });
  expect(existsSync(log)).toBe(true);
}, 60_000);
