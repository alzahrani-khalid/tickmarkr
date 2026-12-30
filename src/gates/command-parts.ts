import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { shq } from "../adapters/types.js";
import { gitSync } from "../run/git.js";
import { asSettings, secretsOf } from "../run/local-secrets.js";
import { redactGateOutput, secretsIn } from "./baseline.js";
import { checks, findsNothing, guards, moves, plain, prepares, real, tidies } from "./known-programs.js";
import { program, RUNS_SCRIPTS, withoutAssigns } from "./program-words.js";
import type { StoppedEarly } from "./stopped-early.js";
import { commandsOf, directCommands, directParts, shellTokens, type ScriptLine } from "./test-manifest.js";

/** They change the shell that all parts share, so such a line runs as it is written. */
const SHELL = /^(?:exec|exit|return|set|trap|shift)$/;
const MOST = 6_000;
const idles = (line: string, folder: string): boolean => {
  const run = commandsOf(line, folder, false, [], true, { left: MOST });
  return run.length > 0 && run.every(({ words }) => findsNothing(words));
};

/** npm-run-all, or its short names, also behind npx or `pnpm exec`. It stops at a failed script as well, or ends the others. It has an
 * option against that. */
const runsAll = (part: string): boolean => { const all = directCommands(part), { name, sure } = program(all[0]?.words ?? []); return all.length === 1 && RUNS_SCRIPTS.test(name) && sure; };
const NAMED = /(?<=^|[\s/])(?:run-[sp]|npm-run-all2?)(?=\s)/g;
/** Whether it stops, and the option can be put behind its name. Of other patterns, such as `task:?(a)`, tickmarkr reads nothing. */
const stops = (part: string): boolean => runsAll(part) && !program(directCommands(part)[0]!.words).rest.some((word) => word === "-c" || word === "--continue-on-error");
const canGoOn = (part: string): boolean => stops(part) && (part.match(NAMED) ?? []).length === 1 && program(directCommands(part)[0]!.words).rest.every((word) => /^[\w:*.@/{}, -]+$/.test(word));
/** A line that a shell runs for the command: the command itself, or a script on the way. Most have one part. */
interface Line {
  line: string;
  folder: string;
  /** The words that a script gets besides its own. */
  rest: string[];
  /** What npm starts when this script is done, and not when it failed: the script itself behind its `pre` script. */
  behind?: string;
  parts: string[];
  /** The folder that each part runs in. */
  dirs: string[];
  /** It never runs behind a failed part. */
  out: boolean[];
  /** Neither does it, but what stands behind it does. */
  skip: boolean[];
  /** Nothing runs behind it when it fails. */
  guard: boolean[];
  /** npm-run-all stops at a failure of these scripts, and nobody told it otherwise. One stands here as often as it starts. */
  starts: string[][];
  /** Nobody misses it when it did not run. */
  idle: boolean[];
  /** More than one thing can fail here, so an earlier failure can hide a later one. */
  chain: boolean;
  /** A script around it lets it fail: `npm run format || true`. */
  soft: boolean;
}
/** The project lets it fail, whatever it finds: `npm run format || true`. */
const ALWAYS_GOOD = /(?:\|\||;)\s*(?:true|:|exit 0|echo(?: (?:"[^"]*"|'[^']*'|[^"'&|;<>])*)?)\s*$/;
const place = (line: string, folder: string): string => `${real(folder)}\0${line}`;

/** The command and each script that it starts, where one of them is a chain: `a && b`, `run-s a b`, or one with a `pre` script. */
function linesOf(command: string, root: string, env: NodeJS.ProcessEnv, all = false): Line[] {
  const around = (project: string): string[] => withoutHooks(project, env);
  const found = new Map<string, ScriptLine & { rest: string[]; soft: boolean }>();
  for (const { through } of [{ through: [] as ScriptLine[] }, ...commandsOf(command, root, false, [], around)]) {
    let soft = false;
    for (const one of [{ line: command, folder: root } as ScriptLine, ...through]) {
      if (one.line.includes("\0")) continue;
      const at = place(one.line, one.folder), other = found.get(at);
      found.set(at, { ...one, rest: [...new Set([...other?.rest ?? [], ...one.rest ?? []])], soft: soft || other?.soft === true });
      soft ||= shellTokens(one.line).some((token) => /^[&|;]+$/.test(token) && token !== "&&");
    }
  }
  const budget = { left: MOST };
  const lines = [...found.values()].flatMap(({ line, folder, behind, rest, soft, off }): Line[] => {
    const parts = directParts(line) ?? [line], heads = parts.map((part) => directCommands(part)[0]?.words ?? []);
    const odd = heads.some((words, i) => !words.length || SHELL.test(words[0]!) || (words[0] === "[[" && !/\]\]$/.test(parts[i]!)));
    // A line that changes its shell, that another line could grow into, or that is none, runs as it is written, and nothing is noted of it.
    if ((odd && (parts.length > 1 || !heads[0]!.length || SHELL.test(heads[0]![0]!))) || /\\$|<<|\$_(?!\w)|\$\{_\}/.test(line)) return [];
    // The words behind a script's name go to its last part, and can say what that one starts.
    const whole = parts.map((part, i) => i === parts.length - 1 ? [part, ...rest].join(" ") : part);
    const runs = whole.map((_part, i) => commandsOf(whole.slice(0, i + 1).join(" && "), folder, false, off ? [""] : [], around, budget, off));
    for (let i = runs.length - 1; i > 0; i--) runs[i] = runs[i]!.slice(runs[i - 1]!.length); // behind a `cd`, a script is one of that folder
    const dirs: string[] = [];
    for (let i = 0, at = real(folder); i < parts.length; i++) {
      dirs.push(at);
      if (heads[i]![0] === "cd" && heads[i]!.length === 2) at = real(resolve(at, heads[i]![1]!));
    }
    const texts = whole.map((part, i) => [part, ...runs[i]!.flatMap(({ through }) => through.map((script) => script.line))]);
    const safe = whole.map((_part, i) => plain(texts[i]!) && runs[i]!.length > 0 && runs[i]!.every(({ words, folder: there }) => prepares(words) || checks(words, there, root)));
    const guard = whole.map((_part, i) => moves(heads[i]!) || prepares(heads[i]!) || (runs[i]!.length === 1 && guards(runs[i]![0]!.words, runs[i]![0]!.folder)));
    // Behind `cd "$OUT"` nobody can tell where a part runs.
    const blind = heads.findIndex((words) => moves(words) && !prepares(words));
    // npm-run-all cannot be told which of its scripts is a guard. A `cd` in one of them is its own affair.
    const goesOn = parts.map((part, i) => canGoOn(part) && safe[i]! && !runs[i]!.some(({ words, folder: there }) => !["cd", "export"].includes(words[0]!) && guards(words, there)));
    return [{
      line, folder: real(folder), soft, rest, dirs, guard: guard.map((one, i) => one && !runsAll(parts[i]!)), out: safe.map((one, i) => !one || (blind >= 0 && i > blind)), skip: runs.map((run) => run.length > 0 && run.every(({ words }) => tidies(words))), ...(behind === undefined ? {} : { behind }),
      parts: parts.map((part, i) => goesOn[i] ? part.replace(NAMED, "$& --continue-on-error") : part),
      starts: parts.map((part, i) => goesOn[i] || !stops(part) ? [] : [...new Set(runs[i]!.map(({ through }) => through.find((script) => !script.line.includes("\0"))))]
        .flatMap((child) => child && !idles(child.line, child.folder) ? [place(child.line, child.folder)] : [])),
      idle: runs.map((run) => run.length > 0 && run.every(({ words }) => findsNothing(words))),
      chain: parts.length > 1 || behind !== undefined || runsAll(line),
    }];
  });
  // Scripts that start each other thousands of times: nobody can tell what they run.
  return budget.left >= 0 && (all || lines.some(({ chain }) => chain)) ? lines : [];
}

