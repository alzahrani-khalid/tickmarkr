// v2.56.0: a change can name other packages than the main checkout has. Then its state of the manifests gets one installation, made with the
// project's own package manager, and every checkout with the same state gets its links from there. The main checkout stays as it is.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import { parse } from "yaml";
import { shq } from "../adapters/types.js";
import { redactGateOutput } from "../gates/baseline.js";
import { tickmarkrDir } from "../graph/graph.js";
import { hideAll } from "./dependency-barrier.js";
import { linkDependencies } from "./dependency-links.js";
import { committed, givenIn, INSTALLS, inside, isFolder, isLink, leads, MODULES, packagesOf, realPath } from "./dependency-paths.js";
import { requireDiskSpace } from "./disk-space.js";
import { throwIfStopped } from "./execution-budget.js";
import { outdated, type Outdated, saysOutdated } from "./installed-packages.js";
import { excludeNodeModules, gitSync as gitIn, linkNodeModules, sh, shGit, type ShResult } from "./git.js";
import { protectedGitEnv, trustedCommonDir } from "./git-trust.js";
import { giveLocalFiles } from "./local-files.js";
import { isPidLive } from "./lock.js";
import { MASK } from "./redact.js";

/** A Git hook that starts tickmarkr says with these which repository it means. Here a command means the one of its folder. */
const REDIRECTS = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"], HERE = `env ${REDIRECTS.map((name) => `-u ${name}`).join(" ")}`;
const plainEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([name]) => !REDIRECTS.includes(name)));
const gitSync = (dir: string, args: readonly string[]): ReturnType<typeof gitIn> => gitIn(dir, args, { env: plainEnv() });

type Manager = "npm" | "pnpm" | "yarn" | "berry" | "bun";
const LOCKS: Readonly<Record<string, "npm" | "pnpm" | "yarn" | "bun">> = { "npm-shrinkwrap.json": "npm", "package-lock.json": "npm", "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun" };
/** What the managers leave in the folder that they installed. */
const NOTES: readonly [string, Manager][] = [[".modules.yaml", "pnpm"], [".yarn-state.yml", "berry"], [".yarn-integrity", "yarn"], [".package-lock.json", "npm"]];
const SETTINGS = ["pnpm-workspace.yaml", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", ".pnpmfile.cjs", ".pnpmfile.mjs"];
const PATCHES = ["patches", ".yarn/patches"];
/** Scripts of the project that run with each installation. */
const HOOKS = ["preinstall", "install", "postinstall", "prepare"];
const GROUPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const FIELDS = [...GROUPS, "peerDependenciesMeta", "dependenciesMeta", "bundleDependencies", "bundledDependencies", "overrides", "resolutions", "workspaces", "catalog", "catalogs", "pnpm", "patchedDependencies", "trustedDependencies"];

const text = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
type Json = Record<string, unknown>;
const json = (path: string): Json | undefined => { try { const value: unknown = JSON.parse(text(path) ?? ""); return value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined; } catch { return undefined; } };
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
/** The same text for the same content, in whatever order the keys stand. */
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, one]) => [key, sorted(one)])) : value;
const pick = (from: Json, keys: readonly string[]): Json => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));

/** The folders that a package names in place of a version. One outside the project begins with `..`. */
const locals = (dir: string, folder: string): string[] => GROUPS.flatMap((group) => Object.values(json(join(dir, folder, "package.json"))?.[group] ?? {})).flatMap((spec) => {
  const path = typeof spec === "string" ? /^(?:file:|link:|portal:)?(\.\.?\/.*)$/.exec(spec)?.[1] ?? /^(?:file|link|portal):(?!\/)(.+)$/.exec(spec)?.[1] : undefined;
  return path === undefined ? [] : [normalize(join(folder, path)).replace(/\/$/, "")];
});
/** The packages that a package installs as its workspaces. */
function workspacesOf(dir: string, root: string, packages: readonly string[]): string[] {
  let named: unknown;
  const own = text(join(dir, root, "pnpm-workspace.yaml")), { workspaces } = json(join(dir, root, "package.json")) ?? {};
  if (own !== undefined) { try { named = (parse(own) as Json | null)?.packages; } catch { /* its manager will say so */ } }
  else named = Array.isArray(workspaces) ? workspaces : (workspaces as Json | undefined)?.packages;
  const patterns = (Array.isArray(named) ? named : []).filter((one): one is string => typeof one === "string").map((one) => one.replace(/^(!?)(?:\.\/)+/, "$1").replace(/\/+$/, ""));
  if (!patterns.length) return [];
  const yes = picomatch(patterns.filter((one) => !one.startsWith("!"))), no = picomatch(patterns.filter((one) => one.startsWith("!")).map((one) => one.slice(1)));
  return packages.filter((folder) => (!root || folder.startsWith(root + sep)) && folder !== root).filter((folder) => yes(relative(root, folder)) && !no(relative(root, folder)));
}
/** The packages that are installed together with this one. */
function membersOf(dir: string, root: string, packages: readonly string[]): string[] {
  const found = new Set([root]);
  for (const folder of found) for (const next of [...workspacesOf(dir, folder, packages), ...locals(dir, folder).filter((one) => packages.includes(one))]) found.add(next);
  found.delete(root);
  return [...found].sort();
}

