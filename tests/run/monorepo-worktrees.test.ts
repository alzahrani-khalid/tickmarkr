import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { vitestMajor } from "../../src/gates/test-manifest.js";
import { runDaemon } from "../../src/run/daemon.js";
import { dependencyLinkRefusal, inventoryDependencyLinks, linkNodeModules, provisionedLinks, WORKTREE_LAYOUT_CONTRACT, worktreeLayoutContract } from "../../src/run/git.js";
import { checkoutChanges } from "../../src/run/scratch-owner.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// v2.55.0: in a monorepo a worktree tests its own packages. One link to the whole node_modules led to those of the main checkout.
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const node = (cwd: string, script: string): string => execFileSync(process.execPath, ["-e", `console.log(${script})`], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const link = (root: string, links: Record<string, string>): void => { for (const [path, to] of Object.entries(links)) { mkdirSync(dirname(join(root, path)), { recursive: true }); symlinkSync(to, join(root, path)); } };
const pack = (name: string, more: object = {}): string => JSON.stringify({ name, version: "1.0.0", main: "index.js", ...more });
afterEach(() => vi.restoreAllMocks());

const SOURCE = {
  ".gitignore": "node_modules\n.tickmarkr/\n", "package.json": JSON.stringify({ private: true, workspaces: ["packages/*"] }),
  "packages/core/package.json": pack("core", { bin: "cli.js" }), "packages/core/index.js": "module.exports = 'as in main';\n", "packages/core/cli.js": "console.log(__dirname);\n",
  "packages/core/legacy.js": "module.exports = 'old';\n",
  "packages/app/package.json": pack("app", { dependencies: { core: "*", adapter: "1", user: "1", plain: "1" } }),
};
/** From elsewhere: `adapter` needs our core, `user` needs the adapter, and `plain` needs nothing. */
const SAYS = { adapter: "module.exports = require('core');\n", user: "module.exports = require('adapter');\n", plain: "module.exports = __filename;\n" };
const NEEDS = { adapter: { peerDependencies: { core: "*" } }, user: { dependencies: { adapter: "1" } }, plain: {} };
const KINDS = Object.keys(SAYS) as (keyof typeof SAYS)[];

/** As npm, Yarn and Bun lay it out. */
function hoisted(root: string): void {
  for (const name of KINDS) put(root, { [`node_modules/${name}/package.json`]: pack(name, NEEDS[name]), [`node_modules/${name}/index.js`]: SAYS[name] });
  put(root, { "node_modules/.package-lock.json": "{}", "node_modules/.cache/kept": "of main", "packages/app/node_modules/plain/package.json": pack("plain"), "packages/app/node_modules/plain/index.js": "module.exports = 'its own';\n" });
  link(root, { "node_modules/core": "../packages/core", "node_modules/app": "../packages/app", "node_modules/.bin/core": "../core/cli.js", "node_modules/@scope/core": "../../packages/core" });
}
/** As pnpm does, with a store, a link for each user, and scripts that name the folder. */
function stored(root: string): void {
  for (const name of KINDS) put(root, { [`node_modules/.pnpm/${name}@1/node_modules/${name}/package.json`]: pack(name, NEEDS[name]), [`node_modules/.pnpm/${name}@1/node_modules/${name}/index.js`]: SAYS[name] });
  link(root, { "node_modules/.pnpm/adapter@1/node_modules/core": "../../../../packages/core", "node_modules/.pnpm/user@1/node_modules/adapter": "../../adapter@1/node_modules/adapter",
    "node_modules/.pnpm/node_modules/core": "../../../packages/core", "node_modules/plain": ".pnpm/plain@1/node_modules/plain", "packages/app/node_modules/core": "../../core" });
  for (const name of KINDS) link(root, { [`packages/app/node_modules/${name}`]: `../../../node_modules/.pnpm/${name}@1/node_modules/${name}` });
  put(root, { "node_modules/.pnpm/@s+other@1/node_modules/@s/other/package.json": pack("@s/other") });
  put(root, { "node_modules/.pnpm-workspace-state-v1.json": JSON.stringify({ projects: { [root]: {}, [join(root, "packages/app")]: {}, [`${root}-other`]: {} } }),
    "packages/app/node_modules/.bin/core": `#!/bin/sh\nNODE_PATH="${root}/node_modules/.pnpm/node_modules" node -p 'require("core")'\n` });
  execFileSync("chmod", ["755", join(root, "packages/app/node_modules/.bin/core")]);
}
function monorepo(install: (root: string) => void, within = false) {
  // Those of a run lie in the main checkout, so what is missing in them is looked for there.
  const repo = realpathSync(makeRepo(SOURCE)), worktree = within ? join(repo, ".tickmarkr/worktrees.noindex/task") : join(realpathSync(makeTestTempDir("monorepo-")), "task");
  install(repo);
  git(repo, "worktree", "add", "-q", "--detach", worktree, "HEAD");
  return { repo, worktree, app: join(worktree, "packages/app") };
}

test.each([["hoisted", hoisted], ["stored", stored]] as const)("every package that a worktree finds, %s, is its own or an installed one, and what needs a package of the project gets that of the worktree", (_kind, install) => {
  const { repo, worktree, app } = monorepo(install);
  expect(linkNodeModules(repo, worktree)).toBe(true);
  put(worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(node(app, "[require('core'), require('adapter'), require('user')].join()")).toBe("changed here,changed here,changed here");
  expect(node(join(repo, "packages/app"), "[require('core'), require('adapter'), require('user')].join()")).toBe("as in main,as in main,as in main");
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  expect(inventoryDependencyLinks(worktree).every(({ classification }) => classification === "worktree" || classification === "node_modules")).toBe(true);
  // A package from elsewhere is not copied without need.
  expect(node(worktree, "require('plain')")).toBe(realpathSync(join(repo, "node_modules/plain/index.js")));
  // The worker is told what stands there.
  expect(worktreeLayoutContract(worktree)).toContain("The project's own packages lead to this worktree.");
  // Nothing of it is a change of the work, and nothing is lost with it.
  expect(git(worktree, "status", "--porcelain", "--untracked-files=all")).toBe("M packages/core/index.js");
  git(worktree, "checkout", "-q", ".");
  expect(checkoutChanges(repo, worktree)).toEqual([]);
  put(worktree, { "node_modules/made/by-hand.js": "" });
  expect(checkoutChanges(repo, worktree)).toEqual(["!! node_modules/"]);
});

test("a program of the project, and a script that names the folder, start what is in the worktree", () => {
  const npm = monorepo(hoisted), pnpm = monorepo(stored);
  for (const { repo, worktree } of [npm, pnpm]) linkNodeModules(repo, worktree);
  expect(execFileSync(process.execPath, [join(npm.worktree, "node_modules/.bin/core")], { encoding: "utf8" }).trim()).toBe(join(npm.worktree, "packages/core"));
  put(pnpm.worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(execFileSync(join(pnpm.app, "node_modules/.bin/core"), { cwd: makeTestTempDir("away-"), encoding: "utf8" }).trim()).toBe("changed here");
  // pnpm finds this folder installed, and does not install through the links.
  expect(JSON.parse(readFileSync(join(pnpm.worktree, "node_modules/.pnpm-workspace-state-v1.json"), "utf8"))).toEqual({ projects: { [pnpm.worktree]: {}, [join(pnpm.worktree, "packages/app")]: {}, [`${pnpm.repo}-other`]: {} } });
  // What a tool keeps there is not shared.
  expect(existsSync(join(npm.worktree, "node_modules/.cache"))).toBe(false);
  expect(node(npm.app, "require('plain')")).toBe("its own");
});

test("before the gates every link stands as it belongs again, and a package that the change took away has none", () => {
  const { repo, worktree, app } = monorepo(hoisted);
  linkNodeModules(repo, worktree);
  const first = provisionedLinks(worktree);
  rmSync(join(worktree, "node_modules/core"));
  put(worktree, { "node_modules/core/index.js": "module.exports = 'a stand-in';\n", "packages/app/node_modules/adapter/index.js": "module.exports = 'another';\n" });
  expect(node(app, "[require('core'), require('adapter')].join()")).toBe("a stand-in,another");
  expect(provisionedLinks(worktree)).not.toEqual(first);
  expect(linkNodeModules(repo, worktree)).toBe(false);
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(node(app, "[require('core'), require('adapter')].join()")).toBe("as in main,as in main");
  expect(provisionedLinks(worktree)).toEqual(first);

  git(worktree, "rm", "-rq", "packages/core");
  rmSync(join(worktree, "packages/core"), { recursive: true, force: true });
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  expect(() => node(app, "require('core')")).toThrow(/Cannot find module .*not-in-this-worktree/);
  // A link in place of a package is not followed.
  rmSync(join(worktree, "packages/app"), { recursive: true, force: true });
  const away = makeTestTempDir("away-");
  symlinkSync(away, join(worktree, "packages/app"));
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(existsSync(join(away, "node_modules"))).toBe(false);
});

test("a folder with a node_modules of its own has it in a worktree, and a project of one package keeps the one link", () => {
  const repo = realpathSync(makeRepo({ ".gitignore": "node_modules/\n", "package.json": "{}", "frontend/package.json": "{}", "docs/package.json": "{}" })), worktree = join(realpathSync(makeTestTempDir("folders-")), "task");
  put(repo, { "node_modules/.package-lock.json": "{}", "node_modules/tool/index.js": "module.exports = 'root';\n", "frontend/node_modules/tool/index.js": "module.exports = 'frontend';\n" });
  git(repo, "worktree", "add", "-q", "--detach", worktree, "HEAD");
  expect(linkNodeModules(repo, worktree)).toBe(true);
  expect([node(worktree, "require('tool')"), node(join(worktree, "frontend"), "require('tool')"), node(join(worktree, "docs"), "require('tool')")]).toEqual(["root", "frontend", "root"]);
  expect(lstatSync(join(worktree, "node_modules")).isSymbolicLink()).toBe(true);
  expect(worktreeLayoutContract(worktree)).toContain(WORKTREE_LAYOUT_CONTRACT);
  expect(worktreeLayoutContract(worktree)).not.toContain("folder of such symlinks");
  expect(git(worktree, "status", "--porcelain", "--untracked-files=all")).toBe("");
});

/** What Node says in this folder, whether it works or not. */
const said = (cwd: string, script: string): string => { const run = spawnSync(process.execPath, ["-e", `console.log(${script})`], { cwd, encoding: "utf8" }); return run.status === 0 ? run.stdout.trim() : run.stderr; };

test.each([["hoisted", hoisted], ["stored", stored]] as const)("a package or a file that the change took away is not found in the main checkout, and a package that it moved is found, %s", (_kind, install) => {
  const { repo, worktree, app } = monorepo((root) => { install(root); if (!existsSync(join(root, "node_modules/core"))) link(root, { "node_modules/core": "../packages/core" }); }, true), gone = "not-in-this-worktree";
  linkNodeModules(repo, worktree, { force: true });
  expect(said(app, "require('core/legacy')")).toBe("old");
  git(worktree, "rm", "-q", "packages/core/legacy.js");
  expect(said(app, "require('core/legacy')")).toContain(gone);
  expect(said(repo, "require('core/legacy')")).toBe("old");
  // Who asks whether something is there gets the usual answer.
  expect(said(app, "(() => { try { return require.resolve('core/legacy'); } catch (error) { return error.code; } })()")).toBe("MODULE_NOT_FOUND");
  // The common one says nothing about types: a package without any would get these.
  expect(readdirSync(join(repo, ".tickmarkr/node_modules/core")).sort()).toEqual(["package.json"]);
  git(worktree, "mv", "packages/core", "packages/renamed");
  linkNodeModules(repo, worktree, { force: true });
  put(worktree, { "packages/renamed/index.js": "module.exports = 'moved';\n" });
  expect(said(app, "[require('core'), require('adapter')].join()")).toBe("moved,moved");
  git(worktree, "rm", "-qrf", "packages/renamed");
  linkNodeModules(repo, worktree, { force: true });
  for (const asked of ["core", "core/index.js", "adapter", "user"]) expect(said(app, `require('${asked}')`), asked).toContain(gone);
  expect(said(app, "import('core').then(console.log)")).toContain(gone);
  expect(git(repo, "status", "--porcelain")).toBe("");
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
});

test.each(["node10", "bundler"])("TypeScript does not find the types of a file that the change took away, and still knows a package without any, %s", (resolution) => {
  const { repo, worktree } = monorepo((root) => {
    hoisted(root);
    put(root, { "packages/core/typed.ts": "export const typed = 1;\n", "packages/app/use.ts": 'import text from "core"; import { typed } from "core/typed"; import { main } from "typed"; export const all: unknown[] = [text, typed, main];\n',
      "packages/typed/package.json": pack("typed", { main: "./src/main.ts" }), "packages/typed/src/main.ts": "export const main = 1;\n",
      "packages/gives/package.json": pack("gives", { exports: { "./one": "./src/one.ts", "./all/*": "./src/*.ts" } }), "packages/gives/src/one.ts": "export const one = 1;\n", "packages/gives/src/two.ts": "export const two = 2;\n",
      "packages/app/more.ts": 'import { one } from "gives/one"; import { two } from "gives/all/two"; export const more = one + two;\n' });
    link(root, { "node_modules/gives": "../packages/gives", "node_modules/typed": "../packages/typed" });
    git(root, "add", "packages");
    git(root, "commit", "-qm", "typed", "--no-gpg-sign");
  }, true);
  const check = () => spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--allowJs", "--esModuleInterop", "--skipLibCheck", "--ignoreDeprecations", "5.0", "--module", resolution === "node10" ? "commonjs" : "esnext",
    "--moduleResolution", resolution, "packages/app/use.ts", ...(resolution === "bundler" ? ["packages/app/more.ts"] : [])], { cwd: worktree, encoding: "utf8" }).stdout;
  linkNodeModules(repo, worktree, { force: true });
  expect(check()).toBe("");
  // What TypeScript cannot find in the main checkout it does not find here: this way of looking knows no `exports`.
  put(worktree, { "packages/app/old.ts": 'import { one } from "gives"; export const old = one;\n' });
  if (resolution === "node10") expect(spawnSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--noEmit", "--allowJs", "--ignoreDeprecations", "5.0", "--module", "commonjs", "--moduleResolution", "node10", "packages/app/old.ts"], { cwd: worktree, encoding: "utf8" }).stdout)
    .toContain("Cannot find module 'gives'");
  git(worktree, "rm", "-q", "packages/core/typed.ts", "packages/typed/src/main.ts");
  linkNodeModules(repo, worktree, { force: true });
  const typed = expect.stringContaining("Module '\"core/typed\"' has no exported member 'typed'"), main = expect.stringContaining("Module '\"typed\"' has no exported member 'main'");
  expect(check().trim().split("\n")).toEqual([typed, main]);
  // Another task that still has the files does not take away what stands there for this one.
  const other = join(repo, ".tickmarkr/worktrees.noindex/other");
  git(repo, "worktree", "add", "-q", "--detach", other, "HEAD");
  linkNodeModules(repo, other, { force: true });
  expect(check().trim().split("\n")).toEqual([typed, main]);
  // One that is there again, without types now, is found, whatever stood in its place meanwhile.
  put(worktree, { "packages/core/typed.js": "exports.typed = 1;\n", "packages/typed/src/main.js": "exports.main = 1;\n" });
  linkNodeModules(repo, worktree, { force: true });
  expect(check()).not.toContain("core/typed");
  rmSync(join(worktree, "packages/core/typed.js"));
  rmSync(join(worktree, "packages/typed/src/main.js"));
  // The same where the package gives the file under another name, and no longer names it.
  if (resolution === "node10") return;
  git(worktree, "rm", "-q", "packages/gives/src/one.ts", "packages/gives/src/two.ts");
  put(worktree, { "packages/gives/package.json": pack("gives", { exports: { "./all/*": "./src/*.ts" } }) });
  linkNodeModules(repo, worktree, { force: true });
  expect(check().trim().split("\n")).toEqual([expect.stringContaining("no exported member 'one'"), expect.stringContaining("no exported member 'two'"), typed, main]);
  // A name that leads to a file which is nowhere is one more.
  put(worktree, { "packages/gives/package.json": pack("gives", { exports: { "./one": "./src/missing.ts", "./all/*": "./src/*.ts" } }) });
  git(worktree, "checkout", "-q", "HEAD", "--", "packages/gives/src");
  linkNodeModules(repo, worktree, { force: true });
  expect(check().trim().split("\n")).toEqual([expect.stringContaining("no exported member 'one'"), typed, main]);
  // What the project itself no longer has needs nothing in its place, and what a link leads to is not from here.
  symlinkSync(join(repo, "packages/gives/src"), join(repo, ".tickmarkr/node_modules/core/theirs"));
  put(repo, { "packages/gives/src/hand.d.ts": "export {};\n" });
  git(repo, "rm", "-q", "packages/core/typed.ts");
  linkNodeModules(repo, worktree, { force: true });
  expect(existsSync(join(repo, ".tickmarkr/node_modules/core/typed.d.ts"))).toBe(false);
  expect(existsSync(join(repo, "packages/gives/src/hand.d.ts"))).toBe(true);
}, 60_000);

test("a program that is not built yet is not taken from the main checkout, and runs once it is there", () => {
  const { repo, worktree } = monorepo(hoisted, true), run = () => spawnSync("core", { cwd: worktree, encoding: "utf8", env: { ...process.env, PATH: [worktree, repo].map((dir) => join(dir, "node_modules/.bin")).join(":") + `:${process.env.PATH}` } });
  execFileSync("chmod", ["755", join(repo, "packages/core/cli.js")]);
  put(repo, { "packages/core/cli.js": "#!/usr/bin/env node\nconsole.log('of main');\n" });
  rmSync(join(worktree, "packages/core/cli.js"));
  linkNodeModules(repo, worktree, { force: true });
  expect([run().status, run().stdout]).toEqual([1, ""]);
  expect(run().stderr).toContain(`Cannot find module '${join(worktree, "packages/core/cli.js")}'`);
  put(worktree, { "packages/core/cli.js": "#!/usr/bin/env node\nconsole.log('built here');\n" });
  expect(run().stdout).toBe("built here\n");
});

test.each([["hoisted", hoisted], ["stored", stored]] as const)("what is installed reads the same in the main checkout and in a worktree, and only what needs a package of the project is copied, %s", (_kind, install) => {
  const { repo, worktree } = monorepo(install, true), rows = (dir: string) => inventoryDependencyLinks(dir).map(({ link: name, classification, place }) => ({ name, classification, place }));
  linkNodeModules(repo, worktree);
  expect(rows(repo).length).toBeGreaterThan(2);
  expect(rows(worktree)).toEqual(rows(repo));
  if (install === stored) expect(["plain@1", "@s+other@1", "adapter@1", "user@1"].map((id) => lstatSync(join(worktree, "node_modules/.pnpm", id)).isSymbolicLink())).toEqual([true, true, false, false]);
});

test("a copy that was replaced by a link, to the main checkout or to another worktree, is refused", () => {
  const { repo, worktree } = monorepo(hoisted, true), other = join(repo, ".tickmarkr/worktrees.noindex/other"), copy = join(worktree, "node_modules/adapter");
  git(repo, "worktree", "add", "-q", "--detach", other, "HEAD");
  linkNodeModules(repo, other);
  for (const [at, to] of [[copy, join(repo, "node_modules/adapter")], [copy, join(other, "node_modules/adapter")], [join(worktree, "node_modules/plain"), join(other, "node_modules/adapter")],
    [join(worktree, "node_modules/plain"), join(repo, "node_modules/adapter")], [join(worktree, "node_modules/@scope"), join(repo, "node_modules/@scope")]] as const) {
    linkNodeModules(repo, worktree, { force: true });
    expect(dependencyLinkRefusal(worktree)).toBeUndefined();
    rmSync(at, { recursive: true });
    symlinkSync(to, at);
    expect(dependencyLinkRefusal(worktree)).toContain(` -> ${to}`);
  }
});

// v2.56.0: pnpm writes such a copy again with each installation, also with one that a worker makes in its worktree.
test.each(["copy@file+copy", "file+copy", "copy@file+copy_plain@1"])("what the store has as a copy of the project's own files (%s) is a copy in the worktree as well", (id) => {
  // In a project of several packages, and in one of a single package, where `user` needs the copy too.
  const alone = realpathSync(makeRepo({ ".gitignore": "node_modules\n", "package.json": "{}" })), own = join(realpathSync(makeTestTempDir("single-")), "task"), within = monorepo(stored), at = "node_modules/copy/index.js";
  git(alone, "worktree", "add", "-q", "--detach", own, "HEAD");
  for (const { repo, worktree } of [within, { repo: alone, worktree: own }]) {
    put(repo, { [`node_modules/.pnpm/${id}/node_modules/copy/index.js`]: "module.exports = 'a copy';\n", [`node_modules/.pnpm/${id}/node_modules/copy/package.json`]: pack("copy"),
      "node_modules/.pnpm/needs@1/node_modules/needs/index.js": "module.exports = require('copy');\n", "node_modules/.pnpm/needs@1/node_modules/needs/package.json": pack("needs", { dependencies: { copy: "1" } }) });
    link(repo, { "node_modules/copy": `.pnpm/${id}/node_modules/copy`, "node_modules/needs": ".pnpm/needs@1/node_modules/needs", "node_modules/.pnpm/needs@1/node_modules/copy": `../../${id}/node_modules/copy` });
    expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
    expect([node(worktree, "require('copy')"), realpathSync(join(worktree, at)).startsWith(realpathSync(worktree)), dependencyLinkRefusal(worktree)]).toEqual(["a copy", true, undefined]);
    writeFileSync(join(worktree, at), "module.exports = 'of the worker';\n");
    expect([node(repo, "require('copy')"), node(repo, "require('needs')"), node(worktree, "require('needs')")]).toEqual(["a copy", "a copy", "of the worker"]);
  }
});

test("a store entry that was opened and is a link now, and one link to a store that uses the project's packages, are refused", () => {
  const { repo, worktree } = monorepo(stored, true), entry = join(worktree, "node_modules/.pnpm/adapter@1"), real = join(repo, "node_modules/.pnpm/adapter@1");
  linkNodeModules(repo, worktree);
  rmSync(entry, { recursive: true });
  symlinkSync(real, entry);
  expect(dependencyLinkRefusal(worktree)).toContain(`node_modules/.pnpm/adapter@1 -> ${real}`);
  // What all packages of the store find is not to be a link either, and a link in the store to another package of the project is not the same.
  const common = join(worktree, "node_modules/.pnpm/node_modules");
  linkNodeModules(repo, worktree, { force: true });
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  const rows = inventoryDependencyLinks(worktree);
  rmSync(join(common, "core"));
  symlinkSync("../../../packages/app", join(common, "core"));
  expect(inventoryDependencyLinks(worktree).filter(({ link: name }) => !rows.some((row) => row.link === name))).toEqual([expect.objectContaining({ classification: "worktree", place: "packages/app" })]);
  linkNodeModules(repo, worktree, { force: true });
  expect(inventoryDependencyLinks(worktree)).toEqual(rows);
  rmSync(join(worktree, "node_modules/.pnpm/user@1/node_modules/adapter"));
  symlinkSync("../../plain@1/node_modules/plain", join(worktree, "node_modules/.pnpm/user@1/node_modules/adapter"));
  expect(inventoryDependencyLinks(worktree).filter(({ link: name }) => !rows.some((row) => row.link === name))).toEqual([expect.objectContaining({ link: ".pnpm/user@1/node_modules/adapter", place: ".pnpm/plain@1/node_modules/plain" })]);
  rmSync(common, { recursive: true });
  symlinkSync(join(repo, "node_modules/.pnpm/node_modules"), common);
  expect(dependencyLinkRefusal(worktree)).toContain("node_modules/.pnpm/node_modules -> ");
  rmSync(join(worktree, "node_modules"), { recursive: true });
  rmSync(join(worktree, "packages/app/node_modules"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(worktree, "node_modules"));
  expect(dependencyLinkRefusal(worktree)).toContain(`node_modules/.pnpm/adapter@1/node_modules/adapter -> ${real}/node_modules/adapter`);
});

test("a node_modules that is in Git, a fixture or the project's own, comes from Git and stays as it is", () => {
  const { repo, worktree } = monorepo((root) => {
    hoisted(root);
    put(root, { "test/fixture/package.json": "{}", "test/fixture/node_modules/fake/index.js": "module.exports = 1;\n", "test/fixture/node_modules/vitest/package.json": JSON.stringify({ version: "1.0.0" }) });
    git(root, "add", "-f", "test");
    git(root, "commit", "-qm", "a fixture", "--no-gpg-sign");
  }, true);
  put(worktree, { "test/fixture/node_modules/fake/index.js": "module.exports = 'work';\n" });
  expect(linkNodeModules(repo, worktree)).toBe(true);
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(git(worktree, "status", "--porcelain")).toBe("M test/fixture/node_modules/fake/index.js");
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  expect(vitestMajor(worktree)).toBe(Infinity);
  // One that the change takes out of Git is not replaced by the installed one of the main checkout.
  git(worktree, "rm", "-rqf", "test/fixture/node_modules");
  linkNodeModules(repo, worktree, { force: true });
  expect(existsSync(join(worktree, "test/fixture/node_modules"))).toBe(false);
  // A link that is in Git is one of the project's files as well.
  symlinkSync("../../node_modules", join(repo, "packages/core/node_modules"));
  git(repo, "add", "-f", "packages/core/node_modules");
  git(repo, "commit", "-qm", "a link", "--no-gpg-sign");
  git(worktree, "checkout", "-q", "-f", "--detach", git(repo, "rev-parse", "HEAD"));
  linkNodeModules(repo, worktree, { force: true });
  expect(git(worktree, "status", "--porcelain")).toBe("");
  const own = realpathSync(makeRepo({ "package.json": "{}", "node_modules/fake/index.js": "module.exports = 1;\n" })), task = join(own, ".tickmarkr/worktrees.noindex/task");
  git(own, "add", "-f", "node_modules");
  git(own, "commit", "-qm", "its packages", "--allow-empty", "--no-gpg-sign");
  git(own, "worktree", "add", "-q", "--detach", task, "HEAD");
  expect(linkNodeModules(own, task, { force: true })).toBe(true);
  expect(lstatSync(join(task, "node_modules")).isSymbolicLink()).toBe(false);
  expect(git(task, "status", "--porcelain")).toBe("");
});

test("Yarn's own store has the package next to its links, and one that uses a package of the project gets that of the worktree", () => {
  const { repo, worktree, app } = monorepo((root) => {
    for (const name of KINDS) {
      put(root, { [`node_modules/.store/${name}/package/package.json`]: pack(name, NEEDS[name]), [`node_modules/.store/${name}/package/index.js`]: SAYS[name] });
      link(root, { [`node_modules/.store/${name}/node_modules/${name}`]: "../package", [`packages/app/node_modules/${name}`]: `../../../node_modules/.store/${name}/package` });
    }
    link(root, { "node_modules/.store/adapter/node_modules/core": "../../../../packages/core", "node_modules/.store/user/node_modules/adapter": "../../adapter/package", "packages/app/node_modules/core": "../../core" });
  }, true);
  linkNodeModules(repo, worktree);
  put(worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(node(app, "[require('core'), require('adapter'), require('user')].join()")).toBe("changed here,changed here,changed here");
  expect(node(app, "require('plain')")).toBe(join(repo, "node_modules/.store/plain/package/index.js"));
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
});

test("a project inside the project is given its packages by its own folder, and an optional peer that only the store has is seen", () => {
  const nested = monorepo((root) => {
    put(root, { "node_modules/plain/package.json": pack("plain"), "packages/app/node_modules/adapter/package.json": pack("adapter", NEEDS.adapter), "packages/app/node_modules/adapter/index.js": SAYS.adapter });
    link(root, { "packages/node_modules/core": "../core" });
    put(root, { "packages/package.json": "{}" });
    git(root, "add", "packages/package.json");
    git(root, "commit", "-qm", "a project of its own", "--no-gpg-sign");
  }, true);
  const loose = monorepo((root) => {
    stored(root);
    for (const without of ["adapter@1/node_modules/core", "user@1/node_modules/adapter"]) rmSync(join(root, "node_modules/.pnpm", without));
    link(root, { "node_modules/.pnpm/node_modules/adapter": "../adapter@1/node_modules/adapter" });
  }, true);
  linkNodeModules(loose.repo, loose.worktree, { force: true });
  put(loose.worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(said(loose.app, "require('user')")).toBe("changed here");
  for (const { repo, worktree, app } of [nested, loose]) {
    linkNodeModules(repo, worktree, { force: true });
    put(worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
    expect(said(app, "require('adapter')")).toBe("changed here");
    expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  }
});

test("a folder of tickmarkr that is a link is not written through, and a linked node_modules of the main checkout stays", () => {
  const { repo, worktree } = monorepo(hoisted, true), theirs = join(repo, "packages/core/package.json"), before = readFileSync(theirs, "utf8");
  symlinkSync("../node_modules", join(repo, ".tickmarkr/node_modules"));
  rmSync(join(worktree, "packages/app"), { recursive: true });
  put(worktree, { "packages/app": "a file in place of the package" });
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(readFileSync(theirs, "utf8")).toBe(before);
  const elsewhere = join(realpathSync(makeTestTempDir("modules-")), "node_modules");
  renameSync(join(repo, "node_modules"), elsewhere);
  symlinkSync(elsewhere, join(repo, "node_modules"));
  expect(linkNodeModules(repo, repo, { force: true })).toBe(true);
  expect(realpathSync(join(repo, "node_modules"))).toBe(elsewhere);
});

test("another version of an installed package in a package's own folder is judged by what it needs itself", () => {
  const { repo, worktree, app } = monorepo((root) => {
    hoisted(root);
    put(root, { "packages/app/node_modules/adapter/package.json": pack("adapter", { version: "2.0.0", ...NEEDS.adapter }), "packages/app/node_modules/adapter/index.js": SAYS.adapter });
  });
  linkNodeModules(repo, worktree);
  put(worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(said(app, "[require('adapter/package.json').version, require('adapter'), require('user')].join()")).toBe("2.0.0,changed here,changed here");
});

test("a changed link inside a copied package is seen, and work in a copied package is not thrown away", () => {
  const { repo, worktree } = monorepo(stored), before = provisionedLinks((linkNodeModules(repo, worktree), worktree)), inner = join(worktree, "node_modules/.pnpm/adapter@1/node_modules/core");
  rmSync(inner);
  symlinkSync(join(repo, "packages/core"), inner);
  expect(provisionedLinks(worktree)).not.toEqual(before);
  expect(dependencyLinkRefusal(worktree)).toContain(`node_modules/.pnpm/adapter@1/node_modules/core -> ${join(repo, "packages/core")}`);
  linkNodeModules(repo, worktree, { force: true });
  expect(provisionedLinks(worktree)).toEqual(before);
  expect(checkoutChanges(repo, worktree)).toEqual([]);
  put(worktree, { "node_modules/.pnpm/adapter@1/node_modules/adapter/index.js": "// a patch by hand\n" });
  expect(checkoutChanges(repo, worktree)).toEqual(["!! node_modules/"]);
});

test("where the packages cannot be given every check refuses and says why, and none takes those of the main checkout", async () => {
  const { repo, worktree, app } = monorepo(hoisted, true), closed = join(repo, "node_modules/adapter/index.js");
  execFileSync("chmod", ["000", closed]);
  try {
    // Whatever fails, the packages of the main checkout stay.
    expect(linkNodeModules(repo, repo, { force: true })).toBe(true);
    expect(existsSync(join(repo, "node_modules/plain/index.js"))).toBe(true);
    expect(linkNodeModules(repo, worktree, { force: true })).toBe(false);
    expect(dependencyLinkRefusal(worktree)).toMatch(/cannot inventory dependency links .*tickmarkr could not give this worktree its packages: EACCES/);
    expect(checkoutChanges(repo, worktree)).toEqual([]);
    put(repo, { ".tickmarkr/config.yaml": "gates:\n  build: node -e 0\n", "packages/core/index.js": "module.exports = 'changed';\n" });
    git(repo, "checkout", "-qb", "feature");
    git(repo, "commit", "-qam", "change", "--no-gpg-sign");
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(verify(["--base", "main", "--no-review", "--no-acceptance"], repo)).rejects.toThrow(/^the checkout of the merge-base has no installed packages: tickmarkr could not give this worktree its packages: EACCES/);
  } finally { execFileSync("chmod", ["644", closed]); }
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
  expect(said(app, "require('adapter')")).toBe("as in main");
  rmSync(join(repo, "packages/app/node_modules"), { recursive: true });
  symlinkSync("node_modules", join(repo, "packages/app/node_modules"));
  expect(linkNodeModules(repo, worktree, { force: true })).toBe(true);
});

test("a checkout that has the packages itself keeps them, and a full path through a linked folder is known", () => {
  const { repo, worktree, app } = monorepo(hoisted), other = join(realpathSync(makeTestTempDir("linked-")), "name");
  expect(linkNodeModules(repo, repo, { force: true })).toBe(true);
  expect(node(repo, "require('plain')")).toBe(join(repo, "node_modules/plain/index.js"));
  symlinkSync(repo, other);
  rmSync(join(repo, "node_modules/core"));
  link(repo, { "node_modules/core": join(other, "packages/core") });
  expect(linkNodeModules(repo, worktree)).toBe(true);
  put(worktree, { "packages/core/index.js": "module.exports = 'changed here';\n" });
  expect(node(app, "require('core')")).toBe("changed here");
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
});

test("a Vitest that only packages have is found there, and the oldest one counts", () => {
  const repo = realpathSync(makeRepo({ ".gitignore": "node_modules\n", "package.json": "{}", "a/package.json": "{}", "b/package.json": "{}", "c/package.json": "{}" }));
  expect(vitestMajor(repo)).toBe(Infinity);
  put(repo, { "a/node_modules/vitest/package.json": pack("vitest", { version: "3.2.4" }), "b/node_modules/vitest/package.json": pack("vitest", { version: "1.6.0" }) });
  expect(vitestMajor(repo)).toBe(1);
  put(repo, { "node_modules/vitest/package.json": pack("vitest", { version: "4.0.1" }) });
  expect(vitestMajor(repo)).toBe(4);
});

test("a package from another project is no reason to refuse, and one from another checkout of this project is", () => {
  const { repo, worktree } = monorepo(hoisted), other = realpathSync(makeRepo({ "package.json": pack("shared"), "index.js": "module.exports = 'shared';\n" }));
  link(repo, { "node_modules/shared": other });
  linkNodeModules(repo, worktree);
  expect(node(worktree, "require('shared')")).toBe("shared");
  expect(inventoryDependencyLinks(worktree)).toContainEqual({ link: "shared", target: other, classification: "elsewhere", place: other });
  expect(dependencyLinkRefusal(worktree)).toBeUndefined();
  const sibling = join(realpathSync(makeTestTempDir("sibling-")), "task");
  git(repo, "worktree", "add", "-q", "--detach", sibling, "HEAD");
  rmSync(join(worktree, "packages/app/node_modules"), { recursive: true });
  link(worktree, { "packages/app/node_modules/core": join(sibling, "packages/core") });
  expect(dependencyLinkRefusal(worktree)).toContain(`packages/app/node_modules/core -> ${join(sibling, "packages/core")}`);
});

const CHECK = "const all = [require('core'), require('adapter')].join(); if (all.includes('broken')) { console.error('AssertionError: ' + all); process.exit(1); }\n";

test("verify measures a monorepo at its base and in the change, and a broken package is red in the one that uses it", async () => {
  const { repo } = monorepo(hoisted), check = "node packages/app/check.cjs";
  put(repo, { "packages/app/check.cjs": CHECK, ".tickmarkr/config.yaml": `gates:\n  build: ${check}\n` });
  git(repo, "add", "packages");
  git(repo, "commit", "-q", "--no-gpg-sign", "-m", "check");
  git(repo, "checkout", "-q", "-b", "feature");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const change = async (text: string) => {
    put(repo, { "packages/core/index.js": `module.exports = '${text}';\n` });
    git(repo, "commit", "-qam", text, "--no-gpg-sign");
    return verify(["--base", "main", "--no-review", "--no-acceptance"], repo);
  };
  const good = await change("better");
  expect(good.out).not.toContain("OBS-1118");
  expect(good.code).toBe(0);
  const bad = await change("broken");
  expect(bad.code).not.toBe(0);
  expect(bad.out).toContain("AssertionError: broken,broken");
}, 60_000);

test("a run works on a monorepo: a good change of a package is merged, and one that breaks another package is not", async () => {
  const { repo, fake } = setupRepo([T("T1", { files: ["packages/core/**"] }), T("T2", { files: ["packages/core/**"], deps: ["T1"] })], {
    tasks: { T1: [{ shell: `echo "module.exports = 'better';" > packages/core/index.js && ${COMMIT} better`, result: { ok: true, summary: "better" } }],
      T2: [{ shell: `echo "module.exports = 'broken';" > packages/core/index.js && ${COMMIT} broken`, result: { ok: true, summary: "broken" } }] },
  }, "gates:\n  build: node packages/app/check.cjs\n");
  put(repo, { ...SOURCE, "packages/app/check.cjs": CHECK });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-gpg-sign", "-m", "monorepo");
  hoisted(repo);
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-monorepo" });
  expect(summary.done).toEqual(["T1"]);
  expect(git(repo, "show", "tickmarkr/run-monorepo:packages/core/index.js")).toBe("module.exports = 'better';");
  expect(git(repo, "status", "--porcelain")).toBe("");
}, 120_000);
