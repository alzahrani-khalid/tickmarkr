import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { filesGlob } from "../graph/files-glob.js";
import picomatch from "picomatch";
import {
  type AcceptanceItem, type Pin, GATE_NAMES, GRAPH_ROUTING_MODES, ORACLES, renderAcceptanceItem, SHAPES, TIERS,
  type RunGraph, type Task, validateGraph,
} from "../graph/schema.js";
import { gitSync } from "../run/git.js";
import { criterionReadsOnly } from "./collateral.js";
import { CompileError, inferShape, sha256 } from "./common.js";

// OBS-170/OBS-184: `context:` is a promise to the worker, and nothing ever checked it could be kept.
// Workers run in `git worktree add <baseRef>` (run/git.ts:169-176), which materialises the base
// TREE and copies nothing in — so the oracle is that tree, and NEVER two things that look like it:
//   · existsSync reads the AUTHOR's checkout. Measured on v1.85: 10 of 16 unreachable entries are
//     plainly present there (.overseer/ is 21 tracked files out of 480 on disk).
//   · `git ls-files` reads the INDEX. `git add -f` writes the index, so a staged-uncommitted file
//     reports present while still being invisible to every worker — the lint would then certify
//     exactly the failure it exists to catch (RULING 2026-08-03 rider; the absent-vs-empty shape
//     again, cf. fileBytes). Hence the opt-in is "add AND commit", and the resolver reads HEAD.
// `ls-tree -r HEAD` enumerates that tree once; per-path `cat-file -e HEAD:<path>` is the same oracle
// one path at a time, and one spawn beats N.
function trackedAtHead(dir: string): { root: string; tracked: Set<string> } | undefined {
  // queue row 2 item b: every compile git runs through the protected path; a trust refusal throws, never fails open
  const git = (...args: string[]) => gitSync(dir, args);
  const top = git("rev-parse", "--show-toplevel");
  // --full-tree is load-bearing: without it `ls-tree` scopes to the CWD's subtree and prints paths
  // relative to it, so a spec in specs/ would see only specs/-relative names and misjudge every
  // path outside it. Caught only by a fixture whose spec is NOT at the repo root.
  // -z (queue row 71): without it a non-ASCII path is C-quoted and a tracked file reads as untracked
  const r = git("ls-tree", "--full-tree", "-r", "--name-only", "-z", "HEAD");
  // not a repo, or no commits yet — fail open, so non-repo fixtures and fresh inits stay silent
  if (top.status !== 0 || r.status !== 0 || typeof r.stdout !== "string") return undefined;
  return { root: top.stdout.trim(), tracked: new Set(r.stdout.split("\0").filter(Boolean)) };
}

const GLOB_CHARS = /[*?{[]/;

/**
 * Classify one `context:` entry against the tree a worker's worktree is built from.
 *   ok        — reachable
 *   untracked — in the author's checkout, invisible to every worker. WARNS, permanently: per-file
 *               force-add is the deliberate opt-in, so this is a standing prompt, not a migration.
 *   missing   — absent from both. FAILS compile; carries a repair when exactly one tracked file
 *               shares the basename (ambiguous matches suggest nothing rather than guess).
 * RULING 2026-08-03 (.overseer/OVERSEER-RULING-20260803-context-visibility.md): OBS-170's
 * fail-closed-on-untracked is retired — oracle upheld, policy overruled (it blocked 11 of 13).
 */
export function classifyContextPath(entry: string, tracked: Set<string>, repoDir: string): { kind: "ok" | "untracked" | "missing"; suggestion?: string } {
  if (GLOB_CHARS.test(entry)) return { kind: "ok" }; // a glob is not a promise about one file
  const q = entry.replace(/\/+$/, "");
  if (tracked.has(q)) return { kind: "ok" };
  for (const t of tracked) if (t.startsWith(`${q}/`)) return { kind: "ok" }; // directory with tracked children
  if (existsSync(`${repoDir}/${q}`)) return { kind: "untracked" };
  // Measured: 5 of v1.85's 6 absent entries are a tracked file written without its directory
  // (`V185-SEEDS.md` for `.overseer/V185-SEEDS.md`) — the opt-in had worked, only the check was
  // missing. Suggest ONLY on an unambiguous basename: two candidates is a guess, not a repair.
  const base = basename(q);
  const hits = [...tracked].filter((t) => basename(t) === base);
  return hits.length === 1 ? { kind: "missing", suggestion: hits[0] } : { kind: "missing" };
}

// v2.6.4 T9 (E): picomatch (the files[] matcher, graph/files-glob.ts) expands a brace group only when
// it holds a top-level comma or a `..` range, which compiles to a character class — faithful only
// between single characters: `{A..z}` is `[A-z]`, but `{1..10}` is the class `[1-10]`. Any other
// unescaped group stays LITERAL braces: `docs/{a}.md` scopes a file named `docs/{a}.md`, never
// `docs/a.md` (2.6.3 T10: six scope reds). Like picomatch, a `[...]` class (opened only when a `]`
// follows; a `]` right after `[` or `[^` is a member) swallows braces and commas: `docs/{[a,b]}.md`
// stays literal, `docs/[{a}].md` holds no group. A POSIX `[:name:]` inside a class is replayed as
// picomatch's parser does it (the `:]` is consumed, the class stays open), so `docs/{[[:alpha:],]}.md`
// stays literal and `docs/[[:alpha:]{a}].md` holds no group. Outside a class, picomatch reads `"..."` as
// quoted literal text (an escape still applies inside it), so a quoted `[`, `{` or `,` opens nothing:
// `docs/"["/{a}].md` still holds the group `{a}`, `docs/"{a}".md` holds none. A class picomatch never
// closes (its only `]` is a member: `docs/[]/{a}.md`) has its opener escaped at the end, and everything
// after that opener stays literal text — no quotes, no classes, braces literal — so that tail is
// rescanned for groups with only escapes honoured: `docs/[]/{a}.md` holds `{a}`. Returns each literal
// group and the pattern with those braces dropped — the literal path its author almost certainly meant.
// A range is read with picomatch's escapes: its lexer drops a backslash before `.`, `/` or `;` (the char
// stays live, so `{1\..3}` IS the range `{1..3}`) and keeps any other `\X` as one literal character. Each
// end must be one such character, and the matcher itself must then match both ends: `{\d..z}` compiles
// to the class `[\d-z]`, which never matches "d".
const RANGE_END = String.raw`(\\[\s\S]|[^\\])`;
const RANGE = new RegExp(`^${RANGE_END}\\.\\.${RANGE_END}$`);
function supportedRange(group: string): boolean {
  const ends = RANGE.exec(group.replace(/\\([\s\S])/g, (pair, ch: string) => "./;".includes(ch) ? ch : pair));
  if (!ends) return false;
  const match = filesGlob(`{${group}}`);
  return ends.slice(1).every((end) => match(end.slice(-1)));
}
const POSIX_CLASS: Record<string, string> = picomatch.constants.POSIX_REGEX_SOURCE;
function singletonBraces(pattern: string): { groups: string[]; bare: string } {
  const open: { at: number; comma: boolean }[] = [];
  const groups: string[] = [];
  const drop = new Set<number>();
  let cls: string | undefined; // the open character class's text as picomatch accumulates it, undefined outside one
  let clsAt = -1; // the open class's opener
  let quoted = false; // inside a "..." run outside any class
  let raw = false; // past an unterminated class's opener: literal text, only escapes and braces count
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (cls !== undefined) {
      const at = cls.lastIndexOf("[");
      if (ch === "\\") cls += pattern.slice(i, ++i + 1);
      else if (ch === "]" && cls !== "[" && cls !== "[^") cls = undefined;
      else if (ch === ":" && at > 0 && cls.includes(":", 1) && Object.hasOwn(POSIX_CLASS, cls.slice(at + 2))) {
        cls = cls.slice(0, at) + POSIX_CLASS[cls.slice(at + 2)];
        i++; // picomatch consumes the char after the closing `:` (the `]` of `[:name:]`) without closing the class
      } else cls += ch;
    } else if (ch === "\\") i++; // escaped: `\{a\}` is a literal filename
    else if (ch === '"' && !raw) quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "[" && !raw && pattern.includes("]", i + 1)) [cls, clsAt] = ["[", i];
    else if (ch === "{") open.push({ at: i, comma: false });
    else if (ch === "," && open.length) open[open.length - 1].comma = true;
    else if (ch === "}" && open.length) {
      const { at, comma } = open.pop()!;
      if (comma || supportedRange(pattern.slice(at + 1, i))) continue;
      groups.push(pattern.slice(at, i + 1));
      drop.add(at).add(i);
    }
    if (cls !== undefined && i + 1 >= pattern.length) [i, cls, raw] = [clsAt, undefined, true]; // unterminated: rescan its tail raw
  }
  return { groups, bare: pattern.split("").filter((_, i) => !drop.has(i)).join("") };
}

