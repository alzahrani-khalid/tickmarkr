import { readFileSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import picomatch from "picomatch";
import { shq } from "../adapters/types.js";
import { gitSync } from "../run/git.js";
import { fields } from "./package-records.js";

const FOLDER = /^(?:--prefix|--dir|--cwd|-C)$/;
const EVERY = /^(?:--workspaces|--ws|-ws|--recursive|-r)$/;
/** pnpm's own -w names the root, and takes no value. */
const named = (manager: string): RegExp => manager === "pnpm" ? /^(?:--filter|-F)$/ : /^(?:--workspace|-w|--filter|-F)$/;

interface Package { path: string; folder: string; name?: unknown; scripts?: Record<string, unknown> }
/** The packages of the repository below a folder, without the one in it, in the order in which npm goes through its workspaces. */
function packagesBelow(folder: string): Package[] {
  const listed = gitSync(folder, ["ls-files", "-z", "--", "*/package.json"]);
  let parts: unknown;
  try { parts = fields(JSON.parse(readFileSync(join(folder, "package.json"), "utf8"))).workspaces; } catch { /* no order then */ }
  const globs = (Array.isArray(parts) ? parts : [fields(parts).packages].flat()).filter((glob) => typeof glob === "string").map((glob) => picomatch(normalize(glob).replace(/\/$/, "")));
  const place = ({ path }: Package): number => globs.findIndex((glob) => glob(path)) + 1 || Infinity;
  const all: Package[] = (listed.status === 0 ? listed.stdout : "").split("\0").filter(Boolean).flatMap((file) => {
    try { return [{ ...JSON.parse(readFileSync(join(folder, file), "utf8")), path: file.slice(0, -"/package.json".length), folder: join(folder, file, "..") }]; } catch { return []; }
  });
  return all.sort((one, other) => place(one) === place(other) ? 0 : place(one) - place(other));
}

/**
 * Queue row 639: where an option sends a package manager to a script of another folder, such as `npm test --workspace api` or
 * `pnpm -C web test`, the script and each folder that it can be in. Undefined where it stays in this one. A choice that is not the
 * name or the path of a package, such as pnpm's `...api`, can be any of them.
 */
export function packageFolders([manager = "", ...words]: readonly string[], cwd: string): { folder: string; command: string }[] | undefined {
  const end = manager === "npm" && words.includes("--") ? words.indexOf("--") : words.length;
  const chosen: string[] = [], passed: string[] = [];
  let folder = cwd, every = false, script: string | undefined, at = 0;
  for (; at < end && (manager === "npm" || script === undefined); at++) {
    const word = words[at]!, [, option = word, value] = /^(--?[^=]+)=([\s\S]*)$/.exec(word) ?? [];
    if (FOLDER.test(option)) folder = resolve(cwd, value ?? words[++at] ?? "");
    else if (named(manager).test(option)) chosen.push(value ?? words[++at] ?? "");
    else if (EVERY.test(option)) every = true;
    else if (word.startsWith("-")) continue;
    else if (script !== undefined) passed.push(word);
    else if (manager === "yarn" && word === "workspace") chosen.push(words[++at] ?? "");
    else if (manager !== "npm" && ["workspaces", "foreach", "recursive"].includes(word)) every = true;
    else if (!["run", "run-script"].includes(word)) script = word;
  }
  if (script === undefined || (folder === cwd && !every && !chosen.length)) return undefined;
  const own = script === "t" || script === "tst" ? "test" : script;
  const rest = [...passed, ...words.slice(manager === "npm" ? end + 1 : at)].map(shq);
  const command = [manager, "run", shq(own), ...(manager === "npm" && rest.length ? ["--"] : []), ...rest].join(" ");
  if (!every && !chosen.length) return [{ folder, command }];
  const all = packagesBelow(folder), paths = chosen.map((choice) => normalize(choice).replace(/\/$/, ""));
  const picked = [...new Set(chosen.flatMap((choice, i) => all.filter(({ name, path }) => name === choice || path === paths[i] || path.startsWith(`${paths[i]}/`))))];
  return (picked.length ? picked : all).filter(({ scripts }) => typeof scripts?.[own] === "string").map((one) => ({ folder: one.folder, command }));
}
