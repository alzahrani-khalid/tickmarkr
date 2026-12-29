// v2.54.0, rows 218 and 628: what each package manager writes into its lockfile. A name that is unknown here throws, and the file keeps its text.
import { parse } from "yaml";
import { readToml, type Fields } from "./lockfile-toml.js";

/** One package at one place of the file. `from`: the registry. `odd`: the whole address of one that comes from anywhere else.
 * `sums`: its checksums, or its address where it has none (`bare`). `homes`: where each of its files lies. `at`: its place, where that decides who gets it. `whole`: all that the file says of it. */
export interface Part { name: string; version: string; from: string; odd: string; sums: string[]; bare: boolean; homes?: string[]; at?: string; script: boolean; whole: string }
/** `own`: everything else that the file says, by its place. */
export interface Lock { parts: Part[]; own: Map<string, unknown> }

class Unknown extends Error {}
const fields = (value: unknown): Fields => {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Unknown();
  return value as Fields;
};
const rows = (value: unknown): Fields[] => {
  if (value !== undefined && !Array.isArray(value)) throw new Unknown();
  return (value as unknown[] | undefined ?? []).map(fields);
};
export const text = (value: unknown): string => value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value);
/** Only these can stand there. */
function only(value: unknown, known: string): Fields {
  const entry = fields(value), names = known.split(" ");
  if (Object.keys(entry).some((key) => !names.includes(key))) throw new Unknown();
  return entry;
}
const without = (entry: Fields, names: string): Fields => Object.fromEntries(Object.entries(entry).filter(([key]) => !names.split(" ").includes(key)));
function flat(value: unknown, at: string, own: Lock["own"]): void {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) for (const [key, inner] of Object.entries(value)) flat(inner, at ? `${at} ${key || "."}` : key || ".", own);
  else if (value !== undefined) own.set(at, value);
}

const NOTES = "dependencies optionalDependencies peerDependencies peerDependenciesMeta optionalPeers engines os cpu libc bin dev optional deprecated";
const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Python reads `a_b`, `a-b` and `A.B` as one name. */
const spelled = (name: string, python: boolean): string => python ? name.split(/[-_.]+/).map(escaped).join("[-_.]+") : escaped(name);
/** The file of a package in this very version. */
const isFile = (file: string, name: string, version: string, python: boolean): boolean =>
  new RegExp(`^${spelled(name.split("/").at(-1)!, python)}-(?:${escaped(version)}|${escaped(version.replace(/\+.*$/, ""))})(?:\\.(?:tgz|tar\\.gz|tar\\.bz2|tar\\.xz|zip|egg)|-[^/]+\\.(?:whl|egg|exe))$`, python ? "i" : "").test(file);
/** Where a package comes from, without what names the package itself: `registry.npmjs.org`. In the middle of an address, a star stands for the name. Undefined where the address is not the one
 * of this very package. What another package's address has left over makes it another registry. */
