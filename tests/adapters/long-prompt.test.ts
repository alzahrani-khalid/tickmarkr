import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { cursorAgent } from "../../src/adapters/cursor-agent.js";
import { grok } from "../../src/adapters/grok.js";
import { kimi } from "../../src/adapters/kimi.js";
import { opencode } from "../../src/adapters/opencode.js";
import { pi } from "../../src/adapters/pi.js";
import { adaptersFromCliEntries, allAdapters } from "../../src/adapters/registry.js";
import { renderSeatPermission, type SeatPermission } from "../../src/adapters/seat-permissions.js";
import { PROMPT_ARGV_CEILING_LINUX } from "../../src/adapters/types.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

// v2.58.0, row 70: one argument of a command can have 131072 bytes on Linux. A longer prompt ended with "Argument list too long", before the agent started.
const PLATFORM = process.platform;
const on = (platform: string): void => { Object.defineProperty(process, "platform", { value: platform, configurable: true }); };
afterEach(() => { on(PLATFORM); });

/** Lines, a quote and a dollar sign, and what it ends with. */
const text = (bytes: number): string => { const line = "It's $HOME, `date` and \"more\".\n"; return line.repeat(Math.ceil(bytes / line.length)) + "THE END"; };
function promptOf(bytes: number): string {
  const path = join(makeTestTempDir("{promptFile} of {model}'s-"), "prompt.md");
  writeFileSync(path, text(bytes));
  return path;
}
/** What the agent gets: the command runs with a stand-in of the same name that writes down its arguments and its input. */
function received(command: string): { args: string[]; input: string } {
  const dir = makeTestTempDir("stand-in-"), bin = join(dir, "bin");
  mkdirSync(bin);
  const program = `#!${process.execPath}\nconst fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(join(dir, "got.json"))}, JSON.stringify({ args: process.argv.slice(2), input: fs.readFileSync(0, "utf8") }));\n`;
  for (const name of ["agy", "claude", "cursor-agent", "grok", "kimi", "opencode", "pi", "prime-agent"]) writeFileSync(join(bin, name), program, { mode: 0o755 });
  const ran = spawnSync("bash", ["-c", command], { cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", input: "" });
  expect([ran.status, ran.stderr]).toEqual([0, ""]);
  return JSON.parse(readFileSync(join(dir, "got.json"), "utf8")) as { args: string[]; input: string };
}
const declared = (id: string) => allAdapters().find((adapter) => adapter.id === id)!;
const FORMS: [string, (path: string) => string | null][] = [
  ["claude, resumed", (path) => claudeCode.resumeCommand!("s1", path, "m")],
  ["cursor-agent", (path) => cursorAgent.headlessCommand(path, "m")], ["cursor-agent in a pane", (path) => cursorAgent.interactiveCommand(path, "m")],
  ["grok", (path) => grok.headlessCommand(path, "m")], ["grok in a pane", (path) => grok.interactiveCommand(path, "m")],
  ["kimi", (path) => kimi.headlessCommand(path, "m")], ["kimi, resumed", (path) => kimi.resumeCommand!("s1", path, "m")],
  ["pi", (path) => pi.headlessCommand(path, "m")], ["pi in a pane", (path) => pi.interactiveCommand(path, "m")],
  ["agy", (path) => declared("agy").headlessCommand(path, "m")], ["prime-agent", (path) => declared("prime-agent").headlessCommand(path, "m")],
];

test.each(FORMS)("%s gets a short prompt as it is, and a long one as the file to read", (_name, form) => {
  on("linux");
  const short = promptOf(1_000), long = promptOf(PROMPT_ARGV_CEILING_LINUX + 20_000);
  expect(received(form(short)!).args).toContain(readFileSync(short, "utf8"));
  const { args, input } = received(form(long)!);
  expect(input).toBe("");
  expect(args.filter((arg) => arg.includes(long))).toEqual([expect.stringMatching(/^Your task is in the file .* Read all of it first, .* Then do what it says/s)]);
  expect(Math.max(...args.map((arg) => arg.length))).toBeLessThan(2_000);
  // Elsewhere there is room for it.
  on("darwin");
  expect(form(long)).toContain('"$(cat ');
});

test.each(['"$(cat {promptFile})"', '"$(cat -- {promptFile})"', '"$(< {promptFile})"', '"$(<{promptFile})"', '"$(cat <{promptFile})"', '"$( cat  {promptFile} )"', '"$(cat<{promptFile})"', '"$(cat -- < {promptFile})"'])("a declared CLI gets its prompt as %s says, and a long one as the file to read", (place) => {
  on("linux");
  const [mine] = adaptersFromCliEntries([{ id: "mine", binary: "agy", identity: ".+", vendor: "me",
    drive: { headless: `agy --model {model} --log {promptFile}.log ${place}`, interactive: null, trustDialog: { kind: "none", reason: "a stand-in" } } }]);
  const short = promptOf(1_000), long = promptOf(PROMPT_ARGV_CEILING_LINUX + 20_000);
  expect(received(mine!.headlessCommand(short, "m")).args).toEqual(["--model", "m", "--log", `${short}.log`, readFileSync(short, "utf8")]);
  expect(received(mine!.headlessCommand(long, "m")).args).toEqual(["--model", "m", "--log", `${long}.log`, expect.stringContaining(`in the file ${long}.`)]);
});

test("opencode gets a long prompt through its input, since it reads no file outside of the worktree without a question", () => {
  on("linux");
  const short = promptOf(1_000), long = promptOf(PROMPT_ARGV_CEILING_LINUX + 20_000);
  expect(received(opencode.headlessCommand(short, "m"))).toEqual({ args: ["run", "-m", "m", readFileSync(short, "utf8")], input: "" });
  expect(received(opencode.headlessCommand(long, "m"))).toEqual({ args: ["run", "-m", "m"], input: readFileSync(long, "utf8") });
  expect([opencode.interactiveCommand(short, "m"), opencode.interactiveCommand(long, "m")]).toEqual([expect.stringContaining("--prompt"), null]);
  expect(opencode.interactiveCommand("not written yet", "m", undefined, { cwd: "/", branch: "", repoRoot: "/", promptBytes: PROMPT_ARGV_CEILING_LINUX + 1 })).toBeNull();
});

test("a confined agy may read the long prompt, and nothing beside it", () => {
  on("linux");
  const profile = { state: "confined", requirement: "R", argv: ["agy", "--add-dir", "@CWD@", "--sandbox", "-p", "@PROMPT@"] } as unknown as SeatPermission;
  const command = (promptFile: string): string => renderSeatPermission(profile, () => "", { cwd: "/work", promptFile, model: "m" });
  const short = promptOf(1_000), long = promptOf(PROMPT_ARGV_CEILING_LINUX + 20_000);
  expect(received(command(short)).args).toEqual(["--add-dir", "/work", "--sandbox", "-p", readFileSync(short, "utf8")]);
  const { args } = received(command(long)), folder = args[1]!;
  expect(args).toEqual(["--add-dir", folder, "--add-dir", "/work", "--sandbox", "-p", expect.stringContaining(join(folder, "prompt.md"))]);
  expect([dirname(folder), readFileSync(join(folder, "prompt.md"), "utf8")]).toEqual([dirname(long), readFileSync(long, "utf8")]);
});
