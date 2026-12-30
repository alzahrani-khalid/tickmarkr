import { execFileSync, spawn, type SpawnOptions, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { approve } from "../../src/cli/commands/approve.js";
import { clean } from "../../src/cli/commands/clean.js";
import { verify } from "../../src/cli/commands/verify.js";
import { captureBaseline } from "../../src/gates/baseline.js";
import { formatSummary, runDaemon } from "../../src/run/daemon.js";
import { dependencyLinkRefusal, removeWorktree, resetSpawnForTests, setSpawnForTests, worktreeLayoutContract } from "../../src/run/git.js";
import { type Installer, installerOf, installsOf, namesOthers, outdatedIn, owedFor, provide, removeInstallation, removeInstallations, unusedInstallations } from "../../src/run/installation.js";
import { givenIn } from "../../src/run/dependency-paths.js";
import { Journal } from "../../src/run/journal.js";
import { checkoutChanges } from "../../src/run/scratch-owner.js";
import { openVerificationCheckout } from "../../src/run/verification-checkout.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// v2.56.0: a task may add a package. Its state of the manifests gets an installation of its own, and the main checkout stays as it is.
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
afterEach(() => { resetSpawnForTests(); vi.restoreAllMocks(); });

/** What a package manager does, for packages of which only the version matters. */
const INSTALL = `const fs = require("fs"), path = require("path"), read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const put = (name, version, at = ".") => { const to = path.join(at, "node_modules", name); fs.mkdirSync(to, { recursive: true }); fs.writeFileSync(path.join(to, "package.json"), JSON.stringify({ name, version, main: "index.js", types: "index.d.ts" })); fs.writeFileSync(path.join(to, "index.js"), "module.exports = " + JSON.stringify(name + " " + version)); fs.writeFileSync(path.join(to, "index.d.ts"), "export declare const version: string;"); };
const all = (one) => Object.entries({ ...one.dependencies, ...one.devDependencies, ...one.optionalDependencies, ...one.peerDependencies });
fs.mkdirSync("node_modules", { recursive: true }); fs.writeFileSync("node_modules/.package-lock.json", "{}");
const root = read("package.json"), own = (root.workspaces || []).flatMap((one) => { const at = one.replace("/*", ""); return fs.readdirSync(at).map((name) => path.join(at, name)); });
for (const at of own) { const { name } = read(path.join(at, "package.json")); if (!fs.existsSync("node_modules/" + name)) fs.symlinkSync("../" + at, "node_modules/" + name); }
const names = own.map((at) => read(path.join(at, "package.json")).name);
for (const at of [".", ...own]) for (const [name, version] of all(read(path.join(at, "package.json")))) { if (version === "0.0.0") { console.error("No matching version found for " + name); process.exit(1); } if (!names.includes(name)) put(name, version); }
if (fs.existsSync("package-lock.json")) fs.writeFileSync("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: Object.fromEntries(["", ...own].map((at) => { const { dependencies, devDependencies, optionalDependencies, peerDependencies } = read(path.join(at, "package.json")); return [at, { dependencies, devDependencies, optionalDependencies, peerDependencies }]; }).concat([".", ...own].flatMap((at) => all(read(path.join(at, "package.json")))).map(([name, version]) => ["node_modules/" + name, { version }]))) }));`;
const install = (cwd: string): void => { execFileSync(process.execPath, ["-e", INSTALL], { cwd, stdio: "pipe" }); };
/** The commands that a project would run, and what comes of them. */
function installer(repo: string, answer: (cwd: string) => Partial<{ code: number | null; stdout: string; stderr: string }> = (cwd) => { install(cwd); return {}; }): Installer & { ran: { command: string; cwd: string }[] } {
  const ran: { command: string; cwd: string }[] = [];
  return { ran, place: installsOf(repo), run: async (command, cwd) => { ran.push({ command: command.replace(/^env .*?-u NODE_ENV (?:-u CI|CI=true) /, ""), cwd }); return { code: 0, stdout: "", stderr: "", ...answer(cwd) }; } };
}
const LOCK = { lockfileVersion: 3, packages: { "": { name: "app", version: "1.0.0", dependencies: { kept: "1.0.0", old: "1.0.0" } }, "node_modules/kept": { version: "1.0.0" }, "node_modules/old": { version: "1.0.0" } } };
const APP = { name: "app", version: "1.0.0", private: true, dependencies: { kept: "1.0.0", old: "1.0.0" } };
const FILES = { ".gitignore": "node_modules\n.tickmarkr/\n", "package.json": json(APP), "package-lock.json": json(LOCK) };
function project(files: Record<string, string> = FILES): string { const repo = realpathSync(makeRepo(files)); install(repo); git(repo, "checkout", "-q", "."); return repo; }
function checkout(repo: string, name = "task", ref = "HEAD"): string { const dir = join(repo, ".tickmarkr/worktrees.noindex", name); git(repo, "worktree", "add", "-q", "--detach", dir, ref); return dir; }
const commit = (dir: string, files: Record<string, string>, message = "change"): void => { put(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-q", "--no-gpg-sign", "-m", message); };
/** The installed version, as Node finds it from there. */
const version = (cwd: string, name: string): string => execFileSync(process.execPath, ["-e", `try { console.log(require(${JSON.stringify(name)})) } catch (error) { console.log(error.code) }`], { cwd, encoding: "utf8" }).trim();
const all = (root: string, under = "node_modules"): string[] => readdirSync(join(root, under), { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => { const path = join(entry.parentPath, entry.name), { size, mtimeMs } = lstatSync(path); return `${path} ${size} ${mtimeMs}`; }).sort();

test("a checkout gets the packages that it names, others with the same state share them, and the main checkout stays as it is", async () => {
  const repo = project(), before = all(repo), with1 = installer(repo), task = checkout(repo);
  expect(await provide(repo, task, with1)).toEqual({ ok: true });
  expect([with1.ran, givenIn(join(task, "node_modules"))?.from, version(task, "old")]).toEqual([[], join(repo, "node_modules"), "old 1.0.0"]);

  commit(task, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0", added: "3.0.0" } }) });
  const given = await provide(repo, task, with1);
  expect(given).toMatchObject({ ok: true, installation: { commands: ["npm install --include=dev --no-audit --no-fund"], reused: false, lockfiles: ["package-lock.json"] } });
  expect(["kept", "added", "old"].map((name) => version(task, name))).toEqual(["kept 2.0.0", "added 3.0.0", "MODULE_NOT_FOUND"]);
  expect(dependencyLinkRefusal(task)).toBeUndefined();
  expect(git(task, "status", "--porcelain", "--untracked-files=all")).toBe("");
  // Nothing that the harness gave counts as work of the task.
  expect(checkoutChanges(repo, task, git(task, "rev-parse", "HEAD"))).toEqual([]);

  const [second, third] = [checkout(repo, "second", git(task, "rev-parse", "HEAD")), checkout(repo, "third", git(task, "rev-parse", "HEAD"))];
  expect(await Promise.all([second, third].map((dir) => provide(repo, dir, with1)))).toMatchObject([{ installation: { reused: true } }, { installation: { reused: true } }]);
  expect([version(second, "added"), version(third, "added"), with1.ran.length]).toEqual(["added 3.0.0", "added 3.0.0", 1]);

  // As it was: the packages of the main checkout again.
  git(second, "checkout", "-q", "--detach", git(repo, "rev-parse", "HEAD"));
  expect(await provide(repo, second, with1)).toEqual({ ok: true });
  expect([version(second, "old"), version(second, "added")]).toEqual(["old 1.0.0", "MODULE_NOT_FOUND"]);
  expect([all(repo), git(repo, "status", "--porcelain")]).toEqual([before, ""]);
});

test("only what decides over the packages asks for an installation", async () => {
  const repo = project({ ...FILES, "patches/old.patch": "-a\n+b\n", ".npmrc": "fund=false\n", "docs/package.json": json({ name: "docs", dependencies: { unrelated: "1.0.0" } }) }), task = checkout(repo), base = git(repo, "rev-parse", "HEAD");
  const cases: [string, Record<string, string>, boolean][] = [
    ["a release", { "package.json": json({ ...APP, version: "1.1.0", files: ["dist"], scripts: { build: "true" } }), "package-lock.json": json({ ...LOCK, version: "1.1.0", packages: { ...LOCK.packages, "": { ...LOCK.packages[""], version: "1.1.0" } } }) }, false],
    ["another order", { "package.json": json({ dependencies: { old: "1.0.0", kept: "1.0.0" }, private: true, version: "1.0.0", name: "app" }) }, false],
    ["a folder that is no part of it", { "docs/package.json": json({ name: "docs", dependencies: { unrelated: "2.0.0" } }) }, false],
    ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"].map((field): [string, Record<string, string>, boolean] => [field, { "package.json": json({ ...APP, [field]: { ...(field === "dependencies" ? APP.dependencies : {}), other: "1.0.0" } }) }, true]),
    ["a lockfile", { "package-lock.json": json({ ...LOCK, packages: { ...LOCK.packages, "node_modules/deeper": { version: "1.0.1" } } }) }, true],
    ["another manager's lockfile", { "yarn.lock": "# yarn lockfile v1\n" }, true],
    ["a setting", { ".npmrc": "legacy-peer-deps=true\n" }, true],
    ["a patch", { "patches/old.patch": "-a\n+c\n" }, true],
  ];
  for (const [name, files, wanted] of cases) {
    const runs = installer(repo);
    git(task, "checkout", "-q", "--detach", base);
    commit(task, files, name);
    expect([name, (await provide(repo, task, runs)).ok, runs.ran.length > 0]).toEqual([name, true, wanted]);
  }
}, 60_000);

test("packages that somebody tries in the main checkout are no change of a task, and a task from before a merge gets those of its time", async () => {
  const repo = project(), runs = installer(repo), base = git(repo, "rev-parse", "HEAD");
  put(repo, { "package.json": json({ ...APP, dependencies: { ...APP.dependencies, tried: "1.0.0" } }) });
  expect([await provide(repo, checkout(repo), runs), runs.ran]).toEqual([{ ok: true }, []]);
  git(repo, "commit", "-qam", "merged", "--no-gpg-sign");
  install(repo);
  const later = checkout(repo, "later"), earlier = checkout(repo, "earlier", base);
  expect([await provide(repo, later, runs), runs.ran, version(later, "tried")]).toEqual([{ ok: true }, [], "tried 1.0.0"]);
  expect((await provide(repo, earlier, runs)).ok).toBe(true);
  expect([runs.ran.length, version(earlier, "tried"), version(earlier, "old")]).toEqual([1, "MODULE_NOT_FOUND", "old 1.0.0"]);
});

test("each project is installed as its own package manager does it", async () => {
  const cases: [string, Record<string, string>, Record<string, string>, string][] = [
    ["npm", {}, { "package-lock.json": "{}" }, "npm install --include=dev --no-audit --no-fund"],
    ["npm without a lockfile", {}, {}, "npm install --include=dev --no-audit --no-fund"],
    ["pnpm", {}, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, "pnpm install --no-frozen-lockfile --prod=false --ignore-workspace"],
    ["pnpm with a workspace", {}, { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "pnpm-workspace.yaml": "packages: []\n" }, "pnpm install --no-frozen-lockfile --prod=false"],
    ["Yarn 1", {}, { "yarn.lock": "# yarn lockfile v1\n" }, "yarn install --non-interactive --production=false"],
    ["Yarn 4", {}, { "yarn.lock": "__metadata:\n  version: 8\n", ".yarnrc.yml": "nodeLinker: node-modules\n" }, "yarn install --no-immutable"],
    ["Bun", {}, { "bun.lock": "{}" }, "bun install"],
    ["the one that the project names", { packageManager: "pnpm@10.1.0" }, { "package-lock.json": "{}", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, "pnpm install --no-frozen-lockfile --prod=false --ignore-workspace"],
    ["the one that installed it", {}, { "package-lock.json": "{}", "yarn.lock": "# yarn lockfile v1\n", "node_modules/.yarn-integrity": "{}" }, "yarn install --non-interactive --production=false"],
  ];
  for (const [name, more, files, command] of cases) {
    const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n.tickmarkr/\n", "package.json": json({ ...APP, ...more }) })), runs = installer(repo, () => ({}));
    mkdirSync(join(repo, "node_modules"));
    put(repo, files);
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "lock", "--allow-empty", "--no-gpg-sign");
    const task = checkout(repo);
    commit(task, { "package.json": json({ ...APP, ...more, dependencies: { added: "1.0.0" } }) });
    await provide(repo, task, runs);
    expect([name, runs.ran.map((one) => one.command)]).toEqual([name, [command]]);
  }
  // Yarn's own way without a node_modules has its packages in Git, or in the set-up of the project.
  const repo = realpathSync(makeRepo({ "package.json": json(APP), "yarn.lock": "__metadata:\n", ".pnp.cjs": "" })), task = checkout(repo), runs = installer(repo);
  commit(task, { "package.json": json({ ...APP, dependencies: {} }) });
  expect([await provide(repo, task, runs), runs.ran]).toEqual([{ ok: true }, []]);
}, 60_000);

test("a version that does not exist is the change's fault, a missing network is not, and neither leaves anything", async () => {
  const repo = project(), task = checkout(repo), log = "npm error code ETARGET\nnpm error notarget No matching version found for added@0.0.0.\nnpm error A complete log of this run can be found in: /home/somebody/.npm/_logs/x.log";
  commit(task, { "package.json": json({ ...APP, dependencies: { added: "0.0.0" } }) });
  const failing = (stderr: string, code: number | null = 1) => provide(repo, task, installer(repo, () => ({ code, stderr })));
  expect(await failing(log)).toEqual({ ok: false, cause: "change", error: `npm install --include=dev --no-audit --no-fund failed (exit 1):\n${log.split("\n").slice(0, 2).join("\n")}` });
  for (const [stderr, code] of [["npm error code ENOTFOUND\nnpm error network request to https://registry.example failed", 1], ["env: npm: No such file or directory", 127], ["", null], ["npm error code E401", 1]] as const) expect([stderr, await failing(stderr, code)]).toMatchObject([stderr, { ok: false, cause: "environment" }]);
  // A script of the project names a program that no package of it has.
  expect(await failing("> prepare\n> husky\n\nsh: husky: command not found\nnpm error code 127", 127)).toMatchObject({ cause: "change" });
  expect([readdirSync(installsOf(repo)), git(repo, "worktree", "list").split("\n").length]).toEqual([[], 2]);
  // The next one starts anew.
  commit(task, { "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) });
  expect([(await provide(repo, task, installer(repo))).ok, version(task, "added")]).toEqual([true, "added 1.0.0"]);
});

test("what one waits for and another stopped is made again", async () => {
  const repo = project(), files = { "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) }, one = checkout(repo, "one");
  commit(one, files);
  const two = checkout(repo, "two", git(one, "rev-parse", "HEAD")), runs = installer(repo);
  let begun = (): void => {}, stop = (): void => {};
  const begins = new Promise<void>((resolve) => { begun = resolve; });
  const first = provide(repo, one, { place: installsOf(repo), run: () => new Promise((resolve) => { stop = () => resolve({ code: null, stdout: "", stderr: "" }); begun(); }) });
  await begins;
  const second = provide(repo, two, runs);
  setTimeout(stop, 20);
  expect([(await first).ok, (await second).ok, runs.ran.length, version(two, "added")]).toEqual([false, true, 1, "added 1.0.0"]);
});

test("a package that the change removed is an error for TypeScript too", async () => {
  const repo = project({ ...FILES, "tsconfig.json": json({ compilerOptions: { module: "nodenext", moduleResolution: "nodenext", noEmit: true, strict: true, types: [] }, include: ["src"] }), "src/main.ts": "import { version } from 'old';\nimport { version as kept } from 'kept';\nconsole.log(version, kept);\n" }), task = checkout(repo);
  const check = (): string => { try { return execFileSync(process.execPath, [fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url)), "-p", "."], { cwd: task, encoding: "utf8", stdio: "pipe" }); } catch (error) { return (error as { stdout: string }).stdout; } };
  await provide(repo, task, installer(repo));
  expect(check()).toBe("");
  commit(task, { "package.json": json({ ...APP, dependencies: { kept: "1.0.0" } }) });
  await provide(repo, task, installer(repo));
  expect(check().trim().split("\n")).toEqual([expect.stringMatching(/^src\/main\.ts\(1,10\): error /)]);
}, 60_000);

test("neither a file of the old version nor a program of a removed package is found in the main checkout", async () => {
  const repo = project({ ...FILES, "package.json": json({ ...APP, scripts: { build: "old-tool" } }) }), at = (path: string) => join(repo, "node_modules", path);
  put(repo, { "node_modules/kept/legacy.js": "module.exports = 'legacy 1.0.0'", "node_modules/.bin/old-tool": "#!/bin/sh\necho built\n", "node_modules/.bin/cat": "#!/bin/sh\necho wrong\n" });
  for (const name of ["old-tool", "cat"]) chmodSync(at(`.bin/${name}`), 0o755);
  const task = checkout(repo), build = (dir: string) => { const { status, stdout, stderr } = spawnSync("npm", ["run", "-s", "build"], { cwd: dir, encoding: "utf8" }); return [status, `${stdout}${stderr}`.trim()]; };
  await provide(repo, task, installer(repo));
  expect([version(task, "kept/legacy"), build(task)]).toEqual(["legacy 1.0.0", [0, "built"]]);
  commit(task, { "package.json": json({ ...APP, scripts: { build: "old-tool" }, dependencies: { kept: "2.0.0" } }) });
  await provide(repo, task, installer(repo));
  expect([version(task, "kept"), version(task, "kept/legacy"), build(task)]).toEqual(["kept 2.0.0", "MODULE_NOT_FOUND", [127, "old-tool: command not found: no package of this change has it"]]);
  // One that this computer has is used, as it would be after the merge.
  commit(task, { "package.json": json({ ...APP, scripts: { build: "cat package.json" }, dependencies: { kept: "2.0.0" } }) });
  expect(build(task)[1]).toContain('"kept": "2.0.0"');
  // Others keep what they have.
  const other = checkout(repo, "other", "main");
  await provide(repo, other, installer(repo));
  expect([version(other, "kept/legacy"), build(other)]).toEqual(["legacy 1.0.0", [0, "built"]]);
}, 60_000);

test("TypeScript finds types that only the old version had nowhere, and everything else where it is", async () => {
  const repo = project(), old = join(repo, "node_modules/kept"), scoped = join(repo, "node_modules/@scope/tool");
  // One names its files, the other its exports.
  put(old, { "legacy.d.ts": "export const legacy: string;", "legacy.js": "", "lib/index.d.ts": "export const lib: string;", "lib/index.js": "", "data.json": "{}", "plain.js": "", "main.css": "" });
  put(scoped, { "package.json": json({ name: "@scope/tool", version: "1.0.0", exports: { ".": { types: "./dist/tool.d.ts", default: "./dist/tool.js" }, "./sub": { types: "./dist/sub.d.ts", default: "./dist/sub.js" }, "./*.json": "./*.json" } }), "dist/tool.d.ts": "export {}", "dist/tool.js": "", "dist/sub.d.ts": "export {}", "dist/sub.js": "", "data.json": "{}" });
  // A folder can hold a file as well.
  put(repo, { "node_modules/LICENSE": "" });
  put(join(repo, "node_modules/mapped"), { "package.json": json({ name: "mapped", version: "1.0.0", typesVersions: { "*": { sub: ["dist/types.d.ts"] } } }), "dist/types.d.ts": "export {}" });
  // Its types stand beside what it exports.
  put(join(repo, "node_modules/beside"), { "package.json": json({ name: "beside", version: "1.0.0", types: "types/all.d.ts", exports: { ".": "./main.js" } }), "types/all.d.ts": "export {}", "main.js": "" });
  const task = checkout(repo), other = checkout(repo, "other", "main"), without = checkout(repo, "without", "main");
  commit(task, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0", "@scope/tool": "2.0.0" } }) });
  commit(without, { "package.json": json({ ...APP, dependencies: { old: "1.0.0" } }) });
  for (const dir of [task, without, other]) expect((await provide(repo, dir, installer(repo, (cwd) => {
    install(cwd);
    for (const name of ["kept", "@scope/tool"]) if (existsSync(join(cwd, "node_modules", name))) put(join(cwd, "node_modules", name), { "data.json": "{}", "plain.js": "", "main.css": "" });
    return {};
  }))).ok).toBe(true);
  const found = (dir: string, name: string, kind: ts.ModuleResolutionKind): string => {
    const at = ts.resolveModuleName(name, join(dir, "use.ts"), { module: kind === ts.ModuleResolutionKind.Node10 ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext, moduleResolution: kind, resolveJsonModule: true, allowJs: true, ignoreDeprecations: "5.0" }, ts.sys).resolvedModule?.resolvedFileName;
    return at === undefined ? "nothing" : at.startsWith(join(repo, "node_modules")) ? relative(join(repo, "node_modules"), at) : at.startsWith(join(repo, ".tickmarkr/node_modules")) ? "gone" : `own ${at.slice(at.lastIndexOf("node_modules/") + 13)}`;
  };
  for (const kind of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Bundler]) {
    const names = (dir: string, ...all: string[]): string[] => all.map((name) => found(dir, name, kind));
    expect(names(task, "kept", "kept/legacy", "kept/legacy.js", "kept/lib", "kept/data.json", "kept/plain", "kept/plain.js", "kept/package.json")).toEqual(["own kept/index.d.ts", "gone", "gone", "gone", "own kept/data.json", "own kept/plain.js", "own kept/plain.js", "own kept/package.json"]);
    expect(names(task, "@scope/tool", "@scope/tool/sub", "@scope/tool/data.json")).toEqual(["own @scope/tool/index.d.ts", "gone", "own @scope/tool/data.json"]);
    expect(names(without, "kept", "kept/index", "kept/legacy", "kept/legacy.js", "@scope/tool", "beside", "mapped/sub")).toEqual(Array(7).fill("gone"));
    // Another task finds what it found before.
    expect(names(other, "kept", "kept/legacy", "kept/lib", "kept/data.json", "kept/plain")).toEqual(["kept/index.d.ts", "kept/legacy.d.ts", "kept/lib/index.d.ts", "kept/data.json", "kept/plain.js"]);
  }
  expect([version(task, "kept/legacy"), version(without, "kept"), version(other, "kept")]).toEqual(["MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "kept 1.0.0"]);
});

test("a script that runs with an installation does not find what the change left out", async () => {
  const repo = project(), task = checkout(repo), bin = join(repo, "node_modules/.bin/old-tool"), found: string[] = [];
  put(repo, { "node_modules/.bin/old-tool": "#!/bin/sh\necho wrong\n" });
  chmodSync(bin, 0o755);
  put(repo, { "node_modules/old/index.d.ts": "export {}" });
  const typed: string[] = [], programs = (cwd: string): string => { const paths: string[] = []; for (let at = cwd; at.startsWith(repo); at = dirname(at)) paths.push(join(at, "node_modules/.bin")); return paths.join(":"); };
  const looking = (dir: string) => provide(repo, dir, installer(repo, (cwd) => { install(cwd);
    typed.push(relative(repo, ts.resolveModuleName("old", join(cwd, "use.ts"), { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext }, ts.sys).resolvedModule?.resolvedFileName ?? "").replace(/.*noindex\/[^/]*/, "installation"));
    const ran = spawnSync("sh", ["-c", "old-tool"], { cwd, encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${programs(cwd)}:${process.env.PATH}` } });
    typed.push(`${ran.status} ${ran.stderr.trim()}`);
    found.push(version(cwd, "old"), version(cwd, "kept"), spawnSync("npm", ["exec", "--offline", "--no", "--", "old-tool"], { cwd, encoding: "utf8" }).stdout.trim()); return {}; }));
  commit(task, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  await looking(task);
  expect(found).toEqual(["MODULE_NOT_FOUND", "kept 2.0.0", ""]);
  const refused = ["installation/node_modules/old/gone.d.ts", "127 old-tool: command not found: no package of this change has it"];
  expect(typed).toEqual(refused);
  // What stands there for the first change does not lead back to the one of the second.
  const second = checkout(repo, "second", "main");
  commit(second, { "package.json": json({ ...APP, dependencies: { kept: "3.0.0" } }) });
  typed.length = 0;
  await looking(second);
  expect([existsSync(join(repo, ".tickmarkr/node_modules/.bin/old-tool")), typed]).toEqual([true, refused]);
  // What a project in a folder of its own takes from the project around it is still there.
  put(repo, { "site/package.json": json({ name: "site", dependencies: { kept: "1.0.0" } }), "site/package-lock.json": "{}" });
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "site", "--no-gpg-sign"); install(join(repo, "site"));
  const nested = checkout(repo, "nested", "main");
  commit(nested, { "site/package.json": json({ name: "site", dependencies: { kept: "3.0.0" } }) });
  found.length = 0;
  await looking(nested);
  expect(found.slice(0, 2)).toEqual(["old 1.0.0", "kept 3.0.0"]);
});

test.each(["package.json", "packages/web/package.json"])("a script that runs first finds the program of a package that the change names in %s, until that is installed", async (manifest) => {
  // npm puts what a package of a workspace needs into the first folder.
  const app = { ...APP, workspaces: ["packages/*"] }, repo = project({ ...FILES, "package.json": json(app), "packages/web/package.json": json({ name: "web" }) }), task = checkout(repo), said: string[] = [];
  put(repo, { "node_modules/kept/package.json": json({ name: "kept", version: "1.0.0", main: "index.js", bin: { "kept-tool": "tool.sh" } }), "node_modules/.bin/kept-tool": "#!/bin/sh\necho \"main $1\"\n" });
  chmodSync(join(repo, "node_modules/.bin/kept-tool"), 0o755);
  // Another change took the package away, and what stands in its place must not be asked.
  put(repo, { ".tickmarkr/node_modules/.bin/kept-tool": "#!/bin/sh\n# tickmarkr: no package\necho wrong\n" });
  chmodSync(join(repo, ".tickmarkr/node_modules/.bin/kept-tool"), 0o755);
  commit(task, { "package.json": json({ ...app, dependencies: {} }), [manifest]: json({ ...(manifest === "package.json" ? app : { name: "web" }), dependencies: { kept: "2.0.0" } }) });
  expect((await provide(repo, task, installer(repo, (cwd) => {
    const PATH = [join(cwd, "node_modules/.bin"), join(cwd, "../node_modules/.bin"), join(repo, ".tickmarkr/node_modules/.bin"), join(repo, "node_modules/.bin"), process.env.PATH].join(":");
    const ask = (): void => { const { status, stdout } = spawnSync("sh", ["-c", "kept-tool 'a b'"], { cwd, encoding: "utf8", env: { ...process.env, PATH }, timeout: 20_000 }); said.push(`${status} ${stdout.trim()}`); };
    ask();
    install(cwd); // the new version has no such program
    ask();
    return {};
  }))).ok).toBe(true);
  expect(said).toEqual(["0 main a b", "127 "]);
});

test("a pnpm workspace needs no package.json above its packages", async () => {
  const web = (version: string): Record<string, string> => ({ "apps/web/package.json": json({ name: "web", dependencies: { kept: version } }) }), give = (cwd: string): void => { install(join(cwd, "apps/web")); put(cwd, { "node_modules/.modules.yaml": "" }); };
  const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n.tickmarkr/\n", "pnpm-workspace.yaml": "packages:\n  - apps/*\n", ...web("1.0.0") })), ran = installer(repo, (cwd) => { give(cwd); return {}; });
  give(repo);
  const task = checkout(repo), other = checkout(repo, "other", "main");
  commit(task, web("2.0.0"));
  expect([await provide(repo, task, ran), await provide(repo, other, ran)]).toMatchObject([{ ok: true }, { ok: true }]);
  expect(ran.ran.map(({ command, cwd }) => [command, cwd.endsWith("/checkout")])).toEqual([["pnpm install --no-frozen-lockfile --prod=false", true]]);
  expect([task, other].map((dir) => version(join(dir, "apps/web"), "kept"))).toEqual(["kept 2.0.0", "kept 1.0.0"]);
});

test("a script that sets up Git does it for the installation only, and finds its commit and its versions there", async () => {
  const repo = project(), task = checkout(repo), said: string[] = [];
  git(repo, "tag", "v7.0.0"); git(repo, "config", "core.autocrlf", "true"); git(repo, "config", "core.hooksPath", ".husky"); git(repo, "remote", "add", "origin", "https://example.invalid/app.git");
  const config = readFileSync(join(repo, ".git/config"), "utf8"), head = git(repo, "rev-parse", "HEAD");
  commit(task, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  const hooks = readdirSync(join(repo, ".git/hooks"));
  expect((await provide(repo, task, installer(repo, (cwd) => {
    install(cwd);
    git(cwd, "config", "core.hooksPath", ".githooks"); git(cwd, "config", "--local", "user.name", "Somebody");
    writeFileSync(join(cwd, git(cwd, "rev-parse", "--git-path", "pre-commit")), "exit 1");
    // The settings of the project hold there as well.
    said.push(git(cwd, "rev-parse", "HEAD"), git(cwd, "describe", "--tags", "HEAD~1"), git(cwd, "rev-parse", "--show-toplevel"), git(cwd, "remote", "get-url", "origin"), String(readFileSync(join(cwd, ".gitignore"), "utf8").includes("\r\n")));
    return {};
  }))).ok).toBe(true);
  expect(said).toEqual([git(task, "rev-parse", "HEAD"), "v7.0.0", expect.stringContaining("/installs.noindex/"), "https://example.invalid/app.git", "true"]);
  // A Git hook that starts tickmarkr names the repository that it means.
  const second = checkout(repo, "second", "HEAD");
  commit(second, { "package.json": json({ ...APP, dependencies: { kept: "3.0.0" } }) });
  const ran = installer(repo), commands: string[] = [];
  vi.stubEnv("GIT_DIR", join(repo, ".git")); vi.stubEnv("GIT_WORK_TREE", repo);
  const given = await provide(repo, second, { ...ran, run: (command, cwd) => { commands.push(command); return ran.run(command, cwd); } });
  vi.unstubAllEnvs();
  expect([given.ok, version(second, "kept"), commands.every((one) => one.includes("-u GIT_DIR ") && one.includes("-u GIT_WORK_TREE "))]).toEqual([true, "kept 3.0.0", true]);
  expect([readFileSync(join(repo, ".git/config"), "utf8"), readdirSync(join(repo, ".git/hooks")), git(repo, "worktree", "list").split("\n").length, version(task, "kept"), git(repo, "rev-parse", "HEAD"), git(repo, "status", "--porcelain")]).toEqual([config, hooks, 3, "kept 2.0.0", head, ""]);
});

test("only a change to what names the packages can be at fault when they cannot be installed", () => {
  const repo = project({ ...FILES, "packages/a/package.json": "{}", "patches/x.patch": "a" }), base = git(repo, "rev-parse", "HEAD"), task = checkout(repo);
  commit(task, { "src/new.ts": "export {}" });
  expect(namesOthers(task, base)).toBe(false);
  for (const [i, files] of [{ "packages/a/package.json": "{ }" }, { "package-lock.json": "{}" }, { "patches/x.patch": "b" }, { ".npmrc": "x=y" }].entries()) {
    const other = checkout(repo, `other-${i}`);
    commit(other, files);
    expect([files, namesOthers(other, base)]).toEqual([files, true]);
  }
});

test("in a monorepo each package gets what it names and those of the project as they are in the worktree, and a project inside it is installed by itself", async () => {
  const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n.tickmarkr/\n", "package.json": json({ private: true, workspaces: ["packages/*"] }), "packages/core/package.json": json({ name: "core", main: "index.js" }), "packages/core/index.js": "module.exports = __dirname;\n",
    "packages/app/package.json": json({ name: "app", dependencies: { core: "*", old: "1.0.0" } }), "site/package.json": json({ name: "site", dependencies: { old: "1.0.0" } }), "site/package-lock.json": "{}" }));
  install(repo); install(join(repo, "site"));
  git(repo, "checkout", "-q", ".");
  const task = checkout(repo), app = join(task, "packages/app"), site = join(task, "site"), runs = installer(repo);
  commit(task, { "packages/app/package.json": json({ name: "app", dependencies: { core: "*", added: "1.0.0" } }) });
  expect(await provide(repo, task, runs)).toMatchObject({ ok: true, installation: { commands: ["npm install --include=dev --no-audit --no-fund"] } });
  expect([version(app, "added"), version(app, "old"), version(app, "core"), version(site, "old")]).toEqual(["added 1.0.0", "MODULE_NOT_FOUND", join(task, "packages/core"), "old 1.0.0"]);
  expect(dependencyLinkRefusal(task)).toBeUndefined();

  git(task, "checkout", "-q", "--detach", git(repo, "rev-parse", "HEAD"));
  commit(task, { "site/package.json": json({ name: "site", dependencies: { old: "2.0.0" } }) });
  expect(await provide(repo, task, runs)).toMatchObject({ ok: true, installation: { commands: ["npm install --include=dev --no-audit --no-fund (in site)"], lockfiles: ["site/package-lock.json"] } });
  expect([runs.ran.at(-1)!.cwd.endsWith("/checkout/site"), version(site, "old"), version(app, "old"), version(app, "core")]).toEqual([true, "old 2.0.0", "old 1.0.0", join(task, "packages/core")]);
});

test("what stops the work stops its installation too, also in the final check, and nothing is left", async () => {
  const repo = project(), task = checkout(repo), other = checkout(repo, "other"), files = { "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) }, pids: number[] = [];
  commit(task, files);
  git(other, "checkout", "-q", "--detach", git(task, "rev-parse", "HEAD"));
  installs("setInterval(() => {}, 1000)", (pid) => pids.push(pid));
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const start of [(signal: AbortSignal) => provide(repo, task, installerOf(repo, undefined, signal)), (signal: AbortSignal) => openVerificationCheckout(repo, git(task, "rev-parse", "HEAD"), () => {}, undefined, signal)]) {
    const stop = new AbortController(), reason = new Error("stopped by SIGTERM"), before = pids.length, work = start(stop.signal), ended = expect(work).rejects.toBe(reason);
    await vi.waitFor(() => expect(pids.length).toBe(before + 1), { timeout: 20_000 });
    // Another one waits for the same installation, and makes it when the first is stopped.
    const runs = installer(repo), second = provide(repo, other, runs);
    stop.abort(reason);
    await ended;
    expect([alive(pids.at(-1)!), (await second).ok, version(other, "added")]).toEqual([false, true, "added 1.0.0"]);
    git(other, "checkout", "-q", "--detach", "main");
    await provide(repo, other, runs);
    await removeInstallations(repo, installsOf(repo));
    expect(readdirSync(installsOf(repo))).toEqual([]);
    git(other, "checkout", "-q", "--detach", git(task, "rev-parse", "HEAD"));
  }
}, 60_000);

test("a package beside the project and settings that Git does not have are found, and the settings are not copied", async () => {
  const above = realpathSync(makeTestTempDir("beside-")), repo = join(above, "group/app");
  put(above, { "lib/package.json": "{}", "group/near/package.json": "{}", "group/app/package.json": json(APP), "group/app/.gitignore": "node_modules\n.tickmarkr/\n.npmrc\n" });
  git(repo, "init", "-q", "-b", "main"); for (const [key, value] of [["user.name", "x"], ["user.email", "x@example.com"]] as const) git(repo, "config", key, value);
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "base", "--no-gpg-sign");
  put(repo, { ".npmrc": "//registry.example/:_authToken=secret\n", "node_modules/.package-lock.json": "{}" });
  const task = checkout(repo);
  commit(task, { "package.json": json({ ...APP, dependencies: { lib: "file:../../lib", near: "link:../near" } }) });
  const seen: unknown[] = [];
  expect((await provide(repo, task, installer(repo, (cwd) => { seen.push(...["../../lib", "../near", ".npmrc"].map((path) => realpathSync(join(cwd, path))), lstatSync(join(cwd, ".npmrc")).isSymbolicLink()); return {}; }))).ok).toBe(true);
  expect(seen).toEqual([join(above, "lib"), join(above, "group/near"), join(repo, ".npmrc"), true]);
  // They are the same for every checkout, so they ask for nothing by themselves.
  const release = checkout(repo, "release"), runs = installer(repo, () => ({}));
  commit(release, { "package.json": json({ ...APP, version: "2.0.0", scripts: { build: "true" } }) });
  expect([await provide(repo, release, runs), runs.ran]).toEqual([{ ok: true }, []]);
  // With another registry the same packages are installed again.
  await provide(repo, task, runs);
  put(repo, { ".npmrc": "//registry.example/:_authToken=secret\nregistry=https://registry.example/\n" });
  await provide(repo, task, runs);
  await provide(repo, task, runs);
  expect(runs.ran).toHaveLength(1);
});

test("a lockfile is behind when a package that was there already becomes one of the project's own", async () => {
  const lock = { ...LOCK, packages: { ...LOCK.packages, "node_modules/deep": { version: "1.0.0" } } }, repo = project({ ...FILES, "package-lock.json": json(lock) }), task = checkout(repo), package_ = json({ ...APP, dependencies: { ...APP.dependencies, deep: "1.0.0" } });
  commit(task, { "package.json": package_ });
  expect(await provide(repo, task, installer(repo))).toMatchObject({ installation: { lockfiles: ["package-lock.json"] } });
  commit(task, { "package-lock.json": json({ ...lock, packages: { ...lock.packages, "": { ...lock.packages[""], dependencies: { ...APP.dependencies, deep: "1.0.0" } } } }) });
  expect(await provide(repo, task, installer(repo))).toMatchObject({ installation: { lockfiles: [] } });
});

test("a lockfile that is deleted without a commit does not decide, and one that Git ignores does", async () => {
  const repo = project({ ...FILES, "site/package.json": json({ name: "site", dependencies: { kept: "1.0.0" } }), "site/package-lock.json": "{}" }), task = checkout(repo), seen: string[][] = [];
  const looking = installer(repo, (cwd) => { seen.push(["package-lock.json"].filter((file) => existsSync(join(cwd, file)))); install(cwd); return {}; });
  put(task, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  rmSync(join(task, "package-lock.json"));
  await provide(repo, task, looking);
  git(task, "commit", "-qam", "both", "--no-gpg-sign");
  expect([await provide(repo, task, looking), seen]).toMatchObject([{ installation: { reused: true, lockfiles: [] } }, [[]]]);
  // A project inside the project that loses its lockfile still has packages of its own.
  install(join(repo, "site"));
  git(repo, "checkout", "-q", ".");
  const nested = checkout(repo, "nested");
  git(nested, "rm", "-q", "site/package-lock.json");
  commit(nested, { "site/package.json": json({ name: "site", dependencies: { kept: "3.0.0" } }) });
  expect((await provide(repo, nested, installer(repo))).ok).toBe(true);
  expect([version(join(nested, "site"), "kept"), version(nested, "kept")]).toEqual(["kept 3.0.0", "kept 1.0.0"]);

  const ignoring = project({ ".gitignore": "node_modules\n.tickmarkr/\npackage-lock.json\n", "package.json": json(APP) }), second = checkout(ignoring);
  put(ignoring, { "package-lock.json": json(LOCK) });
  commit(second, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  seen.length = 0;
  expect([await provide(ignoring, second, { ...looking, place: installsOf(ignoring) }), seen]).toMatchObject([{ installation: { lockfiles: [] } }, [["package-lock.json"]]]);
});

test("what a package manager says is told without the access to a registry", async () => {
  const repo = project(), task = checkout(repo);
  commit(task, { "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) });
  const failed = await provide(repo, task, installer(repo, () => ({ code: 1, stderr: "npm error 404 https://demoToken123@git.example/x and https://demo:demoPass456@registry.example/added\nnpm error Bearer demoBearer789" })));
  expect(failed).toMatchObject({ ok: false, cause: "change" });
  expect(JSON.stringify(failed)).not.toMatch(/demoToken123|demoPass456|demoBearer789/);
  expect(JSON.stringify(failed)).toContain("registry.example/added");
  // Also where only the end of a long line is told.
  const long = await provide(repo, task, installer(repo, () => ({ code: 1, stderr: `npm error 404 ${"x".repeat(200)} https://demo:${"s3cr3tPart".repeat(300)}@registry.example/added ${"y".repeat(200)}` })));
  expect(JSON.stringify(long)).not.toContain("s3cr3tPart");
  const signed = await provide(repo, task, installer(repo, () => ({ code: 1, stderr: "npm error 404 Not Found - GET https://files.example/added.tgz?sv=2026-01-01&sig=s3cr3tPart%3D\n//registry.example/:_authToken=s3cr3tPart" })));
  expect([JSON.stringify(signed).includes("s3cr3tPart"), JSON.stringify(signed).includes("https://files.example/added.tgz?")]).toEqual([false, true]);
  // The name of a package says nothing about the registry.
  expect(await provide(repo, task, installer(repo, () => ({ code: 1, stderr: "npm error 404 Not Found - GET https://registry.example/certificate-forbidden-helper" })))).toMatchObject({ ok: false, cause: "change" });
});

test("no installation goes while a checkout takes it", async () => {
  const repo = project(), base = checkout(repo, "base"), place = installsOf(repo), wrong: unknown[] = [];
  // Some checkouts of others are broken. That is no reason to stop.
  symlinkSync(join(repo, "nowhere"), join(checkout(repo, "broken"), "node_modules"));
  const states = [1, 2, 3].map((n) => { commit(base, { "package.json": json({ ...APP, dependencies: { kept: `${n}.1.0` } }) }); return git(base, "rev-parse", "HEAD"); });
  await Promise.all([0, 1, 2].map(async (task) => {
    const dir = checkout(repo, `task-${task}`);
    for (let round = 0; round < 4; round++) {
      const at = (task + round) % 3;
      git(dir, "checkout", "-q", "--detach", states[at]!);
      const [given] = await Promise.all([provide(repo, dir, installer(repo)), removeInstallations(repo, place)]);
      if (!given.ok || version(dir, "kept") !== `kept ${at + 1}.1.0`) wrong.push([task, round, given, version(dir, "kept")]);
    }
  }));
  expect(wrong).toEqual([]);
  // Another process is about to delete this one, so nobody takes it.
  const [entry] = readdirSync(place), runs = installer(repo), key = (JSON.parse(readFileSync(join(place, entry!, "done.json"), "utf8")) as { dir: string }).dir;
  writeFileSync(join(place, entry!, "leaving"), "");
  const last = checkout(repo, "last", git(key, "rev-parse", "HEAD"));
  expect([(await provide(repo, last, runs)).ok, runs.ran.length]).toEqual([true, 1]);
}, 60_000);

test("an installation goes once no checkout uses it, also one that a stopped process left, and tickmarkr clean shows and removes it", async () => {
  const repo = project(), place = installsOf(repo), entries = (): string[] => readdirSync(place);
  const make = async (name: string): Promise<string> => { const dir = checkout(repo, name); commit(dir, { "package.json": json({ ...APP, dependencies: { [name]: "1.0.0" } }) }); await provide(repo, dir, installer(repo)); return dir; };
  const [one, two] = [await make("one"), await make("two")];
  await removeInstallations(repo, place);
  expect(entries()).toHaveLength(2);
  await removeWorktree(repo, one);
  expect(unusedInstallations(repo, place)).toHaveLength(1);
  const preview = JSON.parse((await clean(["--json"], repo)).out) as { items: { kind: string; action: string; bytes: number }[] };
  expect(preview.items.filter((item) => item.kind === "installation")).toMatchObject([{ action: "remove" }]);
  expect((await clean(["--apply"], repo)).code).toBe(0);
  expect([entries().length, version(two, "two")]).toEqual([1, "two 1.0.0"]);

  // In the middle of its work, once with a process that is alive and once without.
  const half = join(place, "0123456789abcdef-012345"), other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  git(repo, "worktree", "add", "-q", "--detach", join(half, ".up/checkout"), "HEAD");
  writeFileSync(join(half, `used-${other.pid}`), "");
  await removeInstallations(repo, place);
  expect(entries()).toHaveLength(2);
  // Another process deletes it already: this one leaves it alone.
  rmSync(join(half, `used-${other.pid}`));
  writeFileSync(join(half, "leaving"), String(other.pid));
  expect([unusedInstallations(repo, place), await removeInstallation(repo, place, half)]).toEqual([[], false]);
  await new Promise((resolve) => { other.once("exit", resolve); other.kill(); });
  // Stopped in the middle, so somebody else ends it, and only one of two that want to.
  expect((await Promise.all([1, 2].map(() => removeInstallation(repo, place, half)))).sort()).toEqual([false, true]);
  await Promise.all([1, 2, 3].map(() => removeInstallations(repo, place)));
  expect([entries().length, git(repo, "worktree", "list").split("\n").length]).toEqual([1, 3]);
});

test("the real npm, without a network, installs what a change names from the project's own files", async () => {
  const dir = realpathSync(makeTestTempDir("real-npm-")), cache = join(dir, "cache"), env = { ...process.env, npm_config_offline: "true", npm_config_cache: cache, npm_config_userconfig: join(dir, "npmrc") };
  writeFileSync(env.npm_config_userconfig, "");
  const npm = (cwd: string, command: string): string => execFileSync("bash", ["-c", command], { cwd, env, encoding: "utf8", stdio: "pipe" });
  const pack = (name: string): Record<string, string> => { const at = join(dir, name); put(at, { "package.json": json({ name, version: "1.0.0", main: "index.js" }), "index.js": `module.exports = ${JSON.stringify(`${name} 1.0.0`)};\n` }); npm(at, "npm pack --silent"); return { [name]: `file:vendor/${name}-1.0.0.tgz` }; };
  const kept = pack("kept"), added = pack("added"), repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n.tickmarkr/\n", "package.json": json({ name: "app", version: "1.0.0", dependencies: kept }) }));
  mkdirSync(join(repo, "vendor"));
  for (const name of ["kept", "added"]) execFileSync("cp", [join(dir, name, `${name}-1.0.0.tgz`), join(repo, "vendor")]);
  npm(repo, "npm install --no-audit --no-fund");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "installed", "--no-gpg-sign");
  const before = all(repo), task = checkout(repo);
  commit(task, { "package.json": json({ name: "app", version: "1.0.0", dependencies: { ...kept, ...added } }) });
  const given = await provide(repo, task, { place: installsOf(repo), run: async (command, cwd) => ({ code: 0, stdout: npm(cwd, command), stderr: "" }) });
  expect(given).toMatchObject({ ok: true, installation: { lockfiles: ["package-lock.json"] } });
  expect([version(task, "kept"), version(task, "added"), version(repo, "added")]).toEqual(["kept 1.0.0", "added 1.0.0", "MODULE_NOT_FOUND"]);
  expect([all(repo), git(repo, "status", "--porcelain"), git(task, "status", "--porcelain")]).toEqual([before, "", ""]);
}, 60_000);

/** A run whose worker writes these files, one after another for each attempt. */
function running(attempts: Record<string, string>[], build: string, tasks = [T("T1")]) {
  const fixture = setupRepo(tasks, { tasks: { T1: attempts.map((files) => ({ shell: `node -e ${shq(`const fs=require('node:fs');for (const [path, text] of Object.entries(${JSON.stringify(files)})) fs.writeFileSync(path, text);`)} && ${COMMIT} packages`, result: { ok: true, summary: "packages" } })) } }, `gates:\n  build: ${JSON.stringify(build)}\n`);
  put(fixture.repo, { "package.json": json(APP), "package-lock.json": json(LOCK) });
  git(fixture.repo, "add", "package.json", "package-lock.json"); git(fixture.repo, "commit", "-qm", "project", "--no-gpg-sign");
  install(fixture.repo);
  git(fixture.repo, "checkout", "-q", "package-lock.json");
  return fixture;
}
/** Installs without a network, and counts. */
function installs(code = "", started?: (pid: number) => void): { command: string; cwd: string }[] {
  const ran: { command: string; cwd: string }[] = [];
  setSpawnForTests(((file: string, args: string[], options: SpawnOptions) => {
    if (!args[1]?.includes(" npm install ")) return spawn(file, args, options);
    ran.push({ command: args[1], cwd: String(options.cwd) });
    const child = spawn(process.execPath, ["-e", code || INSTALL], options);
    started?.(child.pid!);
    return child;
  }) as typeof spawn);
  return ran;
}

test("a run merges a task that adds a package, says what to do after the merge, and leaves the main checkout alone", async () => {
  const { repo, fake } = running([{ "package.json": json({ ...APP, dependencies: { kept: "1.0.0", added: "1.0.0" } }) }], "node -e \"require('added')\""), before = all(repo), ran = installs();
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-added" });
  expect(summary).toMatchObject({ done: ["T1"], packages: { install: ["npm install"], lockfiles: ["package-lock.json"] } });
  expect(formatSummary(summary)).toContain("packages changed: after the merge run `npm install` and commit package-lock.json, which the work did not bring up to date");
  expect([new Set(ran.map(({ cwd }) => cwd.includes("/.tickmarkr/installs.noindex/"))), all(repo), git(repo, "status", "--porcelain", "package.json", "package-lock.json")]).toEqual([new Set([true]), before, ""]);
  expect(Journal.open(repo, "run-added").read().filter((event) => event.event === "dependency-install" && event.data.stage === "gates").map((event) => event.data)).toMatchObject([{ ok: true, commands: ["npm install --include=dev --no-audit --no-fund"] }]);
  expect(existsSync(installsOf(repo)) ? readdirSync(installsOf(repo)) : []).toEqual([]);
}, 60_000);

test("a package that cannot be installed is told to the worker, and its next attempt is merged", async () => {
  const wrong = { "package.json": json({ ...APP, dependencies: { added: "0.0.0" } }) }, right = { "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) };
  const { repo, fake } = running([wrong, right], "node -e \"require('added')\"");
  installs();
  expect((await runDaemon(repo, { adapters: [fake], runId: "run-wrong" })).done).toEqual(["T1"]);
  const events = Journal.open(repo, "run-wrong").read();
  expect(events.filter((event) => event.event === "gate-result" && event.data.gate === "build").map((event) => event.data)).toMatchObject([
    { pass: false, details: expect.stringContaining("No matching version found for added") }, { pass: true }]);
  expect(readFileSync(join(repo, ".tickmarkr/runs/run-wrong/prompts/T1-a1.md"), "utf8")).toContain("No matching version found for added");
}, 60_000);

test("a run tells what its merged work needs, not what an attempt tried", async () => {
  const { repo, fake } = running([{ "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }), "fail.txt": "x" }, { "package.json": json(APP), "fail.txt": "" }], "node -e \"const fs=require('fs');process.exit(fs.existsSync('fail.txt') && fs.readFileSync('fail.txt','utf8') ? 1 : 0)\"");
  const ran = installs(), summary = await runDaemon(repo, { adapters: [fake], runId: "run-back" });
  expect([summary.done, summary.packages, ran.length]).toEqual([["T1"], undefined, 1]);
}, 60_000);

test.each(["ENOTFOUND", "ERESOLVE"])("a task that starts from merged work whose packages cannot be installed (%s) waits before its worker does anything", async (code) => {
  const files = { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) }, flag = join(makeTestTempDir("offline-"), "flag");
  const { repo, fake } = running([files], "true", [T("T1"), T("T2", { deps: ["T1"] })]);
  installs(`if (require("fs").existsSync(${JSON.stringify(flag)})) { console.error("npm error code ${code}"); process.exit(1); } ${INSTALL}`);
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-later", narrate: (event) => {
    if (event.event !== "worktree-removed" && event.event !== "task-done") return;
    writeFileSync(flag, "");
    rmSync(installsOf(repo), { recursive: true, force: true });
  } });
  const events = Journal.open(repo, "run-later").read().filter((event) => event.taskId === "T2");
  expect([summary.done, summary.human, events.some((event) => event.event === "worker-launch")]).toEqual([["T1"], ["T2"], false]);
  expect(events.find((event) => event.event === "task-human")!.data).toMatchObject({ kind: "infra", reason: expect.stringContaining(code) });
}, 60_000);

test("without a network the task waits for the operator, with its work", async () => {
  const { repo, fake } = running([{ "package.json": json({ ...APP, dependencies: { added: "1.0.0" } }) }], "true");
  installs("console.error('npm error code ENOTFOUND'); process.exit(1)");
  expect(await runDaemon(repo, { adapters: [fake], runId: "run-offline" })).toMatchObject({ human: ["T1"], done: [], failed: [] });
  const [parked] = Journal.open(repo, "run-offline").read().filter((event) => event.event === "task-human");
  expect(parked!.data).toMatchObject({ kind: "infra", reason: expect.stringMatching(/for a reason outside the task: npm install.*ENOTFOUND.*release with/s) });
}, 60_000);

test("verify measures the base with the packages of the base, so what an upgrade breaks is not called an old failure", async () => {
  const repo = project({ ...FILES, "check.cjs": "if (require('kept') !== 'kept 1.0.0') { console.error('AssertionError: ' + require('kept')); process.exit(1); }\n" });
  put(repo, { ".tickmarkr/config.yaml": "gates:\n  build: node check.cjs\n  noTests: true\n" });
  git(repo, "checkout", "-q", "-b", "feature");
  commit(repo, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  install(repo);
  git(repo, "checkout", "-q", ".");
  const said = vi.spyOn(console, "error").mockImplementation(() => {}), check = () => verify(["--base", "main", "--no-review", "--no-acceptance"], repo), ran = installs();
  const upgraded = await check();
  expect([upgraded.code !== 0, upgraded.out.includes("AssertionError: kept 2.0.0"), ran.length]).toEqual([true, true, 1]);
  expect(version(repo, "kept")).toBe("kept 2.0.0");
  // What failed before with its own packages is still an old failure.
  const old = "if (require('kept') !== 'kept 2.0.0') { console.error('AssertionError: old'); process.exit(1); }\n";
  git(repo, "checkout", "-q", "main");
  commit(repo, { "check.cjs": "console.error('AssertionError: old'); process.exit(1);\n" });
  git(repo, "checkout", "-q", "-b", "second");
  commit(repo, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }), "check.cjs": `${old}console.error('AssertionError: old'); process.exit(1);\n` });
  expect(await check()).toMatchObject({ code: 0 });
  commit(repo, { "check.cjs": "console.error('AssertionError: old'); console.error('AssertionError: another'); process.exit(1);\n" });
  expect((await check()).code).not.toBe(0);
  // Without a network, as before, and it says so.
  const other = project({ ...FILES, "check.cjs": "" });
  put(other, { ".tickmarkr/config.yaml": "gates:\n  build: node check.cjs\n  noTests: true\n" });
  git(other, "checkout", "-q", "-b", "feature");
  commit(other, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0" } }) });
  installs("console.error('npm error code ENOTFOUND'); process.exit(1)");
  expect((await verify(["--base", "main", "--no-review", "--no-acceptance"], other)).code).toBe(0);
  expect(said.mock.calls.flat().join("\n")).toMatch(/names cannot be installed, so its tests run with those of this checkout.*ENOTFOUND/s);
}, 60_000);

/** Somebody pulled `kept` 2.0.0 and did not install it. */
const pulled = (repo: string): void => { commit(repo, { "package.json": json({ ...APP, dependencies: { kept: "2.0.0", old: "1.0.0" } }), "package-lock.json": json(LOCK).replaceAll('"kept": "1.0.0"', '"kept": "2.0.0"').replace(/("node_modules\/kept": \{\s*"version": )"1.0.0"/, '$1"2.0.0"') }, "pulled"); };

test("a checkout does not get old packages of a main checkout where somebody pulled and did not install", async () => {
  const repo = project();
  expect(outdatedIn(repo)).toBeUndefined();
  pulled(repo);
  const before = all(repo), task = checkout(repo), other = checkout(repo, "other"), ran = installer(repo);
  expect(outdatedIn(repo)).toMatchObject({ command: "npm install", old: { lockfile: "package-lock.json", name: "kept", installed: "1.0.0", named: "2.0.0", others: 0 } });
  expect([await provide(repo, task, ran), await provide(repo, other, ran)]).toMatchObject([{ ok: true, installation: { reused: false } }, { ok: true, installation: { reused: true } }]);
  expect([version(task, "kept"), version(other, "kept"), version(repo, "kept"), ran.ran.length, all(repo)]).toEqual(["kept 2.0.0", "kept 2.0.0", "kept 1.0.0", 1, before]);
  expect(await owedFor(repo, "HEAD")).toEqual({ install: ["npm install"] });
  // What cannot be installed is tried once for all that wait for it, and again for the next one.
  const failing = installer(repo, () => ({ code: 1, stderr: "npm error code ENOTFOUND" })), tasks = [task, other, checkout(repo, "third")];
  for (const dir of tasks) rmSync(join(dir, "node_modules"), { recursive: true, force: true });
  await removeInstallations(repo, installsOf(repo));
  expect(await Promise.all(tasks.map((dir) => provide(repo, dir, failing)))).toMatchObject(tasks.map(() => ({ ok: false, cause: "environment" })));
  expect(failing.ran).toHaveLength(1);
  // Once it is installed, nobody pays for it any more.
  install(repo); git(repo, "checkout", "-q", ".");
  expect([outdatedIn(repo), await provide(repo, task, ran), ran.ran.length, givenIn(join(task, "node_modules"))?.from]).toEqual([undefined, { ok: true }, 1, join(repo, "node_modules")]);
});

test("a folder that Yarn and Bun install as a copy has its packages beside the copy, and is not looked at", () => {
  for (const lock of ["yarn.lock", "bun.lock"]) {
    const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n", "package.json": json({ name: "app", dependencies: { lib: "file:./lib", c: "^2.0.0" } }), "lib/package.json": json({ name: "lib", version: "1.0.0", dependencies: { c: "^1.0.0" } }),
      [lock]: lock === "yarn.lock" ? `# yarn lockfile v1\n\n\nc@^1.0.0:\n  version "1.0.0"\n\nc@^2.0.0:\n  version "2.0.0"\n\n"lib@file:./lib":\n  version "1.0.0"\n` : `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "app",\n      "dependencies": {\n        "c": "^2.0.0",\n        "lib": "file:./lib",\n      },\n    },\n  },\n  "packages": {\n    "c": ["c@2.0.0", "", {}, ""],\n    "lib/c": ["c@1.0.0", "", {}, ""],\n  }\n}\n` }));
    put(repo, { "node_modules/c/package.json": json({ version: "2.0.0" }), "node_modules/lib/package.json": json({ version: "1.0.0" }), "node_modules/lib/node_modules/c/package.json": json({ version: "1.0.0" }) });
    expect(outdatedIn(repo)).toBeUndefined();
    put(repo, { "node_modules/c/package.json": json({ version: "2.0.0-rc.1" }) });
    expect(outdatedIn(repo)?.old).toMatchObject({ name: "c", installed: "2.0.0-rc.1", named: "2.0.0" });
  }
});

test("a run in such a checkout tests its tasks with the packages that are named, and forgives nothing that fails with the old ones", async () => {
  const check = "if (require('kept') !== 'kept 2.0.0' || require('node:fs').existsSync('broken')) { console.error('AssertionError: wrong'); process.exit(1); }\n";
  const { repo, fake } = running([{ broken: "" }, { broken: "" }, { broken: "" }], "node check.cjs");
  commit(repo, { ".gitignore": "node_modules\n.tickmarkr/\n", "check.cjs": check }); pulled(repo);
  const said = vi.spyOn(console, "error").mockImplementation(() => {}), before = all(repo);
  installs();
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-pulled" });
  const events = Journal.open(repo, "run-pulled").read();
  expect(summary.done).toEqual([]);
  expect(events.find((event) => event.event === "outdated-packages")!.data).toMatchObject({ name: "kept", installed: "1.0.0", named: "2.0.0", command: "npm install" });
  expect(said.mock.calls.flat().join("\n")).toContain("package-lock.json names: kept is installed in 1.0.0, and 2.0.0 is named. The tasks get their own, and a failure from before this run counts as new. Run npm install, best before a new run");
  expect(JSON.parse(readFileSync(join(repo, ".tickmarkr/runs/run-pulled/baseline.json"), "utf8")).commands.build).toMatchObject({ replacedPackages: "outdated package-lock.json", fingerprints: [] });
  expect(all(repo)).toEqual(before);
}, 60_000);

test("such a run waits where the packages cannot be had, ends well where they can, and goes on after a stop", async () => {
  const good = { "note.txt": "x" }, files = { ".gitignore": "node_modules\n.tickmarkr/\n", "check.cjs": "if (require('kept') !== 'kept 2.0.0') { console.error('AssertionError: ' + require('kept')); process.exit(1); }\n" };
  const { repo, fake } = running([good, good, good], "node check.cjs");
  commit(repo, files); pulled(repo);
  vi.spyOn(console, "error").mockImplementation(() => {});
  installs("console.error('npm error code ENOTFOUND'); process.exit(1)");
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-old" });
  expect([summary.done, summary.human, summary.failed]).toEqual([[], ["T1"], []]);
  expect(Journal.open(repo, "run-old").read().find((event) => event.event === "task-human")!.data).toMatchObject({ kind: "infra", reason: expect.stringContaining("ENOTFOUND") });
  // Stopped before its base was kept: a resume measures it, still without a network.
  rmSync(join(repo, ".tickmarkr/runs/run-old/baseline.json"));
  await runDaemon(repo, { adapters: [fake], runId: "run-old", resume: true });
  expect(JSON.parse(readFileSync(join(repo, ".tickmarkr/runs/run-old/baseline.json"), "utf8")).commands.build).toMatchObject({ replacedPackages: "outdated package-lock.json" });
  // With a network its task is tested with what is named, while the main checkout has the old packages.
  installs();
  await approve(["run-old", "T1"], repo);
  expect(await runDaemon(repo, { adapters: [fake], runId: "run-old", resume: true })).toMatchObject({ done: ["T1"], human: [] });
  expect(version(repo, "kept")).toBe("kept 1.0.0");
}, 90_000);

test("a run from before 2.57.0 forgives nothing either when it goes on with old packages", async () => {
  const { repo, fake } = running([{ broken: "" }, { broken: "" }, { broken: "" }], "node check.cjs");
  commit(repo, { ".gitignore": "node_modules\n.tickmarkr/\n", "check.cjs": "if (require('kept') !== 'kept 2.0.0' || require('node:fs').existsSync('broken')) { console.error('AssertionError: wrong'); process.exit(1); }\n" }); pulled(repo);
  vi.spyOn(console, "error").mockImplementation(() => {});
  installs("console.error('npm error code ENOTFOUND'); process.exit(1)");
  await runDaemon(repo, { adapters: [fake], runId: "run-before" });
  const path = join(repo, ".tickmarkr/runs/run-before/baseline.json"), { packagesCompared, commands, ...rest } = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  const { replacedPackages, ...build } = commands.build;
  expect([packagesCompared, replacedPackages]).toEqual([3, "outdated package-lock.json"]);
  resetSpawnForTests();
  writeFileSync(path, json({ ...rest, commands: { build: { ...build, ...(await captureBaseline(repo, { build: "node check.cjs" })).commands.build } } }));
  installs();
  await approve(["run-before", "T1"], repo);
  expect((await runDaemon(repo, { adapters: [fake], runId: "run-before", resume: true })).done).toEqual([]);
  expect(Journal.open(repo, "run-before").read().filter((event) => event.event === "gate-result" && (event.data as { gate: string }).gate === "build").map((event) => (event.data as { pass: boolean }).pass)).not.toContain(true);
}, 90_000);

test("verify says it first when the installed packages are old, and calls what fails with them no old failure", async () => {
  const stale = (name: string, wants: string, when = ""): string => {
    const repo = project({ ...FILES, "name.txt": name, "check.cjs": `if (${when}require('kept') !== 'kept ${wants}') { console.error('AssertionError: ' + require('kept')); process.exit(1); }\n` });
    put(repo, { ".tickmarkr/config.yaml": "gates:\n  build: node check.cjs\n  noTests: true\n" });
    pulled(repo);
    git(repo, "checkout", "-q", "-b", "feature");
    commit(repo, { "note.txt": "x" });
    return repo;
  };
  const said = vi.spyOn(console, "error").mockImplementation(() => {}), check = (at = repo) => verify(["--base", "main", "--no-review", "--no-acceptance"], at), repo = stale("one", "2.0.0");
  // Nothing is installed for the base: it fails as this checkout does.
  installs("process.exit(7)");
  const old = await check(), hint = "the installed packages are not those that package-lock.json names: kept is installed in 1.0.0, and 2.0.0 is named. Run npm install";
  expect(old.out).toContain("The installed packages are not those that package-lock.json names, so what failed at the base can have failed because of that");
  expect([old.code !== 0, old.out.includes(`Packages: ${hint}`), String(said.mock.calls[0]).startsWith(`verify: ${hint}`)]).toEqual([true, true, true]);
  const installed = (at: string): void => { install(at); git(at, "checkout", "-q", "."); };
  resetSpawnForTests(); installed(repo);
  const current = await check();
  expect([current.code, current.out.includes("Packages:")]).toEqual([0, false]);
  // What passes only with the old package is not kept for the new one, of the branch and of the base.
  const branch = stale("two", "1.0.0", "require('node:fs').existsSync('note.txt') && "), base = stale("three", "1.0.0");
  for (const at of [branch, base]) expect(await check(at)).toMatchObject({ code: 0, out: expect.stringContaining(`Packages: ${hint}`) });
  installed(branch); installed(base);
  const [first, second] = [await check(branch), await check(base)];
  expect([first.code !== 0, second.code, second.out.includes("pre-existing")]).toEqual([true, 0, true]);
  // After a clone, with nothing installed. A project without packages has nothing to say.
  rmSync(join(repo, "node_modules"), { recursive: true });
  expect((await check()).out).toContain("Packages: nothing that package-lock.json names is installed. Run npm install");
  expect(outdatedIn(realpathSync(makeRepo({ "package.json": json({ name: "app" }), "package-lock.json": json({ lockfileVersion: 3, packages: { "": { name: "app" } } }) })))).toBeUndefined();
}, 60_000);

test("a worker is told how to add a package, where there is a package.json", () => {
  const repo = project(), dir = checkout(repo);
  expect(worktreeLayoutContract(dir)).toContain("use this project's own package manager here");
  rmSync(join(dir, "package.json"));
  expect(worktreeLayoutContract(dir)).not.toContain("package manager");
});
