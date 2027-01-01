import { readFileSync } from "node:fs";
import { join, normalize, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { shq } from "../adapters/types.js";
import { gitSync } from "../run/git.js";
import { fields } from "./package-records.js";
import { program, RUNS_SCRIPTS, startsScript } from "./program-words.js";

const FOLDER = /^(?:--prefix|--dir|--cwd|-C)$/;
/** With it npm runs neither `pretest` nor `posttest`. `--ignore-scripts=false` has them run whatever its settings say. */
export const HOOKS_OPTION = /^--(?:no-)?ignore-scripts(?:=(?:true|false))?$/;
/** What the last of these options says, where there is one. */
export function hooksRun(words: readonly string[]): boolean | undefined {
  const option = words.filter((word) => HOOKS_OPTION.test(word)).at(-1);
  return option === undefined ? undefined : option.startsWith("--no-") !== option.endsWith("=false");
}
const EVERY = /^(?:--workspaces|--ws|-ws|--recursive|-r)$/;
/** pnpm's own -w names the root, and takes no value. */
const named = (manager: string): RegExp => manager === "pnpm" ? /^(?:--filter|-F)$/ : /^(?:--workspace|-w|--filter|-F)$/;

interface Package { path: string; folder: string; name?: unknown; scripts?: Record<string, unknown> }
/** A package.json, or nothing where none can be read. */
const manifest = (folder: string): Record<string, unknown> => { try { return fields(JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))); } catch { return {}; } };
/** The folders that a project names as its workspaces. */
function patterns(folder: string): string[] {
  const parts = manifest(folder).workspaces;
  return (Array.isArray(parts) ? parts : [fields(parts).packages].flat()).filter((glob) => typeof glob === "string" && glob.length < 1_000).map((glob) => (glob.startsWith("!") ? "!" : "") + normalize(glob.replace(/^!/, "")).replace(/\/$/, "")).filter(Boolean);
}
const workspaces = (folder: string): ((path: string) => boolean)[] => patterns(folder).filter((glob) => !glob.startsWith("!")).map((glob) => picomatch(glob));
/** In a folder of its workspaces, npm reads the settings of the project. A later `!packages/demo` takes one out again. */
export const isWorkspace = (project: string, folder: string): boolean => project === folder
  || patterns(project).reduce((is, glob) => picomatch(glob.replace(/^!/, ""))(relative(project, folder)) ? !glob.startsWith("!") : is, false);
/** The packages of the repository below a folder, without the one in it, in the order in which npm goes through its workspaces. */
function packagesBelow(folder: string): Package[] {
  const listed = gitSync(folder, ["ls-files", "-z", "--", "*/package.json"]);
  const globs = workspaces(folder);
  const place = ({ path }: Package): number => globs.findIndex((glob) => glob(path)) + 1 || Infinity;
  const all: Package[] = (listed.status === 0 ? listed.stdout : "").split("\0").filter(Boolean).flatMap((file) => {
    try { return [{ ...JSON.parse(readFileSync(join(folder, file), "utf8")), path: file.slice(0, -"/package.json".length), folder: join(folder, file, "..") }]; } catch { return []; }
  });
  return all.sort((one, other) => place(one) === place(other) ? 0 : place(one) - place(other));
}