function home(address: string, name: string, version: string, python = false): string | undefined {
  const [, safe, host, path] = /^http(s?):\/\/([^/?#@\s]+)\/([^?#\s]*)$/.exec(address.replace(/#[0-9a-f]+$/, "")) ?? [];
  if (host === undefined) return undefined;
  let words: string[];
  try { words = decodeURIComponent(path!).split("/").filter((word) => word && word !== "-"); } catch { return undefined; }
  const wanted = name.split("/"), is = new RegExp(`^${spelled(wanted.at(-1)!, python)}$`, python ? "i" : "");
  const at = words.findIndex((_word, i) => wanted.length === 1 ? is.test(words[i]!) : wanted.every((word, k) => words[i + k] === word));
  if (at >= 0) words.splice(at, wanted.length, "*");
  const files = words.filter((word) => isFile(word, name, version, python)).length, versions = words.filter((word) => word === version).length;
  if (!files && (at < 0 || !versions)) return undefined;
  // PyPI keeps a file in the folder of its checksum: `ab/cd/0123…`. A short number anywhere else can be a project.
  const sum = (from: number): boolean => [2, 2, 60].every((size, i) => new RegExp(`^[0-9a-f]{${size}}$`).test(words[from + i] ?? ""));
  const left = words.filter((word, i) => !isFile(word, name, version, python) && word !== version && !/^[0-9a-f]{32,}$/.test(word) && !(python && (sum(i) || sum(i - 1))));
  return `${safe ? "" : "http://"}${[host, ...left].join("/").replace(/\/\*$/, "")}`;
}
const placed = (address: string, name: string, version: string): Pick<Part, "from" | "odd"> => {
  const from = address ? home(address, name, version) : "";
  return from === undefined ? { from: "", odd: address } : { from, odd: "" };
};
const listed = (value: unknown): string[] => text(value).split(" ").filter(Boolean);
/** Without a checksum, the address is all that tells one from another. */
const summed = (sums: string[], address: string): Pick<Part, "sums" | "bare"> => sums.length ? { sums, bare: false } : { sums: address ? [address] : [], bare: true };
const INSIDE = { sums: ["inside another package"], bare: false };

function npm(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map();
  only(all, "name version lockfileVersion requires packages dependencies");
  if (![1, 2, 3].includes(all.lockfileVersion as number)) throw new Unknown();
  // Version 2 says everything twice: npm 7 reads the first, and npm 6 the second.
  const add = (path: string, entry: Fields, by: string): void => {
    const name = text(entry.name) || path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length), version = text(entry.version);
    const address = text(entry.resolved) || (/[:/]/.test(version) ? version : "");
    parts.push({ name, version, at: by === "packages" ? path : `${path} (for npm 6)`, ...(entry.link ? { from: "", odd: `a link to ${address}` } : placed(address, name, version)),
      ...(entry.inBundle || entry.bundled || entry.link ? INSIDE : summed(listed(entry.integrity), address)), script: entry.hasInstallScript === true, whole: `${by} ${path} ${JSON.stringify(entry)}` });
  };
  for (const [path, value] of Object.entries(fields(all.packages))) {
    const entry = only(value, `${NOTES} name version resolved integrity link devOptional peer inBundle extraneous license funding devDependencies bundleDependencies bundledDependencies hasInstallScript hasShrinkwrap workspaces requires`);
    if (path.includes("node_modules/")) add(path, entry, "packages"); else flat(entry, path || ".", own);
  }
  const nested = (dependencies: unknown, parent: string): void => {
    for (const [name, value] of Object.entries(fields(dependencies))) {
      const entry = only(value, "version resolved integrity bundled dev optional requires dependencies peer devOptional extraneous from inBundle");
      add(`${parent}node_modules/${name}`, without(entry, "dependencies"), "dependencies");
      nested(entry.dependencies, `${parent}node_modules/${name}/`);
    }
  };
  nested(all.dependencies, "");
  flat(without(all, "packages dependencies"), "", own);
  return { parts, own };
}

function pnpm(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map();
  only(all, "lockfileVersion settings importers packages snapshots overrides patchedDependencies catalogs packageExtensionsChecksum pnpmfileChecksum ignoredOptionalDependencies time dependencies devDependencies optionalDependencies specifiers neverBuiltDependencies onlyBuiltDependencies");
  if (!/^[5-9]/.test(text(all.lockfileVersion))) throw new Unknown();
  const plain = (id: string): string => id.replace(/^\//, "").replace(/\(.*$/, "");
  /** A package can use a folder that the file names nowhere else: `link:../custom`. */
  const leads = (id: string, entry: Fields): void => { for (const kind of ["dependencies", "optionalDependencies"]) for (const [name, to] of Object.entries(fields(entry[kind]))) if (text(to).includes(":")) own.set(`${id} ${kind} ${name}`, to); };
  const used = new Map<string, string[]>();
  for (const [id, value] of Object.entries(fields(all.snapshots))) {
    const entry = only(value, "dependencies optionalDependencies transitivePeerDependencies optional dev patched");
    leads(id, entry);
    used.set(plain(id), [...used.get(plain(id)) ?? [], `${id} ${JSON.stringify(entry)}`]);
  }
  for (const [id, value] of Object.entries(fields(all.packages))) {
    const entry = only(value, `${NOTES} resolution hasBin requiresBuild transitivePeerDependencies bundledDependencies name version id prepare patched`), from = fields(entry.resolution);
    const [, name, version] = /^((?:@[^/]+\/)?[^/@]+)[@/](.+)$/.exec(plain(id)) ?? [];
    if (name === undefined || version === undefined) throw new Unknown();
    leads(id, entry);
    const address = text(from.tarball), strange = Object.keys(from).some((key) => key !== "integrity" && key !== "tarball");
    parts.push({ name, version, ...(strange ? { from: "", odd: JSON.stringify(without(from, "integrity")) } : placed(address, name, version)), ...summed(listed(from.integrity), address),
      script: entry.requiresBuild === true, whole: `${id} ${JSON.stringify(entry)} ${(used.get(plain(id)) ?? []).sort().join(" ")}` });
    used.delete(plain(id));
  }
  if (used.size) throw new Unknown();
  flat(without(all, "packages snapshots"), "", own);
  return { parts, own };
}

function berry(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map();
  for (const [ranges, value] of Object.entries(all)) {
    if (ranges === "__metadata") { flat(value, ranges, own); continue; }
    const entry = only(value, `${NOTES} version resolution checksum conditions languageName linkType dependenciesMeta`), resolution = text(entry.resolution), version = text(entry.version);
    const [, name, at] = /^((?:@[^/]+\/)?[^/@]+)@(.+)$/.exec(resolution) ?? [];
    if (name === undefined || at === undefined) throw new Unknown();
    if (at.startsWith("workspace:")) { flat(entry, resolution, own); continue; }
    // A private registry stands behind it, in the spelling of a link.
    const archive = /^npm:(.+)::__archiveUrl=([^&]+)$/.exec(at), address = archive?.[1] === version ? decodeURIComponent(archive[2]!) : "";
    parts.push({ name, version, ...(at === `npm:${version}` ? { from: "", odd: "" } : address ? placed(address, name, version) : { from: "", odd: resolution }), ...summed(listed(entry.checksum), resolution), script: false, whole: `${ranges} ${JSON.stringify(entry)}` });
  }
  return { parts, own };
}

function yarn(content: string): Lock {
  if (/^__metadata:/m.test(content)) return berry(fields(parse(content)));
  if (!/^# yarn lockfile v1\r?$/m.test(content)) throw new Unknown();
  const parts: Part[] = [];
  for (const block of content.split(/\r?\n(?=\S)/)) {
    const lines = block.split(/\r?\n/).filter((line) => line.trim()), head = lines.shift();
    if (head === undefined || (head.startsWith("#") && !lines.length)) continue;
    const name = /^"?((?:@[^/@"]+\/)?[^/@"]+)@.*:$/.exec(head)?.[1], facts: Record<string, string> = {};
    if (!name) throw new Unknown();
    for (const line of lines) {
      const [, key, value] = /^ {2}(version|resolved|integrity) "?([^"]*)"?$/.exec(line) ?? [];
      if (key !== undefined && facts[key] === undefined) facts[key] = value!;
      else if (key !== undefined || !/^(?: {2}(?:dependencies|optionalDependencies):| {4}\S.*)$/.test(line)) throw new Unknown();
    }
    const version = facts.version ?? "", address = facts.resolved ?? "", sha = /#([0-9a-f]{40})$/.exec(address)?.[1];
    parts.push({ name, version, ...placed(address, name, version), ...summed([...listed(facts.integrity), ...(sha ? [`sha1:${sha}`] : [])], address), script: false, whole: block.trim() });
  }
  return { parts, own: new Map() };
}

