/**
 * v3.1.2: what becomes of a failure in one part of a command line. `undefined`: the line fails with it. `hidden`: the line can end with 0 all
 * the same, as in `a | tee log`, `a; b`, `a || true`. `again`: only because of it the same command runs once more, and the fate of that one counts: `jest || jest --onlyFailures`.
 * `unknown`: the shell computes something in the line, so nobody can tell from its text. `file`: no command, but the name behind a `>`.
 *
 * The line is run on paper: every command in it may pass or fail, and all the ways in which the line can end are kept.
 */
export type Fate = "hidden" | "unknown" | "again" | "file" | undefined;
const WORST: readonly Fate[] = ["hidden", "unknown", "again", undefined];
/** A script behind a part shares what happens to that part. */
export const worse = (a: Fate, b: Fate): Fate => a === "file" || b === "file" ? "file" : WORST[Math.min(WORST.indexOf(a), WORST.indexOf(b))];

/** Where the words of a command begin and end between the brackets around it. A brace is one only as a word of its own: not in `${DIR}` or `src/{a,b}`. */
function between(words: readonly string[]): [from: number, to: number] {
  let from = 0, to = words.length;
  while (from < to && /^[({]+$/.test(words[from]!)) from++;
  while (to > from && /^[)}]+$/.test(words[to - 1]!)) to--;
  return [from, to];
}
/** Without the brackets of a group: `(sleep 5; npm test)`, `{ jest; }`. */
export function bare(words: readonly string[]): string[] {
  const own = words.slice(...between(words));
  return own.map((word, i) => {
    const opened = i === 0 ? word.replace(/^\(+/, "") : word;
    return i === own.length - 1 ? opened.replace(/\)+$/, "") : opened;
  }).filter(Boolean);
}
/** Without its options, one is the beginning of the other: `jest --ci || jest --onlyFailures`, `npm test || npm test`. Not `jest unit || jest e2e`. */
function sameAgain(a: readonly string[], b: readonly string[]): boolean {
  const [one, other] = [a, b].map((words) => words.filter((word) => !/^-|^\w+=/.test(word)));
  return one!.length > 0 && other!.length > 0 && one!.every((word, i) => i >= other!.length || other![i] === word);
}

/** A command (its number), some that are piped into each other, or a group. `process`: round brackets, so its settings and its `exit` end with it. */
type Node = number | { stages: Node[] } | { list: Chain[]; process: boolean };
const OPERATORS = ["&&", "||", "|", ";", "&"] as const;
type Token = (typeof OPERATORS)[number] | "(" | ")" | "{" | "}";
/** The `;;` of a `case` ends a command as `;` does. */
const operator = (after: string): Token => after === "|&" ? "|" : OPERATORS.find((one) => one === after) ?? ";";
const brackets = (text: string): Token[] => [...text].flatMap((one) => one === "(" || one === ")" || one === "{" || one === "}" ? [one] : []);
/** `a && b || c`. `beside`: with a `&` behind it, so nobody waits for it. */
interface Chain { links: { node: Node; before: string | undefined }[]; beside: boolean }
/** Brackets that do not fit are passed over: a line that no shell would run has no wrong answer. `tokens`: numbers, brackets and the five operators, no other
 * word, since each turn of the loops takes one of them away. */
function read(tokens: readonly (number | Token)[]): Chain[] {
  let i = 0;
  const closes = (): boolean => tokens[i] === ")" || tokens[i] === "}";
  const one = (): Node[] => {
    const token = tokens[i];
    if (typeof token !== "number" && token !== "(" && token !== "{") return [];
    i++;
    if (typeof token === "number") return [token];
    const list = chains();
    if (closes()) i++;
    return [{ list, process: token === "(" }];
  };
  const pipeline = (): Node[] => {
    const stages = one();
    while (tokens[i] === "|") { i++; stages.push(...one()); }
    return stages.length > 1 ? [{ stages }] : stages;
  };
  const chains = (): Chain[] => {
    const all: Chain[] = [];
    while (i < tokens.length && !closes()) {
      const links: Chain["links"] = [];
      for (let before: string | undefined; ; before = String(tokens[i++])) {
        links.push(...pipeline().map((node) => ({ node, before })));
        if (tokens[i] !== "&&" && tokens[i] !== "||") break;
      }
      const beside = tokens[i] === "&";
      if (beside || tokens[i] === ";") i++;
      all.push({ links, beside });
    }
    return all;
  };
  const line = chains();
  while (i < tokens.length) { i++; line.push(...chains()); }
  return line;
}

