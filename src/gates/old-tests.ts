import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { shq } from "../adapters/types.js";
import { gitSync, type ShResult } from "../run/git.js";
import { hideIn } from "../run/local-secrets.js";
import { redactGateOutput, scriptLines, secretsIn, toldLines } from "./baseline.js";
import { real } from "./known-programs.js";
import { watches } from "./watches.js";
import { beforeTests, type FileTests, fileTests, namedRunner, type RanTest, runnerBefore, runsFile, runTestFiles, saidShort } from "./named-tests.js";
import { captureTestManifest, commandsOf, isVitestTestCommand, npmForwarded, reachesVitest, readTestReport, shellTokens, singleForkRetryCommand, testProgram, toManifestPath, withoutBail, withoutCoverage } from "./test-manifest.js";
import { folderFiles, folderReplay, mayBuildReplayFile, namedForReplay, selectReplayFiles } from "./old-tests-folder.js";
import { testReporterSource } from "./test-reporter.js";

/**
 * v3.1.0: a commit that changes the code and a test of it can make the test agree with a mistake. So the tests as they were
 * before the commit run once more on the new code. One that passed before and fails now is no proof of a mistake: the
 * commit can mean to change what the test says. But nobody has looked at that yet, so it is told, test by test.
 */
export interface OldTest {
  file: string; title: string;
  /** What the commit did to it. A test of another name is another test. */
  now: "edited" | "skipped" | "gone";
  /** What the old test says of the new code. */
  said: string;
}
export interface OldTests {
  /** Old test files that ran on the new code. */
  ran: number;
  /** So many tests fail there, and did not pass before this change either. */
  already?: number;
  failed: OldTest[];
  /** Files whose old version cannot run on the new code, and why. */
  unread: { file: string; said: string }[];
  /** Changed test files that the test command does not run by itself, such as those of another command. */
  aside?: string[];
  /** Nothing ran, and why. */
  none?: string;
  /** A direct command to give verify when it cannot follow a folder script. */
  instead?: string;
}

