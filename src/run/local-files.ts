import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { shq } from "../adapters/types.js";
import { trustedCommonDir } from "./git-trust.js";

/**
 * v2.60.0: what a checkout needs and Git does not have: what `.worktreeinclude` names, and the content of submodules. Without them a test fails in every worktree, and at the base of `verify`, for a reason that is not in the change.
 * They are copies: the main checkout stays as it is, and what a task writes into them is not kept.
 * v3.0.0: no file is copied that no person named, an ignored `.env` neither. It can hold keys to things that a worker or a test should not reach.
 */
export type Git = (cwd: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => { status: number | null; stdout: string };
/** A Git hook that starts tickmarkr says which repository it means. Here a command means the one of its folder. */
const REDIRECTS = ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"];
const plain = (git: Git, index?: string): Git => (cwd, args) => git(cwd, args, { env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !REDIRECTS.includes(name))), GIT_NO_LAZY_FETCH: "1", ...(index ? { GIT_INDEX_FILE: index } : {}) } });
/** The same file that other tools read for their worktrees, with the patterns of a .gitignore. */
export const INCLUDE = ".worktreeinclude";
export const SETTINGS = /(?:^|\/)\.(?:env|dev\.vars)(?:\.[^/]+)?$/;
const RECORD = "tickmarkr-files.json", MAX_BYTES = 1024 * 1024;
/** `from`: the main checkout. `files`: the digest of each. `modules`: the commit of each. */
interface Given { from?: string; files: Record<string, string>; modules: Record<string, string> }
export interface LocalFiles { from?: string; files: string[]; modules: string[] }

const hash = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
const listed = (git: Git, cwd: string, args: readonly string[]): string[] => { const out = plain(git)(cwd, args); return out.status === 0 ? out.stdout.split("\0").filter(Boolean) : []; };
const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };
/** Not one behind a link. */
const ownKind = (path: string): "file" | "folder" | "other" | undefined => {
  try { const at = lstatSync(path, { throwIfNoEntry: false }); return at === undefined ? undefined : at.isFile() ? "file" : at.isDirectory() ? "folder" : "other"; } catch { return undefined; }
};
const present = (path: string): boolean => ownKind(path) !== undefined;
/** A task can put a link where the project has a folder. Nothing is written or removed behind one. */
const throughFolders = (dir: string, path: string): boolean => path.split("/").slice(0, -1).every((_part, i, parts) => [undefined, "folder"].includes(ownKind(join(dir, ...parts.slice(0, i + 1)))));

/** The Git directory of this checkout alone, without a command. */
function adminOf(dir: string): string | undefined {
  const at = join(dir, ".git");
  try {
    if (lstatSync(at).isDirectory()) return at;
    const named = /^gitdir: (.+)$/m.exec(readFileSync(at, "utf8"))?.[1];
    return named === undefined ? undefined : isAbsolute(named) ? named : resolve(dir, named);
  } catch { return undefined; }
}
function recordOf(dir: string): Given {
  try {
    const { from, files, modules } = JSON.parse(readFileSync(join(adminOf(dir)!, RECORD), "utf8")) as Given;
    return { from, files: { ...files }, modules: { ...modules } };
  } catch { return { files: {}, modules: {} }; }
}

/** Of these paths, the ones that this checkout ignores. */
function ignoredIn(dir: string, paths: readonly string[], git: Git): Set<string> {
  const ignored = new Set<string>();
  for (let i = 0; i < paths.length; i += 500) for (const path of plain(git)(dir, ["-c", "core.quotePath=false", "check-ignore", "--", ...paths.slice(i, i + 500)]).stdout.split("\n")) if (path) ignored.add(path);
  return ignored;
}

