import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { shq } from "../adapters/types.js";
import { throwIfStopped } from "../run/execution-budget.js";
import { gitSync } from "../run/git.js";
import { runsFile } from "./named-tests.js";
import { directRunner, inTestFolder } from "./old-tests-folder.js";
import { isOldTestFile } from "./old-tests.js";
import { program, withoutAssigns } from "./program-words.js";
import { gateVerdict } from "./satisfaction.js";
import { captureTestManifest, directCommands, directParts, scriptInvocation } from "./test-manifest.js";
import type { GateResult } from "./types.js";

interface Runner {
  kind: NonNullable<ReturnType<typeof directRunner>>;
  line: string;
  folder: string;
}

const DOCUMENT = /\.(?:md|mdx|txt)$/i;
const ROOT_TEST = /^(?:npm (?:(?:run|run-script) (?:-s )?)?(?:test|t|tst)|pnpm (?:-s )?(?:run )?test|yarn (?:run )?test|bun run test)$/;
const PREPARATION = /^(?:tsc|tsgo|vue-tsc|eslint|oxlint|biome|prettier|stylelint|standard|xo|rollup|webpack|esbuild|tsup|swc|babel|mkdir|rimraf|echo|printf|true)$/;
const BUILTIN_PREPARATION = /^(?:(?:vite|next|nuxt|astro|bun|cargo|go) build|(?:npm|pnpm|yarn|bun) (?:ci|install))$/;

/** Read direct runners and known preparation only. Package-manager dispatch inside the script,
 * computed shell words and control flow leave the coverage of the command unknown. */
