// Links and folders of installed packages, as dependency-links.ts, dependency-barrier.ts and dependency-inventory.ts read them.
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** One question to the system. The other form asks for each folder of a path, and a store has thousands of links. */
export const realPath = (path: string): string => realpathSync.native(path);
export const MODULES = "node_modules";
/** Where pnpm, Bun and Yarn keep the packages themselves, each in a folder of its own. */
export const STORE = /^\.(?:pnpm|bun|store)$/;
/** What tickmarkr put into such a folder: from where, the size and the time of each file that is no link, and the folders that it opened. */
export const GIVEN = ".tickmarkr-given.json";
export interface Given { from: string; files: Record<string, string>; folders: string[] }
export const givenIn = (modules: string): Given | undefined => { try { return JSON.parse(readFileSync(join(modules, GIVEN), "utf8")) as Given; } catch { return undefined; } };
/** Installations for changes that name other packages than the main checkout has, each in a folder of its own: `installation.ts`. */
export const INSTALLS = "installs.noindex";
/** Whether this node_modules of a worktree came from such an installation, or from the main checkout before it lost its own. */
export const isLeft = (modules: string): boolean => isLink(modules) ? leads(modules).split(sep).includes(INSTALLS) : givenIn(modules) !== undefined;
/** Stands in the place of packages that could not be given. Without it Node would go up, and find those of the main checkout. */
export const FAILED = "tickmarkr could not give this worktree its packages: ";
/** What a tool keeps there for itself. Each worktree has its own. With its note Yarn 4 would change packages in place, through their links,
 * where a worker adds one. Without it Yarn installs all of them into the worktree. */
export const CACHE = /^\.(?:cache|vite|vite-temp|vitest|tmp|temp|pnpm-task-run-state-v\d+|yarn-state\.yml)$/;

export type Git = (dir: string, args: readonly string[]) => { status: number | null; stdout: string };

/** Of two full paths without `..`. */
export const inside = (parent: string, target: string): boolean => target === parent || target.startsWith(parent.endsWith(sep) ? parent : parent + sep);
export const isFolder = (path: string): boolean => { try { return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true; } catch { return false; } };
export const isLink = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
/** Whether this is code of the project, and not a package that was installed there. */
export const own = (home: string, target: string): boolean => inside(home, target) && !relative(home, target).split(sep).includes(MODULES);
/** Where a link leads, whether anything is there or not. A full path may go through a linked folder, as /tmp does on a Mac. */
export function leads(link: string): string {
  const text = readlinkSync(link);
  if (!isAbsolute(text)) return resolve(dirname(link), text);
  try { return join(realPath(dirname(text)), basename(text)); } catch { return text; }
}
/** The packages in such a folder by their names, `@scope/name` too. */
export function names(folder: string): string[] {
  const all = readdirSync(folder, { withFileTypes: true }).filter(({ name }) => !name.startsWith("."));
  return all.flatMap((entry) => entry.name.startsWith("@") && entry.isDirectory() ? readdirSync(join(folder, entry.name)).filter((name) => !name.startsWith(".")).map((name) => join(entry.name, name)) : [entry.name]).sort();
}

const listed = new Map<string, { stamp: string; paths: string[] }>();
/** The files in Git that these patterns name. */
export function trackedIn(dir: string, git: Git, patterns: readonly string[]): string[] {
  const key = [dir, ...patterns].join("\0");
  let stamp = "";
  try {
    const at = join(dir, ".git"), index = join(statSync(at).isDirectory() ? at : resolve(dir, readFileSync(at, "utf8").replace(/^gitdir: |\r?\n$/g, "")), "index"), { mtimeMs, size, ino } = statSync(index);
    stamp = `${mtimeMs} ${size} ${ino}`;
  } catch { /* asked each time */ }
  const known = listed.get(key);
  if (stamp && known?.stamp === stamp) return known.paths;
  let status: number | null = null, stdout = "";
  // Changed Git metadata is refused where the work itself is read. Here it means that only the first folder is known.
  try { ({ status, stdout } = git(dir, ["ls-files", "-z", "--", ...patterns])); } catch { /* no other folder */ }
  const paths = status === 0 ? [...new Set(stdout.split("\0").filter(Boolean))].sort() : [];
  if (stamp && status === 0) listed.set(key, { stamp, paths });
  return paths;
}
/** The folders whose node_modules is in Git: a fixture, or a project that commits it. Git itself gives it to each checkout, and it stays as it is. */
export const committed = (dir: string, git: Git): Set<string> => new Set(trackedIn(dir, git, [MODULES, `*/${MODULES}`, `${MODULES}/*`, `*/${MODULES}/*`]).map((path) => { const parts = path.split("/"); return parts.slice(0, parts.indexOf(MODULES)).join(sep); }));
/** The folders below the first one that have a package.json in Git, and no node_modules there. */
export function packagesOf(dir: string, git: Git): string[] {
  const fixed = committed(dir, git);
  return trackedIn(dir, git, ["*/package.json"]).filter((path) => !path.split("/").includes(MODULES)).map((path) => dirname(path)).filter((folder) => !fixed.has(folder)).sort();
}