const OTHERS = ["ls-files", "-z", "--others", "--ignored"];
const apart = (repo: string, path: string): boolean => !/(?:^|\/)(?:node_modules|\.git)\//.test(path) && !path.startsWith(".tickmarkr/") && isFile(join(repo, path));
/** The files of the main checkout that every other checkout gets: those that `.worktreeinclude` names and Git ignores. */
export function localFilesOf(repo: string, git: Git): string[] {
  if (!isFile(join(repo, INCLUDE))) return [];
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-include-"));
  try {
    writeFileSync(join(scratch, "own"), `${readFileSync(join(repo, INCLUDE), "utf8")}\n`);
    const named = listed(git, repo, [...OTHERS, `--exclude-from=${join(scratch, "own")}`, "--", ".", ":(exclude,glob)**/node_modules/**", ":(exclude,top).tickmarkr"]).filter((path) => apart(repo, path));
    return [...ignoredIn(repo, named, git)].sort();
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
/** With the settings that nobody named: a worker or a check can read those of the main checkout too, and print them. A folder that is ignored as a whole is not looked into. */
export function settingsFilesOf(repo: string, git: Git): string[] {
  const usual = listed(git, repo, [...OTHERS, "--exclude-standard", "--directory"]).filter((path) => SETTINGS.test(path) && apart(repo, path) && statSync(join(repo, path)).size <= MAX_BYTES);
  return [...new Set([...usual, ...localFilesOf(repo, git)])].sort();
}

/** The submodules that a checkout names, and whether each was fetched in it. */
function modulesOf(repo: string, git: Git): { path: string; fetched: boolean }[] {
  return !existsSync(join(repo, ".gitmodules")) ? [] : listed(git, repo, ["ls-files", "--stage", "-z"]).flatMap((row) => /^160000 .*?\t(.+)$/s.exec(row)?.[1] ?? []).map((path) => ({ path, fetched: existsSync(join(repo, path, ".git")) }));
}

/** For a verdict that is kept: with other values in these files it can be another one. */
export function localFilesKey(repo: string, git: Git): string | undefined {
  const all = [...settingsFilesOf(repo, git).flatMap((path) => { try { return [`${path}\0${hash(readFileSync(join(repo, path)))}`]; } catch { return []; } }), ...modulesOf(repo, git).filter(({ fetched }) => fetched).map(({ path }) => path)];
  return all.length ? hash(all.join("\n")).slice(0, 16) : undefined;
}
/** The same for any checkout: for one that got copies, from what it was given. */
export function filesKeyOf(dir: string, git: Git): string | undefined {
  const given = recordOf(dir), all = [...Object.entries(given.files), ...Object.entries(given.modules)];
  if (given.from === undefined) return present(join(dir, ".git")) ? localFilesKey(dir, git) : undefined;
  return all.length ? hash(all.map((one) => one.join("\0")).sort().join("\n")).slice(0, 16) : undefined;
}

const moduleIndex = (admin: string, name: string): string => join(admin, `tickmarkr-module-${hash(name).slice(0, 16)}`);
/** Git in the submodule of the main checkout, for the files of another folder and with an index of their own. Undefined where Git would use another
 * index: that of the submodule holds what the user has staged there. */
function gitFor(from: string, to: string, index: string, git: Git): ((...args: string[]) => ReturnType<Git>) | undefined {
  const store = plain(git)(from, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  const run = (...args: string[]): ReturnType<Git> => plain(git, index)(from, [`--git-dir=${store}`, `--work-tree=${to}`, ...args]);
  return store && run("rev-parse", "--git-path", "index").stdout.trim() === index ? run : undefined;
}
/** Whether the folder of a submodule holds nothing but what was given, or nothing at all. What its own .gitignore names was made by a build. */
export function isGivenModule(repo: string, dir: string, path: string, git: Git): boolean {
  const { modules } = recordOf(dir), admin = adminOf(dir);
  return [path, ...Object.keys(modules).filter((name) => name.startsWith(`${path}/`))].every((name) => {
    const to = join(dir, name), from = join(repo, name), kind = ownKind(to);
    if (kind === undefined || (kind === "folder" && !readdirSync(to).length)) return true;
    const index = admin && moduleIndex(admin, name);
    if (!index || kind !== "folder" || modules[name] === undefined || existsSync(join(to, ".git")) || !existsSync(index) || !existsSync(join(from, ".git"))) return false;
    const run = gitFor(from, to, index, git);
    if (!run) return false;
    run("update-index", "-q", "--refresh");
    const changed = run("diff-files", "--quiet", "--ignore-submodules=all"), added = run("ls-files", "--others", "--exclude-standard", "-z");
    return changed.status === 0 && added.status === 0 && !added.stdout;
  });
}
/** A submodule of this checkout, fetched or not, whose folder has files that nobody gave it. Git keeps none of them. One with a Git of its own answers for itself. */
export function heldInModule(repo: string, dir: string, git: Git): string | undefined {
  const links = existsSync(join(dir, ".gitmodules")) ? listed(git, dir, ["ls-files", "--stage", "-z"]).flatMap((row) => /^160000 .*?\t(.+)$/s.exec(row)?.[1] ?? []) : [];
  return [...new Set([...links, ...Object.keys(recordOf(dir).modules)])].find((path) => !existsSync(join(dir, path, ".git")) && !isGivenModule(repo, dir, path, git));
}
/** Its content goes, where no task changed it and none of it was committed. */
function takeModule(repo: string, dir: string, name: string, admin: string, given: Given, git: Git): void {
  if (throughFolders(dir, name) && ownKind(join(dir, name)) === "folder" && !listed(git, dir, ["ls-files", "-z", "--", `:(literal)${name}`]).some((path) => path.startsWith(`${name}/`)) && isGivenModule(repo, dir, name, git)) for (const one of readdirSync(join(dir, name))) rmSync(join(dir, name, one), { recursive: true, force: true });
  delete given.modules[name];
  rmSync(moduleIndex(admin, name), { force: true });
}
/** Puts the content of each submodule into its folder, as the commit names it, from the submodule of the main checkout. Git takes such a folder for one
 * that was not fetched: nothing in it is a change, and nothing of it can be committed. */
function giveModules(repo: string, dir: string, links: readonly string[], at: string, admin: string, given: Given, git: Git): Set<string> {
  const seen = new Set<string>(), keep = (name: string): void => { for (const one of Object.keys(given.modules)) if (one === name || one.startsWith(`${name}/`)) seen.add(one); };
  for (const row of links) {
    const [, commit, path] = /^160000 (?:commit )?([0-9a-f]{40,64})(?: 0)?\t(.+)$/s.exec(row) ?? [], name = `${at}${path}`;
    if (!commit || !path || !throughFolders(dir, name)) continue;
    const from = join(repo, name), to = join(dir, name), kind = ownKind(to), known = given.modules[name];
    // A folder without a `.git` belongs to the project around it, and Git would answer for that one. What a task put in its place stays there.
    if ((kind !== undefined && kind !== "folder") || existsSync(join(to, ".git"))) continue;
    if (!existsSync(join(from, ".git")) || plain(git)(from, ["cat-file", "-e", `${commit}^{commit}`]).status !== 0) {
      if (known !== undefined && known !== commit) takeModule(repo, dir, name, admin, given, git);
      else if (known !== undefined) keep(name);
      continue;
    }
    if (known === undefined && kind === "folder" && readdirSync(to).length) continue;
    const index = moduleIndex(admin, name), run = gitFor(from, to, index, git);
    if (!run) continue;
    if (known !== commit) {
      if (known !== undefined) {
        const old = new Set(run("ls-files", "-z").stdout.split("\0").filter(Boolean)), there = (path: string): boolean => throughFolders(to, path) && ["file", "other"].includes(ownKind(join(to, path))!);
        const theirs = (path: string): boolean => ownKind(join(to, path)) === "folder" ? readdirSync(join(to, path)).some((one) => theirs(`${path}/${one}`)) : present(join(to, path)) && !old.has(path);
        const inTheWay = (path: string): boolean => { const folder = path.split("/").findIndex((_part, i, parts) => i < parts.length - 1 && ownKind(join(to, ...parts.slice(0, i + 1))) !== "folder"); return theirs(folder < 0 ? path : path.split("/").slice(0, folder + 1).join("/")); };
        // A task has its own file where the new commit has a file or a folder: nothing is written over it, and it is found at the end (isGivenModule).
        if (listed(git, from, ["ls-tree", "-r", "-z", "--name-only", commit]).some((path) => !old.has(path) && inTheWay(path))) { keep(name); continue; }
        // The files of the commit before go. What a task put beside them stays.
        for (const path of old) if (there(path)) rmSync(join(to, path));
      }
      rmSync(index, { force: true });
    }
    mkdirSync(to, { recursive: true });
    if ((!existsSync(index) && run("read-tree", commit).status !== 0) || run("checkout-index", "--all", "--force", "--index", "--quiet").status !== 0) continue;
    given.modules[name] = commit;
    seen.add(name);
    for (const one of giveModules(repo, dir, listed(git, from, ["ls-tree", "-r", "-z", commit]).filter((one) => one.startsWith("160000 ")), `${name}/`, admin, given, git)) seen.add(one);
  }
  return seen;
}

/** Gives a checkout these files, or gives them again: before each check they are what the main checkout has. */
export function giveLocalFiles(repo: string, dir: string, git: Git): LocalFiles {
  const admin = adminOf(dir);
  if (!admin || resolve(repo) === resolve(dir) || !existsSync(admin)) return { files: [], modules: [] };
  // Settings in a folder that this commit has not got are for nobody.
  const before = recordOf(dir), given: Given = { from: repo, files: {}, modules: { ...before.modules } }, wanted = localFilesOf(repo, git).filter((path) => throughFolders(dir, path) && (!SETTINGS.test(path) || present(dirname(join(dir, path)))));
  // What this checkout does not ignore would be committed with the next `git add`.
  const ignored = ignoredIn(dir, [...new Set([...wanted, ...Object.keys(before.files).filter((path) => throughFolders(dir, path))])], git);
  for (const path of wanted) {
    const from = join(repo, path), to = join(dir, path), was = before.files[path], kind = ownKind(to);
    // A task that has Git know it now is told so, if it holds a secret (evidenceGate).
    if (!ignored.has(path) && was !== undefined) given.files[path] = was;
    if (!ignored.has(path) || kind === "folder" || (kind !== undefined && was === undefined)) continue;
    try {
      const content = readFileSync(from);
      if (kind !== "file" || !readFileSync(to).equals(content)) {
        rmSync(to, { force: true });
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
      given.files[path] = hash(content);
    } catch { /* it went away, or may not be read */ }
  }
  // One that is no longer wanted goes from here too.
  for (const [path, was] of Object.entries(before.files)) {
    if (given.files[path] !== undefined || !throughFolders(dir, path) || ownKind(join(dir, path)) !== "file") continue;
    if (ignored.has(path) && hash(readFileSync(join(dir, path))) === was) rmSync(join(dir, path)); else given.files[path] = was;
  }
  const seen = !existsSync(join(dir, ".gitmodules")) ? new Set<string>() : giveModules(repo, dir, listed(git, dir, ["ls-files", "--stage", "-z"]).filter((row) => row.startsWith("160000 ")), "", admin, given, git);
  // A task can take a submodule out, or move it.
  for (const name of Object.keys(given.modules).sort((a, b) => b.length - a.length)) if (!seen.has(name)) takeModule(repo, dir, name, admin, given, git);
  // Also where there is nothing to give: that tells it from a worktree of the user's own, whose files are its own.
  writeFileSync(join(admin, RECORD), JSON.stringify(given));
  return { files: Object.keys(given.files), modules: Object.keys(given.modules) };
}

/** What this checkout has of them. */
export function givenLocalFiles(dir: string): LocalFiles {
  const { from, files, modules } = recordOf(dir);
  return { from, files: Object.keys(files), modules: Object.keys(modules) };
}

/** `git submodule update` in a script of the project refuses a folder with files. Told so, it leaves alone what is there already. */
export function modulesEnv(dir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const modules = Object.keys(recordOf(dir).modules).filter((name, _i, all) => !all.some((other) => name.startsWith(`${other}/`))), first = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  if (!modules.length) return {};
  // Git asks by the name in .gitmodules, which is the path unless somebody moved the submodule.
  const text = (() => { try { return readFileSync(join(dir, ".gitmodules"), "utf8"); } catch { return ""; } })();
  const names = text.split(/^\s*\[submodule "/im).slice(1).flatMap((part) => modules.includes(/^\s*path\s*=\s*"?(.+?)"?\s*$/m.exec(part)?.[1] ?? "") ? [part.slice(0, part.indexOf("\"]"))] : []);
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(first + names.length)], ...names.flatMap((name, i) => [[`GIT_CONFIG_KEY_${first + i}`, `submodule.${name}.update`], [`GIT_CONFIG_VALUE_${first + i}`, "none"]])]);
}
/** The same for a shell that builds an environment of its own. */
export const modulesExport = (dir: string): string => Object.entries(modulesEnv(dir)).map(([name, value]) => `export ${name}=${shq(value)}`).join("; ");

