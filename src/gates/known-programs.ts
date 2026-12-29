import { existsSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { manages, named, onlyAssigns, program, RUNS_SCRIPTS } from "./program-words.js";
import { commandsOf, directCommands } from "./test-manifest.js";

const set = (names: string): Set<string> => new Set(names.split(/\s+/).filter(Boolean));
/** These look at the code, test it or build it, and change nothing outside of the checkout. A program that is missing here never runs
 * behind a failure, so a gap costs a red that says so, and never harm. */
const CHECKS = set(`eslint oxlint biome prettier stylelint tsc tsgo vue-tsc svelte-check standard xo knip depcheck madge depcruise dependency-cruiser cspell markdownlint markdownlint-cli2
  remark commitlint publint attw size-limit secretlint actionlint shellcheck shfmt hadolint yamllint jsonlint ajv spectral buf sqlfluff typos lychee dprint tsd
  vitest jest mocha ava tap c8 nyc playwright cypress karma ng wtr web-test-runner qunit jasmine uvu ladle test-storybook
  vite webpack rollup esbuild tsup tsdown swc babel parcel next nuxt nuxi remix react-router astro sass postcss tailwindcss unbuild pkgroll ncc api-extractor typedoc ngc
  pytest py.test ruff flake8 pylint mypy pyright basedpyright black isort bandit tox nox coverage ty unittest compileall
  cargo go gofmt goimports golangci-lint staticcheck rustfmt rspec rubocop standardrb srb brakeman steep phpunit phpstan psalm php-cs-fixer phpcs pest pint
  ktlint detekt checkstyle swiftlint swiftformat swift xcodebuild dart flutter dotnet mix credo clang-format clang-tidy cmake ctest ninja bazel
  turbo nx lerna wireit gradle gradlew mvn mvnw make just task rake
  @biomejs/biome @playwright/test @commitlint/cli @arethetypeswrong/cli @stoplight/spectral-cli @angular/cli @redocly/cli
  echo printf true cat ls sort wc`);
/** Each of their words names what to do. The first word of the others can as well, but not where it is a file. */
const TASKS = set("ng @angular/cli turbo nx lerna wireit gradle gradlew mvn mvnw make just task rake cargo go dotnet dart flutter mix swift buf bazel nuxt cmake");
const TAKES_FILES = set(`eslint oxlint prettier stylelint tsc tsgo standard xo cspell markdownlint markdownlint-cli2 remark shellcheck shfmt hadolint yamllint jsonlint typos
  mocha ava tap jest qunit jasmine pytest py.test flake8 pylint mypy pyright black isort rspec rubocop phpunit echo printf cat ls sort wc`);
/** They run a file of the project, or words that stand in the command. */
const RUNS_FILES = /^(?:node|tsx|ts-node|deno|bash|sh|zsh|dash|python[\d.]*|ruby|perl|php|bun)$/;
const REMOVES = /^(?:rm|rimraf|del|del-cli|mv)$/, PUTS = /^(?:mkdir|touch|cp|cpy|cpx|ln)$/;
const HANDS_OUT = /(?:^|[:/._-])(?:publish|deploy|release|push|upload|promote|destroy|login)(?:$|[:/._-])/i;
/** What a name says about a script or a target: it hands something on. */
export const handsOut = (name: string): boolean => HANDS_OUT.test(name);
/** Whether a line starts a script by such a name: `npm run deploy` says more than `node scripts/all.js`. One that npm-run-all found for
 * `task:*` stands behind its folder. */
export function namesOut(line: string): boolean {
  const text = line.slice(line.indexOf("\0") + 1);
  return (text !== line && handsOut(text.split(" ")[0]!)) || directCommands(text).some(({ words }) => {
    const { name, rest } = program(words);
    return (manages(name) || RUNS_SCRIPTS.test(name)) && named(rest).some((word) => handsOut(word.split(" ")[0]!));
  });
}
/** The same in the name of a task, wherever it stands: `publishToMavenLocal`, `--target=deploy`. An option such as `--release` is none. */
const TASK_OUT = /publish|deploy|upload|install|push|promote|destroy|login|logout/i;
/** What follows is how to build, as in `dotnet test -c Release`. */
const HOW = /^(?:-c|--configuration|--config|--profile|--mode|--flavor)$/;
const GETS = /^(?:install|add|get|remove|uninstall|update|upgrade|link|unlink|dedupe|prune|yank|owner|nuget|tool|pub|logout|version|unpublish|login|publish|deps\.get)(?:$|[-:.])/;
/** It sends the results of the tests to a service: `cypress run --record`. */
const RECORDS = /^--record(?:=(?!false)|$)/;
/** What only looks whether the next part applies, or gets the shell ready for it. */
const PREPARES = set("test [ [[ which type hash false : export unset umask ulimit wait sleep is-ci grep diff cmp source .");
const LOOKS = set("diff status log show ls-files grep rev-parse check-ignore");

/** The word that says what Git does: `git -C web diff`. */
function gitVerb(rest: readonly string[]): string {
  let next = 0;
  while (rest[next]?.startsWith("-")) next += /^-[Cc]$/.test(rest[next]!) ? 2 : 1;
  return rest[next] ?? "";
}
export const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const UNKNOWN_PATH = /^[~-]|[$`]/;
/** Where a path really leads, through links too: a worktree's node_modules can be a link into the main checkout. */
function landing(path: string): string {
  try { return realpathSync(path); } catch { /* it is not there yet */ }
  try { return resolve(dirname(path), readlinkSync(path)); } catch { /* and it is no link to something that is gone */ }
  const above = dirname(path);
  return above === path ? path : join(landing(above), relative(above, path));
}
/** A path as it stands there, or with a `*` in its last name. `.g*` is .git as well. */
const PLAIN = /^(?:[\w.@-]+\/)*(?:[\w.@-]+\/?|(?:[\w@-][\w.@-]*)?\*[\w.@-]*)$/;
/** Below the root of the checkout, "" for the root itself, or undefined: outside, or nobody can tell. */
function inside(path: string, folder: string, root: string): string | undefined {
  const from = relative(real(root), landing(resolve(folder, path)));
  return !PLAIN.test(path) || /^\.\.(?:\/|$)/.test(from) || isAbsolute(from) || /^\.git(?:\/|$)/.test(from) ? undefined : from;
}

export const moves = (words: readonly string[]): boolean => /^(?:cd|pushd|popd)$/.test(words[0] ?? "");
/** It only looks whether the next part applies. When it fails, nothing runs behind it. */
export function prepares(words: readonly string[]): boolean {
  const { name, rest, own } = program(words);
  if (own) return false; // `./bin/test` is no `test`
  if (moves([name])) return name === "cd" && rest.length === 1 && !UNKNOWN_PATH.test(rest[0]!);
  return PREPARES.has(name) || (name === "command" && /^-[vV]$/.test(rest[0] ?? "")) || onlyAssigns(words) || (name === "git" && LOOKS.has(gitVerb(rest)));
}
/** What a shell gets as its text: `sh -c 'test -f ready'`. */
function shellText(words: readonly string[]): string | undefined {
  const { name, rest } = program(words), at = /^(?:bash|sh|zsh|dash)$/.test(name) ? rest.findIndex((word) => /^-\w*c$/.test(word)) : -1;
  return at < 0 ? undefined : rest[at + 1] ?? "";
}
/** The same for a shell that does nothing else. */
export function guards(words: readonly string[], folder: string): boolean {
  const inner = commandsOf(shellText(words) ?? "", folder);
  let at = folder;
  // Nobody can tell which part of the other shell failed. A condition in there can have, unless it stands at the end: there it is a check.
  return prepares(words) || (inner.length > 0 && inner.every(({ words: one }) => prepares(one))) || inner.slice(0, -1).some(({ words: one }) => {
    if (!moves(one)) return one[0] !== "export" && prepares(one);
    at = resolve(at, one[1] ?? "");
    return !prepares(one) || !existsSync(at);
  });
}
/** It may run behind a failure, and nothing depends on its own. */
export function checks(words: readonly string[], folder: string, root: string, depth = 0, certain = true): boolean {
  const { name, rest, own, sure: here } = program(words), given = named(rest), sure = certain && here;
  if (words.some((word) => RECORDS.test(word))) return false;
  if (REMOVES.test(name) || PUTS.test(name)) return sure && given.length > 0 && !rest.some((word) => /^(?:-\w*t|--t)/.test(word)) && given.every((path) => { const at = inside(path, folder, root); return at !== undefined && !(REMOVES.test(name) && /^\**$/.test(at)); });
  const file = name === "bun" ? given[+(given[0] === "run")] ?? "" : "";
  if (manages(name) && !/[./]/.test(file)) {
    // A script that nobody could read is left as `npm run name`. pnpm, Yarn and Bun start an installed program by its name alone.
    const at = rest[0] === "run" ? 1 : 0;
    return (/^(?:audit|outdated|ls|list|why)$/.test(given[0] ?? "") && !given.includes("fix")) || (name === "bun" && /^(?:test|build)$/.test(given[0] ?? ""))
      || (name !== "npm" && CHECKS.has(rest[at] ?? "") && checks(rest.slice(at), folder, root, depth, sure));
  }
  if (RUNS_FILES.test(name) && rest.includes("-m") && rest.slice(0, rest.indexOf("-m")).every((word) => word.startsWith("-"))) return checks(rest.slice(rest.indexOf("-m") + 1), folder, root, depth, sure);
  const text = shellText(words);
  if (text !== undefined) {
    const inner = depth > 3 ? [] : commandsOf(text, folder, false, [], true);
    return inner.length > 0 && plain([text, ...inner.flatMap(({ through }) => through.map(({ line }) => line))]) && inner.every(({ words: one, folder: there }) => one[0] === "exit" || prepares(one) || checks(one, there, root, depth + 1, sure));
  }
  // A word with a slash is a path or a package of the project. `go run ./cmd/deploy` starts it.
  if (TASKS.has(name)) return !rest.flatMap((word, i) => HOW.test(rest[i - 1] ?? "") ? [] : word.startsWith("-") ? [word.split("=")[1] ?? ""] : [word]).some((word) => word.includes("/") && !word.includes(":") ? given[0] === "run" && handsOut(word) : TASK_OUT.test(word) || GETS.test(word) || handsOut(word));
  const says = (word: string): boolean => /^[\w:./-]+$/.test(word) && (GETS.test(word) || handsOut(word));
  if (own || RUNS_FILES.test(name)) return !handsOut(words.find((word) => word.includes("/")) ?? "") && !given.some(says);
  return CHECKS.has(name) && (TAKES_FILES.has(name) || !given.slice(0, 1).some(says));
}
/** It tidies up. Behind a failure it can stay out, and the next part does not need it. */
export function tidies(words: readonly string[]): boolean {
  const { name, rest } = program(words);
  return REMOVES.test(name) || /^(?:kill|pkill|killall)$/.test(name) || (/^(?:docker|docker-compose|podman)$/.test(name) && /^(?:compose |container )?(?:down|stop|rm|kill)\b/.test(named(rest).join(" ")));
}
/** Whether the lines on the way to a command say nothing against it: no name that hands something on, and no program around that nobody knows. */
export const plain = (lines: readonly string[]): boolean => !lines.some(namesOut) && lines.flatMap((line) => directCommands(line)).every(({ words }) => known(words));
/** What can find nothing wrong with the code: it tidies up, or hands on what was checked. No new failure hides in it. */
export function findsNothing(words: readonly string[]): boolean {
  const { name, rest } = program(words);
  return tidies(words) || PUTS.test(name) || /^(?:open|osascript|echo|printf|true)$/.test(name) || (name === "git" && !LOOKS.has(gitVerb(rest))) || (manages(name) && /^(?:publish|version|login)$/.test(rest[0] ?? ""));
}
/** `docker run web npm test` starts a script of the project somewhere else. Each program around a package manager has to be known. */
export function known(words: readonly string[]): boolean {
  const { name, rest } = program(words), starts = (word: string): boolean => manages(word) || RUNS_SCRIPTS.test(word);
  // `env -C ../web npm run clean` starts the script of another folder than the one that was read.
  return starts(name) ? !words.slice(0, words.map(starts).lastIndexOf(true)).some((word) => /^(?:-C|--chdir|--cwd|--dir|--directory)(?:=|$)/.test(word)) : !rest.some(starts);
}
