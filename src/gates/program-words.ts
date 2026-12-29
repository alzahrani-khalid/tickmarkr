const ASSIGNS = /^[A-Za-z_]\w*=/;
export const manages = (name: string): boolean => /^(?:npm|pnpm|yarn|bun)$/.test(name);
/** These only start the program behind them. Some of their options take a word. */
const HANDS_ON = /^(?:npx|bunx|env|cross-env|cross-env-shell|dotenv|nice|time|nohup|xvfb-run)$|^(?:(?:uv|poetry|pipenv|hatch|rye) run|bundle exec|python[\d.]* -m)$/;
/** They measure the program behind them, or do work of their own. */
const MEASURES = /^(?:nyc|c8)$/, OF_ITS_OWN = /^(?:report|check-coverage|merge|instrument)$/;
const FETCHES = /^(?:exec|x|dlx|npx|bunx)$/;
const TAKES = /^(?:-p|--package|-u|--unset|-n|-e|--extra|--group|--with|--python|--env-file|-C|-F|--filter|--workspace|--prefix|--dir|--cwd)$/;
/** They change neither the folder nor the package. Any other option may. */
const PLAIN = /^(?:--|-y|--yes|--no|--no-install|-q|--quiet|-s|--silent|--if-present|--bun|-p|--package|-u|--unset|-i)$/;

/** Without the options in front, and the words that they take. `sure`: none of them can choose another folder or package. */
function bare(words: readonly string[], npm = false): { behind: string[]; sure: boolean } {
  let next = 0, sure = true;
  for (; words[next]?.startsWith("-") || ASSIGNS.test(words[next] ?? ""); next += TAKES.test(words[next]!) || (npm && words[next] === "-w") ? 2 : 1) sure &&= ASSIGNS.test(words[next]!) || PLAIN.test(words[next]!.split("=")[0]!);
  return { behind: words.slice(next), sure };
}
/** The words of a command without what they set for it: `TZ=UTC tsc`. */
export const withoutAssigns = (words: readonly string[]): string[] => words.slice(Math.max(0, words.findIndex((word) => word !== "!" && !ASSIGNS.test(word))));
export const onlyAssigns = (words: readonly string[]): boolean => words.every((word) => ASSIGNS.test(word));

export interface Program { name: string; rest: string[]; own: boolean; sure: boolean }
/** The program that a command starts in the end, and its words: `npx --yes rimraf@5 dist` is `rimraf dist`. `own`: a file of the project,
 * by its path. A program of a package manager's own, such as `npm ci`, is the manager with the words behind its options. `sure`: it runs
 * in the folder that the command starts in. */
export function program(words: readonly string[], depth = 0): Program {
  const all = depth > 20 ? [] : withoutAssigns(words), path = all[0] ?? "";
  // `node_modules/.bin/tsc` and `eslint@9` are the program's name alone, and `@playwright/test` is a package and not `test`.
  const name = (path.startsWith("@") ? path : path.replace(/^.*\/(?=[^@]*(?:@|$))/, "")).replace(/(?<=.)@.*$/, "");
  /** npx can fetch `name/repo`, and that is no file of the project. */
  const starts = (behind: string[], sure: boolean, fetched: boolean): Program => {
    const found = program(behind, depth + 1);
    return { ...found, own: found.own && (!fetched || behind[0]!.startsWith(".")), sure: found.sure && sure };
  };
  if (manages(name)) {
    const given = bare(all.slice(1), name === "npm"), elsewhere = name === "yarn" && given.behind[0] === "workspace", rest = elsewhere ? given.behind.slice(2) : given.behind;
    const inner = FETCHES.test(rest[0] ?? "") ? bare(rest.slice(1), name === "npm") : undefined, sure = given.sure && !elsewhere;
    return inner?.behind.length ? starts(inner.behind, sure && inner.sure, true) : { name, rest, own: false, sure };
  }
  const { behind, sure } = bare(all.slice(HANDS_ON.test(name) || MEASURES.test(name) ? 1 : HANDS_ON.test(`${name} ${all[1]}`) ? 2 : all.length), true);
  if (behind.length && !(MEASURES.test(name) && OF_ITS_OWN.test(behind[0]!))) return starts(behind, sure, FETCHES.test(name));
  return { name, rest: all.slice(1), own: /^[\w.][\w.-]*\//.test(path) && !/(?:^|\/)(?:node_modules|\.?v?env)\//.test(path), sure: true };
}
export const named = (rest: readonly string[]): string[] => rest.filter((word) => !word.startsWith("-"));

/** npm-run-all, or its short names: it starts scripts of the project. */
export const RUNS_SCRIPTS = /^(?:run-[sp]|npm-run-all2?)$/;

const OWN_WORK = new Set(`install i add remove rm un uninstall update up upgrade link unlink publish pack audit outdated why list ls exec dlx x create init config login logout
  version rebuild prune fetch setup import dedupe self-update ci deploy`.split(/\s+/));
/** Whether `npm word` starts the project's script of that name. Without `run`, npm does so for a few names only, and the others do it
 * for each name that is no work of their own: `npm ci` installs, also beside a script `ci`. */
export const startsScript = (manager: string, word: string): boolean => manager === "npm" ? /^(?:t|tst|test|start|stop|restart)$/.test(word)
  : !OWN_WORK.has(word) || (manager === "yarn" && ["ci", "deploy", "fetch", "prune", "setup", "rebuild"].includes(word));
