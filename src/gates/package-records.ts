import { canonicalJson } from "./cache.js";

// v2.51.0: the packages that a manifest asks for or a lockfile installs, read from the text of each kind of file.

// A lockfile, and the file beside it that says what the project asks for.
export const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
export const PYTHON_LOCKS: Record<string, string> = { "poetry.lock": "pyproject.toml", "uv.lock": "pyproject.toml", "pdm.lock": "pyproject.toml", "Pipfile.lock": "Pipfile" };

type Fields = Record<string, unknown>;
/** Each package that a file names, with its version. */
export type Packages = Map<string, string>;
export const fields = (value: unknown): Fields => value !== null && typeof value === "object" ? value as Fields : {};
const text = (value: unknown): string => typeof value === "string" ? value : canonicalJson(value ?? null);
const listed = (lines: Iterable<string>): Packages => new Map([...lines].filter(Boolean).map((line) => [line, ""]));

function manifest(all: Fields): Packages {
  const found: Packages = new Map();
  for (const kind of ["peerDependencies", "optionalDependencies", "devDependencies", "dependencies"]) {
    for (const [name, range] of Object.entries(fields(all[kind]))) found.set(name, text(range));
  }
  return found;
}
/** What a package.json changes in the packages of others. */
export const overrides = (all: Fields): string =>
  canonicalJson([all.overrides, all.resolutions, ...["overrides", "packageExtensions", "patchedDependencies"].map((kind) => fields(all.pnpm)[kind])].map(fields));

function npmLock(all: Fields): Packages {
  const found: Packages = new Map();
  const add = (path: string, { version, resolved, link }: Fields) => found.set(path, canonicalJson([version, resolved, link].map((v) => v ?? null)));
  for (const [path, entry] of Object.entries(fields(all.packages))) {
    if (path.includes("node_modules/")) add(path, fields(entry)); else found.set(path, ""); // a part of the project
  }
  const nested = (dependencies: unknown, parent: string): void => { // before npm 7
    for (const [name, entry] of Object.entries(fields(dependencies))) {
      add(`${parent}node_modules/${name}`, fields(entry));
      nested(fields(entry).dependencies, `${parent}node_modules/${name}/`);
    }
  };
  if (!all.packages) nested(all.dependencies, "");
  return found;
}

/** One package for each line. "a/b" is the copy of b that a uses, as node_modules/a/node_modules/b is with npm. */
const bunLock = (lines: string[]): Packages => new Map(lines.map((line) => line.trim().replace(/,$/, "")).filter(Boolean).map((line) => {
  const key = /^"([^"]+)": \[/.exec(line)?.[1];
  return key === undefined ? [line, ""] : [key.replace(/(?:@[^/]+\/)?[^/]+(?:\/|$)/g, "node_modules/$&").replace(/\/$/, ""), line];
}));

/** npm and Bun give a package that stays another version of what it uses by a new copy closer to it. */
export const shadowed = (before: Packages, after: Packages): boolean => [...after.keys()].some((path) => {
  const at = path.lastIndexOf("node_modules/"), user = path.slice(0, Math.max(at - 1, 0)), name = path.slice(at);
  if (at <= 0 || before.has(path) || !before.has(user)) return false;
  for (let outer = user; outer; ) {
    outer = outer.slice(0, Math.max(outer.lastIndexOf("/"), 0));
    if (before.has(outer ? `${outer}/${name}` : name)) return true;
  }
  return false;
});

/** Every value of a pnpm lockfile with its place, apart from its settings and from those that say nothing of a version. */
function pnpmLock(lines: string[]): Packages {
  const found: Packages = new Map(), at: Array<[indent: number, key: string]> = [];
  for (const line of lines) {
    const own = line.trim(), indent = line.length - line.trimStart().length;
    if (!own || own.startsWith("#")) continue;
    while (at.length && at.at(-1)![0] >= indent) at.pop();
    const cut = own.indexOf(": "), key = cut < 0 ? own.replace(/:$/, "") : own.slice(0, cut), value = cut < 0 ? "" : own.slice(cut + 2);
    if (cut < 0 && own.endsWith(":")) at.push([indent, key]);
    else if (value !== "{}" && !/^(?:settings|time)$/.test(at[0]?.[1] ?? "") && !/^(?:dev|optional|deprecated|hasBin|requiresBuild|engines|cpu|os|libc)$/.test(key)) found.set([...at.map(([, name]) => name), key].join("\n"), value);
  }
  return found;
}