// v2.6.4 T9 (E): a files[] path the SELECTED git tree (spec base, else HEAD — what a worker's worktree
// is built from) stores as a symlink, mode 120000, scopes the link's own bytes: its stored target
// text. An edit made THROUGH the link writes the file it points to, which the scope gate refuses. The
// checkout is never the oracle — its links may be untracked or replaced. Advisory only; with no
// repository (or no files[]) there is no tree to inspect and git is never spawned.
function symlinkScopeWarnings(file: string, tasks: readonly Task[], base: string | undefined): string[] {
  const scoped = tasks.filter((task) => task.files.length > 0)
    .map((task) => ({ id: task.id, match: filesGlob(task.files.map((entry) => entry.replace(/^\.\//, ""))) }));
  if (!scoped.length || !repositoryRoot(file)) return [];
  const tree = base ?? "HEAD";
  const git = (...args: string[]) => gitSync(dirname(file), args);
  const failed = (r: ReturnType<typeof git>) => r.error || r.signal || r.status !== 0 || typeof r.stdout !== "string";
  const why = (r: ReturnType<typeof git>) => r.signal ? `signal ${r.signal}` : r.status === null ? "git did not run" : `git exit ${r.status}`;
  const advisory = (what: string, r: ReturnType<typeof git>) =>
    `tickmarkr: advisory: files[] symlink inspection could not read ${what} in the selected git tree ${JSON.stringify(tree)} (${why(r)}) — symlink scope is unverified for this compile.`;
  const ls = git("ls-tree", "--full-tree", "-r", "-z", "--end-of-options", tree); // a base is never an option
  if (failed(ls)) return [advisory("the tree", ls)];
  const warnings: string[] = [];
  for (const row of ls.stdout.split("\0")) {
    const link = /^120000 blob ([0-9a-f]+)\t([\s\S]+)$/.exec(row);
    if (!link) continue;
    const owners = scoped.filter((task) => task.match(link[2]));
    if (!owners.length) continue;
    // ponytail: one cat-file per matched link; switch to `cat-file --batch` if a scope matches hundreds
    const target = git("cat-file", "blob", link[1]);
    if (failed(target)) {
      warnings.push(advisory(`the stored target of ${JSON.stringify(link[2])}`, target));
      continue;
    }
    for (const { id } of owners) {
      warnings.push(`tickmarkr: task ${id} files[] path ${JSON.stringify(link[2])} is a symlink in the selected git tree ${JSON.stringify(tree)} storing target ${JSON.stringify(target.stdout)} — `
        + `files[] owns only that stored target text; an edit made through the link changes the file it points to, which needs its own files[] entry.`);
    }
  }
  return warnings;
}

// OBS-97, v2.50.0: where Vitest, Jest, Mocha and node --test look for tests unless a project says otherwise, each line what one of
// them does. A helper in tests/ is no test for any. A project that keeps its tests elsewhere names the file with "| suite:".
// Until 2.50.0 this was tickmarkr's own layout, so other projects could not compile.
const SOURCE_FILE = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const NODE_FILE = "{ts,mts,cts,js,mjs,cjs}";
export const TEST_FILES = [
  `**/{*.,}{test,spec}.${SOURCE_FILE}`,
  `**/{*-test,*_test,test-*}.${NODE_FILE}`,
  `**/__tests__/**/*.${SOURCE_FILE}`,
  `**/test/**/*.${NODE_FILE}`,
];
const isSourceFile = picomatch(`**/*.${SOURCE_FILE}`, { dot: true });

export const LEGACY_PREFIX = ["dro", "vr"].join("");
export const TICKMARKR_NATIVE_MARKER = /^<!--\s*tickmarkr:spec(?:\s+v1)?\s*-->\s*$/m;
export const NATIVE_MARKER = new RegExp(`^<!--\\s*(?:tickmarkr|${LEGACY_PREFIX}):spec(?:\\s+v1)?\\s*-->\\s*$`, "m");

// Queue row 130: the rest of a spec line is [^\r\n], never `.` — `.` misses U+2028/U+2029, and an acceptance item holding
// one was glued onto its neighbour as a plain judge string, losing its own test: oracle (PRD and Spec Kit dropped it).
const HEAD_RE = /^## (T\d+):\s*([^\r\n]+)$/;
const FIELD_RE = /^- (\w+):\s*([^\r\n]*)$/;
const NESTED_RE = /^\s+- ([^\r\n]+)$/;
// v1.19: a typed acceptance oracle line — "command: ...", "test: ...", or "judge: ...". Anything
// without one of these prefixes is a plain-string judge criterion (compat path, emits a warning).
const ORACLE_RE = new RegExp(`^(${ORACLES.join("|")}):\\s*([^\\r\\n]*)$`);
const FIELDS = new Set(["goal", "shape", "deps", "files", "context", "complexity", "humangate", "pin", "floor", "gates", "acceptance", "timeout", "pins", "outofscope", "testbudget"]);

interface Draft {
  id: string;
  title: string;
  fields: Record<string, string>;
  // OBS-488: list items accumulate as raw text so wrapped continuation lines join BEFORE the
  // typed-oracle prefix parses — the oracle must see the complete logical criterion, not line 1.
  acceptanceRaw: string[];
  acceptance: AcceptanceItem[];
  gates: string[];
  hasGates: boolean;
  pinsRaw: string[];
  testBudgetRaw?: string[];
  outOfScope: string[];
  list: "acceptance" | "gates" | "pins" | "outofscope" | "testbudget" | null;
  // true while the last item of `list` may still absorb wrapped continuation lines; cleared by
  // any field bullet or blank line, so a dangling indented line elsewhere fails closed below.
  itemOpen: boolean;
  continuationField: "goal" | "deps" | "files" | "context" | null;
}

const listItems = (draft: Draft) =>
  draft.list === "acceptance" ? draft.acceptanceRaw
    : draft.list === "pins" ? draft.pinsRaw
    : draft.list === "testbudget" ? draft.testBudgetRaw!
    : draft.list === "outofscope" ? draft.outOfScope
    : draft.gates;

function parseTestBudget(task: string, items: string[], pathSet: (value: string) => string[]): NonNullable<Task["testBudget"]> {
  const fields = new Map<string, string>();
  for (const item of items) {
    const match = /^(reason|files):\s*([^\r\n]*)$/.exec(item);
    if (!match) invalid(task, "testBudget", `expects a reason: or files: item, got ${JSON.stringify(item)}`);
    if (fields.has(match[1])) invalid(task, "testBudget", `declares ${match[1]} twice`);
    fields.set(match[1], match[2].trim());
  }
  const reason = fields.get("reason");
  if (!reason) invalid(task, "testBudget", "requires a non-empty reason");
  const files = pathSet(fields.get("files") ?? "");
  if (!files.length) invalid(task, "testBudget", "requires at least one file");
  return { reason, files };
}

// v2.5.8 T7: one declared pin item — "literal: <exact text> | glob: <search glob>" (split at the LAST
// " | glob: " so the text may itself hold a bar) or "fixture: <path set>". A declaration missing the
// payload its own kind requires refuses the compile naming the task and the item.
const PIN_GLOB_SEP = "| glob:";
// v2.5.8 T8 (OBS-1064): "test: <title> | suite: <path>" — split at the LAST " | suite: " so the title
// stays the verbatim leaf the gate matches and the landing path never enters it.
const LANDING_SEP = "| suite:";
function parsePin(task: string, raw: string, index: number, pathSet: (value: string) => string[]): Pin {
  const bad = (detail: string): never => invalid(task, "pins", `item ${index + 1} (${JSON.stringify(raw)}) ${detail}`);
  const typed = raw.match(/^(\w+):\s*([^\r\n]*)$/);
  if (typed?.[1] === "fixture") {
    const paths = pathSet(typed[2]);
    if (!paths.length) bad("is a fixture pin missing its path set");
    return { kind: "fixture", paths };
  }
  if (typed?.[1] === "literal") {
    const at = typed[2].lastIndexOf(PIN_GLOB_SEP);
    const text = (at < 0 ? typed[2] : typed[2].slice(0, at)).trim();
    const glob = at < 0 ? "" : typed[2].slice(at + PIN_GLOB_SEP.length).trim();
    if (!text) bad("is a literal pin missing its text");
    if (!glob) bad(`is a literal pin missing its search glob — write "literal: <text> ${PIN_GLOB_SEP} <glob>"`);
    return { kind: "literal", text, glob };
  }
  return bad('must be "literal: <text> | glob: <glob>" or "fixture: <path set>"');
}

function parseTestOracle(task: string, body: string, index: number): AcceptanceItem {
  const at = body.lastIndexOf(LANDING_SEP);
  if (at < 0) return { oracle: "test", test: body.trim() };
  const test = body.slice(0, at).trim();
  const landing = body.slice(at + LANDING_SEP.length).trim();
  const bad = (detail: string): never => invalid(task, "acceptance", `item ${index + 1} (${JSON.stringify(body)}) ${detail}`);
  if (!test) bad("is a test oracle missing its title before the landing");
  if (!landing) bad(`is a test oracle missing its landing path — write "test: <title> ${LANDING_SEP} <path>"`);
  if (/[*?]/.test(landing)) bad(`declares landing ${JSON.stringify(landing)}, which is a pattern — name the one file that holds the test`);
  if (!isSourceFile(landing)) bad(`declares landing ${JSON.stringify(landing)}, which is no JavaScript or TypeScript file, so no runner that tickmarkr can ask for one test finds a test there`);
  return { oracle: "test", test, landing };
}

function invalid(task: string, field: string, detail: string): never {
  throw new CompileError(`Task ${task} field "${field}" ${detail}`);
}

export const AUTHORING_LINT_CODES = [
  "criterion-scope",
  "dependency-closure",
  "dependency-coupling",
  "proxy-metric",
  "external-referent",
  "closed-enumeration",
  "one-behavior",
  "concern-bundle",
  "seam-exists",
  "fence-symbol-absent",
  "unseen-section",
] as const;

export type AuthoringLintCode = (typeof AUTHORING_LINT_CODES)[number];

export interface AuthoringLintFinding {
  code: AuthoringLintCode;
  fixtureId: string;
  taskId: string;
  criterion?: number;
  detail: string;
}

type HeadTest = { path: string; text: string };

// The authoring frame's observable oracle is the branch-tip test corpus, never the mutable index or
// an author's untracked checkout. Load it once per repository: one bounded git read replaces a grep
// subprocess per token and preserves the base-only native compile's zero-Git property (the index is
// requested only when a criterion actually carries a rendered observable or a test basename).
const headTestCache = new Map<string, HeadTest[]>();

function repositoryRoot(file: string): string | undefined {
  let current = resolve(dirname(file));
  for (;;) {
    if (existsSync(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function testsAtHead(root: string): HeadTest[] {
  const cached = headTestCache.get(root);
  if (cached) return cached;
  const grep = gitSync(root, ["grep", "-I", "-n", "-e", "", "HEAD", "--", "tests/*.test.ts", "tests/**/*.test.ts"]);
  if (grep.error || grep.signal || grep.status === null) {
    const reason = grep.error?.message ?? (grep.signal ? `signal ${grep.signal}` : "no exit status");
    throw new CompileError(
      `cannot complete the test corpus read (git grep HEAD tests) in ${root}: ${reason} — `
      + `restore the corpus read and recompile (queue row 27, D-2134).`,
    );
  }
  if (grep.status !== 0 || typeof grep.stdout !== "string") {
    headTestCache.set(root, []);
    return [];
  }
  const bodies = new Map<string, string[]>();
  for (const line of grep.stdout.split("\n")) {
    const match = line.match(/^HEAD:(tests\/[^\r\n]*\.test\.ts):\d+:([^\r\n]*)$/);
    if (!match) continue;
    const lines = bodies.get(match[1]) ?? [];
    lines.push(match[2]);
    bodies.set(match[1], lines);
  }
  const tests = [...bodies].map(([path, lines]) => ({ path, text: lines.join("\n") }));
  headTestCache.set(root, tests);
  return tests;
}

function criterionTexts(task: Pick<Task, "acceptance">): string[] {
  return task.acceptance.map(renderAcceptanceItem);
}

function fixtureId(file: string): string {
  return basename(file).replace(/(?:\.spec)?\.md$/, "");
}

function strictNegativeCount(text: string): number {
  return (text.match(/\b(?:never|neither|cannot)\b|\bno\s+[a-z][a-z-]*(?:\s+[a-z][a-z-]*){0,3}\s+(?:may|can|supplies|becomes)\b/gi) ?? []).length;
}

function namedCriterionPaths(text: string, tests: HeadTest[]): string[] {
  const paths = new Set<string>();
  // Longest extension first, plus a not-a-name-character tail: regex alternation is first-match-wins,
  // so `js|json` extracted `src/i18n/ar/common.json` as `src/i18n/ar/common.js` and `ts|tsx` turned
  // `Card.tsx` into `Card.ts`. criterion-scope is a THROWING lint, so a criterion naming a .json,
  // .tsx or .jsx file that sits squarely inside its own files[] refused to compile, and the refusal
  // named a path its author never wrote. Order and boundary both: either alone would fix it, and the
  // pair makes a future extension added in the wrong place harmless (OBS-545).
  const ext = "tsx|ts|jsx|json|js|mjs|cjs|md|txt";
  const re = new RegExp(`(?:^|[\\s("'\`])((?:src|tests|fixtures|scripts)/[A-Za-z0-9_@{}*?.,/+-]+\\.(?:${ext}))(?![A-Za-z0-9])`, "g");
  for (const match of text.matchAll(re)) {
    paths.add(match[1]);
  }
  for (const match of text.matchAll(/\b([A-Za-z0-9_.-]+\.test\.ts)\b/g)) {
    for (const test of tests) if (basename(test.path) === match[1]) paths.add(test.path);
  }
  return [...paths];
}

function renderedObservables(text: string): { exact: string[]; denominators: string[] } {
  const exact = new Set<string>();
  const denominators = new Set<string>();
  for (const match of text.matchAll(/`([^`\n]{2,120})`/g)) {
    const token = match[1].trim();
    // Plain vocabulary in backticks is documentation, not a concrete rendered value. Digit-bearing,
    // path/punctuation-shaped, snake/camel-case tokens are the branch-tip grep substrate from C1.
    if (/\d|[_./:%-]|[a-z][A-Z]/.test(token)) exact.add(token);
  }
  for (const match of text.matchAll(/\b(\d+)\s*(?:\/|of)\s*(\d+)\b/gi)) {
    exact.add(`${match[1]}/${match[2]}`);
    denominators.add(match[2]);
  }
  return { exact: [...exact], denominators: [...denominators] };
}

function criterionScopeFinding(
  task: Pick<Task, "id" | "files" | "acceptance"> & Partial<Pick<Task, "context">>,
  text: string,
  criterion: number,
  id: string,
  tests: HeadTest[],
): AuthoringLintFinding | undefined {
  if (task.files.length === 0) return undefined; // empty files[] is deliberately unrestricted
  const strip = (entry: string) => entry.replace(/^\.\//, ""); // Q120s shared matcher below
  const inFiles = filesGlob(task.files.map(strip));
  const context = (task.context ?? []).map(strip);
  const inContext = context.length ? filesGlob(context) : () => false;
  // THE RULE AT THIS SITE: `files:` clears a named path outright, because it is write authority and
  // write authority covers reading too. `context:` clears one ONLY for a criterion that reads it and
  // does not change it — a read declaration is not a second write surface, and unioning it in unconditionally
  // would promote read authority to write authority for exactly the criterion that asks for the
  // change. The question is asked per PATH — each occurrence of each declared path must carry its own
  // affirmative read relation. A write elsewhere in the criterion therefore cannot revoke a named
  // dependency's read exemption, and a read elsewhere cannot confer one on a path being changed. It
  // is the same target-specific question the symbol-ownership rule asks (collateral.ts), and it fails
  // closed: any phrasing that does not prove the criterion reads the path is refused, as it was before
  // this check consulted the declaration at all. Keyed on NAMES: only a path literally written in files[]
  // or context[] is matched, so a dependency the author described conceptually and never wrote out
  // stays invisible to this check. That closes the false-positive direction only — a path in neither
  // declaration is refused exactly as before.
  const declared = (path: string) => inFiles(path) || (inContext(path) && criterionReadsOnly(text, path));
  const named = namedCriterionPaths(text, tests);
  const { exact, denominators } = renderedObservables(text);
  const asserting = tests.filter((test) =>
    exact.some((token) => test.text.includes(token))
      || denominators.some((denominator) => new RegExp(`(?:^|\\D)\\d+/${denominator}(?:\\D|$)`).test(test.text)),
  ).map((test) => test.path);
  const missing = [...new Set([...named, ...asserting])].filter((path) => !declared(path));
  if (missing.length === 0) return undefined;
  // The remedy names the authority the criterion actually needs. A criterion that only READS the
  // producer is repaired by context[]; instructing its author to widen files[] is the product
  // emitting the unsafe workaround itself. Only a criterion that requires CHANGING the producer is
  // told to widen the write surface.
  const readMissing = missing.filter((path) => criterionReadsOnly(text, path));
  const writeMissing = missing.filter((path) => !criterionReadsOnly(text, path));
  const remedy = [
    readMissing.length === 0 ? "" : `the criterion only reads ${readMissing.length === 1 ? "it" : "them"} `
      + `(${readMissing.join(", ")}), so add ${readMissing.length === 1 ? "it" : "them"} to context[] — `
      + `files[] would grant write authority this criterion never asks for`,
    writeMissing.length === 0 ? "" : `the criterion requires changing ${writeMissing.length === 1 ? "it" : "them"} `
      + `(or does not establish a read-only relation) (${writeMissing.join(", ")}), so add `
      + `${writeMissing.length === 1 ? "it" : "them"} to files[]`,
  ].filter(Boolean).join("; ");
  return {
    code: "criterion-scope",
    fixtureId: id,
    taskId: task.id,
    criterion,
    detail: `criterion names asserting file${missing.length === 1 ? "" : "s"} outside expanded files[] and context[]: ${missing.join(", ")} — ${remedy}`,
  };
}

// OBS-898: the fence lint's corpus is listed ONCE per compile by git (tracked plus untracked-not-ignored,
// the same set a checkout walk sees minus the ignored trees) and filtered per task. The walk it replaces
// descended every dot-directory (.tickmarkr/runs alone held 3 799 files here) once PER TASK, so a
// 20-task spec compiled in seconds and the committed-spec corpus test timed out.
// Queue row 27 (D-2134): this advisory listing keeps its empty answer on git failure.
function repoFileList(root: string): string[] {
  const ls = gitSync(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (ls.status !== 0 || typeof ls.stdout !== "string") return [];
  return ls.stdout.split("\0").filter(Boolean).sort();
}

function repoFiles(files: readonly string[], entries: readonly string[]): string[] {
  const scoped = filesGlob(entries.map((entry) => entry.replace(/^\.\//, "")));
  return files.filter(scoped);
}

const PRESERVATION_RE = /\b(?:keeps?|preserves?|retains?|does\s+not\s+weaken|do\s+not\s+weaken|not\s+weaken)\b/i;
const IDENTIFIER_SHAPED_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function fencedIdentifiers(text: string): string[] {
  if (!PRESERVATION_RE.test(text)) return [];
  return [...new Set([...text.matchAll(/`([^`\n]{1,120})`/g)]
    .map((match) => match[1].trim())
    .filter((token) => IDENTIFIER_SHAPED_RE.test(token) && /[A-Z0-9_$]/.test(token)))]
    .sort();
}

function exportedIdentifier(root: string, files: readonly string[], identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(`\\bexport\\s+(?:(?:declare|default|async)\\s+)*(?:function|class|const|let|var|interface|type)\\s+${escaped}\\b|\\bexport\\s*\\{[^}]*\\b${escaped}\\b`);
  return files.some((file) => {
    if (/[*?{[]/.test(file)) return false;
    try {
      return declaration.test(readFileSync(join(root, file), "utf8"));
    } catch {
      return false;
    }
  });
}

/**
 * Frame-v2 authoring checks over the compiled native task shape. Criterion-scope is blocking at the
 * compile boundary; the remaining checks are review findings, emitted by compileNative below.
 */
export function authoringLintFindings(tasks: readonly Task[], file: string): AuthoringLintFinding[] {
  const id = fixtureId(file);
  const root = repositoryRoot(file);
  let indexedTests: HeadTest[] | undefined;
  const testIndex = () => indexedTests ??= root ? testsAtHead(root) : [];
  let indexedFiles: string[] | undefined;
  const fileIndex = () => indexedFiles ??= root ? repoFileList(root) : [];
  const findings: AuthoringLintFinding[] = [];

  for (const task of tasks) {
    const criteria = criterionTexts(task);
    const taskFiles = root && task.files.length ? repoFiles(fileIndex(), task.files) : [];
    const taskTexts = new Map(taskFiles.map((path) => {
      try { return [path, readFileSync(join(root!, path), "utf8")] as const; }
      catch { return [path, ""] as const; }
    }));
    for (const [index, text] of criteria.entries()) {
      const needsTestIndex = /`[^`\n]{2,120}`|\b\d+\s*(?:\/|of)\s*\d+\b|\b[A-Za-z0-9_.-]+\.test\.ts\b/.test(text);
      const scope = criterionScopeFinding(task, text, index + 1, id, needsTestIndex ? testIndex() : []);
      if (scope) findings.push(scope);

      for (const symbol of fencedIdentifiers(text)) {
        // Empty files[] is the deliberately unrestricted scope and a non-repository programmatic
        // compile has no disk corpus to prove against. But a declared files[] that expands to zero
        // repository files is evidence, not absence: its preservation fence cannot be satisfied.
        if (!root || task.files.length === 0) continue;
        if ([...taskTexts.values()].some((body) => body.includes(symbol))) continue;
        const matchDetail = taskFiles.length === 0
          ? `this task's files[] matched zero files on disk (${task.files.join(", ")})`
          : `that symbol has zero hits in this task's files[] (${taskFiles.join(", ")})`;
        findings.push({
          code: "fence-symbol-absent", fixtureId: id, taskId: task.id, criterion: index + 1,
          detail: `preservation fence cites \`${symbol}\` but ${matchDetail} — OBS-604`,
        });
      }

      if (/line[- ]count|physical line|not greater than (?:the|\d)|no larger than|at most \d+ (?:lines|bytes)/i.test(text)) {
        findings.push({ code: "proxy-metric", fixtureId: id, taskId: task.id, criterion: index + 1, detail: "criterion uses a proxy size metric; state the structural intent instead" });
      }
      if (/\bthe (?:audit|ruling|sweep|standby|decision|analysis|handoff)\b|\bper the\b|\bat \.planning\//i.test(text)) {
        findings.push({ code: "external-referent", fixtureId: id, taskId: task.id, criterion: index + 1, detail: "criterion depends on an external governance referent; inline the deciding fact" });
      }
      const separators = text.match(/\band\b|\bwhile\b|\bthen\b|\bplus\b|\bwith\b|,|—/gi) ?? [];
      if (separators.length >= 4) {
        findings.push({ code: "one-behavior", fixtureId: id, taskId: task.id, criterion: index + 1, detail: `${separators.length} independently-failable separators; split unless one leg alone reds this title` });
      }
    }

    const prose = [task.goal, ...criteria].join("\n");
    const dependencyText = prose
      .replace(/`[^`]*`/g, "")
      .split("\n")
      .filter((line) => !/\b(?:accepts?|rejects?)\b/i.test(line))
      .join("\n");
    const referenced = [...new Set(dependencyText.match(/\bT\d+\b/g) ?? [])]
      .filter((dep) => dep !== task.id && !task.deps.includes(dep));
    if (referenced.length > 0) {
      findings.push({ code: "dependency-closure", fixtureId: id, taskId: task.id, detail: `references ${referenced.join(", ")} outside deps[]` });
    }
    if (/\bwhose independent [^.\n]{0,80}(?:classification|result|decision|output|evidence)\b|\b(?:from|through|provided by|owned by) (?:a |the )?(?:successor|downstream|later|sibling)\b/i.test(dependencyText)) {
      findings.push({ code: "dependency-coupling", fixtureId: id, taskId: task.id, detail: "de-numbered cross-task coupling needs a dependency or a declared consumes contract" });
    }

    const negatives = strictNegativeCount(prose);
    if (negatives >= 2 && !/enumerat|closed (?:input )?list|closed \w* table|STANDBY/i.test(prose)) {
      findings.push({ code: "closed-enumeration", fixtureId: id, taskId: task.id, detail: `${negatives} strict prohibitions have no closed enumeration pointer` });
    }

    const concerns = [...new Set(task.goal.match(/\bQ\d+\b/g) ?? [])];
    if (concerns.length > 1) {
      findings.push({ code: "concern-bundle", fixtureId: id, taskId: task.id, detail: `goal bundles ${concerns.join(", ")}` });
    }

    if (root && negatives > 0) {
      const monoliths = task.files.filter((entry) => {
        if (!entry.startsWith("src/") || /[*?{[]/.test(entry)) return false;
        try {
          return readFileSync(join(root, entry), "utf8").split("\n").length > 1500;
        } catch {
          return false;
        }
      });
      if (monoliths.length > 0) {
        const identifiers = [...prose.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]*)`/g)].map((match) => match[1]);
        const seamExists = identifiers.some((identifier) => exportedIdentifier(root, task.files, identifier));
        const firstCreatesSeam = /\b(?:add|create|extract|introduce|ship)\b[^.\n]{0,100}\b(?:injectable|seam|clock|snapshot|evidence)\b/i.test(criteria[0] ?? "");
        if (!seamExists && !firstCreatesSeam) {
          findings.push({ code: "seam-exists", fixtureId: id, taskId: task.id, detail: `law-shaped task touches ${monoliths.join(", ")} but names no exported seam and does not create one first` });
        }
      }
    }
  }
  return findings;
}

/**
 * Row 619: the sections before the first task, which compile leaves out of every task. A section is a Markdown
 * heading below the title, or a line that opens with a label in capitals (`NOTES: …`).
 */
function sectionsBeforeTasks(content: string): string[] {
  const lines = content.replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const first = lines.findIndex((line) => HEAD_RE.test(line));
  const names = new Set<string>();
  let fenced = false;
  for (const line of lines.slice(0, Math.max(first, 0))) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const name = line.match(/^ {0,3}#{2,6}\s+(.+?)\s*#*\s*$/)?.[1] ?? line.match(/^\**([A-Z][A-Z0-9_ -]*[A-Z0-9])\**\s*[,:(—]/)?.[1];
    if (name) names.add(plainText(name).replace(/`/g, "").replace(/:$/, "").trim());
  }
  return [...names].filter(Boolean);
}

/** Markdown without emphasis and with only the words of a link. */
const plainText = (text: string): string =>
  text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*+|(?<!\w)_+|_+(?!\w)/g, "");

/**
 * The sections, by name, that a text refers to. Only a clear reference counts, because headings are ordinary words: a link to it, "section X", "X section", "X above",
 * a name of several words in quotes, or NOTES in capitals (and not the file NOTES.md, nor a name in code). After one
 * word, "above" counts only at the end of a clause: "put Status above Summary" speaks of an order.
 */
function citedSections(source: string, names: readonly string[]): string[] {
  const cited = new Set<string>();
  // Code speaks of the section only when it is just the name, and never of NOTES, which many programs have too.
  let text = source.replace(/(?<!`)(`+)(?!`)([^]*?)(?<!`)\1(?!`)/g, (code, _ticks, inner: string) =>
    names.some((name) => !/^notes$/i.test(name) && name.toLowerCase() === inner.trim().toLowerCase()) ? `\`${inner.trim()}\`` : "·");
  // What has been read as a reference is taken out, so "the API Limits section" does not also cite the sections API and Limits.
  const take = (name: string, form: RegExp) => { text = text.replace(form, () => { cited.add(name); return "·"; }); };
  for (const name of names) {
    const anchor = name.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
    if (anchor) take(name, new RegExp(`(?:\\[[^\\]]*)?\\]\\(\\s*<?#${anchor}(?=[>\\s)])[^)]*\\)`, "gi"));
  }
  text = plainText(text);
  for (const name of [...names].sort((a, b) => b.length - a.length)) {
    if (/^notes$/i.test(name)) take(name, /(?<![\w./-])NOTES(?![\w/-]|\.\w)/g);
    const words = name.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`)).join("\\s+");
    const quoted = `["'\`”“‘]${words}["'\`”’]`;
    const named = `(?:${quoted}|(?<!\\w)${words}(?!\\w))`;
    const above = /\s/.test(name) ? "above\\b" : "above(?=\\s*(?:$|[.,;:!?)]))";
    const forms = [`\\bsection\\s+${named}`, `${named}\\s+(?:section\\b|${above})`, ...(/\s/.test(name) ? [quoted] : [])];
    take(name, new RegExp(forms.join("|"), "gi"));
  }
  return names.filter((name) => cited.has(name));
}

function unseenSectionFindings(content: string, tasks: readonly Task[], file: string): AuthoringLintFinding[] {
  const sections = sectionsBeforeTasks(content);
  if (sections.length === 0) return [];
  return tasks.flatMap((task) => {
    // A command and a test title are run as they stand, and a comment or code refers to nothing in the spec.
    const criteria = task.acceptance.map((item) => typeof item === "string" ? item : item.text ?? "");
    // A list item's lines have been joined, so its code block can start and end within a line.
    const texts = [task.goal, ...criteria, ...task.outOfScope ?? []].map((text) =>
      text.replace(/<!--[\s\S]*?-->/g, "").replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ""));
    const cited = new Set(texts.flatMap((text) => citedSections(text, sections)));
    return sections.filter((name) => cited.has(name)).map((name): AuthoringLintFinding => ({
      code: "unseen-section", fixtureId: fixtureId(file), taskId: task.id,
      detail: `refers to ${JSON.stringify(name)}, which stands before the first task. A task carries only its own block, so its worker, judge and reviewer are not shown that text. Move what they need into this task's goal or acceptance`,
    }));
  });
}

function renderAuthoringFinding(finding: AuthoringLintFinding): string {
  const criterion = finding.criterion === undefined ? "" : ` criterion ${finding.criterion}`;
  return `tickmarkr: authoring-lint[${finding.code}] fixture ${finding.fixtureId} task ${finding.taskId}${criterion}: ${finding.detail}`;
}

export function compileNative(file: string, options: { strict?: boolean } = {}): RunGraph {
  if (!existsSync(file)) throw new CompileError(`no such native spec file: ${file}`);
  const content = readFileSync(file, "utf8");
  // Exact shared-template check: init writes specTemplate(), and any edit changes the body.
  if (content === specTemplate()) {
    throw new CompileError(`${file} is the unedited tickmarkr init scaffold. Edit ${file} before compiling.`);
  }
  const drafts: Draft[] = [];
  let plainCount = 0; // v1.19: plain-string acceptance items compiled as judge oracles (compat) — warn once
  let specMode: (typeof GRAPH_ROUTING_MODES)[number] | undefined;
  let specBase: string | undefined;

  for (const [index, line] of content.split("\n").entries()) {
    const heading = line.match(HEAD_RE);
    if (heading) {
      drafts.push({ id: heading[1], title: heading[2].trim(), fields: {}, acceptanceRaw: [], acceptance: [], gates: [], hasGates: false, pinsRaw: [], outOfScope: [], list: null, itemOpen: false, continuationField: null });
      continue;
    }
    const draft = drafts.at(-1);
    if (!draft) {
      const base = line.match(/^base:\s*([^\r\n]*)$/);
      if (base) {
        const value = base[1].trim();
        if (!value) {
          throw new CompileError("spec front-matter base must not be empty — repair: write lower-case base: <commit-or-ref> at column zero");
        }
        specBase = value;
        continue;
      }
      if (/^Base:\s*/.test(line)) {
        throw new CompileError("native task unit contract rejects column-zero Base: as untyped prose — repair: write lower-case base: <commit-or-ref>");
      }
      // v1.51 T2: spec front-matter — a top-level `mode: <name>` line before the first task heading
      // declares the engagement's routing mode (loses only to an explicit run flag).
      const fm = line.match(/^mode:\s*(\S+)\s*$/);
      if (fm) {
        if (!(GRAPH_ROUTING_MODES as readonly string[]).includes(fm[1])) {
          throw new CompileError(`spec front-matter mode must be one of ${GRAPH_ROUTING_MODES.join(", ")} (got ${JSON.stringify(fm[1])})`);
        }
        specMode = fm[1] as (typeof GRAPH_ROUTING_MODES)[number];
      }
      continue;
    }

    const field = line.match(FIELD_RE);
    if (field) {
      const name = field[1].toLowerCase();
      if (!FIELDS.has(name)) invalid(draft.id, field[1], "is unknown");
      const value = field[2].trim();
      draft.itemOpen = false;
      if (name === "acceptance" || name === "gates" || name === "pins" || name === "outofscope" || name === "testbudget") {
        if (value) invalid(draft.id, field[1], "must be a nested list");
        draft.list = name;
        if (name === "gates") draft.hasGates = true;
        if (name === "testbudget") {
          if (draft.testBudgetRaw) invalid(draft.id, "testBudget", "is declared twice");
          draft.testBudgetRaw = [];
        }
        draft.continuationField = null;
      } else {
        if (name === "goal" && !value) invalid(draft.id, field[1], "must not be empty");
        draft.fields[name] = value;
        // OBS-60/OBS-308: carry wrapped physical lines for prose and comma-separated fields. A
        // worker must receive the whole logical field, regardless of the author's editor width.
        draft.continuationField = name === "goal" || name === "deps" || name === "files" || name === "context"
          ? name
          : null;
        draft.list = null;
      }
      continue;
    }

    // OBS-60/OBS-308: indented physical lines continue the preceding logical field until the next
    // field/list/heading. List continuations join with a space so the existing comma parser sees the
    // exact same value it would have received on one line.
    if (draft.continuationField) {
      const continuation = draft.continuationField;
      if ((line.startsWith(" ") || line.startsWith("\t")) && !NESTED_RE.test(line)) {
        const value = line.trim();
        if (continuation === "goal") {
          draft.fields.goal += `\n${value}`;
          continue;
        }
        if (value) {
          draft.fields[continuation] += ` ${value}`;
          continue;
        }
      }
      if (continuation === "goal" && !line.trim()) {
        draft.fields.goal += "\n";
        continue;
      }
      draft.continuationField = null;
    }

    const nested = line.match(NESTED_RE);
    if (nested && draft.list) {
      const value = nested[1].trim();
      if (!value) invalid(draft.id, draft.list, "must not contain empty entries");
      listItems(draft).push(value);
      draft.itemOpen = true;
      continue;
    }
    // OBS-488: a deeper-indented non-item line under a list item is that item's wrapped
    // continuation — join with a single space, exactly as OBS-60/OBS-308 guarantee for fields.
    // 1.87.0 dropped these lines silently: 53/78 of run-551's criteria compiled to first-line
    // stubs and every falsifier tail was invisible to the judge.
    if (draft.list && draft.itemOpen && (line.startsWith(" ") || line.startsWith("\t")) && line.trim()) {
      const items = listItems(draft);
      items[items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    if (line.startsWith("- ")) invalid(draft.id, "field", `bullet is malformed: ${JSON.stringify(line)}`);
    if (!line.trim()) {
      draft.itemOpen = false;
      continue;
    }
    // OBS-488 fail-closed invariant: a non-blank line inside a task block that no rule consumes
    // is an error, never a silent drop — dropping author bytes is the meta-defect that hid the
    // criterion truncation for months.
    throw new CompileError(
      `Task ${draft.id} line ${index + 1}: no parse rule consumes this line: ${JSON.stringify(line)}.\n` +
        `A non-blank line in a task block must be a "- field:" bullet, a "  - " list item, or an\n` +
        `indented continuation of the preceding field or list item. tickmarkr refuses to silently\n` +
        `drop spec bytes (OBS-488) — move prose above the first task heading or into a field.`,
    );
  }

  // OBS-488: typed-oracle prefixes parse on the COMPLETE joined item text, never its first
  // physical line — a wrapped `command:` body or falsifier tail is part of the criterion.
  for (const draft of drafts) {
    for (const [index, raw] of draft.acceptanceRaw.entries()) {
      const typed = raw.match(ORACLE_RE);
      if (typed) {
        const [, kind, body] = typed;
        if (!body.trim()) invalid(draft.id, "acceptance", `${kind} oracle must carry a value`);
        draft.acceptance.push(
          kind === "command" ? { oracle: "command", command: body.trim() }
            : kind === "test" ? parseTestOracle(draft.id, body, index)
            : { oracle: "judge", text: body.trim() },
        );
      } else {
        plainCount++;
        draft.acceptance.push(raw);
      }
    }
  }

  if (!drafts.length) {
    throw new CompileError(`${file} has no task sections. Expected "## T1: Title" headings with field bullets.`);
  }
  const missing = drafts.filter((draft) => !draft.acceptance.length).map((draft) => draft.id);
  if (missing.length) {
    throw new CompileError(
      `acceptance criteria are required on every task. Missing on: ${missing.join(", ")}.\n` +
        `Add to each section in ${file}:\n- acceptance:\n  - <observable outcome>`,
    );
  }

  // v1.62 (OBS-97): commas inside {a,b} alternatives are part of one glob entry, not separators —
  // split only at brace depth 0 so a brace glob reaches the lint (and the scope gate) intact.
  // OBS-170/OBS-184: the same is true of a citation annotation. `.planning/OBSERVATIONS.md (OBS-262,
  // OBS-263)` split at the inner comma into two bullets, and workers were dispatched a context line
  // reading `OBS-263)`. Track paren depth alongside brace depth for exactly the OBS-97 reason.
  const splitTop = (value: string): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let paren = 0;
    let current = "";
    for (const ch of value) {
      if (ch === "," && depth === 0 && paren === 0) {
        parts.push(current);
        current = "";
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}" && depth > 0) depth--;
      else if (ch === "(") paren++;
      else if (ch === ")" && paren > 0) paren--;
      current += ch;
    }
    return [...parts, current];
  };
  // Keeping the comma is only half of it: the merged entry still carries the annotation, so it
  // resolves no better than the fragments did (measured: 24 → 19 unresolvable, zero rescued).
  // Strip one trailing parenthetical so the entry is the path its author meant.
  const stripAnnotation = (item: string) => {
    const trimmed = item.trim();
    if (!trimmed.endsWith(")")) return trimmed;
    let paren = 0;
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (trimmed[i] === ")") paren++;
      else if (trimmed[i] === "(") {
        paren--;
        if (paren === 0) return trimmed.slice(0, i).trim();
      }
    }
    return trimmed;
  };
  const csv = (value?: string) =>
    value && value.toLowerCase() !== "none" ? splitTop(value).map((item) => stripAnnotation(item.trim())).filter(Boolean) : [];

  // A fixture pin's path set is split only — never annotation-stripped: "fixtures/output (old)" is a
  // filename, and csv() would silently retarget the declared obligation to "fixtures/output".
  const pathSet = (value: string) => splitTop(value).map((item) => item.trim()).filter(Boolean);

  // v2.6.4 T9 (E): refused BEFORE the hosting probe below, which expands every brace group — so it
  // would certify `tests/{native}.test.ts` as a test home while the scope gate never matches it.
  for (const draft of drafts) {
    for (const entry of csv(draft.fields.files)) {
      const { groups, bare } = singletonBraces(entry);
      if (groups.length) {
        invalid(draft.id, "files", `entry ${JSON.stringify(entry)} holds single-item brace group${groups.length === 1 ? "" : "s"} ${groups.join(", ")}: `
          + `the scope gate matches ${groups.length === 1 ? "it" : "them"} as literal braces while test hosting expands ${groups.length === 1 ? "it" : "them"}, `
          + `so the declared scope disagrees with itself. Write the bare path ${JSON.stringify(bare)}, list two or more alternatives as {a,b}, `
          + `or escape the braces (\\{ \\}) if they are part of the filename (a range expands only between single characters, e.g. {1..3} or {a..c}).`);
      }
    }
  }

  // OBS-97: a typed test: oracle needs a home that a runner collects (TEST_FILES, or the file that the criterion names),
  // so a task whose non-empty files[] cannot host one makes scope-green and acceptance-green
  // mutually exclusive by construction — run-20260719-210434 burned two dispatch attempts before a
  // consult diagnosed exactly this. Empty files[] stays exempt: no file scope means unrestricted
  // (src/gates/scope.ts). An entry hosts a collectable path iff its glob can produce one — probed by
  // substituting each wildcard run with a test-shaped segment (also covers literal test-file paths);
  // v1.62 extends the probe to {a,b} brace alternatives and ? single-character wildcards.
  const collectable = picomatch(TEST_FILES, { dot: true });
  // Single-token substitution is not a true glob-overlap test (src/**/*.ts needs "probe.test",
  // a bare ** needs the whole file name) — probe with several test-shaped tokens and accept
  // if ANY candidate satisfies both globs. Scopes that truly cannot host one still fail every probe.
  const PROBE_TOKENS = ["probe.test.ts", "probe.test", "tests/probe.test.ts", "probe.test.js"];
  // v1.62: {a,b} alternatives expand to concrete branches before probing (innermost group first, so
  // nesting resolves); an unbalanced brace is literal to picomatch and stays unexpanded. Expansion is
  // BOUNDED: past BRANCH_CAP branches, further alternatives are dropped — dropping candidates can only
  // reject, never accept (every accept needs a concrete witness), so the cap stays fail-closed while a
  // pathological {a,b}{a,b}… entry can no longer balloon compile time.
  const BRANCH_CAP = 64;
  const expandBraces = (glob: string): string[] => {
    let branches = [glob];
    for (;;) {
      let changed = false;
      const next: string[] = [];
      for (const branch of branches) {
        const inner = branch.match(/\{([^{}]*)\}/);
        if (!inner) {
          next.push(branch);
          continue;
        }
        changed = true;
        for (const alt of inner[1].split(",")) next.push(branch.replace(inner[0], alt));
      }
      branches = next.slice(0, BRANCH_CAP);
      if (!changed) return branches;
    }
  };
  // v1.62: a ? never blocks self-match (it matches any one char), so hosting hinges on the probe
  // clearing the collectable literals — search ? positions over that alphabet PER POSITION (a mixed
  // scope like test?/unit.tes?.ts needs different chars at each ?). Every accepted probe is a concrete
  // path satisfying BOTH globs (a witness), so expansion and substitution can only lift false
  // rejections — a scope with no witness still fails every probe. Bounded: entries with more than
  // QMARK_CAP ?s stay fail-closed (6^4 = 1296 candidates is the ceiling per probe).
  const QMARK_CHARS = ["t", "e", "s", ".", "p", "c"];
  const QMARK_CAP = 4;
  const qmarkVariants = (probe: string): string[] => {
    const qCount = (probe.match(/\?/g) ?? []).length;
    if (qCount === 0 || qCount > QMARK_CAP) return [probe];
    let variants = [probe];
    for (let i = 0; i < qCount; i++) {
      variants = variants.flatMap((v) => QMARK_CHARS.map((ch) => v.replace("?", ch)));
    }
    return [probe, ...variants];
  };
  const canHostTest = (entry: string) => {
    const self = filesGlob(entry); // Q120s shared matcher — paren dirs stay literal in the self-probe
    return expandBraces(entry)
      .flatMap((branch) => PROBE_TOKENS.map((token) => branch.replace(/\*+/g, token)))
      .flatMap(qmarkVariants)
      .some((probe) => self(probe) && collectable(probe));
  };
  const homeless = drafts
    .filter((draft) => {
      const files = csv(draft.fields.files);
      return files.length > 0 && !files.some(canHostTest)
        && draft.acceptance.some((item) => typeof item !== "string" && item.oracle === "test"
          && !(item.landing !== undefined && files.some((entry) => filesGlob(entry)(item.landing!))));
    })
    .map((draft) => draft.id);
  if (homeless.length) {
    throw new CompileError(
      `OBS-97: task${homeless.length === 1 ? "" : "s"} ${homeless.join(", ")} carr${homeless.length === 1 ? "ies" : "y"} a test: acceptance oracle but files[] cannot hold a test.\n` +
        `Add the test's file, such as src/feature.test.ts or tests/feature.test.js, to files[] in ${file}, or replace the test: oracle with command:/judge:. `
        + `If your tests have other names, name the file in the criterion too: test: <name> | suite: <path>.`,
    );
  }

  const tasks = drafts.map((draft) => {
    const { fields } = draft;
    const shape = fields.shape ?? inferShape(draft.title);
    if (!(SHAPES as readonly string[]).includes(shape)) invalid(draft.id, "shape", `must be one of ${SHAPES.join(", ")}`);

    const complexity = fields.complexity === undefined ? 5 : Number(fields.complexity);
    if (!Number.isInteger(complexity) || complexity < 1 || complexity > 10) invalid(draft.id, "complexity", "must be an integer from 1 to 10");

    if (fields.humangate !== undefined && fields.humangate !== "true" && fields.humangate !== "false") {
      invalid(draft.id, "humanGate", "must be literally true or false");
    }

    const pin = fields.pin?.split(/\s+/);
    if (pin && (pin.length !== 2 || pin.some((part) => !part))) invalid(draft.id, "pin", "must be exactly 'via model'");
    if (fields.floor !== undefined && !(TIERS as readonly string[]).includes(fields.floor)) {
      invalid(draft.id, "floor", `must be one of ${TIERS.join(", ")}`);
    }
    const badGate = draft.gates.find((gate) => !(GATE_NAMES as readonly string[]).includes(gate));
    if (badGate) invalid(draft.id, "gates", `contains invalid gate "${badGate}"`);

    const timeoutMinutes = fields.timeout === undefined ? undefined : Number(fields.timeout);
    if (fields.timeout !== undefined && (!Number.isFinite(timeoutMinutes) || timeoutMinutes! <= 0)) {
      invalid(draft.id, "timeout", "must be a positive number");
    }

    const routingHints = pin || fields.floor ? {
      ...(pin ? { pin: { via: pin[0], model: pin[1] } } : {}),
      ...(fields.floor ? { floor: fields.floor } : {}),
    } : undefined;

    return {
      id: draft.id,
      title: draft.title,
      goal: fields.goal ?? draft.title,
      shape,
      complexity,
      deps: csv(fields.deps),
      files: csv(fields.files),
      ...(draft.testBudgetRaw ? { testBudget: parseTestBudget(draft.id, draft.testBudgetRaw, pathSet) } : {}),
      context: csv(fields.context),
      acceptance: draft.acceptance,
      ...(fields.humangate === "true" ? { humanGate: true } : {}),
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      ...(routingHints ? { routingHints } : {}),
      ...(draft.hasGates ? { gates: draft.gates } : {}),
      ...(draft.pinsRaw.length ? { pins: draft.pinsRaw.map((raw, i) => parsePin(draft.id, raw, i, pathSet)) } : {}),
      // OBS-1126: an absent list emits no key — a sealed graph's bytes must not move for tasks that
      // never declared a bound.
      ...(draft.outOfScope.length ? { outOfScope: draft.outOfScope } : {}),
    };
  });

  const result = validateGraph({
    version: 1,
    ...(specMode ? { mode: specMode } : {}),
    spec: {
      source: "native",
      paths: [file],
      hash: sha256(content),
      ...(specBase !== undefined ? { base: specBase } : {}),
    },
    tasks,
  });
  for (const warning of symlinkScopeWarnings(file, result.tasks, specBase)) console.warn(warning);
  const authoringFindings = [...authoringLintFindings(result.tasks, file), ...unseenSectionFindings(content, result.tasks, file)];
  const blockingCodes = new Set<AuthoringLintCode>(["criterion-scope", "fence-symbol-absent"]);
  const blockingFindings = authoringFindings.filter((finding) => options.strict || blockingCodes.has(finding.code));
  for (const finding of authoringFindings.filter((finding) => !blockingFindings.includes(finding))) {
    console.warn(renderAuthoringFinding(finding));
  }
  if (blockingFindings.length > 0) {
    const strict = options.strict ? " under --strict" : "";
    const onlyCriterionScope = blockingFindings.every(({ code }) => code === "criterion-scope");
    const label = onlyCriterionScope && !options.strict ? "the criterion-scope authoring lint" : `authoring lints${strict}`;
    throw new CompileError(
      `${file} violates ${label} (${blockingFindings.length} error${blockingFindings.length === 1 ? "" : "s"}):\n`
        + blockingFindings.map((finding) => `  - ${renderAuthoringFinding(finding)}`).join("\n"),
    );
  }
  // v1.19 read-old/write-new: a plain-string acceptance item compiles as a judge oracle. This is the
  // one-time nudge toward typed oracles (command/test/judge); PRD/Spec Kit/GSD stay silent (untouched).
  if (plainCount > 0) {
    console.warn(
      `tickmarkr: ${plainCount} acceptance item${plainCount === 1 ? "" : "s"} in ${file} ${plainCount === 1 ? "is a plain string" : "are plain strings"} — compiled as judge oracle${plainCount === 1 ? "" : "s"}. Prefix with command:/test:/judge: to make the oracle explicit.`,
    );
  }
  // OBS-51: semicolon-joined judge criteria invite intermittent clause-split verdicts — warn per item.
  for (const draft of drafts) {
    for (const item of draft.acceptance) {
      const text = typeof item === "string" ? item : item.oracle === "judge" ? item.text : null;
      if (text?.includes(";")) {
        console.warn(
          `tickmarkr: OBS-51: task ${draft.id} judge criterion contains semicolon-joined clauses — split into separate acceptance items: ${JSON.stringify(text)}`,
        );
      }
    }
  }
  // OBS-170/OBS-184: warn per unreachable context: entry, classified by the action its author must
  // take. Warn-only by operator ruling (2026-08-03) — fail-closed would have refused to compile the
  // spec that shipped green. Fails open when git cannot answer, so non-repo fixtures stay silent.
  const repo = tasks.some((task) => task.context.length > 0) ? trackedAtHead(dirname(file)) : undefined;
  if (repo) {
    const unreachable: string[] = [];
    for (const t of tasks) {
      for (const entry of t.context) {
        const { kind, suggestion } = classifyContextPath(entry, repo.tracked, repo.root);
        if (kind === "untracked") {
          // Permanent, by ruling: the per-file force-add IS the opt-in, so this stays a standing
          // prompt. "and commit" is load-bearing — staging alone leaves it out of the base tree.
          console.warn(
            `tickmarkr: OBS-170: task ${t.id} context ${JSON.stringify(entry)} exists in your checkout but is NOT in a worker's worktree. To make it worker context: git add -f ${entry} && git commit. Staging alone is not enough.`,
          );
        } else if (kind === "missing") {
          unreachable.push(
            `  ${t.id}: ${JSON.stringify(entry)}${suggestion ? `\n      → did you mean ${suggestion} ?` : "\n      → not found in the repository, and not a path."}`,
          );
        }
      }
    }
    if (unreachable.length) {
      throw new CompileError(
        `context: paths that do not exist in ${file}:\n${unreachable.join("\n")}\n\n` +
          `A context: entry is a promise the worker can read it. These resolve to nothing in the repository,\n` +
          `so the worker would be told to read a file that is not there. Fix the paths and recompile.`,
      );
    }
  }
  return result;
}

// Commented native spec written to tickmarkr.spec.md by `tickmarkr init`. Documented via HTML comments (which the
// parser ignores) so the template itself round-trips through compileSource() unchanged. Every field is
// documented; the two example tasks illustrate plain vs deps+routing-hint, each with acceptance[].
export function specTemplate(): string {
  return `<!-- tickmarkr:spec -->
# tickmarkr native spec

Your starting point for a tickmarkr native spec. Edit this file, then run:
  tickmarkr compile tickmarkr.spec.md && tickmarkr plan && tickmarkr run

Each task is a "## Tn: Title" heading with "- field: value" bullets.
Number tasks T1..Tn in spec order; name the queue row in the title or goal, never in the id; a split renumbers.
acceptance is required on every task (a nested list of observable outcomes).

<!--
  Spec front-matter (top-level, before the first task heading):
    mode: partner-led | risk-based | staff-led — this engagement's routing mode
          (loses only to an explicit \`run --mode\` flag)
    base: commit-or-ref — optional declared source base; the declaration must begin at column zero
                          (proven against the run's starting commit at run and resume start; a drifted
                          or unresolvable base is refused before anything is written)

  Fields available per task:
    goal:        outcome the task must achieve (defaults to the title if omitted)
    shape:       plan | spec | implement | tests | docs | migration | ui | refactor | chore
                 (auto-inferred from the title if omitted)
    deps:        comma-separated task ids this depends on, or "none"
    files:       comma-separated repo paths this task may touch
    testBudget:  optional nested list naming the tests this task budgets for
                 - reason: <why these tests need the budget>
                 - files: <comma-separated repo-relative file paths>
    context:     comma-separated paths the task should read for background
    complexity:  integer 1 to 10 (default 5)
    humanGate:   true | false — pauses for a human review before merging this task
    pin:         "via model" — pin an exact channel, e.g. "claude-code opus"
    floor:       cheap | mid | frontier — minimum capability tier for routing
    gates:       nested list; build | test | lint | evidence | scope are mandatory;
                 acceptance | review may be omitted
    acceptance:  nested list (REQUIRED, non-empty). Each item is either a typed oracle or plain text:
                 - command: <shell>   (oracle: command — exit code)
                 - test: <name>       (oracle: test — named test)
                 - test: <name> | suite: <path>   (same, plus the test file it lands in;
                                       the path lives in the item's landing field, never in the title)
                 - judge: <rubric>    (oracle: judge — LLM-judged, free text)
                 A judge criterion carries ONE claim; a semicolon-joined criterion warns — split its clauses.
                 - <plain text>       (compat: compiles as judge oracle, warns)
    pins:        nested list (optional) of retired-literal and fixture pin obligations:
                 - literal: <exact text> | glob: <search glob>   (every file matching the glob that holds
                                                                  the text is an obligated file)
                 - fixture: <comma-separated path set>           (every matching file is itself obligated:
                                                                  byte-pinned output the change will move;
                                                                  it carries no literal text)
                 LAW: a pins declaration is a LIMITED AUTHORING CONTRACT, not an assertion analyzer —
                 tickmarkr holds you to the obligations you DECLARE; it does not discover the pins you forgot.
                 THE PIN SWEEP IS BY CALLERS OF EVERY RESHAPED TYPE, NOT BY THE LITERAL (OBS-1127): for each
                 type, field or return shape the task changes, enumerate EVERY CALLER and EVERY BRIDGE — the
                 command layer that re-serialises it, the live cockpit that renders it, the fixture that
                 byte-pins it — and declare each one. A grep for the retired literal finds the sites that
                 SPELL the old shape; it misses the sites that CONSUME it under another name. Measured in
                 v2.5.9, twice: a deny-scope reshape swept by literal missed the Fleet command bridge that
                 re-emitted the old scope set; a pane-status reshape missed the live cockpit caller that
                 still read the retired field. Both compiled, both passed the declared pins, both shipped.
    outOfScope:  nested list (optional) of bounds the task must NOT cross — carried onto the graph task
                 and into its content identity (OBS-1126): a changed list retires prior-run findings.
                 It is the DECLARED BOUND the reviewer and the repair worker are HELD TO, stated as EXPLICIT
                 EXCLUSIONS ALONGSIDE the authoritative goal and acceptance criteria — it never displaces
                 them. The review brief carries the goal (authoritative), the criteria and this list, so a
                 finding inside the list is NOT MATERIAL and must not block approval (the reviewer may
                 still raise it as minor); the repair worker receives the complete task prompt — goal,
                 criteria and this list — not only the finding, so a repair that crosses the list fails
                 even when it would silence the finding.

  HARD BOUNDS — these FAIL the compile, they do not warn:
    - at most 6 acceptance items per task (no exception path)
    - at most 8 files[] patterns; a {a,b} brace group counts as ONE pattern
    - acceptance items x files[] patterns must be <= 24 ("surface")
    - at most 60 goal words per acceptance criterion ("density")
    Density is goal words DIVIDED BY items, so REMOVING a criterion RAISES it. Compress the goal in the
    same edit, or a task that was comfortably inside the bound breaches it while you are tidying up.

  WHAT MAKES A CRITERION REAL:
    - "test:" must name a real test asserting on recorded state, journal lines, or drawn frames, and its
      title must match the criterion string verbatim. It also needs a collectable test path in files[].
    - A "test:" oracle's criterion must be the test's OWN title — the leaf — verbatim. Nesting under
      describe() is allowed (OBS-511: the gate matches the criterion as the trailing segment of the
      runner-visible full name), but the leaf title itself must equal the criterion: a shortened,
      decorated, or paraphrased leaf selects ZERO tests and the gate parks even though the suite is green.
      To say WHICH suite the test lands in, append " | suite: <path of the test file>" — the path is
      parsed off into the item's landing field and the title stays the bare leaf; a landing that is no
      JavaScript or TypeScript file refuses the compile.
      Measured before the widening: two parks across two runs, one full attempt lost in each.
    - NO criterion may be satisfiable by an absence, a rename, a source-text grep, or an empty collection.
      "no file references X" is not a criterion — it passes in a repo where the feature was never built.
    - "goal:" is NEVER verification. Prose in the goal enforces nothing: every obligation needs an
      acceptance item, or a NAMED independent gate that actually applies. A gate is not independent of a
      task that owns both the thing it checks and the fixture it checks against.
    - A source-only obligation (a comment or doc that a change makes false) has no lawful "test:" — verify
      it with "judge:", which reads the DIFF and must cite a changed line in a file the task owns.
    - A criterion that pins the SHAPE of a fix must also pin the CONDITIONS under which it runs, or a
      correctly-shaped fix that runs SOMETIMES satisfies it. "cleanup is try/finally at all four sites"
      is satisfied by \`finally { if (cond) cleanup() }\` — the shape is present and the fix is inert in
      production. Say UNCONDITIONAL, or name the branch that may not exist.
    - Ask of every criterion: COULD THIS BE SATISFIED BY CODE THAT NOTHING OUTSIDE THE TEST SUITE CALLS?
      A criterion naming a CAPABILITY is satisfiable by a stub whose only caller is its own test, and the
      judge cannot catch it — it reads the DIFF, and a stub's hunks are real. Name the PRODUCTION CALLER
      that must exercise the capability, and the path it runs on; "X is supported" ships as dead code.
    - A CRITERION RUNS END-TO-END THROUGH ITS PRODUCTION CALLER, STATED ONCE. Pin the observable at the
      outermost production entry point — the CLI bridge, the rendered frame, the journal line — and let the
      layers beneath it be exercised by that one claim. A criterion pinned at a helper is satisfied by the
      helper alone while every layer above it is still wrong, and the fix then CLIMBS: each review round
      moves the pin up one layer and burns a round. Measured in v2.5.9 (OBS-1127): a deny-scope criterion
      first pinned the helper, then the production shape, then the Fleet state, then the CLI bridge — four
      review rounds for one claim, "tkr fleet deny lists every scope the schema declares", that stated once
      at the bridge would have failed at round one. Ask: WHAT DOES THE OPERATOR INVOKE, AND WHAT DO THEY
      SEE? Pin that. A criterion satisfied one layer short of the operator is a criterion about plumbing.
    - Enumerating one axis exhaustively is what hides the others. A spec that guards PARTIAL coverage
      site-by-site, member-by-member, can be defeated wholesale by CONDITIONAL coverage, which leaves
      every enumeration satisfied. After you enumerate, ask what a single flag would do to the whole set.
    - A GOAL STATING AN INVARIANT OVER "every", "never" OR "any" CARRIES ITS CLOSED CASE TABLE AS A
      CRITERION: the in-scope consumers, bridges, operations and event sequences it ranges over, each a
      row a test exercises. An unenumerated invariant is repaired one edge per review round while every
      round re-judges the accumulated diff (OBS-1019 add.2). The table binds author and reviewer, never a
      worker's claim: each review material binds its declared class to the goal clause or criterion it
      violates through input-to-consequence evidence marked executed, static or blocked. A worker's own
      table alone never silences a real finding, and blocked evidence is never a pass.
    - EVERY CRITERION NAMES THE PAIR IT DISCRIMINATES: the correct case that MUST PASS, and the
      neighbouring plausible-wrong or false-clean case that MUST FAIL. Two easy examples that both pass are
      not discrimination — they are two ways of being green, and the wrong half is the whole point: it is
      what a reader would mistake for the mechanism, its VOCABULARY without its behaviour. Measured three
      times in three days, each a criterion that pinned vocabulary instead of the discriminating case: a
      suite that pinned an alarm's text while the alarm itself went unpinned; an export asserted SOMEWHERE,
      which says nothing about the environment a process actually receives; and a gate green on "infra is
      what execution says" while a signalled oracle still charged an attempt. Each was satisfied exactly as
      written and each shipped the defect. If you cannot name the case that must FAIL, you have named a
      topic, not a criterion — and the "so X fails" clause that ends a good criterion is where it goes.
    - A criterion that names a behaviour must name the VALUE AT WHICH IT WOULD BREAK. Every criterion is a
      claim about a variable — a status, a width, a count, an arrival time — and if it does not say which
      value of that variable is the hard one, THE TEST WILL CHOOSE THE EASY ONE AND BE GREEN. Measured: a
      grace-window criterion whose tests pinned pane status to "working" when the defect needed "blocked";
      a width criterion tested at 2-cell task ids when the schema permits 64; a fork-budget criterion
      tested only where concurrency <= cores when config accepts every positive integer. Each was
      satisfied exactly as written, and each shipped the defect. State six things per criterion:
        1. the PRODUCTION ENTRY POINT and the FINAL OBSERVABLE — what a caller invokes, what a reader sees;
        2. the AUTHORITATIVE SOURCE of each value, never a nearby re-derivation that can disagree with it;
        3. the QUANTIFIER, or the closed subject set the claim ranges over;
        4. the VARIABLE whose change could falsify the claim;
        5. TWO DISCRIMINATING CASES that vary that variable — or the invariance relation, if the claim is
           that varying it changes nothing — drawn from the FULL domain the system accepts, never a
           convenient subrange, because the domain is chosen by whoever must satisfy the criterion;
        6. the concrete FALSE-CLEAN case: what a passing test would look like if the mechanism were absent.
      A criterion that cannot name (4) is a claim about nothing and its test cannot fail. If (5) has no
      hard value anywhere in the domain, the criterion asserts a universal that may be FALSE ABOUT THE
      WORLD — bound it or say where it stops holding, rather than demanding a value that does not exist.

    - A millisecond ceiling in a test is a BUDGET for the SLOWEST RUNNER.
      Any ceiling under one second must carry a SLOWEST-RUNNER note and a member that OVERRUNS it.

  PICK THE CRITERION FORM FROM WHO COULD BE WRONG:
    - When the WORKER could be wrong because it can choose the value, use "test:" and pin the exact
      literal it could otherwise choose; an example selected by its implementer proves only itself.
    - When the AUTHOR could be wrong by omitting a member from a list, quantify universally over the
      authoritative closed set; a hand-written enumeration can repeat the same omission as the code.
    - When the REVIEWER could be wrong about a prose artefact, use "judge:" to replay a recorded incident
      against the changed prose; a keyword check proves vocabulary, not that the artefact prevents a repeat.

  PRE-SCOPE BY TEXT, ENUMERATE BLOCKERS BY EXECUTION:
    - Before assigning files[], sweep text across the repository tree for names, callers, tests and prose.
      A text sweep produces a candidate list; only running the change enumerates the real blocker set.
      For every type the task RESHAPES, the sweep is by CALLER, not by literal: list each consumer and each
      bridge of the type (command layer, cockpit, fixtures) and put every one in files[] or in a dep's —
      the two v2.5.9 misses above were consumers that never spelled the retired literal (OBS-1127).
      Keep the candidates for scope, then execute the production path and full gates before declaring the
      set closed — this milestone paid a halted run to learn that the two populations are not identical.
    - SPIKE-THE-CONTRACT-THEN-SCOPE trigger question: COULD A TEST THIS TASK DOES NOT OWN BE ASSERTING THE
      THING I AM CHANGING? "I'D HAVE TO GREP TO KNOW" IS YES. This applies to observable contracts:
      execution order, event-stream order, diagnostics/output sets, CLI surface, serialised formats,
      timing measurements, or adding or removing a shipped file. If yes, implement the change as a
      throwaway spike, run the full suite, read the reds, THEN scope files[].
    - Caveat: a spike measures ONE implementation. It converts unknown collateral into
      measured-for-one-specimen collateral; it does NOT make its reds the closed blocker set for every
      route. A worker taking a different route can still red on unowned collateral; that remains a PLAN
      DEFECT, NEVER A RETRY.
    - Measured price: 518 s implement + 831 s suite = 1,348 s ≈ 22.5 min. "Far cheaper than the alternative"
      is WITHDRAWN on the direct leg: a direct failed run died at about 20 min, so on the direct leg the
      two are EQUAL. The spike only pays when it avoids downstream halt, sweep, re-scope, rulings, and
      another compile+plan.
    - Do NOT run the spike for a change that is purely additive and unwinds cheaply. The rule is bounded by
      the expense of a late defect, not by novelty; where the defect would surface and fix cheaply, the spike
      is pure overhead.

  WHICH SIDE OF A RUN INHERITS ENVIRONMENT — AND IT DEPENDS ON THE DRIVER (OBS-542):
    - Gate commands and "command:"/"test:" oracles INHERIT THE DAEMON'S ENVIRONMENT. They are children of
      the daemon, so launching it as \`bash -c 'set -a; . .env.test; set +a; exec tickmarkr run'\` reaches
      every one of them.
    - Under the HERDR driver, a WORKER PANE runs with a FRESH AMBIENT ENVIRONMENT: none of the daemon's
      exports reach it. It carries only what tickmarkr seeds explicitly — the run's workspace id, the
      pane's identity, and VITEST_MAX_FORKS (the one daemon value that crosses, so a worker's suites and
      the gate shells divide the machine the same way). A herdr worker cannot see a secret, a token, or
      an exported PATH edit, by deliberate design.
    - Under the SUBPROCESS driver, a worker inherits the daemon's environment wholesale (minus tickmarkr's
      own control vars).
    - The driver is resolved at RUN START, never at compile time, so a spec cannot know which one it gets.
    CONSEQUENCE FOR CRITERIA: anything needing credentials, a bound port, or the network belongs in a
    "command:"/"test:" oracle — NEVER in a worker's prose report. As prose it is satisfiable under the
    subprocess driver and impossible under herdr, while the byte-identical command inside an oracle passes
    under both. Measured: two burned attempts and three gate reds on one task, to learn one sentence.

  ORDERING AND OWNERSHIP:
    - Every path has exactly ONE owning task. Two tasks writing one file must be ORDERED by deps, or the
      loser's work is silently dropped when the integration tip advances.
    - A task changing what the daemon DOES must own every surface that TELLS the operator what the daemon does.
    - A file one task CREATES cannot be "context:" for another — only deps: carries it, and that extends to
      the task that PRODUCES a value, not just the file's existence.
    - Deleting or renaming a symbol is a cross-task contract. Sweep for consumers by symbol AND by what the
      mechanism DOES for them; the most dangerous consumer is a file no task owns, because nothing fixes it
      and no edge can order it.

  EVIDENCE DISCIPLINE THE REVIEWERS ENFORCE (write criteria assuming these; violations are material):
    - A result row whose shape is unknown, mixed, or internally contradictory is MALFORMED and must fail
      closed. Recognizing one discriminator never licenses ignoring the rest of the row; malformed input
      may never normalize to passed or any other gate-satisfying outcome.
    - Preserve machine evidence according to the producer's protocol: never trim, discard, or change
      delimiters before validation. Git path evidence MUST use -z and NUL parsing with bytes preserved;
      inspect timeout, signal, and exit status before interpreting output, because a failed or timed-out
      producer may never normalize to an empty successful result.

  "timeout:" IS A KILL CEILING, NOT AN ESTIMATE. Never read a sum of timeouts as a predicted duration.
-->

## T1: Scaffold the feature
- goal: Lay the groundwork for the feature
- shape: implement
- files: src/feature.ts
- context: docs/design.md
- complexity: 4
- acceptance:
  - feature module exists and exports its entry point
  - npm test stays green

## T2: Cover it with tests
- goal: Add tests for the feature
- shape: tests
- deps: T1
- files: tests/feature.test.ts
- complexity: 3
- floor: cheap
- acceptance:
  - new tests pass
  - coverage floor holds
`;
}
