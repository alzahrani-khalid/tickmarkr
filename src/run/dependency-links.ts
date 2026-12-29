// v2.55.0: a worktree gets the installed packages of the project through links. A project of one package needs one link, to the whole
// folder. In a monorepo that would lead back to the packages of the main checkout, so there each entry has a link of its own.
import { accessSync, chmodSync, constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { stateDirName } from "../graph/graph.js";
import { barrier, hide, nothing } from "./dependency-barrier.js";
import { CACHE, committed, FAILED, type Git, GIVEN, type Given, inside, isFolder, isLeft, isLink, leads, MODULES, names, own, packagesOf, realPath, STORE, trackedIn } from "./dependency-paths.js";

/** Left by those that change packages where they lie. Through the one link a worker that adds a package would write into the main checkout, where
 * npm makes a folder of its own. Bun leaves nothing there. */
const IN_PLACE = /^\.(?:modules\.yaml|yarn-integrity|yarn-state\.yml|bun|pnpm-workspace-state.*)$/, BUN = ["bun.lock", "bun.lockb"];
/** What the project's own packages mean for the installed ones in this folder. `whole`: nothing in it leads to them, so one link will do.
 * `copied`: packages from elsewhere that use one of them. Node looks from where a file really lies, so these have to lie in the worktree. */
interface Plan { whole: boolean; copied: Set<string>; opened: Set<string>; mine: string[] }
const plans = new Map<string, { stamp: string; plan: Plan }>();

/** What a package asks for, and what the ones inside it do. */
function wants(folder: string): string[] {
  let found: string[] = [];
  try {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
    found = ["dependencies", "optionalDependencies", "peerDependencies"].flatMap((key) => Object.keys(manifest[key] ?? {}));
  } catch { /* no package */ }
  const nested = join(folder, MODULES);
  return isFolder(nested) && !isLink(nested) ? [...found, ...names(nested).filter((name) => !isLink(join(nested, name))).flatMap((name) => wants(join(nested, name)))] : found;
}
/** Those that need one of `known`, and those that need these. Their names are known then. */
function users(needs: ReadonlyMap<string, readonly string[]>, known: Set<string>): Set<string> {
  const found = new Set<string>();
  for (let more = true; more;) {
    more = false;
    for (const [one, of] of needs) if (!found.has(one) && of.some((name) => known.has(name))) { known.add(one); found.add(one); more = true; }
  }
  return found;
}
const read = new Map<string, { stamp: string; needs: Map<string, string[]> }>();
/** What each package needs that lies in this folder itself. */
function lying(at: string, stamp: string): Map<string, string[]> {
  const known = read.get(at);
  if (known?.stamp === stamp) return known.needs;
  const needs = new Map(names(at).filter((name) => !isLink(join(at, name)) && isFolder(join(at, name))).map((name) => [name, wants(join(at, name))]));
  read.set(at, { stamp, needs });
  return needs;
}
/** Changes with every installation. */
const stampOf = (paths: readonly string[]): string => paths.map((path) => lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? "").join(" ");

export function planOf(home: string, folder: string, parts: boolean): Plan {
  const modules = join(home, folder, MODULES), root = join(home, MODULES), all = readdirSync(modules), store = all.find((name) => STORE.test(name) && isFolder(join(modules, name)));
  // Node looks in each folder above. In a project inside the project the packages lie in between.
  const above = folder.split(sep).map((_, i, parts) => join(home, ...parts.slice(0, i), MODULES)).filter((at) => folder && isFolder(at)), scopes = (at: string): string[] => names(at).filter((name) => name.includes(sep)).map((name) => dirname(join(at, name)));
  const notes = stampOf([...[".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"].flatMap((name) => [join(root, name), join(modules, name)]), ...BUN.map((file) => join(home, file))]);
  const here = stampOf([modules, ...scopes(modules)]) + notes, there = above.map((at) => stampOf([at, ...scopes(at)]) + notes);
  const stamp = [here, ...there, store ? stampOf([join(modules, store)]) : "", parts].join("|");
  const known = plans.get(modules);
  if (known?.stamp === stamp) return known.plan;
  const links = (at: string): string[] => names(at).filter((name) => isLink(join(at, name)));
  const ours = (at: string): string[] => links(at).filter((name) => own(home, leads(join(at, name))));
  const mine = ours(modules), theirs = above.map(ours);
  const plan: Plan = { whole: !mine.length && !all.some((name) => IN_PLACE.test(name)) && !BUN.some((file) => existsSync(join(home, file))), copied: new Set(), opened: new Set(), mine };
  // Packages that lie here themselves: npm, Yarn and Bun.
  if (mine.length || theirs.flat().length) {
    const found = new Set<string>();
    above.forEach((at, i) => { for (const name of theirs[i]!) found.add(name); if (found.size) users(lying(at, there[i]!), found); });
    for (const name of mine) found.add(name);
    for (const name of users(lying(modules, here), found)) plan.copied.add(join(modules, name));
  }
  // Packages that lie in a store, with links to what they use: pnpm and Bun.
  const files = store ? readdirSync(join(modules, store)).filter((id) => FILE.test(id)) : [];
  if (store && (parts || mine.length || files.length)) {
    const at = join(modules, store), needs = new Map<string, string[]>(), shares = join(at, MODULES);
    const uses1 = (target: string): string => own(home, target) ? "" : relative(at, target).split(sep)[0]!;
    // What all of them find without a link of their own: in the common folder of the store, and in this one.
    const common = new Map([...links(modules).map((name) => [name, uses1(leads(join(modules, name)))] as const), ...(isFolder(shares) ? links(shares).map((name) => [name, uses1(leads(join(shares, name)))] as const) : [])]);
    const ids = readdirSync(at).filter((id) => id !== MODULES && isFolder(join(at, id, MODULES)));
    // The package itself lies beside its links, and with Yarn next to their folder.
    const itself = (id: string): string[] => [...names(join(at, id, MODULES)).map((name) => join(at, id, MODULES, name)).filter((path) => !isLink(path)), ...[join(at, id, "package")].filter(isFolder)];
    for (const id of ids) needs.set(id, links(join(at, id, MODULES)).map((name) => uses1(leads(join(at, id, MODULES, name)))));
    // One that is asked for and has no link here, an optional one, is found in the common folder.
    if (files.length || [...common.values()].includes("") || users(needs, new Set([""])).size) for (const id of ids) {
      const has = names(join(at, id, MODULES)), loose = itself(id).flatMap(wants).filter((name) => !has.includes(name)).map((name) => common.get(name));
      needs.set(id, [...needs.get(id)!, ...loose.filter((one) => one !== undefined)]);
    }
    // A folder or an archive of the project that is installed as a copy is written again by each installation, also by one in the worktree.
    for (const id of new Set([...users(needs, new Set(["", ...files])), ...ids.filter((one) => files.includes(one))])) {
      plan.opened.add(join(at, id));
      for (const path of itself(id)) plan.copied.add(path);
    }
    if (plan.opened.size || (isFolder(join(at, MODULES)) && ours(join(at, MODULES)).length)) { plan.opened.add(at); plan.whole = false; }
  }
  // This pnpm installs by itself where the lockfile of a branch is another one. It may do that in the worktree only.
  if (store) plan.opened.add(join(modules, store));
  plans.set(modules, { stamp, plan });
  return plan;
}

/** `abc@file+abc` with pnpm and Bun, `file+abc` with pnpm 8 and older, and `abc-file-1234567890` with Yarn. */
const FILE = /(?:^|@)file\+|-file-[0-9a-f]{10}/;
/** What a worktree needs to know of the project while its packages are given to it. */
interface Giving { home: string; dir: string; plan: Plan; folderOf: (name: string) => string | undefined }

/** The same folder for a worktree. A link to a package of the project leads to the one in the worktree. The answer is every folder it made. */
function mirror(from: string, to: string, giving: Giving): string[] {
  const made = [to];
  const { home, dir, plan } = giving, programs = basename(from) === ".bin", scope = basename(from).startsWith("@") ? `${basename(from)}/` : "";
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name), dest = join(to, entry.name);
    if (CACHE.test(entry.name) || entry.name === GIVEN) continue;
    if (entry.isSymbolicLink()) {
      const text = readlinkSync(source), first = leads(source), target = programs && existsSync(source) ? realPath(source) : first;
      if (!own(home, target)) symlinkSync(!inside(home, first) ? first : isAbsolute(text) ? relative(to, join(dir, relative(home, first))) : text, dest);
      else if (programs) program(join(dir, relative(home, target)), dest);
      else {
        // One that the change moved is found by its name. One that it took away fails, for TypeScript as well.
        const here = join(dir, relative(home, target)), name = scope + entry.name;
        const stands = existsSync(join(target, "package.json")) ? existsSync(join(here, "package.json")) : existsSync(here), moved = stands ? undefined : giving.folderOf(name);
        if (stands || moved !== undefined) symlinkSync(relative(to, moved === undefined ? here : join(dir, moved)), dest); else nothing(name, dest, true);
      }
    } else if (plan.copied.has(source)) {
      const scripts = join(source, MODULES, ".bin");
      cpSync(source, dest, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: (path) => path !== scripts });
      if (isFolder(scripts)) made.push(...mirror(scripts, join(dest, MODULES, ".bin"), giving));
    } else if (entry.isDirectory() && (plan.opened.has(source) || (entry.name.startsWith("@") && basename(from) === MODULES) || entry.name === ".bin" || entry.name === MODULES)) made.push(...mirror(source, dest, giving));
    else if (entry.isFile() && (programs || entry.name.startsWith(".") || STORE.test(basename(from)))) written(source, dest, home, dir);
    else symlinkSync(source, dest);
  }
  return made;
}
/** A program of the project. One that is not built yet must not be looked for further up either, where the main checkout has it. */
function program(file: string, dest: string): void {
  try { accessSync(file, constants.X_OK); symlinkSync(relative(dirname(dest), file), dest); return; } catch { /* not there, or git has it as a plain file */ }
  const at = `'${file.replaceAll("'", "'\\''")}'`;
  // The second line is for a shell, the third for `node node_modules/.bin/name`.
  writeFileSync(dest, `#!/bin/sh\n':' //; [ -x ${at} ] && exec ${at} "$@"; exec node ${at} "$@"\nimport(${JSON.stringify(pathToFileURL(file).href)});\n`, { mode: 0o755 });
}
/** A script that starts a program, or what a package manager notes about its installation. pnpm writes the folder of the project into both. */
function written(source: string, dest: string, home: string, dir: string): void {
  const stat = statSync(source);
  if (stat.size > 8_000_000) { cpSync(source, dest, { mode: constants.COPYFILE_FICLONE }); return; }
  const text = readFileSync(source), here = new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[/"'\\s:]|$)`, "gm");
  if (/["$`\\\n]/.test(dir) && text.includes(home)) throw new Error(`a script cannot name this folder: ${dir}`);
  writeFileSync(dest, text.includes(home) ? text.toString("utf8").replace(here, () => dir) : text);
  chmodSync(dest, stat.mode & 0o777);
}

/** The folders of the project that have installed packages, the first one as "". */
const installed = (repo: string, dir: string, git: Git): string[] => candidates(repo, dir, git).filter((folder) => isFolder(join(repo, folder, MODULES)));
function candidates(repo: string, dir: string, git: Git): string[] {
  const fixed = [committed(repo, git), committed(dir, git)];
  return ["", ...packagesOf(dir, git)].filter((folder) => !fixed.some((one) => one.has(folder)));
}

/** Whether any of the installed packages can be given to this checkout. */
export const hasInstalled = (repo: string, dir: string, git: Git): boolean => installed(repo, dir, git).length > 0;

/** What the main checkout has and this one does not is not found there, though it lies above. */
function apart(repo: string, git: Git, folder: string, dir: string, source: string): void {
  if (!isFolder(join(repo, MODULES))) return;
  const modules = realPath(join(repo, MODULES)), home = dirname(modules), { mine } = planOf(home, "", true);
  if (mine.length) barrier(folder, modules, mine, home, dir, trackedIn(repo, git, ["*.ts", "*.tsx", "*.mts", "*.cts"]));
  if (!isFolder(source) || realPath(source) !== modules) hide(folder, modules, mine, isFolder(source) ? realPath(source) : undefined);
}
/**
 * Gives a worktree the installed packages of the project. True where each folder has them as they belong. Without `force`, what is there
 * already stays, and the answer is false for anything but the one link. Where it fails, a link to nothing stands there and every check refuses.
 */
export function linkDependencies(repo: string, dir: string, force: boolean, git: Git, sourceOf: (folder: string) => string = () => repo): boolean {
  if (realPath(dir) === realPath(repo)) return true; // it has the installed packages itself
  const folders = packagesOf(dir, git);
  let done = true, named: Map<string, string> | undefined;
  const folderOf = (name: string): string | undefined => (named ??= new Map(folders.flatMap((folder): [string, string][] => {
    try { return [[String((JSON.parse(readFileSync(join(dir, folder, "package.json"), "utf8")) as { name?: unknown }).name), folder]]; } catch { return []; }
  }))).get(name);
  const at = realPath(dir), above = relative(realPath(repo), at).split(sep);
  for (const folder of candidates(repo, dir, git)) {
    const from = sourceOf(folder), source = join(from, folder, MODULES), dest = join(dir, folder, MODULES), place = join(at, folder);
    // The change took this package away, or put a link in its place.
    if (folder && (!isFolder(place) || realPath(place) !== place)) continue;
    const there = isLink(dest) || existsSync(dest);
    // The installed packages themselves are never touched.
    if (there && !isLink(dest) && isFolder(source) && realPath(dest) === realPath(source)) continue;
    try {
      if (!folder && above[0] === stateDirName(repo)) apart(repo, git, join(realPath(repo), above[0]!), at, source);
      // An installation that has nothing here, or packages of one that this checkout no longer uses.
      if (!isFolder(source)) { if (force && there && (from !== repo || isLeft(dest))) rmSync(dest, { recursive: true, force: true }); continue; }
      const real = realPath(source), home = folder && real.endsWith(join(sep, folder, MODULES)) ? real.slice(0, -join(sep, folder, MODULES).length) : dirname(real);
      const inHome = real === join(home, folder, MODULES) ? folder : "", plan = planOf(home, inHome, folders.length > 0), one = !folder && plan.whole;
      if (one && isLink(dest) && readlinkSync(dest) === source) continue;
      if (!force && there) { done = false; continue; }
      rmSync(dest, { recursive: true, force: true }); // a wrong link, a folder or a file, or none
      if (one) { symlinkSync(source, dest, "dir"); continue; }
      const modules = join(place, MODULES);
      const opened = mirror(real, modules, { home, dir: at, plan, folderOf }).map((path) => relative(modules, path)).filter(Boolean);
      writeFileSync(join(modules, GIVEN), JSON.stringify({ from: real, files: Object.fromEntries(filesIn(modules)), folders: opened } satisfies Given));
    } catch (error) {
      done = false;
      if (there && !force) continue;
      try {
        rmSync(dest, { recursive: true, force: true });
        symlinkSync(`${FAILED}${error instanceof Error ? error.message : String(error)}`.slice(0, 250), dest);
      } catch { /* the answer is false */ }
    }
  }
  return done;
}

/** The files in such a folder that are no links, with their size and time. What tools keep there for themselves is not among them. */
export function filesIn(modules: string, under = ""): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of readdirSync(join(modules, under), { withFileTypes: true })) {
    const path = join(under, entry.name);
    if (!under && (CACHE.test(entry.name) || (entry.isFile() && entry.name.startsWith(".")))) continue;
    if (entry.isDirectory()) for (const [name, stat] of filesIn(modules, path)) found.set(name, stat);
    else if (!entry.isSymbolicLink()) { const { size, mtimeMs } = lstatSync(join(modules, path)); found.set(path, `${size} ${mtimeMs}`); }
  }
  return found;
}