function bun(content: string): Lock {
  const all = only(JSON.parse(content.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_all, quoted?: string) => quoted ?? "")), "lockfileVersion configVersion workspaces packages trustedDependencies overrides patchedDependencies catalog catalogs");
  if (typeof all.lockfileVersion !== "number") throw new Unknown();
  const parts: Part[] = [], own: Lock["own"] = new Map();
  for (const [place, value] of Object.entries(fields(all.packages))) {
    const row = Array.isArray(value) ? value as unknown[] : [], [, name, version] = /^((?:@[^/]+\/)?[^/@]+)@(.+)$/.exec(text(row[0])) ?? [];
    if (name === undefined || version === undefined) throw new Unknown();
    if (version.startsWith("workspace:")) { own.set(place, value); continue; }
    const usual = row.length === 4 && typeof row[1] === "string" && typeof row[3] === "string", address = usual ? text(row[1]) : "";
    if (usual) only(row[2], `${NOTES} bundled binDir`);
    parts.push({ name, version, at: place, ...(!usual ? { from: "", odd: text(row) } : /\.tgz$/.test(address) ? placed(address, name, version) : { from: address.replace(/^https:\/\/|\/$/g, ""), odd: "" }), ...summed(usual ? listed(row[3]) : [], address || version), script: false, whole: `${place} ${text(value)}` });
  }
  flat(without(all, "packages"), "", own);
  return { parts, own };
}

