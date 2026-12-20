import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { byCodePoint } from "./next.js";

export const isDir = (p: string): boolean => { try { return statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false; } catch { return false; } };
export const isFile = (p: string): boolean => { try { return statSync(p, { throwIfNoEntry: false })?.isFile() ?? false; } catch { return false; } };
export const mtimeNs = (p: string): bigint | null => { try { return statSync(p, { bigint: true, throwIfNoEntry: false })?.mtimeNs ?? null; } catch { return null; } };
/** A path's PHYSICAL target (queue row 394, D-2187 add.52): libc realpath, as the kernel and Python resolve it, never
 *  node's realpathSync, which collapses `..` as text first (so `A/alias/..`, alias -> B/src, would read as A, not B).
 *  A path that does not exist is its longest existing prefix's real path with the rest appended. */
export const realOr = (p: string): string => {
  try { return realpathSync.native(p); } catch {
    const up = dirname(p);
    return up === p ? resolve(p) : resolve(realOr(up), basename(p));
  }
};
export const pyJoin = (a: string, b: string): string => (b.startsWith("/") ? b : a === "" || a.endsWith("/") ? a + b : `${a}/${b}`);
/** os.path.join, never node's join: no `..` collapses as text, so every read goes where the kernel goes (D-2187 add.52). */
export const join = (...parts: string[]): string => parts.reduce(pyJoin);

export type RootProblem = {
  root: string;
  state: "holds no run" | "not found" | "not a directory" | "cannot be read" | "matches nothing";
};
export type BoardRoots = { problems: RootProblem[]; from: "configured" | "session" };

export type RunCandidate = { name: string; t: bigint };
export const newerRun = (a: RunCandidate, b: RunCandidate): boolean =>
  a.t > b.t || (a.t === b.t && byCodePoint(a.name, b.name) > 0);
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

function statEntry(path: string) {
  try { return statSync(path); } catch (error) {
    if (!missing(error)) throw error;
    return undefined;
  }
}

/** The session scan keeps its existing error handling. Configured scans distinguish absence from other errors. */
function newestRun(root: string, strict: boolean): RunCandidate | undefined {
  const runs = join(root, "runs");
  if (!(strict ? statEntry(runs)?.isDirectory() : isDir(runs))) return undefined;
  let best: RunCandidate | undefined;
  for (const name of readdirSync(runs).sort(byCodePoint)) {
    const folder = join(runs, name);
    const journal = join(folder, "journal.jsonl");
    if (strict && !statEntry(folder)?.isDirectory()) continue;
    let t: bigint | null | undefined;
    if (strict) {
      try { t = statSync(journal, { bigint: true }).mtimeNs; } catch (error) {
        if (!missing(error)) throw error;
      }
    } else {
      t = mtimeNs(journal);
    }
    if (t != null && (!best || newerRun({ name, t }, best))) best = { name, t };
  }
  return best;
}

type InspectedRoot = { state: Exclude<RootProblem["state"], "matches nothing"> | "has run"; run?: RunCandidate };

function rootKind(path: string): "directory" | "not found" | "not a directory" | "cannot be read" {
  try {
    const root = statEntry(path);
    return !root ? "not found" : root.isDirectory() ? "directory" : "not a directory";
  } catch {
    return "cannot be read";
  }
}

function inspectDirectory(path: string): InspectedRoot {
  try {
    const run = newestRun(path, true);
    return run ? { state: "has run", run } : { state: "holds no run" };
  } catch (error) {
    // The runs entry may vanish between stat and readdir.
    return { state: missing(error) ? "holds no run" : "cannot be read" };
  }
}

/** A missing root belongs to another project only if an existing ancestor proves it. */
function existingParent(path: string): string | null {
  let parent = dirname(path);
  while (true) {
    try { return realpathSync.native(parent); } catch (error) {
      const up = dirname(parent);
      if (parent === up || (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR")) return null;
      parent = up;
    }
  }
}

/** The closed configured root table. Each argument keeps its spelling. Across a glob's own-project matches,
 *  an unreadable match is reported at its concrete path, even when a sibling holds a run. */
export function configuredRoots(
  args: readonly { root: string; isGlob: boolean; paths: string[] }[],
  otherProject: (physical: string, present: boolean) => boolean,
) {
  const inspected = new Map<string, InspectedRoot>();
  const directories = new Map<string, InspectedRoot>();
  const counted = new Set<string>();
  const ignored: string[] = [];
  const problems: RootProblem[] = [];
  const physical = new Set<string>();
  let configured = false;

  for (const { root, isGlob, paths } of args) {
    if (paths.length === 0) {
      configured = true;
      problems.push({ root, state: "matches nothing" });
      continue;
    }

    const matches: { path: string; result: InspectedRoot }[] = [];
    for (const path of paths) {
      // Resolve project membership before listing any runs. A dangling link's parent
      // decides its project because the link has no physical target.
      const kind = rootKind(path);
      const present = kind !== "not found";
      const target = present ? realOr(path) : existingParent(path);
      if (target !== null && otherProject(target, present)) {
        if (present) ignored.push(path);
        continue;
      }

      let result: InspectedRoot;
      if (kind === "directory" && target !== null) {
        result = directories.get(target) ?? inspectDirectory(path);
        directories.set(target, result);
      } else {
        result = { state: kind === "directory" ? "cannot be read" : kind };
      }
      matches.push({ path, result });
      inspected.set(path, result);
      if (present && target !== null) {
        counted.add(path);
        physical.add(target);
      }
    }

    if (matches.length === 0) continue;
    configured = true;
    if (!isGlob) {
      const { state } = matches[0].result;
      if (state !== "has run") problems.push({ root, state });
      continue;
    }
    const unreadable = matches.filter(({ result }) => result.state === "cannot be read");
    if (unreadable.length) {
      for (const { path } of unreadable) problems.push({ root: path, state: "cannot be read" });
    } else if (!matches.some(({ result }) => result.state === "has run")) {
      problems.push({ root, state: "holds no run" });
    }
  }
  return { counted, inspected, directories, ignored, problems, physical, configured };
}

export function runUnder(root: string, automatic: boolean, given: ReturnType<typeof configuredRoots>): RunCandidate | undefined {
  if (!automatic) return given.inspected.get(root)?.run;
  // A successful configured scan of this physical directory can also serve the checkout walk.
  // If it could not finish, keep the legacy session scan, including its directory-listing error.
  const scanned = given.directories.size ? given.directories.get(realOr(root)) : undefined;
  return scanned?.run ?? newestRun(root, false);
}

export function rootSource(root: string, given: ReturnType<typeof configuredRoots>): BoardRoots | undefined {
  if (!given.configured) return undefined;
  const from = given.physical.has(realOr(root)) ? "configured" : "session";
  return from === "session" || given.problems.length ? { problems: given.problems, from } : undefined;
}
