import { resolve } from "node:path";
import { angularWaits } from "./angular-tests.js";
import { redactGateOutput, secretsIn, toldLines } from "./baseline.js";
import { bare } from "./exit-path.js";
import { partsOf } from "./no-tests.js";
import { isWorkspace } from "./package-folders.js";
import { onlyAssigns, program, withoutAssigns } from "./program-words.js";
import { keptByNpm, WATCH_WORD } from "./test-manifest.js";

/** `says`: the part of the test command that waits for changes. `instead`: a command that runs the same tests once, where one is known for sure. */
export interface Watching { says: string; instead?: string }

const ALONE = /^--watch$/, ALSO_ALL = /^--watch(?:All)?$/;
/** Each was started without a terminal, and did not end (v3.1.3). Mocha and AVA as their documentation says. `-w` is the number of workers in Jest. */
const WATCHERS: readonly [runner: RegExp, on: RegExp][] = [
  [/^jest(?: |$)/, ALSO_ALL], [/^react-scripts test(?: |$)/, ALSO_ALL], [/^(?:vitest|_?mocha|ava)(?: |$)/, /^(?:--watch|-w)$/],
  [/^bun (?:.* )?test(?: |$)/, ALONE], [/^deno test(?: |$)/, ALONE], [/^node (?:.* )?--test(?: |$)/, ALONE], [/^ng t(?:est)?(?: |$)/, ALONE],
];
/** They are on the path of every shell. The others are in `node_modules/.bin`. */
const ON_PATH = /^(?:node|npm|npx|pnpm|yarn|bun|bunx|deno|env|nice|time|nohup)$/;
const NODE_TAKES = /^(?:-r|-C|--(?:import|require|loader|experimental-loader|conditions|env-file(?:-if-exists)?|test-(?:reporter(?:-destination)?|name-pattern|skip-pattern|concurrency|timeout|shard|isolation|global-setup)))$/;