/** Test files by their name, in the ways of Vitest, Jest, Mocha and Node. */
const TEST_NAME = /(?:^|[/._-])(?:test|spec)\.[cm]?[jt]sx?$/i;
/** Node takes these for tests, and others for helpers. */
const NODE_NAME = /(?:^|\/)test-[^/]*\.[cm]?[jt]s$/;
const TEST_FOLDER = /(?:^|\/)(?:tests?|specs?|__tests__|__mocks__|__fixtures__|__snapshots__|fixtures|e2e)\//i;
const CODE = /\.[cm]?[jt]sx?$/;
const HOLDS_TESTS = /\bnode:test\b|\b(?:describe|suite|it|test)(?:\.\w+)*\s*\(/;
const SNAPSHOT = /^(.*?)__snapshots__\/([^/]+)\.snap$/;
const PACKAGE = /(?:^|\/)package\.json$/;
/** Tests of other languages, for which there is no replay. */
const OTHER_CODE = /\.(?:py|go|rb|rs|java|kts?|php|cs|swift|exs?|scala|dart|cc|cpp)$/, OTHER_NAME = /(?:^|\/)(?:test_[^/]*|[^/]*(?:_test|_spec|Tests?|Spec))\.\w+$/;
/** Names that identify test files. In other test directories, the contents distinguish tests from helpers. */
export const isOldTestFile = (path: string, contents: () => string): boolean => CODE.test(path)
  && (TEST_NAME.test(path) || NODE_NAME.test(path) || /(?:^|\/)(?:test|__tests__)\//.test(path)
    || (TEST_FOLDER.test(path) && HOLDS_TESTS.test(contents())));
export const onTestSide = (path: string): boolean => TEST_NAME.test(path) || NODE_NAME.test(path) || TEST_FOLDER.test(path);

const read = (repo: string, commit: string, path: string): string | undefined => {
  const { status, stdout } = gitSync(repo, ["show", `${commit}:${path}`]);
  return status === 0 ? stdout : undefined;
};
/** What a package.json says about its tests. Another version of a package is nothing of that. */
interface TestSettings { scripts?: Record<string, string>; jest?: unknown; vitest?: unknown; mocha?: unknown }
const settingsOf = (text: string | undefined): (TestSettings & Record<string, unknown>) | undefined => { try { return JSON.parse(text ?? "") ?? undefined; } catch { return undefined; } };
const sameSettings = (a: TestSettings | undefined, b: TestSettings | undefined): boolean =>
  JSON.stringify([a?.scripts, a?.jest, a?.vitest, a?.mocha]) === JSON.stringify([b?.scripts, b?.jest, b?.vitest, b?.mocha]);
const ABOUT_TESTS = /test|spec|unit|integration|e2e|check|verify|coverage|\bci\b/i;
const BUILDS = /build|compile|bundle|generate|codegen|prepare|install|\btsc\b/i;
/** The scripts with such a name, and those that they or the test command start, such as `fast` in `npm run fast`. A build stays the new one. */
function aboutTests(scripts: Record<string, string>, command: string): Set<string> {
  const names = Object.keys(scripts), within = (text: string) => names.filter((name) => !BUILDS.test(name) && shellTokens(text).some((token) => token.replace(/^["']|["']$/g, "") === name));
  const all = new Set([...names.filter((name) => ABOUT_TESTS.test(name)), ...within(command)]);
  for (const name of all) for (const other of within(scripts[name]!)) all.add(other); // also through those that this adds
  return all;
}
/** The new package.json with the scripts and settings of its tests as they were. Its build and its packages are those of the new code. */
function oldSettings(before: string | undefined, now: string | undefined, command: string): string | undefined {
  const [a, b] = [settingsOf(before), settingsOf(now)];
  if (!a || !b || sameSettings(a, b)) return undefined;
  const about = aboutTests(a.scripts ?? {}, command);
  const { jest: _j, vitest: _v, mocha: _m, ...rest } = b;
  const kept = Object.fromEntries(Object.entries(b.scripts ?? {}).filter(([name]) => !about.has(name)));
  const old = Object.fromEntries(Object.entries(a.scripts ?? {}).filter(([name]) => about.has(name) || kept[name] === undefined));
  return JSON.stringify({ ...rest, scripts: { ...kept, ...old }, ...(a.jest === undefined ? {} : { jest: a.jest }), ...(a.vitest === undefined ? {} : { vitest: a.vitest }), ...(a.mocha === undefined ? {} : { mocha: a.mocha }) }, null, 2) + "\n";
}

export interface OldSide {
  /** A commit of its own, on no branch: the new code with the tests as they were. */
  commit: string;
  /** Test files, and those that only stand in a folder of tests: the runner knows which they are. */
  files: string[];
}

/** Tests that the commit changed or removed, in a language that has no replay here. */
const otherTests = (repo: string, mergeBase: string, head: string): string[] =>
  gitSync(repo, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=MD", mergeBase, head, "--"]).stdout.split("\0").filter((path) => OTHER_CODE.test(path) && (OTHER_NAME.test(path) || TEST_FOLDER.test(path)));

/** The commit's own changes, but with each file on the side of the tests as it was before. Files that the commit adds stay. */
export function oldSide(repo: string, mergeBase: string, head: string, command = "npm test", named: (path: string) => boolean = () => false): OldSide | undefined {
  const git = (args: string[], env?: NodeJS.ProcessEnv): string => {
    const { status, stdout, stderr } = gitSync(repo, args, env ? { env: { ...process.env, ...env } } : {});
    if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    return stdout;
  };
  const rows = git(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--diff-filter=MDT", mergeBase, head, "--"]).split("\0");
  const old: { path: string; mode: string; blob: string }[] = [], packages: string[] = [];
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const [mode, , blob] = rows[i]!.slice(1).split(" "), path = rows[i + 1]!;
    if (!/^100/.test(mode!)) continue;
    if (PACKAGE.test(path)) packages.push(path);
    // A script can name its tests in any folder. Their content tells them from sources in it.
    else if (onTestSide(path) || (named(path) && HOLDS_TESTS.test(read(repo, mergeBase, path) ?? ""))) old.push({ path, mode: mode!, blob: blob! });
  }
  const files = [...new Set(old.flatMap(({ path }) => {
    const [, folder, name] = SNAPSHOT.exec(path) ?? [];
    return name !== undefined ? [folder + name] : CODE.test(path) ? [path] : [];
  }))].sort();
  if (!files.length) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-old-tests-"));
  try {
    for (const path of packages) {
      const text = oldSettings(read(repo, mergeBase, path), read(repo, head, path), command);
      if (text === undefined) continue;
      writeFileSync(join(dir, "package.json"), text);
      old.push({ path, mode: "100644", blob: git(["hash-object", "-w", "--no-filters", join(dir, "package.json")]).trim() });
    }
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    git(["read-tree", head], env);
    // A path can hold anything but a NUL, so it is an argument of its own.
    for (const { path, mode, blob } of old) git(["update-index", "--add", "--replace", "--cacheinfo", mode, blob, path], env);
    const who = { GIT_AUTHOR_NAME: "tickmarkr", GIT_AUTHOR_EMAIL: "tickmarkr@localhost", GIT_COMMITTER_NAME: "tickmarkr", GIT_COMMITTER_EMAIL: "tickmarkr@localhost" };
    return { files, commit: git(["commit-tree", git(["write-tree"], env).trim(), "-p", head, "-m", "tickmarkr verify: the new code with the tests as they were"], who).trim() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

type Run = (command: string, cwd: string) => Promise<ShResult>;
type At = <T>(commit: string, work: (dir: string) => Promise<T>) => Promise<T>;

/** Undefined when the runner said nothing of its own about the tests. */
async function runFiles(command: string, cwd: string, files: readonly string[], run: Run, repo = cwd): Promise<FileTests | undefined> {
  if (!reachesVitest(command, cwd)) {
    const runner = namedRunner(command, cwd);
    return runner && runTestFiles(runner, command, files, cwd, (cmd) => run(cmd, cwd));
  }
  // Whole paths: the script can go to a folder of its own. It can also name files, and those run as well unless they are left out.
  const root = realpathSync(cwd), named = `${npmForwarded(command, cwd)} ${files.map((file) => shq(join(root, file))).join(" ")}`;
  const others = isVitestTestCommand(command, cwd) ? (await captureTestManifest(named, cwd) ?? []).filter((file) => !files.includes(file)) : [];
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tickmarkr-old-tests-")));
  try {
    const nonce = randomBytes(16).toString("hex"), reporter = join(dir, `reporter-${nonce}.mjs`), path = join(dir, `report-${nonce}.json`);
    writeFileSync(reporter, testReporterSource({ path, nonce, titles: true, every: true }));
    await run(`${others.length ? singleForkRetryCommand(command, cwd, files, others) : named}${withoutCoverage(command, cwd)}${withoutBail(command, cwd)} --reporter=${shq(reporter)}`, cwd);
    hideIn(path, cwd, gitSync);
    const report = readTestReport(path);
    if (report?.nonce !== nonce || !report.certificate) return undefined;
    const at = (file: string): string => toManifestPath(join(report.cwd ?? root, file), repo);
    const unread = Object.entries(report.completed).flatMap(([file, { recordedTests, failures, status, outside }]) =>
      outside?.length || (status === "failed" && !recordedTests?.length) ? [{ file: at(file), said: outside?.[0]?.messages[0] ?? failures?.[0] }] : []);
    return fileTests((report.every ?? []).map(({ file, project, path: title, state, said }) => ({ file: at(file), project, title: title.join(" > "), state, said })), unread);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** One file that does not load can end the whole runner. Then each file runs alone, if they are not many. */
async function runEach(command: string, cwd: string, files: readonly string[], run: Run): Promise<FileTests | undefined> {
  const picked = selectReplayFiles(command, cwd, files);
  if (!picked.files.length) return undefined;
  const all = await runFiles(picked.command, picked.cwd, picked.files, run, cwd);
  if (all || files.length < 2 || files.length > 20) return all;
  const each: FileTests = { tests: new Map(), unread: new Map() };
  let any = false;
  for (const file of files) {
    const oneFile = selectReplayFiles(command, cwd, [file]);
    const one = oneFile.files.length ? await runFiles(oneFile.command, oneFile.cwd, oneFile.files, run, cwd) : undefined;
    any ||= one !== undefined;
    if (!one) each.unread.set(file, "the runner ended without a result");
    for (const [key, test] of one?.tests ?? []) if (test.file === file) each.tests.set(key, test);
    for (const [at, said] of one?.unread ?? []) if (at === file) each.unread.set(at, said);
  }
  return any ? each : undefined;
}

/** Quoted only where it has to be: `vitest 'run'` is not read as `vitest run`. */
const asWritten = (words: readonly string[]): string => words.map((word) => /^[\w@%+=:,./*-]+$/.test(word) ? word : shq(word)).join(" ");
/** What Vitest runs for this command, also behind a `cd` or a build. Undefined where it says nothing. */
async function vitestFiles(command: string, cwd: string, only: readonly string[] = []): Promise<string[] | undefined> {
  if (isVitestTestCommand(command, cwd)) return captureTestManifest(only.length ? `${npmForwarded(command, cwd)} ${only.map((file) => shq(join(realpathSync(cwd), file))).join(" ")}` : command, cwd).then((files) => files ?? undefined);
  const all: string[] = [];
  for (const { words, folder } of commandsOf(command, cwd, false, [], true)) {
    const line = asWritten(words);
    if (!reachesVitest(line, folder)) continue;
    const some = isVitestTestCommand(line, folder) ? await captureTestManifest(line, folder) : undefined;
    if (!some) return undefined;
    all.push(...some.map((file) => join(relative(cwd, folder), file)));
  }
  return all.length ? all : undefined;
}
/** Those that the test command runs by itself. A helper beside the tests, or a test of another command, is none. */
async function ofCommand(command: string, cwd: string, files: readonly string[]): Promise<string[]> {
  const folder = folderReplay(command, cwd);
  if (folder) return folder.replay ? folderFiles(folder.replay, cwd, files, captureTestManifest) : [];
  const runner = reachesVitest(command, cwd) ? undefined : namedRunner(command, cwd);
  if (runner) return files.filter((file) => runsFile(runner, command, file, cwd));
  const all = await vitestFiles(command, cwd, files);
  return files.filter((file) => all ? all.includes(file) : TEST_NAME.test(file));
}
const UNSUPPORTED = "this needs Vitest, Jest, Mocha or node --test as the last command of the tests";

/** Runs the old tests on the new code, and those that fail there once more before the commit. */
export async function runOldTests(o: {
  repo: string; mergeBase: string; head: string;
  /** The test command, and the one of the merge-base where the commit changed it. */
  command: string; before?: string; named?: (path: string) => boolean;
  build?: string; run: Run;
  /** Runs something in a checkout of that commit which has the installed packages. */
  at: At; say?: (line: string) => void;
}): Promise<OldTests | undefined> {
  const old = o.before ?? o.command, side = oldSide(o.repo, o.mergeBase, o.head, old, o.named ?? namedForReplay(old, o.repo)), nothing = (none: string): OldTests => ({ ran: 0, failed: [], unread: [], none });
  const others = otherTests(o.repo, o.mergeBase, o.head);
  if (!side) return others.length ? nothing(UNSUPPORTED) : undefined;
  const built = async (dir: string, command = old): Promise<boolean> => {
    const folder = folderReplay(command, dir);
    if (folder && !folder.replay) return false;
    const first = folder ? folder.replay?.first : reachesVitest(command, dir) ? undefined : beforeTests(command, dir);
    // The script of the tests can start the same build.
    const twice = o.build !== undefined && first !== undefined && commandsOf(o.build, dir, false, [], true).every(({ words }) => first.words.includes(words.join(" ")));
    if (o.build !== undefined && !twice && (await o.run(o.build, dir)).code !== 0) return false;
    return first === undefined || (await o.run(first.command, dir)).code === 0;
  };
  const sure = side.files.filter((file) => TEST_NAME.test(file));
  const nobody = (files: readonly string[]): OldTests | undefined => files.length ? { ran: 0, failed: [], unread: [], aside: [...files] } : undefined;
  return o.at(side.commit, async (dir) => {
    const to = (commit: string): void => {
      const { status, stderr } = gitSync(dir, ["checkout", "-q", "-f", "--detach", commit]);
      if (status !== 0) throw new Error(`the checkout cannot change its tests: ${stderr.trim()}`);
    };
    const folder = folderReplay(old, dir), replay = folder?.replay;
    const unable = (why: string): OldTests => ({ ...nothing(why), ...(folder?.instead ? { instead: folder.instead } : {}) });
    if (watches(old, dir) || (replay && watches(replay.command, replay.folder))) return unable("the test command before this change waits for changes and never ends by itself");
    if (folder ? !replay : !startsRunner(old, dir) || (!reachesVitest(old, dir) && !namedRunner(old, dir)))
      return unable(UNSUPPORTED);
    // A built test is found only behind the build.
    const runner = replay ? namedRunner(replay.command, replay.folder) : reachesVitest(old, dir) ? undefined : namedRunner(old, dir);
    if (!(await ofCommand(old, dir, side.files)).length && !side.files.some((file) => mayBuildReplayFile(old, dir, file, replay))) return nobody(sure);
    o.say?.(`running the old version of ${side.files.length === 1 ? side.files[0] : `${side.files.length} changed test files`} on the new code`);
    // Vitest and Jest read the sources of the tests, so a build that also checks their types can be the one of the new tests.
    const fromSource = (replay?.vitest ?? reachesVitest(old, dir)) || runner === "jest";
    if (!await built(dir)) {
      if (!fromSource) return nothing("the build, or what else runs before the tests, fails with the old ones");
      to(o.head);
      if (!await built(dir)) return nothing("the build, or what else runs before the tests, fails with the old ones");
      to(side.commit);
    }
    const files = await ofCommand(old, dir, side.files), secrets = [...toldLines(old, dir), ...toldLines(o.command, o.repo)];
    const aside = [...sure.filter((file) => !files.includes(file)), ...others];
    /** With the files of which no test ran at all: each can be left out by a condition of its own. */
    const unreadIn = (tests: FileTests): Map<string, string> => new Map([...files.filter((file) => !mineAt(tests, file).some(({ state }) => state !== "skipped")).map((file) => [file, "none of its tests ran"] as const), ...tests.unread]);
    if (!files.length) return nobody(sure);
    const mine = (tests: FileTests, state: RanTest["state"]) => [...tests.tests].filter(([, test]) => test.state === state && files.includes(test.file));
    const first = await runEach(old, dir, files, o.run);
    if (!first) return nothing("the runner gave no result for the old tests");
    let failed = mine(first, "failed"), unread = [...unreadIn(first)].filter(([file]) => files.includes(file));
    const ran = new Set([...mine(first, "passed"), ...failed].map(([, { file }]) => file)).size;
    const quietly = { ran, failed: [], unread: [], ...(aside.length ? { aside } : {}) };
    if (!failed.length && !unread.length) return quietly;
    // A test that fails only now and then says nothing about the commit.
    const suspects = [...new Set([...failed.map(([, { file }]) => file), ...unread.map(([file]) => file)])], second = await runEach(old, dir, suspects, o.run);
    if (!second) return nothing("the runner gave no result when the failed ones ran once more");
    failed = failed.filter(([key]) => second.tests.get(key)?.state === "failed");
    unread = unread.filter(([file]) => unreadIn(second).has(file));
    if (!failed.length && !unread.length) return quietly;
    const before = await o.at(o.mergeBase, async (base) => !watches(old, base) && await built(base) ? runEach(old, base, suspects, o.run) : undefined);
    if (!before) return nothing("the old tests gave no result before this change either");
    // What ran no test before either has lost none, and a helper that was started alone is no test.
    const unreadBefore = unreadIn(before);
    unread = unread.filter(([file]) => !unreadBefore.has(file) || (TEST_NAME.test(file) && before.unread.has(file)));
    if (!ran && !unread.length && !failed.length) return nobody(sure);
    // What failed around a test, such as a hook, has a name only where it fails.
    const good = new Set(suspects.filter((file) => !before.unread.has(file) && mineAt(before, file).some(({ state }) => state === "passed") && mineAt(before, file).every(({ state }) => state !== "failed")));
    const passed = failed.filter(([key, { file }]) => (before.tests.get(key)?.state ?? (good.has(file) ? "passed" : undefined)) === "passed");
    const hide = (text: string): string => saidShort(redactGateOutput(text, process.env, secretsIn(secrets)));
    return { ...quietly, ...(passed.length < failed.length ? { already: failed.length - passed.length } : {}),
      unread: unread.map(([file, said]) => ({ file: hide(file), said: before.unread.has(file) ? "it cannot run before this change either, so nothing is known about it" : hide(said) })),
      failed: passed.length ? (await whatBecameOf(passed)).map((one) => ({ ...one, file: hide(one.file), title: hide(one.title), said: hide(one.said) })) : [] };

    /** In the same checkout, with the tests of the commit: its code is the same, and what the build made is there. */
    async function whatBecameOf(tests: [string, RanTest][]): Promise<OldTest[]> {
      to(o.head);
      const here = [...new Set(tests.map(([, { file }]) => file))].filter((file) => existsSync(join(dir, file)));
      const current = folderReplay(o.command, dir);
      const first = current?.replay?.first;
      const ready = here.length && (!current || current.replay) && ((fromSource && (!first || first.command === replay?.first?.command)) || await built(dir, o.command));
      const selected = ready && current ? await ofCommand(o.command, dir, here) : here;
      const now = ready && selected.length ? await runEach(o.command, dir, selected, o.run) : undefined;
      return tests.map(([key, { file, title, said = "" }]) => {
        const one = now?.tests.get(key), is = one ? [one.state] : now ? mineAt(now, file).filter((test) => test.title === title).map(({ state }) => state) : [];
        if (!before!.tests.has(key)) return { file, title, said, now: here.includes(file) ? "edited" : "gone" };
        const text = here.includes(file) ? readFileSync(join(dir, file), "utf8") : "";
        return { file, title, said, now: is.includes("passed") || is.includes("failed") ? "edited" : is.includes("skipped") || text.includes(title.split(" > ").at(-1)!) ? "skipped" : "gone" };
      });
    }
  });
}
const mineAt = (tests: FileTests, file: string): RanTest[] => [...tests.tests.values()].filter((test) => test.file === file);

/** Programs that print or do nothing. A name of a test runner behind them is only a word. */
const NOTHING = /^(?:echo|printf|true|false|:|exit|sleep|cat|ls|pwd|cd)$/;
const PREPARES = /\b(?:tsc|build|compile|bundle|generate|codegen|rimraf|clean|eslint|oxlint|lint|prettier|biome|install|mkdir|rm|cp)\b/;
const quiet = (words: readonly string[]): boolean => NOTHING.test(words[0] ?? "") || (words.length === 2 && (words[1] === "--version" || (words[1] === "-v" && /^(?:node|npm|pnpm|yarn|bun)$/.test(words[0]!)))) // elsewhere `-v` is no version: `pytest -v`
  || (words[0] === "node" && /^(?:-[epv]|-pe|--(?:eval|print|version|check)(?:=.*)?)$/s.test(words.slice(1).find((word) => !/^--?(?:no|trace|enable)-/.test(word)) ?? "") && !/spawn|exec|fork|import|require|node:|getBuiltinModule/.test(words.slice(1).join(" ")));
/** v3.1.0: every command of the line only prints or does nothing, so no test can run. */
export const runsNothing = (command: string, cwd: string): boolean => {
  const all = commandsOf(command, cwd, false, [], true), own = commandsOf(command, cwd);
  // What npm runs before or after it can be the tests, unless it is known for something else.
  return all.length > 0 && all.every(({ words }) => quiet(words) || PREPARES.test(words.join(" "))) && (own.every(({ words }) => quiet(words)) || all.every(({ words }) => quiet(words)));
};
const reachesRunner = (command: string, cwd: string): boolean => reachesVitest(command, cwd) || namedRunner(command, cwd) !== undefined || runnerBefore(command, cwd) !== undefined;
/** The command that starts the tests, also where something else stands behind it. */
function runnerIn(command: string, cwd: string): string | undefined {
  const one = commandsOf(command, cwd, false, [], true).find(({ words, folder }) => !quiet(words) && reachesRunner(asWritten(words), folder));
  if (one) return one.words.join(" ");
  const words = testProgram(command, cwd)?.words ?? [];
  return !quiet(words) && reachesRunner(command, cwd) ? words.join(" ") || command : undefined;
}
const startsRunner = (command: string, cwd: string): boolean => runnerIn(command, cwd) !== undefined;

/** What makes fewer tests run without touching one of them. */
const SETTINGS = /(?:^|\/)(?:package\.json|(?:vitest|vite|jest)(?:\.[\w-]+)*\.[cm]?[jt]s(?:on)?|\.mocharc(?:\.\w+)?)$|^\.tickmarkr\/config\.yaml$/;
export interface TakenOut {
  /** Whether that command names a file by a pattern of its own. */
  named?: (path: string) => boolean;
  /** The test command of the merge-base, where the commit changed the settings of the tests. */
  before: string;
  /** What that command started. The new one starts no runner that tickmarkr knows. */
  replaced?: string;
  /** The new one only prints or does nothing, so it runs no test at all. */
  nothing?: true;
  /** The settings of the tests changed, and Vitest did not list its files, before or after. */
  unlisted?: true;
  /** The same for a runner that is not Vitest: nobody asks it for its files. */
  edited?: { before: string; now: string } | { files: string[] };
  /** Test files that are still there, and that the test command does not run any more. */
  files: string[];
}
interface Written { own: string; scripts: string }
/** The test command and the scripts behind it, as they are written. A script of another package stands behind its folder, which is not the same in two checkouts. */
function written(command: string, cwd: string): Written {
  const [own, ...scripts] = new Set(scriptLines(command, cwd).map((line) => line.replace(/^([^\0]*)\0/, (_, folder: string) => { const at = relative(real(cwd), real(folder)); return at ? `${at}: ` : ""; })));
  return { own: own!, scripts: scripts.join("; ") };
}
/** Which tests the commit takes out by a setting. `before`: the test command that a checkout has by itself. */
export async function testsTakenOut(o: { repo: string; mergeBase: string; head: string; command: string; before: (dir: string) => string | undefined; at: At }): Promise<TakenOut | undefined> {
  const changed = gitSync(o.repo, ["diff", "--name-only", "-z", "--no-renames", o.mergeBase, o.head, "--"]);
  const sides = (path: string) => [settingsOf(read(o.repo, o.mergeBase, path)), settingsOf(read(o.repo, o.head, path))] as const;
  const edited = changed.status !== 0 ? [] : changed.stdout.split("\0").filter((path) => SETTINGS.test(path) && !(PACKAGE.test(path) && sameSettings(...sides(path))));
  if (!edited.length) return undefined;
  return o.at(o.mergeBase, async (dir) => {
    const before = o.before(dir);
    const runner = before === undefined ? undefined : runnerIn(before, dir);
    if (before === undefined || runner === undefined) return undefined;
    const named = namedForReplay(before, dir);
    if (!startsRunner(o.command, o.repo)) return { before, named, replaced: redactGateOutput(runner, process.env, secretsIn(toldLines(before, dir))), ...(runsNothing(o.command, o.repo) ? { nothing: true as const } : {}), files: [] };
    if (!reachesVitest(before, dir) || !reachesVitest(o.command, o.repo)) {
      const [a, b] = [written(before, dir), written(o.command, o.repo)], hide = (text: string, command: string, cwd: string): string => redactGateOutput(text, process.env, secretsIn(toldLines(command, cwd))).slice(0, 300);
      const shown = ({ own, scripts }: Written): string => a.own === b.own && scripts ? scripts : a.scripts === b.scripts ? own : [own, scripts].filter(Boolean).join("; ");
      const [then, now] = [hide(shown(a), before, dir), hide(shown(b), o.command, o.repo)];
      const files = edited.filter((path) => /(?:^|\/)(?:jest\.|\.mocharc)/.test(path) || (PACKAGE.test(path) && sameSettings({ ...sides(path)[0], scripts: {} }, { ...sides(path)[1], scripts: {} }) === false));
      return { before, named, ...(a.own !== b.own || a.scripts !== b.scripts ? { edited: { before: then, now } } : files.length ? { edited: { files } } : {}), files: [] };
    }
    // Not in the user's checkout: a configuration can write files while Vitest only lists.
    const then = await vitestFiles(before, dir), now = then && await o.at(o.head, (there) => vitestFiles(o.command, there));
    if (!then || !now) return { before, unlisted: true, files: [] };
    return { before, files: then.filter((file) => !now.includes(file) && !file.startsWith(".tickmarkr/") && existsSync(join(o.repo, file))) };
  });
}
