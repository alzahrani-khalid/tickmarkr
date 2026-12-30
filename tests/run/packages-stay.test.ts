import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { runDaemon } from "../../src/run/daemon.js";
import { linkNodeModules } from "../../src/run/git.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// v3.0.0. The node_modules of a worktree was one link to that of the main checkout, and `npm ci` begins by emptying the folder. The line
// that the config template shows, `setup: npm ci`, took the installed packages of the project away with each task. These run the real npm.

const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
/** Each file of the installed packages, and whether it is still the same one. */
const all = (repo: string): string[] => readdirSync(join(repo, "node_modules"), { recursive: true, encoding: "utf8" }).sort().map((path) => { const { ino, size, mtimeMs } = lstatSync(join(repo, "node_modules", path)); return [path, ino, size, mtimeMs].join(" "); });
const npm = (cwd: string, ...args: string[]) => spawnSync("npm", [...args, "--offline", "--no-audit", "--no-fund"], { cwd, encoding: "utf8" });
function installed(repo: string, scripts: Record<string, string> = {}): string[] {
  for (const name of ["dep", "other"]) {
    put(repo, { [`${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", main: "i.js", ...(name === "other" ? { scripts } : {}) }), [`${name}/i.js`]: "exports.a = 1;\n", [`${name}/lib/deep/b.js`]: "exports.b = 2;\n" });
    execFileSync("npm", ["pack", "--silent", `./${name}`], { cwd: repo });
  }
  put(repo, { ".gitignore": "node_modules/\nstarted\n", "package.json": JSON.stringify({ name: "p", version: "1.0.0", dependencies: { dep: "file:dep-1.0.0.tgz", other: "file:other-1.0.0.tgz" } }), "check.cjs": "if (require('dep').a + require('other/lib/deep/b.js').b !== 3) process.exit(1);\n" });
  const run = npm(repo, "install", "--ignore-scripts");
  expect(run.status, run.stderr).toBe(0);
  execFileSync("git", ["add", "-A"], { cwd: repo }); execFileSync("git", ["commit", "--no-gpg-sign", "-qm", "packages"], { cwd: repo });
  const files = all(repo);
  expect(files.filter((line) => /b\.js/.test(line))).toHaveLength(2);
  return files;
}
function worktree(repo: string): string {
  const dir = join(realpathSync(makeTestTempDir("stay-")), "wt");
  execFileSync("git", ["worktree", "add", "-q", "--detach", dir], { cwd: repo });
  expect(linkNodeModules(repo, dir)).toBe(true);
  expect(spawnSync(process.execPath, ["check.cjs"], { cwd: dir }).status).toBe(0);
  return dir;
}

test.each(["npm ci --offline", "npm install --offline"])("a run with `setup: %s` takes no package from the main checkout", async (setup) => {
  const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: `node -e ${shq("require('node:fs').writeFileSync('new.txt', 'x')")} && ${COMMIT} work`, result: { ok: true, summary: "done", deviations: [] } }] } }, `setup: ${setup}\ngates: { test: "node check.cjs" }\n`, { declareNoTests: false });
  const before = installed(repo);
  const summary = await runDaemon(repo, { adapters: [fake], runId: "run-setup" });
  expect(summary.done).toEqual(["T1"]);
  expect(all(repo)).toEqual(before);
}, 120_000);

test("`npm ci` in a worktree that ends well, that fails half way, and that is killed: the main checkout has each file it had", async () => {
  const repo = realpathSync(makeRepo({ "a.txt": "x\n" })), before = installed(repo, { postinstall: "node -e \"require('node:fs').writeFileSync(process.env.INIT_CWD + '/started', ''); setTimeout(() => {}, 60000)\"" });

  const well = worktree(repo), fine = npm(well, "ci", "--ignore-scripts");
  expect([fine.status, lstatSync(join(well, "node_modules/dep")).isDirectory(), all(repo)], fine.stderr).toEqual([0, true, before]);
  expect(spawnSync(process.execPath, ["check.cjs"], { cwd: well }).status).toBe(0);

  // The archive is not the one of the lockfile, which npm sees after it has emptied the folder.
  const bad = worktree(repo);
  writeFileSync(join(bad, "other-1.0.0.tgz"), "not an archive");
  const failed = npm(bad, "ci", "--ignore-scripts", "--cache", makeTestTempDir("npm-cache-"));
  expect(failed.status).not.toBe(0);
  expect(all(repo)).toEqual(before);

  const cut = worktree(repo), child = spawn("npm", ["ci", "--offline", "--no-audit", "--no-fund", "--ignore-scripts=false"], { cwd: cut, stdio: "ignore", detached: true });
  const ended = new Promise((done) => child.once("exit", done));
  for (let i = 0; i < 600 && !existsSync(join(cut, "started")); i++) await new Promise((done) => setTimeout(done, 50));
  expect(existsSync(join(cut, "started"))).toBe(true);
  process.kill(-child.pid!, "SIGKILL"); // npm and the script that it started, a process group of this test's own
  await ended;
  expect(all(repo)).toEqual(before);
}, 120_000);
