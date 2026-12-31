import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as registry from "../../src/adapters/registry.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v3.0.0. What `verify --local` needs in a project, told before somebody meets it as a refusal or as INCOMPLETE.

const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const all = (root: string): string[] => readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map((path) => { const at = lstatSync(join(root, path)); return `${path} ${at.mtimeMs} ${at.isFile() ? createHash("sha256").update(readFileSync(join(root, path))).digest("hex") : ""}`; });
const PKG = JSON.stringify({ name: "demo", scripts: { test: "node --test" } });
/** A project on a branch, one commit after main. */
function project(files: Record<string, string> = { "package.json": PKG }): string {
  const repo = makeRepo({ "a.txt": "x\n", ...files });
  git(repo, "switch", "-qc", "change"); put(repo, { "b.txt": "x\n" }); git(repo, "add", "-A"); git(repo, "commit", "-qm", "change");
  return repo;
}
let home = "";
beforeEach(() => { home = makeTestTempDir("local-doctor-"); vi.stubEnv("HOME", home); vi.stubEnv("XDG_CONFIG_HOME", home); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const local = (cwd: string): Promise<string> => doctor(["--local"], cwd, undefined, { globalDir: home });

describe("doctor --local", () => {
  test("a project that is ready says so. Nothing is asked and nothing is written", async () => {
    const probe = vi.spyOn(registry, "probeAll").mockRejectedValue(new Error("asked")), repo = project(), before = all(repo), said = await local(repo);
    for (const line of [/pass|✓/, /commit\s+everything is committed, at [0-9a-f]{7}/, /base\s+compared with main, unless --base names another/, /tests\s+verify runs: npm (?:run (?:-s )?)?test/, /reviewer\s+not probed\. verify --local needs none/, /Ready: tickmarkr verify --local$/]) expect(said).toMatch(line);
    expect(all(repo)).toEqual(before);
    expect(all(home)).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    await expect(doctor(["--local", "--fix"], repo)).rejects.toThrow("--local is a check of its own");
  });

  test("it names what would stop a check or leave it incomplete", async () => {
    const plain = makeTestTempDir("no-repository-");
    expect(await local(plain)).toContain("Run git init, then commit your project");
    const python = project({ "pyproject.toml": "[project]\nname = 'demo'\n" });
    put(python, { "new.txt": "x\n" });
    const said = await local(python);
    expect(said).toMatch(/commit\s+1 file is not committed \(new\.txt\)\. verify checks a commit/);
    expect(said).toContain("tickmarkr verify --test 'pytest'");
    expect(said).toContain("2 to look at.");
    git(python, "clean", "-qfd"); git(python, "switch", "-q", "main");
    expect(await local(python)).toMatch(/base\s+main is this very commit/);
    // v3.1.3: verify would not start it.
    put(python, { ".tickmarkr/config.yaml": "gates: { test: 'jest --watch' }\n" });
    expect(await local(python)).toMatch(/tests\s+the test command waits for changes and never ends by itself \(jest --watch\).*--test 'npx jest'/);
    put(python, { ".tickmarkr/config.yaml": "gates: { noTests: true }\n" });
    expect(await local(python)).toContain("a GREEN here means that nothing ran the code");
    put(python, { ".tickmarkr/config.yaml": "gates: [\n" });
    expect(await local(python)).toMatch(/settings\s+they cannot be read/);
  });

  test("a clone with a part of the history, a missing base and no log of HEAD", async () => {
    const origin = project(), clone = join(makeTestTempDir("shallow-"), "clone");
    execFileSync("git", ["clone", "-q", "--depth", "1", "--branch", "change", `file://${origin}`, clone], { stdio: "pipe" });
    const said = await local(clone);
    expect(said).toContain("git fetch --unshallow");
    expect(said).toMatch(/base\s+/);
    const bare = project(); git(bare, "branch", "-m", "main", "trunk");
    expect(await local(bare)).toContain("there is no branch main. Name the one that the work goes into: --base <branch>");
    git(bare, "config", "core.logAllRefUpdates", "false"); execFileSync("rm", ["-r", join(bare, ".git/logs")]);
    expect(await local(bare)).toContain("git config core.logAllRefUpdates true");
  });

  test("doctor for runs says it first to a person, and leaves the text that a script reads as it was", async () => {
    const repo = project(), tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY"), plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    const full = async (isTTY: boolean) => {
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
      try { return plain(await doctor([], repo, [], { banner: false, globalDir: home })); } finally { if (tty) Object.defineProperty(process.stdout, "isTTY", tty); else delete (process.stdout as { isTTY?: boolean }).isTTY; }
    };
    vi.stubEnv("NO_COLOR", undefined);
    expect(await full(true)).toMatch(/^tickmarkr doctor --local\n/);
    expect(await full(false)).toMatch(/^tickmarkr doctor — capability matrix:/);
  });
});
