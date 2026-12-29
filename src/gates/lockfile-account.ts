// v2.54.0, rows 218 and 628: a tool writes a lockfile, nobody can split it, and nobody reads 137 KB of it. This says what a
// change of one installs. It leaves nothing out in silence: a file with anything unknown in it has no account, and its text stays.
import { shq } from "../adapters/types.js";
import { shGit } from "../run/git.js";
import { isLockfile, readLockfile, text, type Part } from "./lockfile-readers.js";

/** One package in one version, at all of its places. */
interface Group { name: string; version: string; parts: Part[] }
function groups(parts: readonly Part[]): Map<string, Group> {
  const found = new Map<string, Group>();
  for (const part of parts) {
    const key = `${part.name}\n${part.version}`, one = found.get(key);
    if (one) one.parts.push(part); else found.set(key, { name: part.name, version: part.version, parts: [part] });
  }
  return found;
}
function byName(of: readonly Group[]): Map<string, Group[]> {
  const found = new Map<string, Group[]>();
  for (const one of of) found.set(one.name, [...found.get(one.name) ?? [], one]);
  return found;
}
type Fact = (part: Part) => string | readonly string[];
const all = (of: readonly Group[], fact: Fact): string[] => [...new Set(of.flatMap(({ parts }) => parts.flatMap(fact)))].filter(Boolean).sort();
const alike = (a: Group, b: Group, fact: Fact): boolean => JSON.stringify(all([a], fact)) === JSON.stringify(all([b], fact));
/** What is installed, and from where. These belong together. */
const pair: Fact = ({ from, odd, sums, bare, homes }) => JSON.stringify([from, odd, sums, bare, homes]);
const source: Fact = ({ from, odd, homes }) => JSON.stringify([from, odd, homes]);
/** The registry. One that the file does not name is the one that the project is set to. */
const from: Fact = (part) => part.from || (part.odd || part.sums[0] === "inside another package" ? "" : "the usual registry");