function runnersOf(line: string, cwd: string): Runner[] | undefined {
  if (/[$`\n]/.test(line)) return undefined;
  let folder = cwd;
  const runners: Runner[] = [];
  for (const part of directParts(line) ?? [line]) {
    const [step, ...others] = directCommands(part);
    if (!step || others.length || step.lost || step.filed) return undefined;
    const { words, raw } = step;
    if (words[0] === "cd" && words.length === 2 && !/^[-~]/.test(words[1]!) && !/[*?[\]{}]/.test(raw[1]!)) {
      const next = resolve(folder, words[1]!);
      const root = realpathSync(cwd);
      const subpath = relative(cwd, next);
      if (!inTestFolder(subpath, root, root) || realpathSync(next) !== resolve(root, subpath)) return undefined;
      folder = next;
      continue;
    }
    const { name, rest, own, sure } = program(words);
    if (sure && !own && /^(?:node_modules\/\.bin\/|\.\/node_modules\/\.bin\/)?[\w-]+$/.test(withoutAssigns(words)[0] ?? "")
      && (PREPARATION.test(name) || BUILTIN_PREPARATION.test(`${name} ${rest[0]}`))) continue;
    if (scriptInvocation(part, folder)) return undefined;
    const kind = directRunner(part, folder);
    if (!kind || own) return undefined;
    if (kind === "node --test" && rest.slice(0, rest.indexOf("--test"))
      .some((word) => !word.startsWith("-") || /^(?:--(?:eval|print)(?:=|$)|-[ep]|--)$/.test(word))) return undefined;
    runners.push({ kind, line: part, folder });
  }
  return runners;
}

function rootRunners(command: string, cwd: string): Runner[] | undefined {
  if (!ROOT_TEST.test(command.trim())) return runnersOf(command, cwd);
  const script = scriptInvocation(command, cwd);
  if (!script || script.rest.length || script.environment.length) return undefined;
  const hooks = script.hooks !== false;
  const lines = [hooks ? script.before : undefined, script.body, hooks ? script.after : undefined];
  const groups = lines.filter((line): line is string => typeof line === "string").map((line) => runnersOf(line, cwd));
  return groups.every((group) => group !== undefined) ? groups.flat() : undefined;
}

const ancestor = (file: string, tree: ReadonlySet<string>): string => {
  let folder = dirname(file);
  while (folder !== "." && !tree.has(`${folder}/package.json`)) folder = dirname(folder);
  return folder;
};

function packageManager(folder: string, tree: ReadonlySet<string>): string | undefined {
  const has = (...names: string[]) => names.some((name) => tree.has(folder === "." ? name : `${folder}/${name}`));
  if (has("pnpm-lock.yaml")) return "pnpm";
  if (has("yarn.lock")) return "yarn";
  if (has("bun.lock", "bun.lockb")) return "bun";
  if (has("package-lock.json", "npm-shrinkwrap.json")) return "npm";
  return undefined;
}

interface PackageCheck {
  cwd: string;
  head: string;
  mergeBase: string;
  command: string | undefined;
  rows: readonly GateResult[];
  explicit: boolean;
}

function packageFiles(cwd: string, folders: readonly string[], tree: ReadonlySet<string>): string[] | undefined {
  const byFolder = new Map(folders.map((folder) => [folder, [] as string[]]));
  for (const file of tree) byFolder.get(ancestor(file, tree))?.push(file);
  for (const [folder, files] of byFolder) {
    if (!files.some((file) => {
      const path = join(cwd, file);
      return lstatSync(path).isFile() && isOldTestFile(file, () => readFileSync(path, "utf8"));
    })) return undefined;
    const dir = join(cwd, folder);
    const manifest = join(dir, "package.json");
    if (!lstatSync(manifest).isFile()) return undefined;
    const { scripts } = JSON.parse(readFileSync(manifest, "utf8"));
    if (typeof scripts?.test !== "string" || !runnersOf(scripts.test, dir)?.length) return undefined;
  }
  return [...byFolder.values()].flat();
}

/** Jest's positional filters match paths. If an option could supply another filter or
 * turn a positional word into an option value, leave the file set unknown. */
function jestMisses(rest: readonly string[], tests: readonly string[], cwd: string, folder: string): boolean {
  const exact = rest.includes("--runTestsByPath");
  if (rest.some((word) => word.startsWith("-")
      && !/^(?:--runTestsByPath|--(?:ci|runInBand|coverage|silent|verbose|passWithNoTests|forceExit)(?:=(?:true|false))?|-i)$/.test(word))) return false;
  const paths = rest.filter((word) => !word.startsWith("-"));
  if (!paths.length || paths.some((path) => /[*?[\]{}]/.test(path))) return false;
  if (exact) {
    const named = new Set(paths.map((file) => resolve(folder, file)));
    return tests.every((file) => !named.has(join(cwd, file)));
  }
  try {
    const patterns = paths.map((path) => new RegExp(path, "i"));
    return tests.every((file) => !patterns.some((pattern) => pattern.test(join(cwd, file))));
  } catch {
    return false;
  }
}

async function missesTests(runner: Runner, cwd: string, files: readonly string[], tree: ReadonlySet<string>, manifest: unknown): Promise<boolean> {
  const { kind, folder, line } = runner;
  if (kind === "vitest") {
    if (Array.isArray(manifest) && manifest.length && manifest.every((file) => typeof file === "string")) {
      const listed = new Set(manifest);
      return files.every((file) => !listed.has(file));
    }
    const listed = await captureTestManifest(line, folder);
    if (!listed) return false;
    const selected = new Set(listed.map((file) => relative(cwd, resolve(folder, file))));
    return files.every((file) => !selected.has(file));
  }
  const tests = files.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const { rest } = program(directCommands(line)[0]!.words);
  if (kind === "jest") return jestMisses(rest, tests, cwd, folder);
  // Old-test matching cannot interpret external file patterns or Mocha's separate spec settings.
  if (rest.some((word) => isAbsolute(word) || /(?:^|\/)\.\.(?:\/|$)/.test(word))) return false;
  if (kind === "mocha") {
    if (process.env.MOCHA_OPTIONS || /\bMOCHA_OPTIONS=/.test(line)
        || rest.some((word) => /^--(?:config|package|opts|require|spec|file)(?:=|$)|^-r$/.test(word))
        || [...tree].some((file) => /(?:^|\/)(?:\.mocharc(?:\.|$)|mocha\.opts$)/.test(file))) return false;
    // With no options or file arguments Mocha discovers files in its own test directory.
    // A package manifest can supply a different spec, including one outside that directory.
    if (!rest.length) {
      const manifests = [...tree].filter((file) => (file === "package.json" || file.endsWith("/package.json"))
        && inTestFolder(relative(cwd, folder), cwd, dirname(join(cwd, file))));
      try {
        if (manifests.some((file) => JSON.parse(readFileSync(join(cwd, file), "utf8")).mocha !== undefined)) return false;
      } catch { return false; }
      return tests.every((file) => !inTestFolder(file, cwd, join(folder, "test")));
    }
  }
  return tests.every((file) => {
    const local = relative(folder, join(cwd, file));
    return !inTestFolder(file, cwd, folder) || !runsFile(kind, line, local, folder);
  });
}

/** Standalone verification only. The remedy is printed as an argument, never executed here. */
export async function untestedPackages({ cwd, mergeBase, head, command, rows, explicit }: PackageCheck): Promise<string | undefined> {
  const test = rows.find((row) => row.gate === "test");
  if (explicit || command === undefined || mergeBase === head || !test || gateVerdict(test) !== "PASS"
      || rows.some((row) => gateVerdict(row) === "FAIL")) return undefined;
  let tree: Set<string>, folders: string[];
  try {
    const prefix = gitSync(cwd, ["rev-parse", "--show-prefix"]);
    if (prefix.status !== 0 || prefix.stdout.trimEnd()) return undefined;
    const changed = gitSync(cwd, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRTUXB", mergeBase, head, "--"]);
    const files = changed.stdout.split("\0").filter((file) => file && !DOCUMENT.test(file));
    if (changed.status !== 0 || !files.length) return undefined;
    const tracked = gitSync(cwd, ["ls-tree", "-r", "--name-only", "-z", head]);
    if (tracked.status !== 0) return undefined;
    tree = new Set(tracked.stdout.split("\0").filter(Boolean));
    folders = [...new Set(files.map((file) => ancestor(file, tree)))].sort();
    if (folders.includes(".")) return undefined;
    const ownedFiles = packageFiles(cwd, folders, tree);
    const runners = rootRunners(command, cwd);
    if (!ownedFiles || !runners?.length) return undefined;
    for (const runner of runners) {
      const manifest = runners.length === 1 && runner.folder === cwd ? test.meta?.manifest : undefined;
      if (!await missesTests(runner, cwd, ownedFiles, tree, manifest)) return undefined;
    }
  } catch {
    throwIfStopped();
    return undefined; // unreadable package, path, settings or runner listing
  }

  const commands = folders.map((folder) => {
    const manager = packageManager(folder, tree) ?? packageManager(".", tree) ?? "npm";
    const path = /^[\w./-]+$/.test(folder) && !folder.startsWith("-") ? folder : shq(`./${folder}`);
    return `cd ${path} && ${manager === "bun" ? "bun run" : manager} test`;
  });
  const remedy = commands.length === 1 ? commands[0]! : commands.map((line) => `(${line})`).join(" && ");
  const names = folders.slice(0, 3).join(", ") + (folders.length > 3 ? ` and ${folders.length - 3} more` : "");
  return `the tests that ran do not include the tests of ${names}. Run them with: tickmarkr verify --test ${shq(remedy)}`;
}