/** pnpm needs no package.json above the packages of a workspace. */
const isProject = (dir: string, root: string): boolean => ["package.json", "pnpm-workspace.yaml"].some((file) => existsSync(join(dir, root, file)));
interface State { root: string; members: string[]; key: string; files: string[]; lent: string[]; wants: boolean }
const listOf = (dir: string, paths: readonly string[], ...how: string[]): string[] => paths.length ? [...new Set(String(gitSync(dir, ["ls-files", "-z", ...how, "--", ...paths]).stdout ?? "").split("\0").filter(Boolean))] : [];
/** What the main checkout has beside its package.json and Git does not know: an `.npmrc` with the access to a registry, or a lockfile that is ignored. It
 * decides for each checkout of the project that has no such file of its own. */
function lentBy(repo: string, root: string): string[] {
  const beside = [...Object.keys(LOCKS), ...SETTINGS].map((file) => join(root, file)).filter((path) => existsSync(join(repo, path))), known = listOf(repo, beside);
  return beside.filter((path) => !known.includes(path));
}
/** Changes to installed packages, that the project keeps beside its own code. */
function patchesOf(dir: string, root: string): string[] {
  const { pnpm, patchedDependencies } = json(join(dir, root, "package.json")) ?? {};
  let own: unknown;
  try { own = (parse(text(join(dir, root, "pnpm-workspace.yaml")) ?? "") as Json | null)?.patchedDependencies; } catch { /* its manager will say so */ }
  const named = [(pnpm as Json | undefined)?.patchedDependencies, patchedDependencies, own].flatMap((one) => one && typeof one === "object" ? Object.values(one) : []).filter((path): path is string => typeof path === "string" && !path.startsWith(".."));
  return listOf(dir, [...PATCHES, ...named].map((path) => join(root, path)), "--cached", "--others", "--exclude-standard").filter((path) => existsSync(join(dir, path)));
}
/** The files of a checkout that decide over its packages. */
const filesOf = (dir: string, root: string, members: readonly string[]): string[] => [...[root, ...members].map((folder) => join(folder, "package.json")),
  ...[...Object.keys(LOCKS), ...SETTINGS].map((file) => join(root, file)).filter((path) => existsSync(join(dir, path))), ...patchesOf(dir, root)];
/** What decides over the packages of a project: what it names, its lockfile, and the settings of its manager. */
function stateOf(repo: string, dir: string, root: string, packages: readonly string[]): State | undefined {
  if (!isProject(dir, root)) return undefined;
  const members = membersOf(dir, root, packages), files = filesOf(dir, root, members), lent = lentBy(repo, root).filter((path) => !existsSync(join(dir, path)));
  let wants = members.length > 0;
  const rows: unknown[] = [root, ...members].map((folder) => {
    const manifest = json(join(dir, folder, "package.json"));
    if (GROUPS.some((group) => Object.keys(manifest?.[group] ?? {}).length > 0)) wants = true;
    return [relative(root, folder), manifest ? { ...pick(manifest, FIELDS), hooks: pick((manifest.scripts ?? {}) as Json, HOOKS), ...(folder === root ? {} : { name: manifest.name, bin: manifest.bin }) } : text(join(dir, folder, "package.json"))];
  });
  for (const [from, paths] of [[dir, files.slice(members.length + 1)], [repo, lent]] as const) for (const path of paths) rows.push([relative(root, path), LOCKS[path.split(sep).at(-1)!] ? lockOf(join(from, path)) : hash(readFileSync(join(from, path)))]);
  return { root, members, key: hash(JSON.stringify(rows.map((row) => JSON.stringify(sorted(row))).sort())), files, lent, wants };
}
/** npm's without the versions of the project's own packages: a release changes them, and nothing that is installed. */
function lockOf(path: string): unknown {
  const lock = LOCKS[path.split(sep).at(-1)!] === "npm" ? json(path) : undefined;
  return lock?.packages ? Object.entries(lock.packages).map(([at, entry]) => [at, at.includes(`${MODULES}/`) ? entry : pick(entry as Json, FIELDS)]) : hash(readFileSync(path));
}