/** Both kinds of yarn.lock: a range that somebody asks for, and what it gets. */
function yarnLock(content: string): Packages {
  const found: Packages = new Map();
  for (const block of content.split(/\r?\n(?=\S)/)) {
    const [head, ...rest] = block.split(/\r?\n/);
    if (!head!.endsWith(":") || head!.startsWith("#") || head === "__metadata:") continue;
    const gets = rest.filter((line) => /^ {2}(?:version|resolved|resolution)\b/.test(line)).join("\n");
    for (const range of head!.slice(0, -1).replaceAll('"', "").split(/,\s*/)) found.set(range, gets);
  }
  return found;
}

/** poetry.lock, uv.lock and pdm.lock. A package from Git can change without a new version. The project itself stands there too. */
const pythonLock = (content: string): Packages => listed(content.split(/^\[\[package\]\]$/m).slice(1).filter((block) => !/^source = \{ (?:editable|virtual) /m.test(block))
  .map((block) => (block.match(/^(?:(?:name|version|url|resolved_reference|revision) = .*|source = (?!.*\bregistry\b).*)$/gm) ?? []).sort().join("\n")));

/** Without the spaces that say nothing. In a path they do. */
const compact = (line: string): string => line.replace(/(\bpath\s*=\s*)?("[^"]*"|'[^']*')|\s+/g, (_all, path?: string, quoted?: string) =>
  quoted === undefined ? "" : (path ?? "").replace(/\s+/g, "") + (path || /[/\\]/.test(quoted) ? quoted : quoted.replace(/\s+/g, ""))).replaceAll("'", '"');

/** Before what only a build asks for: an installer keeps that apart from the project. */
export const FOR_BUILD = "build: ";
/** What pyproject.toml or a Pipfile asks for. */
function pythonAsks(lines: string[]): Packages {
  const found: string[] = [];
  let asks = false, list = false, kind = "";
  for (const line of lines) {
    const own = line.replace(/(?:^|\s)#.*$/, "").trim(), section = /^\[+([^[\]]+)\]+$/.exec(own)?.[1];
    if (section !== undefined) { kind = section === "build-system" ? FOR_BUILD : ""; asks = /(?:^|[.-])(?:dependencies|dependency-groups|packages)$/.test(section); list = false; continue; }
    if (!asks && !list) { if (/^(?:[\w-]+-)?(?:dependencies|requires)\s*=\s*\[/.test(own)) list = true; else continue; }
    if (/^(?:[\w.-]+|"[^"]*")\s*=\s*[^[\s]/.test(own)) found.push(compact(own));
    else for (const [, , item] of own.replace(/^(?:[\w.-]+|"[^"]*")\s*=/, "").matchAll(/(["'])(.*?)\1/g)) found.push(kind + compact(item!));
    if (list && /\]$/.test(own)) list = false;
  }
  return listed(found);
}

/** What a file of this name says of packages. It throws for one that cannot be read. */
export function packagesIn(name: string, content: string): Packages {
  const lines = content.split(/\r?\n/);
  if (name === "package.json") return manifest(fields(JSON.parse(content)));
  if (name === "package-lock.json" || name === "npm-shrinkwrap.json") return npmLock(fields(JSON.parse(content)));
  if (name === "pnpm-lock.yaml") return pnpmLock(lines);
  if (name === "yarn.lock") return yarnLock(content);
  if (name === "bun.lock") return bunLock(lines);
  if (name === "pyproject.toml" || name === "Pipfile") return pythonAsks(lines);
  if (name === "Pipfile.lock") {
    const all = fields(JSON.parse(content));
    return new Map(["default", "develop"].flatMap((kind) => Object.entries(fields(all[kind])).map(([asked, entry]) => [`${kind} ${asked}`, text(fields(entry).version)] as const)));
  }
  if (name in PYTHON_LOCKS) return pythonLock(content);
  return listed(lines.map((line) => compact(line.replace(/(?:^|\s)#.*$/, "").replace(/\\$/, ""))).filter((line) => !line.startsWith("--hash")));
}
