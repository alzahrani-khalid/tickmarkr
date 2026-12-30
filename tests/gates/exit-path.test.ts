import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { directCommands } from "../../src/gates/test-manifest.js";

const fates = (line: string) => directCommands(line).map(({ fate }) => fate);
const OPERATORS = ["&&", "||", ";", "|"], SETTINGS = ["", "set -e; ", "set -o pipefail; ", "set -eo pipefail; ", "set -e; set +e; "];
const SHAPES: ((a: string, b: string) => string)[] = [(a, b) => `part 0 ${a} part 1 ${b} part 2`, (a, b) => `{ part 0 ${a} part 1; } ${b} part 2`, (a, b) => `(part 0 ${a} part 1) ${b} part 2`,
  (a, b) => `part 0 || (part 1 ${a} exit 1) ${b} part 2`, (a, b) => `part 0 ${a} { part 1 ${b} part 2; }`, (a, b) => `part 0 ${a} (part 1 ${b} part 2)`];

/** Lines of up to six parts, in groups in groups. The same ones each time. */
function random(many: number): string[] {
  let seed = 7919, parts = 0;
  const pick = <T>(from: readonly T[]): T => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return from[(seed >>> 0) % from.length]!; };
  const one = (depth: number): string => {
    const kind = pick(["(", "(", "{", "{", "exit 1", "true", "> /dev/null", "", "", "", "", ""]);
    if (depth && kind === "(") return `( ${list(depth - 1)})`; // two at once would be arithmetic
    if (depth && kind === "{") return `{ ${list(depth - 1)}; }`;
    return parts && (kind === "exit 1" || kind === "true") ? kind : `part ${parts++}${kind.startsWith(">") ? " " + kind : ""}`;
  };
  const list = (depth: number): string => {
    let text = one(depth);
    for (let more = pick([1, 2]); more > 0 && parts < 6; more--) text += ` ${pick(OPERATORS)} ${one(depth)}`;
    return text;
  };
  const lines: string[] = [];
  while (lines.length < many) { parts = 0; const line = pick(SETTINGS) + list(2); if (parts > 1 && parts < 7) lines.push(line); }
  return lines;
}

test("what becomes of a failure is what a real Bash does, in every line of three parts and in random ones", () => {
  const lines = [...SETTINGS.flatMap((first) => OPERATORS.flatMap((a) => OPERATORS.flatMap((b) => SHAPES.map((shape) => first + shape(a, b))))), ...random(160)];
  const ways = lines.map((line) => 1 << (line.match(/part \d/g) ?? []).length);
  // Each part says that it ran, and fails where the bits say so.
  const script = "part() { echo $1 >&3; return $(( (BITS >> $1) & 1 )); }\n" + lines.flatMap((line, at) => [...Array(ways[at]).keys()].map((bits) =>
    `ran=$( ( BITS=${bits}; ${line} ) 3>&1 >/dev/null 2>&1; echo "=$?" ); echo $ran`)).join("\n");
  const { stdout, status } = spawnSync("bash", ["--norc"], { input: script, encoding: "utf8" }); // as an argument it is too long for Linux
  const said = stdout.trim().split("\n");
  expect([status, said.length]).toEqual([0, ways.reduce((sum, one) => sum + one, 0)]);
  const wrong: string[] = [];
  let from = 0;
  lines.forEach((line, at) => {
    const ends = said.slice(from, from += ways[at]!);
    for (const { fate, words } of directCommands(line).filter((one) => /part \d/.test(one.words.join(" ")))) {
      const part = Number(/part (\d)/.exec(words.join(" "))![1]);
      const good = ends.flatMap((one, bits) => one.split("=")[0]!.includes(String(part)) && one.endsWith("=0") ? [(bits >> part) & 1] : []);
      // It can end with 0 although this part ran and failed. Where it never ends with 0 behind this part, there is nothing to hide.
      const hides = good.includes(1);
      if (good.length && hides !== (fate !== undefined)) wrong.push(`${line}: part ${part} is ${fate}, and Bash ${hides ? "hides" : "shows"} it`);
    }
  });
  expect(wrong).toEqual([]);
}, 240_000);

