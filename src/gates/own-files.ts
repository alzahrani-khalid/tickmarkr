import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gitSync } from "../run/git.js";
import { program } from "./program-words.js";
import { findingsIn, type OutputLine } from "./unread-output.js";

/**
 * v2.60.0: `tickmarkr verify` runs the linter in the user's own checkout, where `.tickmarkr/` is, and a linter that does not read the
 * `.gitignore` in there checks what it holds: verdicts, prompts, the worktrees of a run. No finding of that is in the branch.
 */
export interface OwnFindings {
  /** How many findings are in tickmarkr's own files, and in which files. */
  count: number;
  files: string[];
  /** The output without them. */
  rest: string;
  /** Nothing else is left but what the linters say around their findings. */
  alone: boolean;
  /** The linters that gave the number of their findings. */
  summed: string[];
}

/** The last lines of the linters that are known to check these files. The number is that of all findings or files, and `by` the linter. */
const SUMS: readonly { by?: string; form: RegExp }[] = [
  { by: "ESLint", form: /^\s*[✖×] (\d+) problems? \(\d+ errors?, \d+ warnings?\)\s*$/ },
  { form: /^\s*\d+ errors? and \d+ warnings? potentially fixable\b/ },
  { by: "Prettier", form: /^\[warn\] Code style issues found in (?:(\d+) files|the above file)\. / },
  { by: "Biome", form: /^Found (\d+) (?:errors?|warnings?|infos?|diagnostics?)\.$/ }, // a line for each weight
  { by: "markdownlint-cli2", form: /^Summary: (\d+) (?:error\(s\)|issues? in \d+ files?)$/ },
  { by: "Flake8", form: /^(\d+)$/ }, // with `--count`
  { form: /^(?:check|ci|format|lint) ━+$/ }, { form: /^\s*× Some (?:errors|warnings) were emitted while (?:running checks|applying fixes)\.$/ },
];
/** What else they say, and the package manager around them. Any other line can be the reason why the command failed. */
const SAID = [
  /^Checking formatting\.\.\.$/, /^All matched files use Prettier code style!$/,
  /^Checked \d+ files? in [\d.]+\s?[mµn]?s\. (?:No fixes applied|Fixed \d+ files?)\.$/, /^Skipped \d+ suggested fixes\.$/, /^If you wish to apply the suggested \(unsafe\) fixes, use the command /,
  /^ESLint found too many warnings \(maximum: \d+\)\.$/, /^markdownlint-cli2 v\S+ \(markdownlint v\S+\)$/, /^(?:Finding|Linting): /,
  /^npm (?:error|ERR!|notice|warn|WARN)\b/, /^> (?:\S+@\S* [\w:.-]+(?: \S+)?|[\w:.-]+)\s*$/, /^\s*ELIFECYCLE\s+Command failed with exit code 1\.$/, /^yarn run v\S+$/, /^error Command failed with exit code 1\.$/, /^info Visit https:\S+ for documentation about this command\.$/, /^error: script "[^"]+" exited with code 1$/,
  /^\(node:\d+\) (?!.*reject)/i, /^\(Use `node --trace-/,
];
const FRAME = /^\s*(?:$|(?:\d+\s+)*[│┃|─╰╭┬╯^~])/, BAR = /\S +[━─]{2,}\s*$/;

/** Prettier's "[warn] a.ts", Black's "would reformat a.py" and Ruff's "Would reformat: a.py" are kept as they stand. */
const pathIn = (file: string): string => file.replace(/^(?:\[warn\] |would reformat:? )/i, "");

/** Undefined where no finding is in one of the files that `own` knows. `all`: each line of the output, in order. `scripts`: a package manager
 * writes down what it starts. */
export function ownFindings(output: readonly string[], all: readonly OutputLine[], own: (file: string) => boolean, scripts: readonly string[] = []): OwnFindings | undefined {
  const isOwn = (file: string): boolean => own(pathIn(file));
  const streams = new Map<string, number[]>();
  all.forEach(({ label }, i) => { const of = streams.get(label); if (of) of.push(i); else streams.set(label, [i]); });
  const taken = new Set<number>(), files = new Set<string>();
  let count = 0;
  for (const of of streams.values()) {
    const lines = of.map((i) => all[i]!), found = findingsIn(lines), others = new Set(found.flatMap(({ at, file }) => file !== undefined && !isOwn(file) ? at : []));
    const mine = new Set<number>();
    for (const { at, file } of found) {
      if (file === undefined || !isOwn(file)) continue;
      count++;
      files.add(pathIn(file).replace(/^.*?(?=\.tickmarkr\/)/, ""));
      for (const i of at) mine.add(i);
      // Frames stand below a finding, and below one of Biome's its words and its advice too, further in than the bar.
      const further = BAR.test(lines[at[0]!]!.content);
      for (let i = Math.max(...at) + 1; i < lines.length && !others.has(i) && (FRAME.test(lines[i]!.content) || (further && /^\s/.test(lines[i]!.content))); i++) mine.add(i);
    }
    for (const i of mine) taken.add(of[i]!);
  }
  if (!count) return undefined;
  const sums = SUMS.flatMap(({ by, form }) => all.flatMap(({ content }, i) => { const sum = taken.has(i) ? null : form.exec(content); return sum ? [{ i, by, of: by === undefined ? 0 : Number(sum[1] ?? 1) }] : []; }));
  // A sum of nothing but these says nothing of the rest either. Two linters of a script, or the errors and the warnings of one, share the findings.
  const larger = sums.reduce((total, { of }) => total + of, 0) > count;
  if (!larger) for (const { i } of sums) taken.add(i);
  const alone = !larger && all.every(({ content }, i) => taken.has(i) || !content.trim() || SAID.some((form) => form.test(content)) || (/^[>$] /.test(content) && scripts.some((line) => content.slice(2).startsWith(line))));
  return { count, files: [...files].sort(), rest: output.filter((_line, i) => !taken.has(i)).join("\n"), alone, summed: [...new Set(sums.flatMap(({ by }) => by ?? []))] };
}

/** The files in `.tickmarkr/` of this checkout that are in no commit. One that is committed is the project's. */
export function ownFilesOf(cwd: string): ((file: string) => string | undefined) | undefined {
  const listed = gitSync(cwd, ["ls-files", "-z", "--", ".tickmarkr"]);
  if (listed.status !== 0) return undefined;
  const committed = new Set(listed.stdout.split("\0"));
  return (file) => {
    const path = /^(?:\/private)?\/?(?:\.\/)?(\.tickmarkr\/.*)$/.exec(file)?.[1];
    return path !== undefined && !committed.has(path) ? path : undefined;
  };
}

interface Linter {
  name: string;
  program: RegExp;
  /** What keeps it out of `.tickmarkr/`. Each was tried with the tool. */
  how: string;
  /** Where that stands. */
  files: readonly string[];
  /** It reads the project's `.gitignore` as well: by itself, or where its configuration has this. */
  git?: true | RegExp;
  /** It always ends with the number of its findings. */
  sums?: true;
  /** Two options of which one hides what the other fails for. */
  hides?: readonly [RegExp, RegExp];
  /** Without one of `files` it leaves out folders with a dot by itself, as ESLint 8 does. */
  needed?: true;
}
const LINTERS: readonly Linter[] = [
  { name: "Prettier", program: /\bprettier\b/, how: "the line `.tickmarkr/` in .prettierignore", files: [".prettierignore"], git: true },
  { name: "Biome", program: /\bbiome\b/, how: "`\"!.tickmarkr\"` in `files.includes` of biome.json, behind `\"**\"`", files: ["biome.json", "biome.jsonc"], git: /"useIgnoreFile"\s*:\s*true/, sums: true, hides: [/^--diagnostic-level\b/, /^--error-on-warnings\b/] },
  { name: "ESLint", program: /\beslint\b/, how: "`{ ignores: [\".tickmarkr/\"] }` in eslint.config.js", files: ["js", "mjs", "cjs", "ts", "mts", "cts"].map((end) => `eslint.config.${end}`), git: /gitignore/i, needed: true, sums: true, hides: [/^--quiet$/, /^--max-warnings\b/] },
  { name: "markdownlint-cli2", program: /\bmarkdownlint-cli2\b/, how: "`\"ignores\": [\".tickmarkr\"]` in .markdownlint-cli2.jsonc", files: ["jsonc", "yaml", "cjs", "mjs"].map((end) => `.markdownlint-cli2.${end}`), git: /gitignore/, sums: true },
  { name: "Flake8", program: /\bflake8\b/, how: "`extend-exclude = .tickmarkr` in .flake8", files: [".flake8", "setup.cfg", "tox.ini"] },
];
const usedIn = (scripts: readonly string[]): Linter[] => LINTERS.filter(({ program }) => scripts.some((line) => program.test(line)));

