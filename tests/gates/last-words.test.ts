import { expect, test } from "vitest";
import { compareToBaseline, type Baseline } from "../../src/gates/baseline.js";
import { makeRepo } from "../helpers/tmprepo.js";

// Queue row 666 (v3.1.3): the real gate over real commands, with a limit of a few seconds that the entry of the base brings along.
const over = async (files: Record<string, string>, command: string, { gate = "test", entry = {}, selected }: { gate?: "test" | "lint"; entry?: Partial<Baseline["commands"][string]>; selected?: string[] } = {}) =>
  (await compareToBaseline(makeRepo(files), { [gate]: command }, { commands: { [gate]: { exitCode: 0, fingerprints: [], durationMs: 900, ceilingMs: 4_000, ...entry } } }, [gate], selected ? { selected } : {}))[0]!;
const OPEN = { "a.test.js": 'require("node:net").createServer().listen(0);\nrequire("node:test").test("free at 50", () => {});\n' };
const MEANS = "If that says that the tests passed, something that they opened may still be open, such as a server, a connection or a timer: close it when the tests end. Or a step behind the tests takes that long.";

test("tests that pass and leave a server open: the answer shows what was printed last and what that means", async () => {
  const row = await over(OPEN, "node --test --test-reporter spec");
  expect(row).toMatchObject({ pass: false, meta: { kind: "ceiling-kill", infra: true } });
  const [first, before, printed, ...more] = row.details.split("\n");
  expect(first).toMatch(/^ceiling-kill: the command did not end, and was stopped after 4 s \(\d+ms, at a limit of 4000ms\)\. So this gate verified nothing$/);
  expect([before, printed]).toEqual(["Before the commit it ended after 1 s.", "It printed last:"]);
  expect(more).toEqual([expect.stringMatching(/^  .*free at 50/), MEANS]);
}, 60_000);

test("the last six lines of each channel, without colours and without a secret of the script", async () => {
  const script = 'for i in 1 2 3 4 5 6 7 8; do echo "warning $i" >&2; done; echo "9 tests passed"; printf "\\033[32mkey %s\\033[0m\\n" "$API_TOKEN"; sleep 60';
  const row = await over({ "run.sh": script, "package.json": JSON.stringify({ name: "shop", scripts: { check: "API_TOKEN=demoSecret123 bash run.sh" } }) }, "npm run -s check", { gate: "lint" });
  const shown = row.details.split("\n").filter((line) => line.startsWith("  "));
  expect(shown).toEqual(["  9 tests passed", expect.stringMatching(/^  key/), ...[3, 4, 5, 6, 7, 8].map((i) => `  warning ${i}`)]);
  expect(row.details).not.toMatch(/demoSecret123|\x1b|something that they opened/);
}, 60_000);

// `sh` is dash on Debian and Ubuntu, which prints no quotes. So a value over several lines is not known there, and one apostrophe in a value hides the
// commands up to the next one, here `true` (both in the known limits of the spec). Nothing of the password is shown in either.
test.each([["bash", "CERT='one\nZwei456'; true \"$CERT\"; "], ["sh", ""]])("what a script traces with set -x in %s: of a command at most the first word, whatever the password looks like, and the other lines as they are", async (shell, several) => {
  const script = `set -x; key=e; echo '9 tests passed'; export API_TOKEN="Tr33\\$Blossom"; ${several}DB_PASS="Blue'Sky123"; true -u "admin:$DB_PASS"; sleep 60`;
  const { details } = await over({ "run.sh": script }, `${shell} run.sh`);
  expect(details).not.toMatch(/Blue|Sky123|Tr33|Blossom|Zwei456/);
  expect(details.split("\n")).toEqual(expect.arrayContaining(["  9 tests passed", "  + DB_PASS=...", ...(shell === "bash" ? ["  + true ..."] : []), "  + sleep ..."]));
}, 60_000);

test("behind the name of a secret nothing is shown, a count stays, and a trace of zsh is known by its line number", async () => {
  const script = "echo 'pass=9 fail=0'; echo 'url=/a DB_PASS=Demo456 XYZ'; echo 'key=e'; echo '9 tests passed'; echo '+My Project/run.sh:3> true Demo456' >&2; echo '+run.sh:4> DB_PASS=Demo456' >&2; sleep 60";
  const { details } = await over({ "run.sh": script }, "bash run.sh", { gate: "lint" });
  expect(details.split("\n").filter((line) => line.startsWith("  "))).toEqual(["  pass=9 fail=0", "  url=/a DB_PASS=...", "  key=...", "  9 tests passed", "  +My Project/run.sh:3> true ...", "  +run.sh:4> DB_PASS=..."]);
}, 60_000);

test("the words of a program that prints its settings: no password in any of the usual forms, and the counts stay", async () => {
  const env = "export DB_PASS='2026-Spring! Blue' DB_PASSWORD='Blue Sky123'; ";
  const each = async (print: string) => (await over({ "run.sh": `${env}${print}; sleep 60` }, "bash run.sh", { gate: "lint" })).details.split("\n").filter((line) => line.startsWith("  "));
  const [asEnv, asObject, asJson, apart, escaped, counts] = await Promise.all([each("printenv | grep ^DB_ | sort"), each("node -p '({ DB_PASS: process.env.DB_PASS, port: 1 })'"),
    each("node -p 'JSON.stringify({ at: 1, DB_PASSWORD: process.env.DB_PASSWORD })'"), each("node -e 'console.log(\"DB_PASS=\", process.env.DB_PASS)'"), each("node -p 'JSON.stringify(JSON.stringify({ DB_PASS: process.env.DB_PASS }))'"),
    each("echo 'pass=9 fail=0'; echo 'pass = 9 fail = 0'; echo '@shop/auth:test: 9 passed'; echo 'auth: 9 passed'; echo '--- PASS: TestA (0.01s)'")]);
  expect(asEnv).toEqual(["  DB_PASS=...", expect.stringMatching(/^  DB_(PASSWORD=\.\.\.|\[REDACTED\])$/)]);
  expect(asObject).toEqual(["  { DB_PASS: ..."]);
  expect(asJson).toEqual([expect.stringMatching(/^  \{"at":1,"DB_(PASSWORD":\.\.\.|\[REDACTED\])$/)]);
  expect([...apart, ...escaped].join()).not.toMatch(/2026|Spring|Blue/);
  expect(counts).toEqual(["  pass=9 fail=0", "  pass = 9 fail = 0", "  @shop/auth:test: 9 passed", "  auth: 9 passed", "  --- PASS: TestA (0.01s)"]);
}, 60_000);

test("no time before the commit where it was another command or did not end by itself, and nothing printed is said", async () => {
  const files = { "run.sh": "sleep 60" }, rows = await Promise.all([over(files, "bash run.sh", { selected: ["a.test.js"] }), over(files, "bash run.sh", { entry: { exitCode: 137, signalExit: true } }), over(files, "bash run.sh", { entry: { exitCode: 127, missingCommand: true } }), over(files, "bash run.sh", { entry: { exitCode: 1 } })]);
  expect(rows.map(({ details }) => details.split("\n").slice(1))).toEqual([["It printed nothing."], ["It printed nothing."], ["It printed nothing."], ["Before the commit it ended after 1 s.", "It printed nothing."]]);
}, 60_000);
