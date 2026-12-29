// What a change took out of a package of the project is not found in the main checkout.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { inside, isFolder, isLink, leads, MODULES, names, realPath } from "./dependency-paths.js";

/** A folder, and no link to one that belongs to somebody else. */
function realFolder(path: string): void {
  if (isLink(path)) rmSync(path);
  mkdirSync(path, { recursive: true });
}
/** Written as a whole, since other tasks read it. */
function whole(path: string, text: string, mode = 0o644): void {
  const next = `${path}.${process.pid}.${++count}`;
  writeFileSync(next, text, { mode });
  renameSync(next, path);
}
let count = 0;
const missing = (name: string): string => `throw Object.assign(new Error(${JSON.stringify(`Cannot find module '${name}': it is not in this worktree`)}), { code: "MODULE_NOT_FOUND" });\n`;
/** A package of which nothing can be found, by that name or by a file of it. With `types` it is an error for TypeScript as well. Without, it
 * has no file at all: TypeScript would take one as a package without types, and be content where the project itself is not. */
export function nothing(name: string, at: string, types: boolean): void {
  const to = (path: string, ...typed: string[]): unknown => ({ types: types ? "./index.d.ts" : typed, default: path });
  const manifest = JSON.stringify({ name, version: "0.0.0", private: true, main: types ? "index.js" : "not-in-this-worktree.js", exports: { ".": to("./not-in-this-worktree.js", "./index.d.ts"),
    ...Object.fromEntries(["js", "mjs", "cjs"].map((kind) => [`./*.${kind}`, to(`./not-in-this-worktree/*.${kind}`, "./*.d.ts")])), "./*": to("./not-in-this-worktree/*", "./*.d.ts", "./*/index.d.ts") },
    ...(types ? { types: "index.d.ts", typesVersions: { "*": { "*": ["index.d.ts"] } } } : {}) }); // the last for a TypeScript that does not read `exports`
  realFolder(at);
  try { if (!isLink(join(at, "package.json")) && readFileSync(join(at, "package.json"), "utf8") === manifest) return; } catch { /* not there */ }
  if (types) {
    whole(join(at, "index.d.ts"), "export {};\n");
    whole(join(at, "index.js"), missing(name));
  }
  whole(join(at, "package.json"), manifest);
}
const TYPED = ["ts", "tsx", "d.ts", "mts", "cts"], PLAIN = ["js", "jsx", "mjs", "cjs", "json"];
/** `./src/legacy.ts` as `src/legacy`, and the package itself as `index`. */
const bare = (path: string): string => path === "." ? "index" : path.replace(/^\.\//, "").replace(/(?:\.d)?\.[mc]?[jt]sx?$/, "");
/** What stands there for files that are gone. A link in it is not from here. */
const stubsIn = (at: string, under = ""): string[] => readdirSync(join(at, under), { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? stubsIn(at, join(under, entry.name)) : entry.isFile() && entry.name.endsWith(".d.ts") ? [bare(join(under, entry.name))] : []);
/** Each name under which a package gives something, with the files that it leads to: `./legacy` and `./src/legacy.ts`. */
function given(folder: string): [string, string[]][] {
  const files = (to: unknown): string[] => typeof to === "string" ? [to] : to && typeof to === "object" ? Object.values(to).flatMap(files) : [];
  try {
    const { exports, types, typings, main, module } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, unknown>;
    if (!exports) return [[".", files([types, typings, main, module])]];
    return (typeof exports === "object" && Object.keys(exports)[0]?.startsWith(".") ? Object.entries(exports) : [[".", exports] as [string, unknown]]).map(([name, to]) => [name, files(to)]);
  } catch { return []; }
}
/** The names by which this file was asked for: its path, or what the package gives in its place. */
function namesOf(path: string, gives: readonly [string, string[]][]): string[] {
  const stem = bare(path);
  return [stem, ...gives.flatMap(([name, files]) => files.flatMap((file) => {
    const [before, after] = bare(file).split("*") as [string, string?];
    if (after === undefined) return [before, join(before, "index")].includes(stem) ? [bare(name)] : [];
    return stem.length > before.length + after.length && stem.startsWith(before) && stem.endsWith(after) ? [bare(name.replace("*", () => stem.slice(before.length, stem.length - after.length)))] : [];
  }))];
}
/**
 * Node goes up from a worktree that lies in the main checkout. One file that the change took out of a package would be found there. Between
 * the two, in the folder of tickmarkr, nothing can be found by these names. TypeScript looks for types on the whole way before it takes a
 * file without any, so it finds something here only for a file that had types and is gone.
 */
export function barrier(folder: string, modules: string, packages: readonly string[], home: string, dir: string, typed: readonly string[]): void {
  for (const name of packages) {
    const at = join(folder, MODULES, name), was = leads(join(modules, name)), place = relative(home, was), here = join(dir, place);
    for (const path of [MODULES, ...(name.includes(sep) ? [join(MODULES, dirname(name))] : [])]) realFolder(join(folder, path));
    nothing(name, at, false);
    const before = given(was), now = given(here), files = typed.filter((path) => !place || path.startsWith(place + sep)).map((path) => relative(place, path));
    const has = (stem: string, kinds: readonly string[]): boolean => [stem, join(stem, "index")].some((one) => kinds.some((kind) => existsSync(join(here, `${one}.${kind}`))));
    const gone = files.filter((path) => !existsSync(join(here, path)) && !has(bare(path), [...TYPED, ...PLAIN]));
    // A name that the package no longer has, or that leads to a file which neither checkout has.
    const lost = existsSync(here) ? before.map(([one]) => one).filter((one) => !one.includes("*") && !now.some(([as, to]) => as === one && (!to.length || to.some((path) => path.includes("*") || existsSync(join(here, path)) || existsSync(join(was, path)) || has(bare(path), [...TYPED, ...PLAIN]))))) : [];
    const asked = new Set([...gone.flatMap((path) => namesOf(path, before)), ...lost.map(bare)]);
    // From another change. A file that is there again without types would not be found behind it, and one that the project no longer has needs none.
    const old = stubsIn(at).filter((one) => !asked.has(one)), known = new Set(old.length ? [...files.flatMap((path) => namesOf(path, before)), ...before.map(([one]) => bare(one))] : []);
    const plain = (one: string): boolean => [one, ...now.filter(([as]) => bare(as) === one).flatMap(([, to]) => to.map(bare))].some((stem) => has(stem, PLAIN) && !has(stem, TYPED));
    for (const one of old) if (!known.has(one) || plain(one)) rmSync(join(at, `${one}.d.ts`), { force: true });
    for (const one of asked) {
      const stub = join(at, `${one}.d.ts`);
      if (!inside(at, stub)) continue;
      const parts = relative(at, dirname(stub)).split(sep).filter(Boolean);
      parts.forEach((_, i) => realFolder(join(at, ...parts.slice(0, i + 1))));
      if (isLink(stub) || !existsSync(stub)) whole(stub, "export {};\n");
    }
  }
}
const manifestOf = (at: string): Record<string, unknown> => { try { return JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as Record<string, unknown>; } catch { return {}; } };
const versionOf = (at: string): unknown => manifestOf(at).version;
const programsIn = (modules: string): string[] => { try { return readdirSync(join(modules, ".bin")).filter((name) => /^[\w@+-][\w@.+-]*$/.test(name)); } catch { return []; } };
/** npm looks for programs in each folder above as well. One that is installed on this computer is still found. */
const noProgram = (modules: string): string => `#!/bin/sh
# tickmarkr: no package of this change has this program, and the one of the main checkout is not taken.
name=\${0##*/}; set -f; IFS=:
for at in $PATH; do
  real=$(cd "$at" 2>/dev/null && pwd -P) || continue
  if [ "$real" = '${realPath(join(modules, ".bin")).replaceAll("'", "'\\''")}' ] || [ ! -f "$at/$name" ] || [ ! -x "$at/$name" ]; then continue; fi
  # Another one like this would lead back here.
  second=; { read -r _ && read -r second; } < "$at/$name" 2>/dev/null
  case $second in "# tickmarkr: "*) continue;; esac
  exec "$at/$name" "$@"
done
echo "$name: command not found: no package of this change has it" >&2
exit 127
`;
/** The type files of a package, as TypeScript names them. */
const declared = (at: string, under = ""): string[] => readdirSync(join(at, under), { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
  ? entry.name === MODULES || entry.name.startsWith(".") ? [] : declared(at, join(under, entry.name)) : /\.[mc]?tsx?$/.test(entry.name) ? [join(under, entry.name)] : []);
const typesOf = (name: string): string => join("@types", name.replace(/^@(.*)[\\/]/, "$1__"));
const RUNS: Readonly<Record<string, string>> = { mts: ".mjs", cts: ".cjs" };
/** Each name by which TypeScript gets types from this installed package: `index` for the package itself, `operators` and `operators.js`. An older
 * way to look for them reads `types` also beside `exports`, and each file by its path. */
function typedNames(modules: string, name: string): string[] {
  const found = new Set<string>();
  for (const folder of [join(modules, name), join(modules, typesOf(name))]) {
    if (!isFolder(folder)) continue;
    const { types, typings, exports, typesVersions } = manifestOf(folder), older = Object.values(typesVersions ?? {}).flatMap((names: unknown) => Object.entries(names ?? {}) as [string, string[]][]);
    const gives: [string, string[]][] = [...given(folder), [".", [types, typings].filter((one) => typeof one === "string")], ...older.map(([one, to]): [string, string[]] => [`./${one}`, [to].flat()])];
    for (const path of declared(folder)) for (const one of namesOf(path, gives)) for (const as of [one, one.replace(/[\\/]index$/, ""), ...(exports ? [".js", ".mjs", ".cjs"] : [RUNS[path.split(".").at(-1)!] ?? ".js"]).map((kind) => `${one}${kind}`)]) if (!as.includes("*") && !as.startsWith("..")) found.add(as.split(sep).join("/"));
  }
  return [...found].sort();
}
/** In place of an installed package of the main checkout. It is the same for every change that needs it, so none of them changes what another one
 * finds: a name that never had types leads on to the package itself. */
function gone(modules: string, name: string, at: string): void {
  const from = versionOf(join(modules, name)), instead = [name, from, versionOf(join(modules, typesOf(name)))].join(" ");
  if (from && !isLink(at) && manifestOf(at).instead === instead) return;
  const typed = typedNames(modules, name), to = (path: string, ...types: string[]): unknown => ({ types, default: path }), lost = to("./not-in-this-worktree.js", "./gone.d.ts");
  const root = typed.includes("index");
  realFolder(at);
  whole(join(at, "gone.d.ts"), "export {};\n");
  whole(join(at, "index.js"), missing(name));
  whole(join(at, "package.json"), JSON.stringify({ name, version: "0.0.0", private: true, instead, main: "index.js", ...(root ? { types: "gone.d.ts" } : {}),
    exports: { ".": root ? lost : to("./not-in-this-worktree.js"), ...Object.fromEntries(["js", "mjs", "cjs"].map((kind) => [`./*.${kind}`, to(`./not-in-this-worktree/*.${kind}`)])), "./*": to("./not-in-this-worktree/*"),
      ...Object.fromEntries(typed.map((one) => [`./${one}`, lost])) },
    ...(typed.length ? { typesVersions: { "*": Object.fromEntries(typed.map((one) => [one, ["gone.d.ts"]])) } } : {}) })); // the last for a TypeScript that does not read `exports`
}
/** While the scripts of an installation run, nothing of the main checkout is found above it: a package that the change leaves out would be. The first
 * of them can run a program before the package is installed that has it, as with `npx`: those of the packages that the change names, each with its place. */
export function hideAll(folder: string, modules: string, named: readonly string[][]): void {
  if (!isFolder(modules)) return;
  for (const name of names(modules)) if (!name.startsWith("@types" + sep)) {
    if (name.includes(sep)) realFolder(join(folder, MODULES, dirname(name)));
    gone(modules, name, join(folder, MODULES, name));
  }
  noPrograms(folder, modules, new Set());
  const quoted = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`;
  for (const name of programsIn(modules)) {
    const places = named.filter(([one]) => { const { bin } = manifestOf(join(modules, one!)); return typeof bin === "string" ? basename(one!) === name : Object.keys(bin ?? {}).includes(name); }).map(([, place]) => place!);
    if (places.length) whole(join(folder, MODULES, ".bin", name), noProgram(modules).replace("\n", () => `\n# tickmarkr: until its package is installed, the program of the main checkout.\n${places.map((place) => `[ -e ${quoted(place)} ]`).join(" || ")} || exec ${quoted(join(realPath(join(modules, ".bin")), name))} "$@"\n`), 0o755);
  }
}
/** The same for installed packages that the main checkout has, and this change does not have or has in another version: Node would find a file there
 * that only the old one had. */
export function hide(folder: string, modules: string, mine: readonly string[], source: string | undefined): void {
  const given = new Set(source === undefined ? [] : names(source)), own = new Set(mine);
  const lost = names(modules).filter((name) => !own.has(name) && !name.startsWith("@types" + sep) && (!given.has(name) || versionOf(join(modules, name)) !== versionOf(join(source!, name))));
  for (const path of lost.length ? [MODULES, ...new Set(lost.filter((name) => name.includes(sep)).map((name) => join(MODULES, dirname(name))))] : []) realFolder(join(folder, path));
  for (const name of lost) gone(modules, name, join(folder, MODULES, name));
  noPrograms(folder, modules, new Set(source === undefined ? [] : programsIn(source)));
}
function noPrograms(folder: string, modules: string, has: ReadonlySet<string>): void {
  const programs = programsIn(modules).filter((name) => !has.has(name)), text = programs.length ? noProgram(modules) : "";
  for (const path of programs.length ? [MODULES, join(MODULES, ".bin")] : []) realFolder(join(folder, path));
  for (const name of programs) {
    const at = join(folder, MODULES, ".bin", name);
    try { if (!isLink(at) && readFileSync(at, "utf8") === text) continue; } catch { /* not there */ }
    whole(at, text, 0o755);
  }
}