/** Whether a path of this checkout is such a copy. What a task or a test wrote into it is not kept. In a folder, all of it has to be. */
export function isGivenCopy(dir: string, path: string, files = recordOf(dir).files): boolean {
  const at = path.replace(/\/$/, ""), kind = ownKind(join(dir, at));
  if (kind !== "folder") return kind === "file" && files[at] !== undefined;
  const inside = readdirSync(join(dir, at));
  return inside.length > 0 && inside.every((name) => isGivenCopy(dir, `${at}/${name}`, files));
}

const MISSES = /ENOENT|ERR_MODULE_NOT_FOUND|no such file|cannot find|can't (?:find|open|resolve)|could not (?:find|open|read|resolve|load)|not found|does not exist|doesn't exist|unable to (?:find|open|read|resolve|load)|failed to (?:find|open|read|resolve|load)/i;
const ENDS = ["", ".js", ".cjs", ".mjs", ".ts", ".json", "/index.js", "/index.ts", "/index.json"];
/** The paths in this checkout that its output says are missing, and that are. */
export function missingIn(here: string, output: string): string[] {
  const lines = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").slice(0, 20_000), inside = (path: string): string => path.replace(/^\/private(?=\/)/, ""), root = inside(here);
  const missing = new Set<string>();
  for (const [i, line] of lines.entries()) {
    if (!MISSES.test(line) || line.length > 4_000) continue;
    // A module is looked for from the file that asks for it, which stands in the same line or below it.
    // The path of the checkout itself can have a space in it.
    const around = lines.slice(i, i + 6).join(" ").replaceAll(`/private${root}/`, "\uE000").replaceAll(`${root}/`, "\uE000"), folders = ["", ...[...around.matchAll(/\uE000([^\s'"`():,]+)/g)].map(([, path]) => dirname(path!))];
    // Without quotes, a name such as VERSION is one where the error stands right behind it. So is one with a space.
    const spaced = [...line.matchAll(/(?<!\w)(['"`])([^'"`]{2,300})\1(?!\w)/g), ...line.matchAll(/(?:^|(:) )(?:(?:open|l?stat|read|chdir|cannot (?:open|stat|access)) )?([^:'"`]{2,300}): no such file/gi)].filter(([, , name]) => /\S\s+\S/.test(name!)).map(([all, , name]): (string | undefined)[] => [all, name]);
    for (const [, quoted, bare, told] of [...line.matchAll(/['"`]([^'"`\s]{2,300})['"`]|((?:\.{0,2}\/)?[\w.@-]+(?:\/[\w.@-]+)*\/?)(: no such file)?/gi), ...spaced]) {
      const word = inside((quoted ?? bare)!.replace(/^file:\/\//, "")).replace(/[.:]+$/, ""), own = word.startsWith(`${root}/`) ? word.slice(root.length + 1) : word;
      if (!own || own.startsWith("/") || (quoted === undefined && !told && !/[./]/.test(own))) continue;
      for (const folder of word === own ? folders : [""]) {
        const path = join(folder, own).replace(/\/$/, "");
        if (path.startsWith("..") || /(?:^|\/)(?:node_modules|\.git|\.tickmarkr)(?:\/|$)/.test(path) || present(join(here, path))) continue;
        missing.add(path);
        if (missing.size >= 400) return [...missing];
      }
    }
  }
  return [...missing];
}
/** The first of these paths that is in the main checkout although Git does not have it, and not `here`. */
export function onlyIn(repo: string, here: string | undefined, paths: readonly string[], git: Git): string | undefined {
  for (const path of paths) {
    const file = ENDS.map((end) => path + end).find((one) => present(join(repo, one)) && (here === undefined || !present(join(here, one))));
    if (file !== undefined && !listed(git, repo, ["ls-files", "-z", "--", `:(literal)${file}`]).length) return file;
  }
  return undefined;
}
export const missingHere = (repo: string, here: string, output: string, git: Git): string | undefined => onlyIn(repo, here, missingIn(here, output), git);
/** For a failed check in a worktree: what it misses can be a file that only the main checkout has. */
export function missingNote(dir: string, output: string, git: Git): string | undefined {
  if (!MISSES.test(output)) return undefined;
  let common: string;
  try { common = trustedCommonDir(dir); } catch { return undefined; }
  const main = dirname(common), file = basename(common) !== ".git" || resolve(main) === resolve(dir) ? undefined : missingHere(main, dir, output, git);
  return file && `${file} is in the main checkout, but not in Git, so this worktree has not got it. If a command makes it, the check has to run that command first. If not, a person can name it in \`${INCLUDE}\` in the main checkout, and each worktree gets a copy.`;
}

/** For `doctor`: what a worktree gets, and what it cannot get. */
export function localFilesFinding(repo: string, git: Git): { verdict: "pass" | "warn"; detail: string } | undefined {
  const files = localFilesOf(repo, git), out = settingsFilesOf(repo, git).filter((path) => !files.includes(path)), modules = modulesOf(repo, git), there = modules.filter(({ fetched }) => fetched).map(({ path }) => path), empty = modules.filter(({ fetched }) => !fetched).map(({ path }) => path);
  const few = (all: readonly string[]): string => all.length > 5 ? `${all.slice(0, 5).join(", ")} and ${all.length - 5} more` : all.join(", ");
  if (!files.length && !out.length && !modules.length) return undefined;
  return { verdict: empty.length ? "warn" : "pass", detail: [[
    files.length ? `each worktree of a run gets a copy of ${few(files)}, which \`${INCLUDE}\` names` : "",
    out.length ? `${few(out)} ${out.length > 1 ? "stay" : "stays"} in this checkout alone. If the tests need ${out.length > 1 ? "them" : "it"}, name ${out.length > 1 ? "them" : "it"} in \`${INCLUDE}\`` : "",
    there.length ? `each worktree gets the content of ${few(there)}` : "",
  ].filter(Boolean).join("; "), empty.length ? `${few(empty)} ${empty.length > 1 ? "are submodules that were" : "is a submodule that was"} not fetched here, so no worktree has ${empty.length > 1 ? "them" : "it"}. Run \`git submodule update --init --recursive\`` : "",
  ].filter(Boolean).join(". ") };
}