/** The linters of a command and its scripts, and what keeps each out of `.tickmarkr/`. */
export const ignoresFor = (scripts: readonly string[]): { name: string; how: string }[] => usedIn(scripts).map(({ name, how }) => ({ name, how }));

/** It writes its findings somewhere else. */
const ELSEWHERE = /^(?:-o|--output(?:-file|-path)?|--outputFile|--reporter-file|--tee)(?:=|$)/;
/** Whether each of these commands is one of the linters that were tried, started as itself, and so that all it fails for can be read. In
 * `sh -c "prettier --check . && tsc"` or `concurrently "eslint ." "tsc"` something else can have failed. `summed`: those that gave a sum.
 * Where several of them failed, each has to have given one, so that no silent one stands behind another. */
export function onlyLinters(commands: readonly { words: readonly string[]; lost: boolean; filed?: string }[], summed: readonly string[]): boolean {
  const found = commands.map(({ words, lost, filed }) => {
    const { name, own, rest } = program(words), linter = own || lost || filed ? undefined : LINTERS.find((one) => one.name.toLowerCase() === name.replace(/^@biomejs\//, ""));
    return linter && !rest.some((word) => ELSEWHERE.test(word) || /[$`]/.test(word)) && !linter.hides?.every((option) => rest.some((word) => option.test(word))) ? linter : undefined;
  });
  return found.length > 0 && new Set(found).size === found.length && found.every((linter) => linter !== undefined && (summed.includes(linter.name) || (!linter.sums && found.length === 1)));
}

const readIn = (cwd: string, name: string): string => { try { return readFileSync(join(cwd, name), "utf8"); } catch { return ""; } };
/** Of these, the ones that nothing keeps out yet. A file that names the folder is taken at its word. */
export function readingOwnFiles(cwd: string, scripts: readonly string[]): { name: string; how: string }[] {
  const read = (name: string): string => readIn(cwd, name);
  const names = (text: string): boolean => text.includes("tickmarkr");
  return usedIn(scripts).filter(({ files, git, needed }) => {
    const said = files.map(read);
    if (needed && said.every((text) => !text)) return false;
    return !said.some(names) && !((git === true || (git && said.some((text) => git.test(text)))) && names(read(".gitignore")));
  }).map(({ name, how }) => ({ name, how }));
}

/** For `doctor`: whoever runs one of these in the project gets findings that are not in the code. `lint`: the command of the lint gate, with its scripts. */
export function linterFinding(cwd: string, lint: readonly string[]): string | undefined {
  let scripts: unknown[] = [];
  try { scripts = Object.values((JSON.parse(readIn(cwd, "package.json")) as { scripts?: object }).scripts ?? {}); } catch { /* none, or not to be read: the lint command alone */ }
  const found = readingOwnFiles(cwd, [...scripts.filter((line) => typeof line === "string"), ...lint]), many = found.length > 1;
  if (!found.length) return undefined;
  return `${found.map(({ name }) => name).join(" and ")} ${many ? "check" : "checks"} .tickmarkr/ too when you run ${many ? "them" : "it"} here: the prompts, verdicts and worktrees of a run, which are not your code`
    + `${found.some(({ name }) => name === "Biome") ? ", and Biome stops at the configuration in a worktree" : ""}. Add ${found.map(({ how }) => how).join(", and ")}.`;
}