/** The projects of a checkout that name other packages than the main checkout does. One in a folder of its own counts where it is installed there. */
function changed(repo: string, dir: string): State[] {
  const fixed = committed(dir, gitSync), packages = packagesOf(dir, gitSync), members = new Set(membersOf(dir, "", packages));
  const nested = packages.filter((folder) => !members.has(folder) && isFolder(join(repo, folder, MODULES))
    && (Object.keys(LOCKS).some((file) => existsSync(join(dir, folder, file)) || existsSync(join(repo, folder, file))) || NOTES.some(([file]) => existsSync(join(repo, folder, MODULES, file)))));
  const head = gitSync(repo, ["rev-parse", "--verify", "HEAD"]).stdout.trim();
  return ["", ...nested].filter((root) => !fixed.has(root) && isProject(dir, root) && !plugged(repo, dir, root)).flatMap((root) => {
    // The main checkout can be ahead of its own commit, with packages that somebody tries there. That is no change of this checkout.
    const old = outdatedAt(repo, dir, root) !== undefined;
    if (!old && head && asIn(head, dir, root, root ? membersOf(dir, root, packages) : [...members])) return [];
    const state = stateOf(repo, dir, root, packages);
    return !state || (!state.wants && !isFolder(join(repo, root, MODULES))) || (!old && state.key === stateOf(repo, repo, root, packagesOf(repo, gitSync))?.key) ? [] : [state];
  });
}
/** v2.57.0: a package that the main checkout has in another version than this checkout names. Another package manager than the lockfile's says nothing of it. */
function outdatedAt(repo: string, dir: string, root: string): Outdated | undefined {
  const manager = managerOf(repo, dir, root), made = NOTES.find(([file]) => existsSync(join(repo, root, MODULES, file)))?.[1], lockfile = lockfileOf(dir, root, manager);
  // A folder that is installed as a copy has its packages beside the copy.
  const parts = workspacesOf(dir, root, packagesOf(dir, gitSync));
  return lockfile === undefined || (made !== undefined && made !== manager) ? undefined : outdated(repo, dir, root, parts, lockfile);
}
const lockfileOf = (dir: string, root: string, manager: Manager): string | undefined =>
  Object.keys(LOCKS).find((file) => LOCKS[file] === (manager === "berry" ? "yarn" : manager) && existsSync(join(dir, root, file)));