/** One way in which things stand, as bits: the last command failed; the one that we ask about passed, or failed; the other one ran; the process ended; `set -e`; `pipefail`. */
const FAILED = 1, GOOD = 2, BAD = 4, OTHER = 8, ENDED = 16, ERREXIT = 32, PIPEFAIL = 64;
const MARKS = GOOD | BAD | OTHER, SETTINGS = ERREXIT | PIPEFAIL;
/** `set -e`, `set -euo pipefail`, `set +e`. */
const settingsAfter = (words: readonly string[], now: number): number => words.slice(1).reduce((all, word, i, rest) => {
  const [, sign, letters = ""] = /^([-+])([a-zA-Z]*)$/.exec(word) ?? [], named = letters.endsWith("o") ? rest[i + 1] : undefined;
  const bits = (letters.includes("e") || named === "errexit" ? ERREXIT : 0) | (named === "pipefail" ? PIPEFAIL : 0);
  return sign === "-" ? all | bits : sign === "+" ? all & ~bits : all;
}, now);
/** Every way in which the line can end, when each command may pass or fail. `asked` and `other`: the numbers of two of them, to mark what they did. */
function endings(line: readonly Chain[], commands: readonly (readonly string[])[], asked: number, other = -1): number[] {
  const each = (states: readonly number[], step: (state: number) => readonly number[]): number[] => [...new Set(states.flatMap((state) => state & ENDED ? [state] : step(state)))];
  /** `asleep`: in front of `&&` or `||`, where `set -e` does not look. */
  const after = (state: number, asleep: boolean): number => state & FAILED && state & ERREXIT && !asleep ? state | ENDED : state;
  const command = (at: number, state: number, asleep: boolean): number[] => {
    const words = commands[at]!, [name = "", code] = words, left = /^(?:exit|return)$/.test(name);
    const from = (name === "set" ? settingsAfter(words, state) : state) & ~FAILED | (at === other ? OTHER : 0) | (left ? ENDED : 0);
    // `exit $code` hands on what an earlier part kept.
    const can = left ? [code === undefined || code === "$?" ? state & FAILED : code === "0" ? 0 : FAILED] : at === asked ? [0, FAILED] : name === "false" ? [FAILED] : /^(?:true|:|set)$/.test(name) ? [0] : [0, FAILED];
    return can.map((failed) => after(from | failed | (at !== asked ? 0 : failed ? BAD : GOOD), asleep));
  };
  /** In a process of its own: only what it did and how it ended come back. */
  const apart = (node: Node, state: number, asleep: boolean): number[] => run(node, state, asleep).map((end) => end & (MARKS | FAILED));
  // Each group once for each way in which it can start, or groups in groups would double the work with every bracket.
  const known = new Map<Node, Map<number, number[]>>();
  const run = (node: Node, state: number, asleep: boolean): number[] => {
    if (typeof node === "number") return command(node, state, asleep);
    const at = state * 2 + Number(asleep), before = known.get(node) ?? new Map<number, number[]>(), ends = before.get(at) ?? group(node, state, asleep);
    known.set(node, before.set(at, ends));
    return ends;
  };
  const group = (node: Exclude<Node, number>, state: number, asleep: boolean): number[] => {
    if ("list" in node) return node.process ? each(chains(node.list, state, asleep).map((end) => state & SETTINGS | end & (MARKS | FAILED)), (end) => [after(end, asleep)]) : chains(node.list, state, asleep);
    return node.stages.reduce((ends, stage) => each(ends, (end) => apart(stage, state, asleep).map((own) => end & ~FAILED | own | (state & PIPEFAIL ? end & FAILED : 0))), [state & ~FAILED]).map((end) => after(end, asleep));
  };
  const chain = ({ links, beside }: Chain, state: number, asleep: boolean): number[] => {
    const ends = links.reduce((states, { node, before }, i) => each(states, (now) => before && (before === "&&") === Boolean(now & FAILED) ? [now] : run(node, now, asleep || i < links.length - 1)), [state]);
    return beside ? ends.map((end) => state & SETTINGS | end & MARKS) : ends;
  };
  const chains = (list: readonly Chain[], state: number, asleep: boolean): number[] => list.reduce((states, one) => each(states, (now) => chain(one, now, asleep)), [state]);
  return chains(line, 0, false);
}

/** A second try stands within so many parts. */
const NEAR = 12;
/** `raw`: the words as they are written, since a bracket in quotes is none. `after`: the operator behind the part, undefined behind the last one. A `>` counts as
 * one here, and the name of the file as a part. */
export function fatesOf(line: readonly { words: readonly string[]; raw: readonly string[]; after: string | undefined }[]): Fate[] {
  const isFile = (i: number): boolean => /[<>]/.test(line[i - 1]?.after ?? ""), commands = line.map(({ words }) => bare(words));
  const whole = read(line.flatMap(({ raw, after = "" }, i): (number | Token)[] => {
    const [from, to] = between(raw), first = /^\(+/.exec(raw[from] ?? "")?.[0] ?? "", last = to > from ? /\)+$/.exec(raw[to - 1]!)?.[0] ?? "" : "";
    return [...brackets(raw.slice(0, from).join("") + first), ...(isFile(i) || !commands[i]!.length ? [] : [i]), ...brackets(last + raw.slice(to).join("")), ...(/[<>]/.test(after) || !after ? [] : [operator(after)])];
  }));
  return commands.map((words, i): Fate => {
    if (isFile(i)) return "file";
    const hides = (end: number): boolean => Boolean(end & BAD) && !(end & FAILED);
    if (!words.length || !endings(whole, commands, i).some(hides)) return undefined;
    // A second try runs only because of the failure: not so in `jest || true; jest`.
    const again = commands.slice(i + 1, i + 1 + NEAR).some((other, n) => {
      const k = i + 1 + n;
      if (isFile(k) || !sameAgain(words, other)) return false;
      const ends = endings(whole, commands, i, k);
      return !ends.some((end) => end & GOOD && end & OTHER) && ends.filter(hides).every((end) => end & OTHER);
    });
    return again ? "again" : "hidden";
  });
}
