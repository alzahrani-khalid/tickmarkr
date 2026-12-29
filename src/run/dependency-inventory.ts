// What a worktree has of installed packages: for the refusal, the cache key, the witness of a check and the cleanup.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { filesIn, planOf } from "./dependency-links.js";
import { CACHE, FAILED, type Git, givenIn, inside, isFolder, isLeft, isLink, MODULES, names, own, packagesOf, realPath, STORE } from "./dependency-paths.js";

export interface DependencyLink {
  /** Package link, relative to the first node_modules (including @scope/name). */
  link: string;
  target: string;
  /** `outside`: in another checkout of this project. `elsewhere`: in another project, which no change here can reach. */
  classification: "worktree" | "node_modules" | "outside" | "elsewhere";
  /** The target, in the same words for every checkout of the project. */
  place: string;
}

/** The Git folder that all checkouts of one project share. */
function shared(path: string): string | undefined {
  for (let at = path; ; at = dirname(at)) {
    try {
      const git = join(at, ".git");
      if (statSync(git).isDirectory()) return realPath(git);
      const admin = resolve(at, readFileSync(git, "utf8").replace(/^gitdir: |\r?\n$/g, ""));
      return realPath(existsSync(join(admin, "commondir")) ? resolve(admin, readFileSync(join(admin, "commondir"), "utf8").trim()) : admin);
    } catch { if (dirname(at) === at) return undefined; }
  }
}

/** The folders of a checkout with installed packages in them. */
const folders = (dir: string, git: Git): string[] => ["", ...packagesOf(dir, git)].filter((folder) => lstatSync(join(dir, folder, MODULES), { throwIfNoEntry: false }) !== undefined);
/** Where packages are linked in a node_modules: there itself, and in what tickmarkr opened of its store. */
function levels(modules: string): string[] {
  const store = givenIn(modules) ? readdirSync(modules, { withFileTypes: true }).find((entry) => entry.isDirectory() && STORE.test(entry.name))?.name : undefined;
  if (store === undefined) return [modules];
  const at = join(modules, store), own = readdirSync(at, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name === MODULES ? join(at, name) : join(at, name, MODULES));
  return [modules, ...own.filter((path) => isFolder(path) && !isLink(path)).sort()];
}

/** Inventory only package-level links; never descend into installed packages. */
export function inventoryLinks(worktree: string, git: Git): DependencyLink[] {
  const root = realPath(worktree), links: DependencyLink[] = [], common = shared(root), main = common?.endsWith(`${sep}.git`) ? dirname(common) : common;
  const foreign = (target: string): boolean => common !== undefined && !inside(main!, target) && shared(target) !== common;
  const all = folders(worktree, git).map((folder) => {
    const seen = join(worktree, folder, MODULES);
    if (isLink(seen) && readlinkSync(seen).startsWith(FAILED)) throw new Error(readlinkSync(seen));
    const modules = realPath(seen), given = givenIn(modules), copied = new Set(given?.folders);
    for (const file of Object.keys(given?.files ?? {})) for (let at = dirname(file); at !== "." && !copied.has(at); at = dirname(at)) copied.add(at);
    return { folder, modules, given, copied };
  });
  // Installed are the packages in these folders, and in those that they were given from. A node_modules of another worktree is neither.
  const stores = all.flatMap(({ folder, modules, given, copied }) => [{ folder, at: modules, not: new Set<string>() }, ...(given ? [{ folder, at: given.from, not: copied }] : [])]);
  /** Where the same link leads in the main checkout, in the same words. */
  const placeInMain = (folder: string, from: string, rel: string): string | undefined => {
    try {
      const target = realPath(join(from, rel)), store = all.find(({ given }) => given && inside(given.from, target));
      return store ? join(store.folder && join(store.folder, MODULES), relative(store.given!.from, target)) : relative(resolve(from, ...folder.split(sep).filter(Boolean).map(() => ".."), ".."), target);
    } catch { return undefined; }
  };
  for (const { folder, modules, given } of all) for (const level of levels(modules)) for (const name of names(level)) {
    const path = join(level, name), rel = relative(modules, path);
    if (!isLink(path)) continue;
    const target = realPath(path), store = stores.find(({ at }) => inside(at, target));
    // In place of a copy, or of a folder that was opened, there is a link: it leads to the packages of the main checkout again.
    const classification = own(root, target) ? "worktree" : store !== undefined && !store.not.has(relative(store.at, target)) ? "node_modules" : store === undefined && foreign(target) ? "elsewhere" : "outside";
    const place = classification === "worktree" ? relative(root, target) : classification === "node_modules" ? join(store!.folder && join(store!.folder, MODULES), relative(store!.at, target)) : target;
    // What says the same in the main checkout is no row: there it is the package itself, or lies deeper in a store.
    if (classification === "node_modules" && target === (given && join(given.from, rel))) continue;
    if (level !== modules && (classification === "worktree" || classification === "node_modules") && place === placeInMain(folder, given!.from, rel)) continue;
    links.push({ link: folder ? join("..", folder, MODULES, rel) : rel, target, classification, place });
  }
  // One link to the whole folder, that somebody made: packages in its store can use those of the main checkout.
  for (const { folder, modules, given } of all) if (!given && !inside(root, modules) && existsSync(join(dirname(modules), "package.json"))) {
    for (const path of planOf(dirname(modules), "", true).copied) if (relative(modules, path).startsWith(".")) links.push({ link: join(folder && join("..", folder, MODULES), relative(modules, path)), target: path, classification: "outside", place: path });
  }
  // The same for a folder that was opened: nothing in it is looked at once it is a link.
  for (const { folder, modules, copied } of all) for (const rel of copied) {
    const path = join(modules, rel), link = folder ? join("..", folder, MODULES, rel) : rel;
    if (isLink(path) && !links.some((one) => one.link === link)) links.push({ link, target: realPath(path), classification: "outside", place: realPath(path) });
  }
  return links;
}

/** Whether all that lies in this node_modules came from the project as it is, so that nothing is lost with it. */
export function isGiven(repo: string, dir: string, folder: string): boolean {
  const from = join(repo, folder, MODULES), to = join(dir, folder, MODULES);
  if (isLink(to)) return readlinkSync(to).startsWith(FAILED) || isLeft(to) || (!folder && existsSync(to) && realPath(to) === realPath(from));
  const given = givenIn(to);
  return given !== undefined && [...filesIn(to)].every(([path, stat]) => given.files[path] === stat);
}

/** Every link that stands in these folders, for a check that a test did not change any. */
export function givenLinks(dir: string, git: Git): Map<string, string> {
  const found = new Map<string, string>();
  for (const folder of folders(dir, git)) {
    const modules = join(dir, folder, MODULES);
    if (isLink(modules)) { found.set(modules, existsSync(modules) ? realPath(modules) : readlinkSync(modules)); continue; }
    const look = (at: string): void => {
      for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
        if (entry.isSymbolicLink()) found.set(join(at, entry.name), readlinkSync(join(at, entry.name)));
        else if (entry.isDirectory() && !(at === modules && CACHE.test(entry.name))) look(join(at, entry.name));
      }
    };
    if (givenIn(modules)) look(modules); else for (const name of names(modules)) if (isLink(join(modules, name))) found.set(join(modules, name), readlinkSync(join(modules, name)));
  }
  return found;
}