/** The files of a Python package: where they come from, those that are not its own, and their checksums. */
function python(files: readonly Fields[], name: string, version: string): { bases: string[]; odd: string[]; homes: string[] } & Pick<Part, "sums" | "bare"> {
  const seen = files.map((one) => {
    const file = only(one, "url path file filename hash size upload-time metadata zstd"), address = text(file.url) || text(file.path) || text(file.file);
    let last = address.split(/[?#]/)[0]!.split("/").at(-1)!;
    try { last = decodeURIComponent(last); } catch { /* as it is written */ }
    const base = /^http/.test(address) ? home(address, name, version, true) : isFile(last, name, version, true) ? text(file.path) && address.slice(0, -last.length) : undefined;
    return { address, base, home: `${last} ${base ?? address}`, sum: `${text(file.hash) || "no checksum"} ${last}`, bare: !file.hash };
  });
  return { bases: [...new Set(seen.flatMap(({ base }) => base ? [base] : []))].sort(), odd: seen.filter(({ base }) => base === undefined).map(({ address }) => address), homes: seen.map(({ home }) => home).sort(),
    sums: seen.map(({ sum }) => sum).sort(), bare: !seen.length || seen.some(({ bare }) => bare) };
}
/** What belongs to PyPI goes without saying, as long as nothing else is there. */
const PYPI = "files.pythonhosted.org/packages";
const beside = (index: string, bases: readonly string[]): string[] => ["", "pypi.org/simple"].includes(index) && bases.every((base) => base === PYPI) ? [] : bases.filter((base) => base !== index);
/** The checksums of packages that the file does not name. */
const others = (files: Fields, read: ReadonlySet<string>): Fields => Object.fromEntries(Object.entries(files).filter(([name]) => !read.has(name)).map(([name, value]) => [`files ${name}`, value]));
/** Every package there has a name. */
const packages = (value: unknown, known: string): (Fields & { name: string; version: string })[] => rows(value).map((one) => {
  const entry = only(one, known), name = text(entry.name);
  if (!name) throw new Unknown();
  return { ...entry, name, version: text(entry.version) };
});
const FOLDER = ["virtual", "editable", "directory", "workspace"];
function uv(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map();
  only(all, "version revision requires-python resolution-markers supported-markers required-markers conflicts options manifest package");
  if (typeof all.version !== "number") throw new Unknown();
  for (const entry of packages(all.package, "name version source resolution-markers dependencies optional-dependencies dev-dependencies sdist wheels metadata")) {
    const { name, version } = entry, source = only(entry.source, "registry git url path virtual editable directory workspace subdirectory");
    if (FOLDER.some((key) => key in source)) { flat(entry, name, own); continue; }
    const { bases, odd, ...sums } = python([...(entry.sdist ? [fields(entry.sdist)] : []), ...rows(entry.wheels)], name, version), index = text(source.registry).replace(/^https:\/\/|\/$/g, "");
    const far = beside(index, bases);
    parts.push({ name, version, from: index && `${index}${far.length ? ` (files from ${far.join(" and ")})` : ""}`, odd: [...(index ? [] : [JSON.stringify(source)]), ...odd].join(" "), ...sums, script: false, whole: JSON.stringify(entry) });
  }
  flat(without(all, "package"), "", own);
  return { parts, own };
}
function poetry(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map(), metadata = fields(only(all, "package metadata extras").metadata), files = fields(metadata.files), read = new Set<string>();
  if (!metadata["lock-version"] && !metadata["content-hash"]) throw new Unknown();
  for (const entry of packages(all.package, "name version description category optional python-versions groups markers files develop dependencies extras source")) {
    const { name, version } = entry, source = only(entry.source, "type url reference resolved_reference subdirectory");
    read.add(name);
    const { bases, odd, ...sums } = python(rows(entry.files ?? files[name]), name, version), legacy = source.type === "legacy", index = legacy ? text(source.url).replace(/^https:\/\/|\/$/g, "") : "";
    parts.push({ name, version, from: [...(index ? [index] : []), ...beside(index, bases)].join(" and "), odd: [...(source.type && !legacy ? [JSON.stringify(source)] : []), ...odd].join(" "), ...sums, script: false, whole: `${JSON.stringify(entry)} ${entry.files ? "" : text(files[name])}` });
  }
  flat({ ...without(all, "package"), metadata: { ...without(metadata, "files"), ...others(files, read) } }, "", own);
  return { parts, own };
}
function pdm(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map(), metadata = fields(only(all, "package metadata").metadata), files = fields(metadata.files), read = new Set<string>();
  if (!metadata.lock_version) throw new Unknown();
  for (const entry of packages(all.package, "name version requires_python summary groups marker extras dependencies files git ref revision path url subdirectory editable")) {
    const { name, version } = entry, key = `${name} ${version}`;
    read.add(key);
    const { bases, odd, ...sums } = python(rows(entry.files ?? files[key]), name, version), source = ["git", "ref", "revision", "path", "url", "subdirectory"].filter((from) => from in entry).map((from) => `${from} ${text(entry[from])}`);
    parts.push({ name, version, from: beside("", bases).join(" and "), odd: [...source, ...odd].join(" "), ...sums, script: false, whole: `${JSON.stringify(entry)} ${entry.files ? "" : text(files[key])}` });
  }
  flat({ metadata: { ...without(metadata, "files"), ...others(files, read) } }, "", own);
  return { parts, own };
}
function cargo(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map(), metadata = fields(only(all, "version package metadata patch root").metadata);
  if (!Array.isArray(all.package)) throw new Unknown();
  for (const entry of packages(all.package, "name version source checksum dependencies replace")) {
    const { name, version } = entry, source = text(entry.source);
    if (!source) { flat(entry, name, own); continue; }
    const index = /^(?:registry|sparse)\+(?:https:\/\/)?(.+?)\/?$/.exec(source)?.[1];
    parts.push({ name, version, from: index ?? "", odd: index === undefined ? source : "", ...summed(listed(entry.checksum ?? metadata[`checksum ${name} ${version} (${source})`]), source), script: false, whole: JSON.stringify(entry) });
  }
  flat(without(all, "package"), "", own);
  return { parts, own };
}

function pipenv(all: Fields): Lock {
  const parts: Part[] = [], own: Lock["own"] = new Map();
  if (!("_meta" in all)) throw new Unknown();
  // Only what the project asks for by name has an index of its own.
  const first = text(rows(fields(all._meta).sources)[0]?.name);
  for (const [group, packages] of Object.entries(all)) {
    if (group === "_meta") { flat(packages, group, own); continue; }
    for (const [name, value] of Object.entries(fields(packages))) {
      const entry = only(value, "hashes index version markers extras git ref file path editable subdirectory"), source = without(entry, "hashes index version markers extras editable"), sums = Array.isArray(entry.hashes) ? entry.hashes.map(text).sort() : [];
      parts.push({ name, version: text(entry.version).replace(/^==/, ""), from: entry.index || first ? `the index ${text(entry.index) || first}` : "", odd: Object.keys(source).length ? JSON.stringify(source) : "", ...summed(sums, JSON.stringify(source)), script: false, whole: `${group} ${JSON.stringify(entry)}` });
    }
  }
  return { parts, own };
}

const json = (read: (all: Fields) => Lock) => (content: string): Lock => read(fields(JSON.parse(content)));
const toml = (read: (all: Fields) => Lock) => (content: string): Lock => read(readToml(content));
const READ: Record<string, (content: string) => Lock> = {
  "package-lock.json": json(npm), "npm-shrinkwrap.json": json(npm), "pnpm-lock.yaml": (content) => pnpm(fields(parse(content))), "yarn.lock": yarn, "bun.lock": bun,
  "uv.lock": toml(uv), "poetry.lock": toml(poetry), "pdm.lock": toml(pdm), "Cargo.lock": toml(cargo), "Pipfile.lock": json(pipenv),
};
const last = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const isLockfile = (path: string): boolean => Object.hasOwn(READ, last(path));
/** Undefined where the file holds what nobody here knows. */
export function readLockfile(path: string, content: string): Lock | undefined {
  try { return isLockfile(path) ? READ[last(path)]!(content) : undefined; } catch { return undefined; }
}