/** A part by its first words. An option can hold a secret. */
function told(part: string): string {
  const all = withoutAssigns(directCommands(part)[0]?.words ?? []).map((word, i) => i ? word : word.replace(/^.*\//, "")), end = all.findIndex((word) => word.startsWith("-"));
  return `\`${all.slice(0, end < 0 ? 3 : Math.min(end, 3)).join(" ")}\``;
}

/** The line as a shell runs it here: one part after another in the same shell. The first failure decides the exit, as before. A program
 * that is missing (126, 127) or was killed ends it at once, with that exit. The log says that the line began (`b`), how each part ended
 * (`r`) or that it was left out (`k`), and what failed and from where on parts stayed out (`s`). A failed guard leaves a mark, so the script that started this one
 * stops as well. */
function script({ line, parts, out, skip, guard, behind }: Line, id: number, dir: string, last: string): string {
  const first = "__tickmarkr_first", now = "__tickmarkr_now", at = "__tickmarkr_at", log = shq(join(dir, "log")), mark = shq(join(dir, "guard"));
  // 126 and 127: it could not start. Above 128: a signal ended it. 255 is an ordinary exit.
  const lost = `[ $${now} -ge 126 ] && [ $${now} -lt 160 ]`;
  const left = (next: number): string => `echo "s ${id} $${at} ${next}" >> ${log}`;
  const end = (next: number): string => `${left(next)}; exit $${first}`;
  // What it prints behind a failure would count as a new one. It still runs, as a later part can need what it writes.
  const quiet = ALWAYS_GOOD.test(line) ? [`if grep -q '^r [0-9]* [0-9]* [1-9]' ${log}; then exec > /dev/null 2>&1; fi`] : [];
  return [`${first}=0; ${at}=0; echo "b ${id}" >> ${log}`, ...quiet, ...parts.flatMap((part, i) => [
    ...(i && out[i] ? [skip[i] ? `if [ $${first} -ne 0 ]; then echo "k ${id} ${i}" >> ${log}; else` : `if [ $${first} -ne 0 ]; then ${end(i)}; fi`] : []),
    // A part such as `. ./.env` can end this shell, and then the mark stays.
    guard[i] ? `echo ${id} > ${mark}` : `: > ${mark}`,
    `${part}${i === parts.length - 1 ? last : ""}`,
    `${now}=$?; echo "r ${id} ${i} $${now} \${__tickmarkr_given:-0}" >> ${log}; if [ $${now} -ne 0 ]; then`,
    `if [ $${first} -eq 0 ]; then ${at}=${i}; fi; if [ $${first} -eq 0 ] || { ${lost}; }; then ${first}=$${now}; fi`,
    ...(i < parts.length - 1 ? [guard[i] ? `${at}=${i}; ${end(i + 1)}` : `if { ${lost}; } || [ -s ${mark} ]; then ${at}=${i}; ${end(i + 1)}; fi`] : []),
    "fi", ...(guard[i] ? [`if [ $${now} -eq 0 ]; then : > ${mark}; fi`] : []), ...(i && out[i] && skip[i] ? ["fi"] : []),
  ]), ...(behind === undefined ? [] : [`if [ $${first} -ne 0 ]; then ${left(parts.length)}; fi`]), `(exit $${first})`].join("\n");
}

/** A setting in a file of npm or pnpm, as they read it: without a comment behind it. */
function own(path: string, setting: RegExp): string | undefined {
  try {
    const text = existsSync(path) ? setting.exec(readFileSync(path, "utf8"))?.[1]?.trim() : undefined;
    const quoted = /^(["'])(.*?)\1\s*(?:[;#].*)?$/.exec(text ?? "")?.[2];
    return quoted ?? text?.replace(path.endsWith(".npmrc") ? /[;#].*$/ : /(?:^|\s)#.*$/, "").trim().replace(/\$\{(\w+)\}/g, (all, name: string) => process.env[name] ?? all);
  } catch { return undefined; }
}
/** The shell that npm and pnpm start a script with. */
const scriptShell = (cwd: string): string => [cwd, homedir()].map((folder) => own(join(folder, ".npmrc"), /^\s*script-shell\s*=\s*(.+)$/m)).find(Boolean)
  || own(join(cwd, "pnpm-workspace.yaml"), /^\s*scriptShell:\s*(.+)$/m) || "/bin/sh";

/** A setting of npm in the environment. npm reads the name in any letters. */
const isSetting = (key: string, name: string): boolean => new RegExp(`^p?npm_config_${name}$`, "i").test(key);
const setting = (env: NodeJS.ProcessEnv, name: string): string | undefined => Object.entries(env).find(([key, value]) => value && isSetting(key, name))?.[1];
/** Which of them run neither `pretest` nor `posttest`: each has a setting of its own for that. */
function withoutHooks(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const rc = (name: string): string | undefined => [cwd, homedir()].map((folder) => own(join(folder, ".npmrc"), new RegExp(`^\\s*${name}\\s*=\\s*(.+)$`, "m"))).find(Boolean);
  const pnpm = setting(env, "enable_pre_post_scripts") ?? rc("enable-pre-post-scripts") ?? own(join(cwd, "pnpm-workspace.yaml"), /^\s*enablePrePostScripts:\s*(\w+)/m);
  return [...((setting(env, "ignore_scripts") ?? rc("ignore-scripts")) === "true" ? ["npm"] : []), ...(pnpm === "false" ? ["pnpm"] : [])];
}

/** The shell for the scripts of this command. Any other line, such as one of an npm that a test starts, runs as it is written. */
function shellFile(lines: readonly Line[], cwd: string, env: NodeJS.ProcessEnv, dir: string): string {
  // The longest first: one line can be the beginning of another.
  const cases = lines.map((one, id) => ({ one, id })).sort((a, b) => b.one.line.length - a.one.line.length).map(({ one, id }) => {
    const [before, after] = script(one, id, dir, "\0").split("\0"), here = `${one.folder} ${one.line}`;
    const more = one.rest.length ? `|${shq(`${here} `)}*` : "";
    return `${shq(here)}${more}) __tickmarkr_known=${shq(one.line)}; __tickmarkr_given=\${__tickmarkr_line#"$__tickmarkr_known"}; __tickmarkr_line=${shq(before!)}"$__tickmarkr_given"${shq(after!)} ;;`;
  });
  // A project further down can have a shell of its own.
  const chosen = setting(env, "script_shell");
  const local = chosen ? "" : `if [ -f .npmrc ]; then
  __tickmarkr_own=$(sed -n 's/^[[:space:]]*script-shell[[:space:]]*=[[:space:]]*//p' .npmrc | tail -n 1 | sed 's/[;#].*//;s/[[:space:]]*$//' | tr -d "\\"'")
  if [ -n "$__tickmarkr_own" ] && command -v "$__tickmarkr_own" > /dev/null; then __tickmarkr_shell=$__tickmarkr_own; fi
fi
`;
  return `#!/bin/sh
# tickmarkr runs the parts of these scripts one by one, to know which of them failed.
__tickmarkr_shell=${shq(chosen ?? scriptShell(cwd))}
${local}[ "$1" = -c ] || exec "$__tickmarkr_shell" "$@"
__tickmarkr_line=$2
__tickmarkr_given=
case "$(pwd -P) $__tickmarkr_line" in
${cases.join("\n")}
esac
# One script can start twice, with other words. A number for them says which one it was.
if [ -n "$__tickmarkr_given" ]; then __tickmarkr_line="__tickmarkr_given=$(printf %s "$__tickmarkr_given" | cksum | cut -d ' ' -f 1)
$__tickmarkr_line"; fi
shift 2
exec "$__tickmarkr_shell" -c "$__tickmarkr_line" "$@"
`;
}

/** `tell`: a text without the secrets that the command and its scripts set. */
export interface WorsePart { line: string; tell(text: string): string }
export interface Parts {
  /** What the shell runs in place of the command, where the command itself is a chain. */
  runs?: string;
  env: NodeJS.ProcessEnv;
  /** Where the command stopped although parts were left that can find something. */
  stopped(): StoppedEarly | undefined;
  /** How each part ended, by a key that names no command. */
  results(): Record<string, number>;
  /** The parts that failed, with the folder of each, and as a person may read them. */
  failed(): { text: string; folder: string; shown?: string }[];
  /** A part that passed at the base and fails now, or that could not run at all. */
  worse(before: Readonly<Record<string, number>>): WorsePart | undefined;
  /** False where the package manager starts its scripts with a shell of its own, as Bun and Yarn 2 do: then nothing is known of the parts. */
  seen(): boolean;
  dispose(): void;
}

/** Beside an old failure that is forgiven where `seen` is false. */
export const UNSEEN_PARTS = "the command is a chain, and its package manager does not say which part failed, so what stands behind that part may not have run";

/**
 * Queue row 647: `eslint . && tsc` stops at its first part, and an old failure there hid what the next one finds. Where the base failed,
 * each part of such a command runs, at the base and on the branch, and is compared. In a package manager's scripts too: npm, pnpm and
 * Yarn 1 start each script with the shell that they are given. Undefined where the command has no such parts. `before`: how the parts
 * ended at the base. Where the branch took one away, what is left of the command is still compared.
 */
export function inParts(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env, before: Readonly<Record<string, number>> = {}): Parts | undefined {
  const shorter = Object.keys(before).length > 0, lines = linesOf(command, cwd, env, shorter);
  if (!lines.length) return undefined;
  const root = real(cwd), direct = lines[0]!.line === command, runsChain = direct && (lines[0]!.chain || shorter);
  let dir: string | undefined, startsScripts = false;
  try {
    dir = mkdtempSync(join(tmpdir(), "tickmarkr-parts-"));
    writeFileSync(join(dir, "log"), "");
    for (const [name, text] of [["sh", shellFile(lines, cwd, env, dir)], ["probe", "#!/bin/sh\nexit 7\n"]] as const) {
      writeFileSync(join(dir, name), text);
      chmodSync(join(dir, name), 0o755);
    }
    // A temporary folder can forbid programs. A package manager could then start no script at all.
    startsScripts = spawnSync(join(dir, "probe"), { cwd: dir, timeout: 10_000 }).status === 7;
  } catch { /* the command runs as it is written, and `seen` says that nothing is known of its parts */ }
  const log = (): string[] => { try { return readFileSync(join(dir!, "log"), "utf8").split("\n"); } catch { return []; } };
  const rows = (kind: string, of = log()): number[][] => of.filter((row) => row.startsWith(`${kind} `)).map((row) => row.split(" ").slice(1).map(Number));
  const shell = startsScripts ? join(dir!, "sh") : undefined;
  /** Each part that ended, in order. The same one can run twice: `cd web && npm run lint && cd .. && npm run lint`. */
  const ended = () => {
    const times = new Map<string, number>();
    return rows("r").map(([id, i, code, given]) => {
      const { dirs, parts } = lines[id!]!, text = createHash("sha256").update(`${relative(root, dirs[i!]!)}\0${parts[i!]!}${given ? `\0${given}` : ""}`).digest("hex").slice(0, 16);
      times.set(text, (times.get(text) ?? 0) + 1);
      return { key: `${text}.${times.get(text)}`, line: lines[id!]!, i: i!, code: code! };
    });
  };
  const tell = (text: string): string => redactGateOutput(text, env, `${command} ${secretsIn([command, ...lines.map(({ line }) => line), ...asSettings(secretsOf(root, gitSync))])}`);
  const never = (left: readonly string[]): string => [...new Set(left.map(told))].join(" and ");
  return {
    ...(runsChain && dir ? { runs: script(lines[0]!, 0, dir, "") } : {}),
    env: shell ? { ...Object.fromEntries(Object.entries(env).filter(([key]) => !isSetting(key, "script_shell"))), npm_config_script_shell: shell, pnpm_config_script_shell: shell } : env,
    seen: () => lines.length === (direct ? 1 : 0) ? rows("b").length > 0 : rows("s").length > 0 || rows("b").some(([id]) => !direct || id !== 0),
    results: () => Object.fromEntries(ended().map(({ key, code }) => [key, code])),
    failed: () => {
      const red = ended().filter(({ line, code }) => code !== 0 && !line.soft), inside = new Set(red.map(({ line }) => place(line.line, line.folder)));
      // `npm run lint` fails for what failed in its script.
      const within = (part: string, folder: string): string[] => commandsOf(part, folder, false, [], true).flatMap(({ through }) => through.map((script) => place(script.line, script.folder)));
      return red.filter(({ line, i }) => !within(line.parts[i]!, line.dirs[i]!).some((one) => inside.has(one)))
        // The words behind the script's name go to its last part, such as a `--quiet` that hides what else fails.
        .map(({ line, i }) => ({ text: i === line.parts.length - 1 ? [line.parts[i]!, ...line.rest].join(" ") : line.parts[i]!, folder: line.dirs[i]!, shown: tell(told(line.parts[i]!)) }));
    },
    worse: (before) => {
      const lost = (code: number): boolean => code >= 126 && code < 160;
      const row = ended().find(({ key, code, line: of }) => !of.soft && (lost(code) || (code !== 0 && before[key] === 0)));
      return row && { line: tell(`${told(row.line.parts[row.i]!)} ${before[row.key] === 0 && !lost(row.code) ? "passed at the base and fails now" : "could not run to its end"} (exit ${row.code})`), tell };
    },
    stopped: () => {
      for (const [id, at, next] of rows("s")) {
        const { parts, idle, behind, folder, soft } = lines[id!]!;
        if (soft) continue;
        const after = behind !== undefined && !idles(behind, folder) ? [behind] : [];
        if (after.length || parts.slice(next).some((_part, i) => !idle[next! + i])) return { line: tell(`${told(parts[at!]!)} failed, so ${never([...parts.slice(next), ...after])} never ran`) };
      }
      // npm-run-all stopped at one of its scripts. The others never began, or were ended. A script that stopped by itself has said so.
      const wholeIn = (of: string[]): number[] => [...[...rows("r", of), ...rows("k", of)].filter(([id, i]) => i === lines[id!]!.parts.length - 1), ...rows("s", of).filter(([id, , next]) => next! < lines[id!]!.parts.length)].map(([id]) => id!);
      const count = (all: readonly string[], one: string): number => all.filter((other) => other === one).length;
      const all = new Map(lines.map((one) => [place(one.line, one.folder), one]));
      const said = log(), whole = wholeIn(said);
      for (const [at, row] of said.entries()) {
        const [id, i, code] = rows("r", [row])[0] ?? [];
        if (id === undefined || lines[id]!.soft) continue;
        // What this very start of it did stands between the end of the part before and its own.
        const own = said.slice(0, at), begin = own.map((other) => new RegExp(`^[brk] ${id}(?: |$)`).test(other)).lastIndexOf(true), during = own.slice(begin + 1);
        const done = wholeIn(during).map((one) => place(lines[one]!.line, lines[one]!.folder));
        const starts = lines[id]!.starts[i!]!;
        const left = code === 0 ? [] : [...new Set(starts)].filter((one) => all.has(one) && count(done, one) < count(starts, one)).map((one) => all.get(one)!);
        // One that was ended in the middle has parts that ran.
        const open = left.flatMap((one) => one.parts.filter((_part, at) => !one.idle[at] && rows("r", during).filter(([line, part]) => lines[line!] === one && part === at).length < count(starts, place(one.line, one.folder))));
        const begun = rows("b", during).some(([line]) => left.includes(lines[line!]!));
        if (open.length) return { line: tell(`${told(lines[id]!.parts[i!]!)} stopped at a failed script, so ${never(open)} never ${begun ? "finished" : "ran"}`) };
      }
      // A shell can end in the middle of a line: where `. ./.env` finds no file, for one.
      const began = rows("b").map(([id]) => id!);
      for (const id of new Set(began)) {
        if (lines[id]!.soft || began.filter((one) => one === id).length <= whole.filter((one) => one === id).length) continue;
        const { parts, idle } = lines[id]!, times = (of: readonly (readonly number[])[], i?: number): number => of.filter((row) => row[0] === id && (i === undefined || row[1] === i)).length;
        const at = parts.findIndex((_part, i) => times([...rows("r"), ...rows("k")], i) < times(rows("b")));
        const left = parts.slice(at + 1).filter((_part, i) => !idle[at + 1 + i]);
        if (at >= 0 && (left.length || !idle[at])) return { line: tell(left.length ? `${told(parts[at]!)} ended the shell, so ${never(left)} never ran` : `${told(parts[at]!)} never finished`) };
      }
      return undefined;
    },
    dispose: () => { if (dir) rmSync(dir, { recursive: true, force: true }); },
  };
}