/** Whether `lint:*` means this script. A `*` takes no colon, and `**` does. Read piece by piece: a pattern of many stars takes no longer. */
function means(pattern: string, script: string): boolean {
  let ends = new Set([0]);
  for (const piece of pattern.split(/(\*+)/)) {
    const next = new Set<number>();
    for (const at of ends) {
      if (!piece.startsWith("*")) { if (script.startsWith(piece, at)) next.add(at + piece.length); continue; }
      for (let to = at; to <= script.length; to++) { next.add(to); if (piece === "*" && script[to] === ":") break; }
    }
    ends = next;
  }
  return ends.has(script.length);
}
/** `test:{unit,types}` is both, whether the shell or npm-run-all reads it. */
function choices(word: string): string[] {
  if (word.split(/[{,]/).length > 24) return [word]; // it could be millions of scripts, and no project's
  const [, before, inner, after] = /^([^{}]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(word) ?? [];
  return inner === undefined ? [word] : inner.split(",").flatMap((one) => choices(`${before}${one}${after}`));
}

/** The scripts that npm-run-all starts, or its short names `run-s` and `run-p`, each as npm starts it: `run-s lint:* "clean -- dist"`.
 * Undefined for another program. */
export function scriptsRun(words: readonly string[], cwd: string): { script: string; command: string }[] | undefined {
  const { name: started, rest: given, sure } = program(words);
  if (!RUNS_SCRIPTS.test(started) || !sure) return undefined; // `pnpm -C web exec run-s lint` means the scripts of another package
  let scripts: string[];
  try { scripts = Object.keys(fields(fields(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))).scripts)); } catch { return []; }
  return given.filter((word) => !word.startsWith("-")).flatMap(choices).flatMap((word) => {
    const name = word.split(" ")[0]!, more = word.slice(name.length);
    return scripts.filter((script) => means(name, script)).map((script) => ({ script, command: `npm run ${shq(script)}${more}` }));
  });
}

/**
 * Queue row 639: where an option sends a package manager to a script of another folder, such as `npm test --workspace api` or
 * `pnpm -C web test`, the script and each folder that it can be in. Undefined where it stays in this one. A choice that is not the
 * name or the path of a package, such as pnpm's `...api`, can be any of them. `project`: the folder whose settings count there.
 * With `single`, an empty list means the option does not identify one replayable package.
 */
export function packageFolders([manager = "", ...words]: readonly string[], cwd: string, single = false): { folder: string; command: string; project: string }[] | undefined {
  const end = manager === "npm" && words.includes("--") ? words.indexOf("--") : words.length;
  const chosen: string[] = [], passed: string[] = [];
  let folder = cwd, every = false, script: string | undefined, run = false, hooks: string[] = [], root = false, at = 0;
  for (; at < end && (manager === "npm" || script === undefined); at++) {
    const word = words[at]!, [, option = word, value] = /^(--?[^=]+)=([\s\S]*)$/.exec(word) ?? [];
    if (FOLDER.test(option)) folder = resolve(cwd, value ?? words[++at] ?? "");
    else if (named(manager).test(option)) chosen.push(value ?? words[++at] ?? "");
    else if (EVERY.test(option)) every = true;
    else if (HOOKS_OPTION.test(word)) hooks = [word];
    else if (manager === "npm" && /^(?:--include-workspace-root|-iwr)$/.test(option)) root = value !== "false";
    else if (word.startsWith("-")) continue;
    else if (script !== undefined) passed.push(word);
    else if (manager === "yarn" && word === "workspace") chosen.push(words[++at] ?? "");
    else if (manager !== "npm" && ["workspaces", "foreach", "recursive"].includes(word)) every = true;
    else if (["run", "run-script"].includes(word)) run = true;
    else script = word;
  }
  if (script === undefined || (!run && !startsScript(manager, script)) || (folder === cwd && !every && !chosen.length)) return undefined;
  const own = script === "t" || script === "tst" ? "test" : script;
  const rest = [...passed, ...words.slice(manager === "npm" ? end + 1 : at)].map(shq);
  const command = [manager, "run", ...hooks, shq(own), ...(manager === "npm" && rest.length ? ["--"] : []), ...rest].join(" ");
  if (!every && !chosen.length) return [{ folder, command, project: folder }];
  const all = packagesBelow(folder), paths = chosen.map((choice) => normalize(choice).replace(/\/$/, ""));
  const picked = [...new Set(chosen.flatMap((choice, i) => all.filter(({ name, path }) => name === choice || path === paths[i] || path.startsWith(`${paths[i]}/`))))];
  // Replay needs an exact selection. The other callers report all places a script might run.
  if (single && (manager !== "npm" || every || root || chosen.length !== 1 || picked.length !== 1
    || !isWorkspace(folder, picked[0]!.folder))) return [];
  const above = root ? [{ folder, scripts: fields(manifest(folder).scripts) }] : [];
  return [...above, ...(picked.length ? picked : all)].filter(({ scripts }) => typeof scripts?.[own] === "string").map((one) => ({ folder: one.folder, command, project: folder }));
}
