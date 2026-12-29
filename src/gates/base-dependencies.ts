import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { basename, dirname, normalize } from "node:path/posix";
import picomatch from "picomatch";
import { parse } from "yaml";
import { gitSync } from "../run/git.js";
import { fields, FOR_BUILD, LOCKS, overrides, packagesIn, PYTHON_LOCKS, shadowed } from "./package-records.js";

const REQUIREMENTS = /(?:^|\/)[^/]*(?:requirements|constraints)[^/]*(?:\/[^/]+)?\.(?:txt|in)$/;
const SAMPLES = /(?:^|\/)(?:node_modules|fixtures|__fixtures__|testdata)\//;

// Cargo, Go, Bundler and others resolve the packages of the checkout they run in. A virtual environment is shared, as node_modules is.
const ofNode = (path: string): boolean => ["package.json", ...LOCKS].includes(basename(path));
const ofPython = (path: string): boolean => Object.entries(PYTHON_LOCKS).flat().includes(basename(path)) || REQUIREMENTS.test(path);

/** Whether a folder is a part of the workspace that these two files beside each other describe. */
function workspace(manifest: string | undefined, pnpm: string | undefined): (folder: string) => boolean {
  const all = fields(JSON.parse(manifest ?? "{}")).workspaces;
  const globs = [Array.isArray(all) ? all : fields(all).packages, fields(parse(pnpm ?? "")).packages].flatMap((parts) => Array.isArray(parts) ? parts.map(String) : [])
    .map((glob) => glob.replace(/^(!?)\.\//, "$1").replace(/\/$/, ""));
  const [out, within] = [globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1)), globs.filter((glob) => !glob.startsWith("!"))];
  return (folder) => within.some((glob) => picomatch(glob)(folder)) && !out.some((glob) => picomatch(glob)(folder));
}

/** v2.51.0: the file in which HEAD replaces or drops a package that `base` uses. A checkout of the base runs with the packages that are
 * installed for HEAD, so what fails there can fail because of them. A package that HEAD only adds is none that the base knows.
 * No name stands for a comparison that failed. `key` tells one such change from another: what failed with these packages holds for no other branch.
 * `own`: the folders for which the base has packages of its own (installation.ts), as Node finds them. */
export function replacedPackages(repo: string, base: string, noLazy = false, own: readonly string[] = []): { file: string; key: string } | undefined {
  const git = (...args: string[]): string => {
    const run = gitSync(repo, args, noLazy ? { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } } : {});
    if (run.status !== 0) throw new Error(`git ${args[0]} exited ${run.status}`);
    return run.stdout;
  };
  const read = (blob: string): string => git("cat-file", "blob", blob);
  const files = new Set<string>();
  /** A file of the base, by its path. */
  const atBase = (path: string): string | undefined => {
    if (!files.size) for (const file of git("ls-tree", "-r", "-z", "--name-only", "--full-tree", base).split("\0")) files.add(file);
    return files.has(path) ? git("show", "--no-textconv", `${base}:${path}`) : undefined;
  };
  const roots = new Map<string, (folder: string) => boolean>();
  /** Whether a folder is a part of the workspace whose root is `root`. */
  const partOf = (root: string, folder: string): boolean => {
    const at = root === "." ? "" : `${root}/`;
    if (!roots.has(root)) roots.set(root, workspace(atBase(`${at}package.json`), atBase(`${at}pnpm-workspace.yaml`)));
    return folder.startsWith(at) && roots.get(root)!(folder.slice(at.length));
  };
  /** The same for a root anywhere above it. */
  const part = (folder: string): boolean => {
    for (let root = folder; root !== ".";) if (partOf(root = dirname(root), folder)) return true;
    return false;
  };
  const replaces = (path: string, before: string, after: string): boolean => {
    const name = basename(path);
    if (/^0+$/.test(before)) { // a first lockfile can choose other versions of what the project asked for already
      const asks = LOCKS.includes(name) ? "package.json" : PYTHON_LOCKS[name], beside = dirname(path) === "." ? "" : `${dirname(path)}/`;
      if (asks === undefined) return false;
      const own = atBase(beside + asks);
      if (own !== undefined && [...packagesIn(asks, own).keys()].some((asked) => !asked.startsWith(FOR_BUILD))) return true;
      return asks === "package.json" && [...files].some((file) => basename(file) === asks && partOf(dirname(path), dirname(file)) && packagesIn(asks, atBase(file)!).size > 0);
    }
    if (name === "bun.lockb") return true;
    const was = read(before), now = /^0+$/.test(after) ? undefined : read(after);
    if (now !== undefined && name === "package.json" && overrides(fields(JSON.parse(was))) !== overrides(fields(JSON.parse(now)))) return true;
    const had = packagesIn(name, was), has = now === undefined ? new Map<string, string>() : packagesIn(name, now);
    return [...had].some(([asked, version]) => has.get(asked) !== version) || shadowed(had, has);
  };
  let taken: Set<string> | undefined;
  /** The files that a requirements file of the base takes in with -r or -c, and those that these take in. They can have any name. */
  const included = (): Set<string> => {
    if (taken) return taken;
    atBase(""); // reads the names of the files
    const open = [...files].filter((file) => (REQUIREMENTS.test(file) || file.endsWith(".in")) && !SAMPLES.test(file)); // pip-tools reads dev.in
    taken = new Set();
    for (const from of open) {
      for (const [, name] of (atBase(from) ?? "").matchAll(/^\s*(?:-r|-c|--requirement|--constraint)[^\S\n=]*=?[^\S\n]*([^\s#].*?)[^\S\n]*(?:\s#.*)?$/gm)) {
        // A path with a variable in it, or one from the root of the disk, is known by its last part alone.
        const found = /^\/|\$\{/.test(name!) ? [...files].filter((file) => basename(file) === basename(name!)) : [normalize(`${dirname(from)}/${name}`)];
        for (const file of found) if (!taken.has(file)) { taken.add(file); open.push(file); }
      }
    }
    return taken;
  };
  /** A package.json counts where somebody installed it: at the root, in a part of the workspace, or beside packages of its own. A template does not. */
  const counts = (path: string): boolean => {
    if (SAMPLES.test(path) || (ofNode(path) && own.includes(dirname(path) === "." ? "" : dirname(path)))) return false;
    if (ofNode(path)) return dirname(path) === "." || part(dirname(path)) || existsSync(join(repo, dirname(path), "node_modules"));
    return ofPython(path) || included().has(path);
  };
  let changes: string[][];
  try {
    const rows = git("diff", "--raw", "-z", "--no-abbrev", "--no-renames", base, "HEAD").split("\0");
    changes = rows.flatMap((row, i) => i % 2 === 0 && row && counts(rows[i + 1]!) ? [[rows[i + 1]!, ...row.split(" ").slice(2, 4)]] : []);
  } catch { return { file: "", key: base }; }
  const found = changes.find(([path, before, after]) => { try { return replaces(path!, before!, after!); } catch { return true; } });
  return found && { file: found[0]!, key: createHash("sha256").update(JSON.stringify(changes)).digest("hex") };
}