/** The last such word decides, and `false` can stand behind it. As in Jest, `--watchAll=false` ends both, and `--watch=false` only its own. */
function asked(words: readonly string[], on: RegExp): boolean {
  let one = false, all = false;
  words.forEach((word, at) => {
    const [name, value] = word.split("=", 2) as [string, string | undefined], no = /^--no-watch(?:All)?$/.test(name);
    if (!no && !on.test(name)) return;
    const watch = !no && (value ?? words[at + 1]) !== "false";
    if (!name.endsWith("All")) one = watch;
    else [one, all] = [watch && one, watch];
  });
  return one || all;
}
/** `pnpm vitest`, `yarn jest` and `bun run mocha` start the program of that name. */
const STARTS_PROGRAMS = /^(?:pnpm|(?:yarn|bun)(?: run)?) (?=(?:vitest|jest|react-scripts|_?mocha|ava|ng)(?: |$))/;
/** Node takes what stands behind the first file for the tests themselves. */
function options(words: readonly string[]): readonly string[] {
  let end = 1;
  while (words[end]?.startsWith("-")) end += NODE_TAKES.test(words[end]!) ? 2 : 1;
  return words.slice(0, end);
}
/** `npm test --workspaces` runs in each workspace. Which packages the others choose is not known for sure: `pnpm -r test`, `pnpm --filter '@app/*' test`. */
const EACH = /(?:^|[\s;&|(])(?:npm|bun) [^;&|]*?(?:--workspaces|--ws|-ws)(?=[\s;&|)]|$)/, CHOOSES = /(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun) (?:[^;&|]*? )?(?:-r|--recursive|--filter|-F|--workspaces?|--ws|-ws|-w|workspaces?)(?=[\s=;&|)]|$)/;
/** The shell puts something in here, so nobody knows whether `--watch=false` is in it. */
const computed = (raw: readonly string[]): boolean => raw.some((word) => /[$`]/.test(word.replace(/'[^']*'|\\./g, "")));
/** Then the words behind are written anew, with other quotes. */
const MOVES = /\s(?:--prefix|--dir|--cwd|-C)(?=[\s=])/;
/** The names of the variables that a line sets. */
const sets = (line: string): string[] => [...line.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)].map(([, name]) => name!);

/** Of the words with a `=`, a suggestion repeats these alone, and only as a whole. Any other can hold a password, under a name and in a spelling that no list has: `DB_PW=x`,
 * `env -S'NODE_ENV=test DB_PW=x'`, `#DB_PW=x`. */
const PLAIN = /^(["']?)(?:NODE_ENV|BABEL_ENV|NODE_OPTIONS|CI|TZ|LANG|LC_ALL|PORT|FORCE_COLOR|NO_COLOR|--(?:no-)?(?:watch|watchAll|workspace|filter|prefix|dir|cwd|package))=(["']?)(?:[\w.,:@*+ -]|\/(?!\/)|(?<=--[\w-]+)=)*\2\1$/;
/** Behind the runner stand its own options, and they are repeated. */
const tells = (word: string, behind: boolean): boolean => word.includes("=") && !(behind && word.startsWith("-"));
const mayHide = (before: readonly string[], behind: readonly string[] = []): boolean => [...before.filter((word) => tells(word, false)), ...behind.filter((word) => tells(word, true))].some((word) => !PLAIN.test(word));

/**
 * v3.1.3: a test command that waits for changes ends only with the time limit, hours later, and then says nothing about the commit.
 * `react-scripts test` does so by itself, unless `CI` is set, and so does `ng test` with Karma. Any other program is left to the time limit.
 */
export function watches(command: string, cwd: string, env: Readonly<Record<string, string | undefined>> = process.env): Watching | undefined {
  const parts = partsOf(command, cwd).filter(({ words }) => words[0] !== "cd"), told = parts.map((part) => waiting(part, parts.length === 1, command, cwd, env)), all = [command, ...parts.flatMap(({ lines }) => lines)];
  const unsure = new Set(parts.map(({ folder }) => folder)).size > 1 && all.some((line) => CHOOSES.test(line)), each = unsure && all.flatMap((line) => line.split(/[;&|\n]+/)).filter((part) => CHOOSES.test(part)).every((part) => EACH.test(part));
  const found = told.find((one, i) => one && (!unsure || resolve(parts[i]!.folder) === resolve(cwd) || (each && isWorkspace(cwd, parts[i]!.folder)))) ?? (told.every(Boolean) ? told[0] : undefined);
  // Of several lines it is not known which one waits.
  if (!found || all.some((line) => /\S[^\S\n]*\n\s*\S/.test(line.replace(/\\\n/g, " ")))) return undefined;
  // A script can set a token, and this is printed and kept.
  const secrets = secretsIn([...toldLines(command, cwd), ...all]), [says, instead] = [found.says, found.instead ?? ""].map((text) => redactGateOutput(text, process.env, secrets));
  return { says: says!, ...(instead && instead === found.instead ? { instead } : {}) };
}
function waiting({ words: written, raw, folder, lines }: ReturnType<typeof partsOf>[number], alone: boolean, command: string, cwd: string, env: Readonly<Record<string, string | undefined>>): Watching | undefined {
  const words = bare(written), started = program(words), manager = STARTS_PROGRAMS.exec([started.name, ...started.rest].join(" "))?.[0].trim().split(" ").length ?? 0;
  const [name, rest] = manager ? [started.rest[manager - 1]!, started.rest.slice(manager)] : [started.name, started.rest];
  // Its own words, and not those of what starts it: `npm exec -w web -- vitest`, `cross-env A=1 jest`. Bun takes options in front of `test`.
  let at = words.length - rest.length - 1;
  const bun = name === "bun" ? words.slice(0, at + 1).map((word) => /(?:^|\/)bun(?:@[^/]*)?$/.test(word)).lastIndexOf(true) : -1;
  if (bun >= 0) at = bun;
  // `npm exec jest --watch`: npm keeps the option here too, and the first `--` always.
  const npms = name !== "npm" && withoutAssigns(words)[0] === "npm", cut = words.indexOf("--"), keeps = (i: number): boolean => npms && (i === cut || (keptByNpm(words, i) && (cut < 0 || i < cut)));
  const all = [name, ...words.slice(at + 1)], last = name === "node" ? at + options(all).length : words.length;
  const own = [name, ...words.slice(at + 1, last).filter((_word, i) => !keeps(at + 1 + i))], on = WATCHERS.find(([runner]) => runner.test(own.join(" ")))?.[1];
  if (on === undefined) return undefined;
  // `vitest --run --watch` runs once.
  const create = name === "react-scripts", angular = name === "ng", sub = name === "vitest" && /^(?:watch|dev)$/.test(own[1] ?? ""), told = asked(own, on);
  const waits = angular ? angularWaits(own.slice(2), own.some((word) => WATCH_WORD.test(word)) ? told : undefined, folder) : !(name === "vitest" && own.includes("--run")) && (sub || told);
  const bySelf = !waits && create && !env.CI && !own.some((word) => word.startsWith("--watchAll")) && ![command, ...lines, words.join(" ")].some((line) => /(?:^|\s)CI=(?!\s|$|["']{2})/.test(line));
  // `vitest --watch "$WATCH"` can end.
  if ((!waits && !bySelf) || computed(bySelf ? raw : raw.slice(Math.max(0, raw.length - words.length + at)))) return undefined;
  if ([command, ...lines].some((line) => MOVES.test(line) || CHOOSES.test(line)) && computed([command, ...lines])) return undefined;

  // No variable is said here.
  const says = bySelf ? `${all.filter((word) => !tells(word, true)).join(" ")} without CI=true` : words.filter((word, i) => !tells(word, i >= at)).join(" ");
  const given = [command, ...lines].flatMap(sets), first = withoutAssigns(command.split(/\s+/))[0] ?? "";
  // The command of the project itself can stay, unless it takes the variable away again.
  if (bySelf && !given.includes("CI") && ON_PATH.test(first) && !/[;&|\n]/.test(command)) return { says, ...(mayHide(command.split(/\s+/)) ? {} : { instead: `CI=true ${command}` }) };
  // What is set on the way here, or runs beside it, would be lost.
  const sure = alone && resolve(folder) === resolve(cwd) && words.join("\0") === written.join("\0") && raw.length === words.length && given.every((one) => (create && one === "CI") || words.some((word) => word.startsWith(`${one}=`)));
  if (!sure || mayHide(raw.slice(0, at), raw.slice(at))) return { says };
  const kept = raw.flatMap((word, i) => {
    if (i < at) return create && words[i]!.startsWith("CI=") ? [] : [word];
    if (i > at && i < last && !keeps(i) && (on.test(words[i]!.split("=")[0]!) || (on.test(words[i - 1]!) && /^(?:true|false)$/.test(words[i]!)))) return [];
    return [sub && i === words.indexOf(own[1]!, at + 1) ? "run" : word];
  });
  // Outside a script nobody finds `jest` by its name: `npx jest`, `env A=1 npx jest`.
  let from = kept.findIndex((word) => !onlyAssigns([word]));
  if (/^(?:env|nice|time|nohup)$/.test(kept[from]!)) from += 1 + kept.slice(from + 1).findIndex((word) => !onlyAssigns([word]));
  if (kept[from]!.startsWith("-") || (angular && npms && cut < 0)) return { says };
  return { says, instead: [...(create ? ["CI=true"] : []), ...kept.slice(0, from), ...(ON_PATH.test(kept[from]!) || kept[from]!.includes("/") ? [] : ["npx"]), ...kept.slice(from), ...(angular ? ["--watch=false"] : [])].join(" ") };
}
/** For a person, with what to do about it. */
export const neverEnds = ({ says, instead }: Watching): string => `the test command waits for changes and never ends by itself (${says}), so it was not started. Name one that runs the tests once${instead ? `: --test '${instead.replaceAll("'", "'\\''")}'. To keep it, set gates.test in .tickmarkr/config.yaml` : ", with --test or with gates.test in .tickmarkr/config.yaml"}`;