/** The same for a checkout itself: somebody pulled new versions, or cloned the project, and did not install. `command` does. Without `old` nothing is installed at all. */
export function outdatedIn(repo: string): { said: string; command: string; old?: Outdated } | undefined {
  const fixed = committed(repo, gitSync), packages = packagesOf(repo, gitSync);
  if (fixed.has("") || !isProject(repo, "") || plugged(repo, repo, "")) return undefined;
  const manager = managerOf(repo, repo, ""), command = COMMANDS[manager].split(" ", 2).join(" "), old = outdatedAt(repo, repo, ""), lockfile = lockfileOf(repo, "", manager);
  if (old) return { said: saysOutdated(old), command, old };
  return lockfile !== undefined && !isFolder(join(repo, MODULES)) && stateOf(repo, repo, "", packages)?.wants ? { said: `nothing that ${lockfile} names is installed`, command } : undefined;
}
/** Whether all that decides stands there as it does in this commit. The usual answer, and a quick one. */
function asIn(head: string, dir: string, root: string, members: readonly string[]): boolean {
  const files = filesOf(dir, root, members), known = new Set(gitSync(dir, ["ls-tree", "-r", "-z", "--name-only", head, "--", ...files]).stdout.split("\0"));
  return files.every((path) => known.has(path.split(sep).join("/")) || !existsSync(join(dir, path))) && gitSync(dir, ["diff", "--quiet", "--no-ext-diff", head, "--", ...files,
    `:(glob)${join(root, "**/package.json")}`, ...[...Object.keys(LOCKS), ...SETTINGS, ...PATCHES].map((file) => join(root, file))]).status === 0;
}
/** Yarn without a node_modules: Git or the project's own set-up has its packages. */
const plugged = (repo: string, dir: string, root: string): boolean => existsSync(join(repo, root, ".pnp.cjs")) || existsSync(join(dir, root, ".pnp.cjs"))
  || (managerOf(repo, dir, root) === "berry" && !isFolder(join(repo, root, MODULES)) && !/^\s*nodeLinker\s*:\s*["']?(?:node-modules|pnpm)\b/m.test(text(join(dir, root, ".yarnrc.yml")) ?? ""));

function managerOf(repo: string, dir: string, root: string): Manager {
  const at = join(dir, root), named = /^(npm|pnpm|yarn|bun)@(\d+)?/.exec(String(json(join(at, "package.json"))?.packageManager ?? ""));
  const left = NOTES.find(([file]) => existsSync(join(repo, root, MODULES, file)))?.[1] ?? (isFolder(join(repo, root, MODULES, ".bun")) ? "bun" : undefined);
  const locks = [...new Set(Object.keys(LOCKS).filter((file) => existsSync(join(at, file))).map((file) => LOCKS[file]!))];
  // With several lockfiles the project's word decides, and then what installed the main checkout.
  const one = locks.length === 1 ? locks[0]! : named?.[1] ?? left ?? locks[0] ?? (existsSync(join(at, "pnpm-workspace.yaml")) ? "pnpm" : "npm");
  return one !== "yarn" ? one as Manager : Number(named?.[2]) >= 2 || existsSync(join(at, ".yarnrc.yml")) || /^__metadata:/m.test(text(join(at, "yarn.lock")) ?? "") ? "berry" : "yarn";
}
/** As somebody would install after they pulled this change. None of them may ask, leave out what tests need, or refuse to update the lockfile. */
const COMMANDS: Readonly<Record<Manager, string>> = {
  npm: "npm install --include=dev --no-audit --no-fund", pnpm: "pnpm install --no-frozen-lockfile --prod=false", yarn: "yarn install --non-interactive --production=false",
  berry: "yarn install --no-immutable", bun: "bun install",
};
/** CI: the others ask nothing then. Bun could refuse to change its lockfile. */
const environment = (manager: Manager): string => `${HERE} -u NODE_ENV ${manager === "bun" ? "-u CI" : "CI=true"}`;
function installCommand(manager: Manager, dir: string, root: string): string {
  // Without a file of its own pnpm would take the workspace of the main checkout, which lies above.
  return `${COMMANDS[manager]}${manager === "pnpm" && !existsSync(join(dir, root, "pnpm-workspace.yaml")) ? " --ignore-workspace" : ""}`;
}

/** Whether this checkout says something else about its packages than that commit does. */
export const namesOthers = (dir: string, commit: string): boolean => gitSync(dir, ["diff", "--quiet", "--no-ext-diff", commit, "--",
  ...["package.json", ...Object.keys(LOCKS), ...SETTINGS, ...PATCHES.map((folder) => `${folder}/**`)].map((path) => `:(glob)**/${path}`)]).status !== 0;

export interface Installation { dir: string; key: string; commands: string[]; durationMs: number; reused: boolean; /** Lockfiles that the change did not bring up to date. */ lockfiles: string[]; /** The folders of the project whose packages it has. */ folders: string[] }
/** `change`: what the change names cannot be installed. `environment`: no network, no access, no program. */
export type Provided = { ok: true; installation?: Installation } | { ok: false; cause: "change" | "environment" | "links"; error: string };
/** Where the installations lie, and what runs a command: it gets the commands of a project, as its gates do. */
export interface Installer { place: string; run: (command: string, cwd: string) => Promise<ShResult>; /** Ends it, also while it waits for an installation that another one makes. */ signal?: AbortSignal }
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
export const installsOf = (repo: string): string => join(tickmarkrDir(repo), INSTALLS);
export const installerOf = (repo: string, place = installsOf(repo), signal?: AbortSignal): Installer => ({ place, run: (command, cwd) => sh(command, cwd, INSTALL_TIMEOUT_MS, signal ? { signal } : {}), ...(signal ? { signal } : {}) });

const making = new Map<string, Promise<Installation>>();
/** The states that this process is about to give to a checkout, as the names of their installations begin. */
const wanted = new Map<string, number>();
class InstallError extends Error { constructor(message: string, readonly kind: "change" | "environment", readonly stopped = false) { super(message); } }
/** The words of npm 11, pnpm 9 to 12, Yarn 1 and 4 and Bun 1.3 for a registry that cannot be reached, gives no access or has a fault of its own. */
const ENVIRONMENT = new RegExp([String.raw`\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ENOSPC|EACCES|EROFS|ENEEDAUTH|ENOTCACHED|E(?:40[13]|429|5\d\d)|YN0041)\b`,
  String.raw`\bERR_PNPM_(?:META_FETCH_FAIL|FETCH_(?:40[13]|429|5\d\d)|NO_OFFLINE_\w+|\w*NETWORK_ERROR|UNSUPPORTED_ENGINE)\b|\b(?:ConnectionRefused|ConnectionClosed|FailedToOpenSocket|UnknownHost)\b|Response Code: (?:40[13]|429|5\d\d)|- (?:40[13]|429|5\d\d)$`,
  String.raw`\b(?:40[13]|429|5\d\d) (?:Unauthorized|Forbidden|Too Many|Internal Server|Bad Gateway|Service Unavailable|Gateway Time)|\b(?:CERT_[A-Z_]+|\w*SELF_SIGNED_CERT\w*|UNABLE_TO_\w*CERT\w*)\b|self[- ]signed certificate|certificate has expired|issuer certificate|Unsupported engine`].join("|"), "im");
/** The manager itself. A program that a script of the project names is for the project to name in its packages. */
const noManager = (program: string): RegExp => new RegExp(`(?:^|[\\s:'"‘])${program}['"’]?: (?:command not found|not found|No such file or directory)`, "m");

const DONE = "done.json", UP = ".up", NAME = /^[0-9a-f]{16}-[0-9a-f]{6}$/;
const done = (entry: string): Installation | undefined => { const one = json(join(entry, DONE)) as unknown as Installation | undefined; return one && isFolder(one.dir) ? one : undefined; };
const LEAVING = "leaving";
/** Those that this process deletes now. */
const removing = new Set<string>();
/** Whether somebody deletes it at this moment. A process that was stopped in the middle left only its mark. */
const leaves = (entry: string): boolean => { const by = text(join(entry, LEAVING)); return by !== undefined && (Number(by) === process.pid ? removing.has(entry) : isPidLive(Number(by))); };
/** Another process can use it too: the check that a worker asks for, beside its run. Who takes one and who deletes one each write first and then
 * look for what the other wrote, so one of the two always gives way. */
const claim = (entry: string): boolean => { try { writeFileSync(join(entry, `used-${process.pid}`), ""); return !existsSync(join(entry, LEAVING)); } catch { return false; } };
const usersOf = (entry: string): number[] => (isFolder(entry) ? readdirSync(entry) : []).flatMap((name) => /^used-(\d+)$/.exec(name)?.[1] ?? []).map(Number);
/** For this process its checkouts say it, and what it still makes. */
const inUse = (entry: string): boolean => wanted.has(basename(entry).slice(0, 16)) || usersOf(entry).some((pid) => pid === process.pid ? !done(entry) : isPidLive(pid));
const quoted = (path: string): string => `"${path.replace(/["\\]/g, "\\$&")}"`;
/** That commit in a repository of its own, which reads the objects and the settings of the project's: line endings, Git LFS, and where to get an object that
 * a partial clone left out. A script that runs with an installation can write a Git hook or set
 * `core.hooksPath`: in a worktree it would do that for the whole project. */
async function checkoutOf(repo: string, name: string, dir: string, signal?: AbortSignal): Promise<string | undefined> {
  const commit = gitSync(repo, ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`]).stdout.trim();
  if (!commit) return `${name} is no commit`;
  const store = trustedCommonDir(repo), own = join(dir, ".git"), made = spawnSync("git", ["init", "--quiet", "--template=", `--object-format=${commit.length === 40 ? "sha1" : "sha256"}`, dir], { cwd: dirname(dir), env: protectedGitEnv(plainEnv()), encoding: "utf8" });
  if (made.status !== 0) return (made.stderr || String(made.error ?? "")).trim();
  for (const folder of ["objects/info", "info", "hooks"]) mkdirSync(join(own, folder), { recursive: true });
  writeFileSync(join(own, "objects/info/alternates"), `${join(store, "objects")}\n`);
  if (existsSync(join(store, "shallow"))) copyFileSync(join(store, "shallow"), join(own, "shallow"));
  // What must not come from the project stands behind it.
  writeFileSync(join(own, "config"), `${readFileSync(join(own, "config"), "utf8")}[include]\n\tpath = ${quoted(join(store, "config"))}\n[core]\n\tbare = false\n\tworktree = ${quoted(dir)}\n\thooksPath = ${quoted(join(own, "hooks"))}\n\tfsmonitor = false\n\tsparseCheckout = false\n`);
  // For a script that asks which version this is. Without them it says so itself.
  await shGit(`${HERE} git fetch --quiet --no-tags ${shq(store)} '+refs/tags/*:refs/tags/*'`, dir, undefined, {}, signal ? { signal } : {});
  const out = await shGit(`${HERE} git checkout --quiet --detach --no-recurse-submodules ${shq(commit)}`, dir, undefined, {}, signal ? { signal } : {});
  return out.code === 0 ? undefined : (out.stderr || out.stdout).trim() || "git checkout did not end";
}
async function make(repo: string, dir: string, states: readonly State[], key: string, { place, run, signal }: Installer): Promise<Installation> {
  for (const name of isFolder(place) ? readdirSync(place) : []) {
    const entry = join(place, name);
    if (!name.startsWith(key.slice(0, 16)) || done(entry)?.key !== key || !claim(entry)) continue;
    const found = done(entry);
    if (found) return { ...found, reused: true };
  }
  await removeInstallations(repo, place, 2);
  requireDiskSpace(place, "task");
  const outer = states.flatMap(({ root, members }) => [root, ...members].flatMap((folder) => locals(dir, folder))).filter((path) => path.startsWith(".."));
  // As many folders above it as the project needs for what it names beside itself.
  const up = Math.max(1, ...outer.map((path) => path.split(sep).filter((part) => part === "..").length)), started = Date.now();
  const entry = join(place, `${key.slice(0, 16)}-${randomBytes(3).toString("hex")}`), checkout = join(entry, ...Array<string>(up - 1).fill(UP), "checkout");
  mkdirSync(dirname(checkout), { recursive: true });
  claim(entry);
  try {
    const refused = await checkoutOf(repo, gitSync(dir, ["rev-parse", "HEAD"]).stdout.trim(), checkout, signal);
    if (refused !== undefined) throw new InstallError(`no checkout can be made: ${withoutAccess(refused)}`, "environment");
    excludeNodeModules(checkout);
    for (const path of outer) {
      const at = resolve(checkout, path), from = resolve(realPath(repo), path);
      if (!isLink(at) && !existsSync(at) && existsSync(from)) { mkdirSync(dirname(at), { recursive: true }); symlinkSync(from, at); }
    }
    // A script that runs with the installation would find what the change left out in the main checkout. A project in a folder of its own finds the
    // packages around it, as it does there.
    const around = join(realPath(repo), MODULES);
    if (states.some(({ root }) => !root)) hideAll(entry, around, states.flatMap(({ root, members }) => [root, ...members].flatMap((folder) => GROUPS.flatMap((group) => Object.keys(json(join(dir, folder, "package.json"))?.[group] ?? {})).flatMap((name) => [folder, root].map((one) => [name, join(checkout, one, MODULES, name)]))))); else if (isFolder(around) && !existsSync(join(checkout, MODULES))) symlinkSync(around, join(checkout, MODULES));
    const commands: string[] = [], lockfiles: string[] = [];
    const there = packagesOf(checkout, gitSync);
    for (const { root, files, lent } of states) {
      // A file that the change deleted without a commit, such as a lockfile, does not decide here either.
      for (const file of new Set([...filesOf(checkout, root, membersOf(checkout, root, there)), ...files])) {
        const from = lstatSync(join(dir, file), { throwIfNoEntry: false }), to = join(checkout, file);
        if (from?.isSymbolicLink()) continue;
        rmSync(to, { force: true });
        if (from?.isFile()) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(join(dir, file), to); }
      }
      // Settings that Git does not have, such as the access to a registry, stay where they are. A lockfile can change here.
      for (const path of lent) if (LOCKS[path.split(sep).at(-1)!]) copyFileSync(join(repo, path), join(checkout, path)); else symlinkSync(join(realPath(repo), path), join(checkout, path));
      const manager = managerOf(repo, checkout, root);
      if (manager === "berry" && !existsSync(join(checkout, root, "yarn.lock"))) writeFileSync(join(checkout, root, "yarn.lock"), "");
      const locks = (): Map<string, string> => new Map(Object.keys(LOCKS).filter((file) => existsSync(join(checkout, root, file))).map((file) => [join(root, file), JSON.stringify(named(join(checkout, root, file)))]));
      const command = installCommand(manager, checkout, root), before = locks(), result = await run(`${environment(manager)} ${command}`, join(checkout, root));
      throwIfStopped();
      signal?.throwIfAborted();
      if (result.code !== 0) {
        const all = `${result.stdout}\n${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, ""), said = lastLines(withoutAccess(all)), ended = result.code === null ? "it did not end in time" : `exit ${result.code}`;
        throw new InstallError(`${command}${root ? ` in ${root}` : ""} failed (${ended}):\n${said}`, result.code === null || ENVIRONMENT.test(all) || noManager(command.split(" ")[0]!).test(all) ? "environment" : "change", result.code === null);
      }
      commands.push(root ? `${command} (in ${root})` : command);
      for (const [file, content] of locks()) if (before.size && !lent.includes(file) && before.get(file) !== content) lockfiles.push(file);
    }
    const made: Installation = { dir: checkout, key, commands, durationMs: Date.now() - started, reused: false, lockfiles, folders: states.flatMap(({ root, members }) => [root, ...members]) };
    writeFileSync(join(entry, DONE), JSON.stringify(made));
    return made;
  } catch (error) { await discard(entry); signal?.throwIfAborted(); throw error; }
}
/** What a lockfile names: the version of each package, and what the project's own ask for. npm adds words of its own to a file that another version of it wrote. */
function named(path: string): unknown {
  const lock = LOCKS[path.split(sep).at(-1)!] === "npm" ? json(path) : undefined;
  return lock?.packages ? sorted(Object.fromEntries(Object.entries(lock.packages).map(([at, one]) => [at, at.includes(`${MODULES}/`) ? (one as Json).version ?? null : pick(one as Json, GROUPS)]))) : hash(readFileSync(path));
}
const lastLines = (output: string): string => output.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() && !/complete log of this run|Progress: resolved|^\s+at /.test(line)).slice(-15).join("\n").slice(-3000);
/** What a package manager says can hold an address with a password or a token in it. */
const withoutAccess = (said: string): string => redactGateOutput(said.replace(/(:\/\/)[^/\s@]+@/g, `$1${MASK}@`).replace(/(:\/\/[^\s?#'"]+\?)[^\s'"]+/g, `$1${MASK}`).replace(/(_auth\w*|_?password|npmAuth\w+|\btoken)(["']?\s*[=:]\s*)\S+/gi, `$1$2${MASK}`).replace(/\b(Bearer|Basic) [\w.~+/=-]{8,}/gi, `$1 ${MASK}`), process.env);
/** Also one that a stopped process left unfinished. */
const discard = (entry: string): Promise<void> => rm(entry, { recursive: true, force: true, maxRetries: 3 });

/** Gives a checkout the packages that it names: those of the main checkout, or of an installation for this state. */
export async function provide(repo: string, dir: string, installer: Installer): Promise<Provided> {
  const links = (done: boolean): Provided => done ? { ok: true } : { ok: false, cause: "links", error: "the packages cannot be linked into the worktree" };
  const states = realPath(repo) === realPath(dir) ? [] : changed(repo, dir);
  if (!states.length) return links(linkNodeModules(repo, dir, { force: true }));
  const key = keyOf(states), id = `${installer.place}\0${key}`, name = key.slice(0, 16);
  wanted.set(name, (wanted.get(name) ?? 0) + 1);
  try {
    // Two tasks can need the same one. When the first is stopped, or its time ends, the second makes it.
    let installation: Installation | undefined;
    for (let work = making.get(id); !installation && work; work = making.get(id)) installation = await waited(work, installer.signal);
    if (!installation) {
      const work = make(repo, dir, states, key, installer).finally(() => { if (making.get(id) === work) making.delete(id); });
      making.set(id, work);
      installation = await work;
    }
    installer.signal?.throwIfAborted();
    excludeNodeModules(dir);
    giveLocalFiles(repo, dir, gitIn);
    const folders = new Set(states.flatMap(({ root, members }) => [root, ...members]));
    const linked = links(linkDependencies(repo, dir, true, gitSync, (folder) => folders.has(folder) ? installation.dir : repo));
    return linked.ok ? { ok: true, installation } : linked;
  } catch (error) {
    if (error instanceof InstallError) return { ok: false, cause: error.kind, error: error.message };
    throw error;
  } finally { const left = wanted.get(name)! - 1; if (left) wanted.set(name, left); else wanted.delete(name); }
}
const waited = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T | undefined> => new Promise((done, stop) => {
  const end = (): void => stop(signal!.reason);
  if (signal?.aborted) { end(); return; }
  signal?.addEventListener("abort", end, { once: true });
  // What cannot be installed cannot be for the next one either. One that did not end is made again.
  void work.then(done, (error: unknown) => { if (error instanceof InstallError && !error.stopped) stop(error); else done(undefined); }).finally(() => signal?.removeEventListener("abort", end));
});
/** What the main checkout has to install for this commit, and the lockfiles that it left behind. Nothing where both name the same packages. */
export async function owedFor(repo: string, commit: string, place = installsOf(repo)): Promise<{ install: string[]; lockfiles?: string[] } | undefined> {
  const entry = join(place, `${"0".repeat(16)}-${randomBytes(3).toString("hex")}`), dir = join(entry, "checkout");
  mkdirSync(entry, { recursive: true });
  claim(entry);
  try {
    const refused = await checkoutOf(repo, commit, dir);
    if (refused !== undefined) throw new Error(`no checkout of ${commit} can be made: ${withoutAccess(refused)}`);
    const states = changed(repo, dir), key = keyOf(states);
    if (!states.length) return undefined;
    const lockfiles = readdirSync(place).map((name) => done(join(place, name))).find((one) => one?.key === key)?.lockfiles ?? [];
    return { install: states.map(({ root }) => `${COMMANDS[managerOf(repo, dir, root)].split(" ", 2).join(" ")}${root ? ` (in ${root})` : ""}`), ...(lockfiles.length ? { lockfiles } : {}) };
  } finally { await discard(entry); }
}
const keyOf = (states: readonly State[]): string => hash(states.map((one) => `${one.root}\0${one.key}`).join("\n"));
const entryOf = (place: string, path: string): string => join(place, relative(place, path).split(sep)[0]!);

/** Installations that no checkout leads to and no process uses. */
export function unusedInstallations(repo: string, place: string): string[] {
  if (!isFolder(place)) return [];
  const at = realPath(place), used = new Set<string>();
  for (const row of gitSync(repo, ["worktree", "list", "--porcelain", "-z"]).stdout.split("\0")) {
    const dir = row.startsWith("worktree ") ? row.slice(9) : undefined;
    if (dir === undefined || !isFolder(dir)) continue;
    for (const folder of ["", ...packagesOf(dir, gitSync)]) {
      const modules = join(dir, folder, MODULES), from = isLink(modules) ? leads(modules) : givenIn(modules)?.from;
      if (from !== undefined && inside(at, from)) used.add(entryOf(at, from));
    }
  }
  return readdirSync(place).filter((name) => NAME.test(name) && !used.has(join(at, name))).map((name) => join(place, name)).filter((entry) => !inUse(entry) && !leaves(entry));
}
/** False where it is in use after all, or somebody else deletes it. */
export async function removeInstallation(repo: string, place: string, entry: string): Promise<boolean> {
  // While the one before it was deleted, a checkout can have got this one.
  if (!unusedInstallations(repo, place).includes(entry)) return false;
  const mark = join(entry, LEAVING), mine = String(process.pid);
  removing.add(entry);
  try {
    // One of two processes writes it. A mark that is there already was left behind, or came this moment.
    try { writeFileSync(mark, mine, { flag: "wx" }); } catch { if (text(mark) !== mine && leaves(entry)) return false; writeFileSync(mark, mine); }
    if (inUse(entry)) { rmSync(mark, { force: true }); return false; }
    await discard(entry);
    return true;
  } finally { removing.delete(entry); }
}
/** `keep`: so many of the newest stay, since the next checkout often has the same state. */
export async function removeInstallations(repo: string, place: string, keep = 0): Promise<void> {
  const all = unusedInstallations(repo, place).map((entry) => ({ entry, at: statSync(entry, { throwIfNoEntry: false })?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at);
  // No work fails because one stays: the next one tries again, and `tickmarkr clean` says why it cannot go.
  for (const { entry } of all.slice(keep)) try { await removeInstallation(repo, place, entry); } catch { throwIfStopped(); }
}