/** What the file says, in one line: nothing in it can end the line or the block around it. */
const said = (value: string): string => /^[\w@./:+~^=<>,*|()#-]+$/.test(value) ? value
  : JSON.stringify(value).replaceAll("`", "\\u0060").replace(/[\u007f-\uffff]/g, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`);
const MOST = 400;
const some = (names: readonly string[]): string => names.length > MOST ? `${names.slice(0, MOST).join(", ")} and ${names.length - MOST} more` : names.join(", ");
/** A plain version of what a package of the project depends on. */
const PLAIN = /(?:^| )(?:dependencies|devDependencies|optionalDependencies|peerDependencies|specifiers) \S/;

/** An entry of the project itself that is another one now. Of a list, what is more in it and what is gone. */
function changed(key: string, was: unknown, is: unknown): string {
  if (Array.isArray(was) && Array.isArray(is)) {
    const old = was.map(text), now = is.map(text), more = now.filter((one) => !old.includes(one)), gone = old.filter((one) => !now.includes(one));
    if (more.length || gone.length) return [said(key), ...(more.length ? [`with ${more.map(said).join(" ")}`] : []), ...(gone.length ? [`without ${gone.map(said).join(" ")}`] : [])].join(" ");
  }
  return `${said(key)}${text(is) ? ` = ${said(text(is))}` : ""}${was === undefined ? "" : ` (was ${said(text(was))})`}`;
}

/** What a change of this lockfile installs, one fact in each line. Undefined where the file holds what nobody here knows. */
export function lockfileAccount(path: string, before: string | undefined, after: string): string[] | undefined {
  try { return account(path, before, after); } catch { return undefined; }
}
function account(path: string, before: string | undefined, after: string): string[] | undefined {
  const old = before === undefined ? { parts: [], own: new Map<string, unknown>() } : readLockfile(path, before), now = readLockfile(path, after);
  if (!old || !now) return undefined;
  const was = groups(old.parts), is = groups(now.parts), named = ({ name, version }: Group): string => `${said(name)} ${version ? said(version) : "without a version"}`;
  const more = [...is].filter(([key]) => !was.has(key)).map(([, one]) => one), gone = [...was].filter(([key]) => !is.has(key)).map(([, one]) => one);
  const goneBy = byName(gone), moreBy = byName(more);
  /** The old one beside the new: in the same version, and in another. */
  const both = [...is].flatMap(([key, one]) => was.has(key) ? [[was.get(key)!, one] as const] : []), moved = [...moreBy].flatMap(([name, ones]) => goneBy.has(name) ? [[goneBy.get(name)!, ones] as const] : []);
  const added = more.filter(({ name }) => !goneBy.has(name)), left = gone.filter(({ name }) => !moreBy.has(name)), versions = (of: readonly Group[]): string => of.map(({ version }) => said(version)).join(" and ");
  const count = new Map<string, number>(), known = new Set(old.parts.flatMap(from)), told = new Set<Group>(), placed = new Set<Group>();
  for (const of of now.parts.flatMap(from)) if (of) count.set(of, (count.get(of) ?? 0) + 1);
  const sources = [...count].sort(([a, one], [b, other]) => other - one || (a < b ? -1 : 1)).map(([from]) => from);
  const lines = [`${added.length} packages more, ${left.length} gone, ${moved.length} in another version; ${is.size} in all${sources.length ? `, from ${sources.map(said).join(", ")}` : ""}`];
  const say = (what: string, names: readonly string[]): void => { if (names.length) lines.push(`${what}: ${what.startsWith("!") ? names.join(", ") : some(names)}`); };
  /** The same, of where they come from. */
  const moves: typeof warn = (what, of, more) => { for (const one of of) placed.add(one); warn(what, of, more); };
  /** What stands out about these packages. What several have in common is said once, and most of a file by those that are not among them. */
  const warn = (what: string, of: readonly Group[], more: (one: Group) => string = () => ""): void => {
    const alike = new Map<string, Group[]>();
    for (const one of of) {
      const same = more(one), ones = alike.get(same);
      told.add(one);
      if (ones) ones.push(one); else alike.set(same, [one]);
    }
    const several = [...alike].filter(([, ones]) => ones.length > 2);
    say(`! ${what}`, of.filter((one) => alike.get(more(one))!.length <= 2).map((one) => `${named(one)}${more(one)}`));
    for (const [same, ones] of several) {
      const among = new Set(ones), without = [...is.values()].filter((one) => !among.has(one));
      say(`! ${what}${same}`, without.length < ones.length ? [without.length ? `every package but ${without.map(named).join(", ")}` : "every package"] : ones.map(named));
    }
  };

  // A whole new lockfile names everything. What matters there is what stands out.
  if (before !== undefined) say("more", added.map(named));
  say("gone", left.map(named));
  say("another version", moved.map(([a, b]) => `${said(b[0]!.name)} ${versions(a)} → ${versions(b)}`));
  const short = (sum: string): string => said(sum.split(" ").map((word) => word.length > 40 && /^(?:sha\d+|md5|blake\w+)[:-]/.test(word) ? `${word.slice(0, 40)}...` : word).join(" "));
  const sums = new Map(both.filter(([a, b]) => !alike(a, b, (part) => part.sums)).map(([a, b]) => {
    const lost = all([a], (part) => part.sums), found = all([b], (part) => part.sums), out = lost.filter((sum) => !found.includes(sum)), into = found.filter((sum) => !lost.includes(sum));
    return [b, ` (${out.length} gone${out.length === 1 ? ` ${short(out[0]!)}` : ""}, ${into.length} new${into.length === 1 ? ` ${short(into[0]!)}` : ""})`];
  }));
  warn("the same version with another checksum", [...sums.keys()], (one) => sums.get(one)!);
  const odd: Fact = (part) => part.odd;
  moves("not from a registry", [...more, ...both.filter(([a, b]) => !alike(a, b, odd)).map(([, b]) => b)].filter((one) => all([one], odd).length), (one) => ` (${all([one], odd).map(said).join(" ")})`);
  moves("from the registry now", [...both.map(([a, b]) => [[a], [b]] as const), ...moved].filter(([a, b]) => all(a, odd).length && !all(b, odd).length).flatMap(([, b]) => b));
  if (before !== undefined) moves("from a registry that the file did not name before", [...is.values()].filter((one) => all([one], from).some((of) => !known.has(of))), (one) => ` (${all([one], from).filter((of) => !known.has(of)).map(said).join(" ")})`);
  // A package of one's own that comes from the public registry now has the name, and nothing else of it.
  const other = new Map([...both.map(([a, b]) => [[a], [b]] as const), ...moved].flatMap(([a, b]) => {
    const old = all(a, from), now = all(b, from);
    return old.length && now.some((of) => !old.includes(of) && known.has(of)) ? b.map((one) => [one, ` (${old.map(said).join(" and ")} → ${now.map(said).join(" and ")})`] as const) : [];
  }));
  moves("from another registry than before", [...other.keys()], (one) => other.get(one)!);
  // Which of the new versions takes the place of which, the file does not say.
  const each = (of: readonly Group[]): string => of.map((one) => `${said(one.version)} from ${all([one], from).map(said).join(" and ") || "elsewhere"}`).join(", ");
  say("! one name from several registries, in another version", moved.filter(([a, b]) => a.length + b.length > 2 && new Set([...all(a, from), ...all(b, from)]).size > 1).map(([a, b]) => `${said(b[0]!.name)} (${each(a)} → ${each(b)})`));
  const further = new Map(sources.slice(1).filter((one) => known.has(one)).map((one) => [one, [] as string[]]));
  if (before !== undefined) for (const one of added) for (const of of all([one], from)) further.get(of)?.push(named(one));
  for (const [of, names] of further) say(`more from ${said(of)}`, names);
  warn("no checksum", [...more, ...both.filter(([a, b]) => !a.parts.some(({ bare }) => bare) && b.parts.some(({ bare }) => bare)).map(([, b]) => b)].filter(({ parts }) => parts.some(({ bare }) => bare)));
  warn("runs a script when it is installed", [...more, ...both.filter(([a]) => !a.parts.some(({ script }) => script)).map(([, b]) => b)].filter(({ parts }) => parts.some(({ script }) => script)));
  const differs = (a: Group, b: Group, fact: Fact): boolean => all([b], fact).length > 1 || !alike(a, b, fact);
  const rest = both.filter(([a, b]) => !alike(a, b, (part) => part.whole)).map(([a, b]) => [a, b, !placed.has(b) && (differs(a, b, source) || (!sums.has(b) && differs(a, b, pair)))] as const).filter(([, b, mixed]) => mixed || !told.has(b));
  warn("one version from several addresses, and their places changed", rest.filter(([, , mixed]) => mixed).map(([, b]) => b));
  // npm and Bun give a package to those that look for it at this place, and two versions can change places.
  const at: Fact = (part) => part.at ?? "", elsewhere = new Map(both.map(([a, b]) => { const before = new Set(all([a], at)); return [b, all([b], at).filter((one) => !before.has(one))] as const; }).filter(([, places]) => places.length));
  say("at another place now, so others get this version", [...elsewhere].map(([b, places]) => `${named(b)} (${places.slice(0, 2).map(said).join(" ")}${places.length > 2 ? ` and ${places.length - 2} more` : ""})`));
  say("only what is noted about it changed (who uses it, license, engines and the like)", rest.filter(([, b, mixed]) => !mixed && !elsewhere.has(b)).map(([, b]) => named(b)));

  const own = [...now.own].filter(([key, value]) => text(old.own.get(key)) !== text(value) || !old.own.has(key));
  const lists = own.map(([key, value]) => changed(key, old.own.get(key), value)), lost = [...old.own.keys()].filter((key) => !now.own.has(key)).map(said);
  if (before !== undefined && lists.length) lines.push(`the file's own entries, new or changed: ${lists.join(", ")}`);
  if (lost.length) lines.push(`the file's own entries, gone: ${lost.join(", ")}`);
  // Of a new file, those that the project's own files do not say in the same words.
  const news = own.filter(([key, value]) => !(PLAIN.test(key) && !text(value).includes(":"))).map(([key, value]) => changed(key, undefined, value));
  if (before === undefined && news.length) lines.push(`the file's own entries: ${news.join(", ")}`);
  if (lines.length === 1 && before !== undefined && before !== after && !more.length && !gone.length) lines.push("only its comments, or how it is written, changed");
  return lines;
}

/** Below this, the text of a lockfile is as short as what it says. */
const SHORT = 4_000;
/** What every changed lockfile installs, of the files in a diff. One that cannot be read whole keeps its text. */
export async function readLockfiles(worktree: string, base: string, head: string, sections: ReadonlyArray<{ readonly paths: readonly string[]; readonly logicBytes: number }>): Promise<Map<string, readonly string[]>> {
  const found = new Map<string, readonly string[]>();
  // Undefined where the commit has no plain file of this name, and null where nobody can tell.
  const content = async (commit: string, path: string): Promise<string | undefined | null> => {
    const entry = await shGit(`git --no-replace-objects --literal-pathspecs ls-tree --full-tree ${shq(commit)} -- ${shq(path)}`, worktree);
    if (entry.code !== 0 || entry.timedOut) return null;
    if (!entry.stdout.trim()) return undefined;
    const id = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry.stdout)?.[1];
    const blob = id === undefined ? undefined : await shGit(`git --no-replace-objects cat-file blob ${id}`, worktree);
    return blob?.code === 0 && !blob.timedOut ? blob.stdout : null;
  };
  for (const { paths: [path], logicBytes } of sections.filter(({ paths }) => paths.length === 1)) {
    if (path === undefined || !isLockfile(path) || logicBytes <= SHORT) continue;
    const [before, after] = await Promise.all([content(base, path), content(head, path)]);
    const account = before === null || typeof after !== "string" ? undefined : lockfileAccount(path, before, after);
    if (account) found.set(path, account);
  }
  return found;
}