test("every line is read to its end, also one that no shell would run", () => {
  const words = ["jest", "&&", "||", "|", ";", "&", ";;", ";&", ";;&", "|||", "&;", "|&", ">", "2>&1", "<<", "<<<", "&>", "(", ")", "{", "}", "((", "))", "'x y'", '"', "\\", "case $1 in", "a)", "esac", "${DIR}", "exit", "set -e"];
  let seed = 7919;
  const pick = <T>(from: readonly T[]): T => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return from[(seed >>> 0) % from.length]!; };
  for (let n = 0; n < 20_000; n++) fates(Array.from({ length: 1 + (n % 24) }, () => pick(words)).join(pick(["", " "])));
  expect(fates('case "$1" in unit) jest;; *) mocha;; esac')).toHaveLength(3); // without an end until 3.1.2 was tried on the whole suite
}, 60_000);

test("groups in groups take no more time than groups in a row", () => {
  const nested = (open: string, close: string, operator: string): string => `${open} jest ${operator} `.repeat(60) + "jest" + close.repeat(60);
  const lines = [nested("(", " )", ";"), nested("(", " )", "|"), nested("{", "; }", "||"), Array(80).fill("(jest a || jest b) && { mocha | tee log; }").join("; ")];
  const start = performance.now();
  expect(lines.map((line) => directCommands(line).filter(({ words }) => words.some((word) => /^\(?jest$/.test(word))).length)).toEqual([61, 61, 61, 160]);
  expect(performance.now() - start).toBeLessThan(30_000); // about 1 s; with doubled work it would never end
}, 60_000);

test.each<[string, unknown[]]>([
  ["jest || jest --onlyFailures", ["again", undefined]], ["npm test || (sleep 5; npm test)", ["again", "hidden", undefined]],
  // The second try is for the last suite only.
  ["node --test a; node --test b || node --test b", ["hidden", "again", undefined]], ["jest a && jest b || jest b", ["hidden", "again", undefined]],
  ["jest || exit 1", [undefined, undefined]], ["jest || { echo failed; exit 1; }", [undefined, undefined, undefined, undefined]], ["jest || exit 0", ["hidden", undefined]],
  ["jest | cat || exit 1", ["hidden", undefined, undefined]], ["{ jest | tee log; } && echo done", ["hidden", undefined, undefined, undefined]],
  ["set -e; jest -t 'unit|e2e'; echo done", [undefined, undefined, undefined]], ["jest 2> errors | tee log", ["hidden", "file", undefined]], ["jest & wait", ["hidden", undefined]],
  ["jest;", [undefined]], ["{ jest ${DIR} | tee log; } || exit 1", ["hidden", undefined, undefined, undefined]], ["(jest src/{a,b} ; mocha) && nyc report", ["hidden", undefined, undefined]],
  ["jest; code=$?; echo done; exit $code", [undefined, undefined, undefined, undefined]], ["jest || exit $?", [undefined, undefined]], ["jest; jest tests/e2e", ["hidden", undefined]],
  ["set -eo pipefail; { { jest; mocha; }; nyc report; } || echo failed || true", [undefined, "hidden", "hidden", undefined, "hidden", undefined, "hidden", undefined]], ["V=$(git describe) jest", ["unknown"]], ["jest --ci || jest --onlyFailures", ["again", undefined]], ["jest unit || jest e2e", ["hidden", undefined]],
  ["jest || true; jest tests/e2e", ["hidden", "hidden", undefined]], ["jest || true && jest tests/e2e", ["hidden", undefined, undefined]], ["jest || jest --onlyFailures | tee log", ["again", "hidden", undefined]],
  ["jest 2>&1 | tee log > /dev/null", ["hidden", undefined, "file"]], ["jest > log || echo failed > errors", ["hidden", "file", undefined, "file"]],
  ["{ echo start; jest; } 2>&1 | tee log", ["hidden", "hidden", undefined, undefined]], ["set -e; set +e; jest; echo $?", [undefined, "hidden", "hidden", undefined]],
  ["(set -e; jest); mocha; echo done", ["hidden", "hidden", "hidden", undefined]], ["jest -t 'free (at 50)' | tee log", ["hidden", undefined]], ["jest -t 'at (50' && mocha | cat", [undefined, "hidden", undefined]],
])("the fate of each part: %s", (line, expected) => {
  expect(fates(line)).toEqual(expected);
});
