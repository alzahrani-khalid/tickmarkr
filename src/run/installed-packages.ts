// v2.57.0, row 649: somebody pulled new versions and did not install. What is installed then is not what the project names, and a check says so by failing.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { packagesIn } from "../gates/package-records.js";

const MODULES = "node_modules", PNPM = "pnpm-lock.yaml";
/** What a package manager writes down about its last installation, in the words of its lockfile. */
const RECORDS: Readonly<Record<string, string>> = { "package-lock.json": ".package-lock.json", "npm-shrinkwrap.json": ".package-lock.json", [PNPM]: ".pnpm/lock.yaml" };
/** A package from Git, a folder or an address has no version that could be compared. pnpm writes behind it what it goes with. */
const release = (version: unknown): string => /^\d+\.\d+\.\d+[\dA-Za-z.+-]*/.exec(String(version ?? ""))?.[0] ?? "";

/** `installed`: undefined where the package is not there at all. `others`: how many more there are. */
export interface Outdated { lockfile: string; name: string; installed?: string; named: string; others: number }
/** For somebody who reads it at the start of a command. */
export const saysOutdated = ({ lockfile, name, installed, named, others }: Outdated): string =>
  `the installed packages are not those that ${lockfile} names: ${name} is ${installed === undefined ? "not installed" : `installed in ${installed}`}, and ${named} is named${others ? ` (and ${others} more)` : ""}`;

/** The version at each place of a lockfile: a path with npm and Bun, a range with Yarn, and with pnpm what a folder of the project asks for (`p/x\nname`) and each package that there is
 * (`\nname\nversion`). Empty for one without a version. */
type Places = ReadonlyMap<string, string>;
const known = new Map<string, Places | undefined>();
function placesIn(format: string, content: Buffer): Places | undefined {
  const key = format + createHash("sha256").update(content).digest("hex");
  if (known.has(key)) return known.get(key);
  let places: Map<string, string> | undefined = new Map<string, string>();
  try {
    for (const [at, value] of packagesIn(format, content.toString("utf8"))) {
      if (format === PNPM) {
        const [, folder = ".", name, direct] = /^(?:importers\n([^\n]+)\n)?(?:dependencies|devDependencies)\n([^\n]+)(\nversion)?$/.exec(at) ?? [];
        if (name !== undefined && (direct || !/\n(?:specifier|version)$/.test(at))) places.set(unquoted(`${folder}\n${name}`), release(unquoted(value).replace(/^(?:@[^/(]+\/)?[^@/(]+@(?=\d)/, "")));
        const [, where = ".", which] = /^(?:importers\n([^\n]+)\n)?(?:dependencies|devDependencies)\n([^\n]+)\nspecifier$/.exec(at) ?? [];
        if (which !== undefined) places.set(unquoted(`${where}\n${which}\n`), unquoted(value));
        const [, one, version] = /^packages\n'?\/?((?:@[^/@]+\/)?[^/@]+)[@/](\d[^\n]*)/.exec(at) ?? [];
        if (one !== undefined && release(version)) places.set(`\n${one}\n${release(version)}`, release(version));
      } else if (format === "yarn.lock") {
        const version = /^ {2}version:? "?([^"\s]+)/m.exec(value)?.[1];
        places.set(at, version === "0.0.0-use.local" ? "" : release(version));
      } else if (format === "bun.lock") {
        const version = /^"[^"]+": \["(?:@[^/"]+\/)?[^@"]+@([^"]*)"/.exec(value)?.[1];
        if (version !== undefined) places.set(at, release(version));
      } else {
        // One of the project's own often has no version.
        const [version, , link] = value ? JSON.parse(value) as unknown[] : [];
        places.set(at, link ? "" : release(version));
      }
    }
    // A folder that asks for nothing.
    if (format === PNPM) for (const [, folder] of (/^importers:\n((?:\n| .*\n)*)/m.exec(content.toString("utf8"))?.[1] ?? "").matchAll(/^ {2}(\S.*): \{\}$/gm)) places.set(`${unquoted(folder!)}\n`, "");
  } catch { places = undefined; }
  if (known.size > 16) known.clear(); // a run sees few of them
  known.set(key, places);
  return places;
}
const unquoted = (value: string): string => value.replaceAll(/['"]/g, "");
function fields(path: string): Record<string, unknown> {
  try { const value: unknown = JSON.parse(readFileSync(path, "utf8")); return value && typeof value === "object" ? value as Record<string, unknown> : {}; } catch { return {}; }
}
/** The folders above one, and itself first. */
const upward = (folder: string): string[] => folder ? [folder, ...upward(dirname(folder) === "." ? "" : dirname(folder))] : [""];

/** The first package that is installed in `repo` in another version than `dir` names, or not at all. Nothing where that cannot be told: a project without a lockfile, or with one that nobody
 * here can read. A package that only this computer has more is none, and neither is one that the project asks for only where it can be had. */
export function outdated(repo: string, dir: string, root: string, members: readonly string[], lockfile: string): Outdated | undefined {
  const modules = join(repo, root, MODULES), path = join(dir, root, lockfile);
  if (!existsSync(modules) || !existsSync(path)) return undefined;
  const content = readFileSync(path), record = RECORDS[lockfile] && join(modules, RECORDS[lockfile]!), written = record && existsSync(record) ? readFileSync(record) : undefined;
  // pnpm keeps a copy of the lockfile. The usual answer, and a quick one.
  if (written?.equals(content)) return undefined;
  const wanted = placesIn(lockfile, content), had = written && placesIn(lockfile, written);
  if (!wanted || (lockfile === PNPM && !had)) return undefined;
  const words = lockfile === PNPM ? "" : content.toString("utf8"), found = new Map<string, Outdated>();
  const add = (name: string, installed: string | undefined, named: string): void => { if (!found.has(name)) found.set(name, { lockfile, name, installed, named, others: 0 }); };

  const parts = [root, ...members].map((member) => {
    const manifest = fields(join(dir, member, "package.json")), folder = member.slice(root ? root.length + 1 : 0).split(sep).join("/"), at = folder || ".";
    const of = (group: string): [string, unknown][] => Object.entries(manifest[group] ?? {}), optional = new Set(of("optionalDependencies").map(([name]) => name));
    const always = of("dependencies").filter(([name]) => !optional.has(name));
    return { member, folder, at, id: manifest.name, always, dev: of("devDependencies").filter(([name]) => !optional.has(name) && !always.some(([one]) => one === name)) };
  }).filter(({ folder, id }) => lockfile !== "bun.lock" || !folder || typeof id === "string");
  const here = (member: string, at: string, name: string): string | undefined => lockfile === PNPM ? had!.get(`${at}\n${name}`) : versionOf(repo, member, name);
  // npm and pnpm can install a part of the workspace only. What was there at that time and is not in the record was left out, and a folder that came later was not.
  const hoisted = lockfile === PNPM && /nodeLinker"?: "?hoisted/.test(said(modules, ".modules.yaml"));
  const recorded = ({ member, folder, at }: (typeof parts)[number]): boolean => lockfile !== PNPM ? !folder || had!.has(folder)
    : had!.has(`${at}\n`) || (folders(had!).has(at) && (!folder || hoisted || existsSync(join(repo, member, MODULES))));
  const left = new Set(!had ? [] : parts.filter((part) => part.always.length + part.dev.length > 0 && !recorded(part) && !since(record!, join(repo, part.member))));
  // npm then leaves out the project's own too, unless it is asked for them. They were installed where one is there that no workspace asks for.
  const names = ({ always, dev }: (typeof parts)[number]): string[] => [...always, ...dev].map(([name]) => name);
  for (const part of left.size && lockfile !== PNPM ? parts.filter(({ folder }) => !folder) : []) {
    const others = new Set(parts.filter((one) => one !== part && !left.has(one)).flatMap(names));
    if (!names(part).some((name) => !others.has(name) && here(part.member, "", name) !== undefined)) left.add(part);
  }
  const all = !withoutDev(modules, lockfile, written), overridden = lockfile === PNPM ? overriddenIn(content.toString("utf8")) : new Set<string>();
  for (const { member, folder, at, id, always, dev } of parts.filter((part) => !left.has(part))) {
    for (const [name, range] of [...always, ...(all ? dev : [])]) {
      const places = lockfile === PNPM ? [`${at}\n${name}`] : lockfile === "yarn.lock" ? [`${name}@${String(range)}`, `${name}@npm:${String(range)}`]
        : lockfile === "bun.lock" ? [...(folder ? [`${MODULES}/${String(id)}/${MODULES}/${name}`] : []), `${MODULES}/${name}`]
        : upward(folder).map((one) => `${one ? `${one}/` : ""}${MODULES}/${name}`);
      // A lockfile that somebody did not bring up to date with the package.json names nothing for sure. pnpm writes there what its overrides ask for.
      const asks = (from: Places): boolean => from.get(`${places[0]!}\n`) === String(range);
      if (lockfile === PNPM ? !asks(wanted) && asks(had!) && !overridden.has(name) : lockfile !== "yarn.lock" && !words.includes(`${JSON.stringify(name)}: ${JSON.stringify(range)}`)) return undefined;
      const named = places.map((place) => wanted.get(place)).find((version) => version !== undefined);
      if (!named) continue;
      const installed = here(member, at, name);
      if (installed !== "" && installed !== named) add(name, installed, named);
    }
  }
  if (lockfile === PNPM) {
    // Its record names every version that there is, also of what is for another system. After an installation of a part it cannot be compared.
    const [before, after] = [byName(had!), byName(wanted)];
    if (all && !left.size) for (const [name, versions] of after) {
      const old = before.get(name), added = versions.find((version) => old && !old.includes(version)), gone = old?.find((version) => !versions.includes(version));
      if (added !== undefined || gone !== undefined) add(name, gone ?? old![0]!, added ?? versions[0]!);
    }
  } else for (const place of had ? new Set([...had.keys(), ...wanted.keys()]) : []) {
    // As the package around it finds it. One that is not there on one side is optional, or somebody's own.
    const cut = place.lastIndexOf(`${MODULES}/`), around = place.slice(0, Math.max(cut - 1, 0));
    if (around.includes(MODULES) ? !(had!.has(around) && wanted.has(around)) : (!all || left.size) && !(had!.has(place) && wanted.has(place))) continue;
    const installed = resolved(had!, place), named = resolved(wanted, place);
    if (installed && named && installed !== named) add(place.slice(cut + MODULES.length + 1), installed, named);
  }
  const first = found.values().next().value;
  return first && { ...first, others: found.size - 1 };
}
/** Whether a folder came after the last installation. */
function since(record: string, folder: string): boolean {
  try { return statSync(folder).birthtimeMs > statSync(record).mtimeMs; } catch { return true; }
}
/** Whether somebody left out what is only for development, as `npm ci --omit=dev` does. Each package manager writes it down in its own way, and Bun does not. */
function withoutDev(modules: string, lockfile: string, written: Buffer | undefined): boolean {
  if (RECORDS[lockfile] === ".package-lock.json") return written !== undefined && !/"dev": true/.test(written.toString("utf8"));
  return lockfile === PNPM ? /^\s*"?devDependencies"?: false/m.test(said(modules, ".modules.yaml")) : lockfile === "yarn.lock" && /"flags": \[[^\]]*"production"/.test(said(modules, ".yarn-integrity"));
}
function said(modules: string, file: string): string {
  try { return readFileSync(join(modules, file), "utf8"); } catch { return ""; }
}
/** The packages that pnpm's overrides give another version than the project asks for. */
const overriddenIn = (content: string): Set<string> => new Set((/^overrides:\n((?: .*\n)+)/m.exec(content)?.[1] ?? "").split("\n").map((line) => unquoted(line.trim()).replace(/: .*$/, "").replace(/^.*[^ |@]>/, "").replace(/(.)@.*$/, "$1")));
/** The folders of the project that pnpm names. */
const folders = (places: Places): Set<string> => new Set([...places.keys()].map((place) => place.split("\n")[0]!).filter(Boolean));
function byName(places: Places): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const [place, version] of places) if (place.startsWith("\n")) { const name = place.split("\n")[1]!; found.set(name, [...(found.get(name) ?? []), version]); }
  return found;
}
/** The version of a place in npm's lockfile, or of the same package in the next folder above it. */
function resolved(places: Places, place: string): string | undefined {
  const cut = place.lastIndexOf(`${MODULES}/`), name = place.slice(cut);
  for (let around = place.slice(0, Math.max(cut - 1, 0)); ; around = around.includes(MODULES) ? around.slice(0, Math.max(around.lastIndexOf(`${MODULES}/`) - 1, 0)) : "") {
    const version = places.get(around ? `${around}/${name}` : name);
    if (version !== undefined || !around) return version;
  }
}
/** As Node finds it from a folder of the project. Empty for a folder that somebody linked in its place. */
function versionOf(repo: string, folder: string, name: string): string | undefined {
  for (const at of upward(folder)) {
    const path = join(repo, at, MODULES, name), version = fields(join(path, "package.json")).version;
    if (version !== undefined) return realpathSync(path).split(sep).includes(MODULES) ? release(version) : "";
  }
  return undefined;
}
