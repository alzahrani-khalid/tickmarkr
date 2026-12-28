import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { dispatch } from "../../src/cli/index.js";
import { didYouMean } from "../../src/cli/nearest.js";
import { defaultBase, repositoryGap } from "../../src/cli/repository-gap.js";
import { verify } from "../../src/cli/commands/verify.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

// v2.50.0: what a person meets in the first hour names their mistake and the next step, not Git's or Node's inner words.
afterEach(() => { vi.restoreAllMocks(); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" });
function repository(branch: string, commits = 1) {
  const dir = makeTestTempDir("first-hour-");
  git(dir, "init", "-q", "-b", branch);
  for (let i = 0; i < commits; i++) { writeFileSync(join(dir, "a.txt"), String(i)); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", `c${i}`); }
  return dir;
}

describe("a mistyped word", () => {
  test("as a command is named, with the command it most likely meant", async () => {
    expect(await dispatch("staus", [])).toEqual({ code: 1, out: 'tickmarkr: unknown command "staus" — did you mean status or stats?\nusage: tickmarkr <command>. tickmarkr --help lists the commands.' });
    const far = await dispatch("deploy", []);
    expect(far).toMatchObject({ code: 1 });
    expect(far.out).toContain('unknown command "deploy"\n');
  });
  test("as an option is named, with the option it most likely meant and no advice about dashes", async () => {
    expect(await dispatch("run", ["--concurency", "3"])).toEqual({ code: 1, out: "tickmarkr run: Unknown option '--concurency' — did you mean --concurrency? tickmarkr run --help lists the options." });
    expect((await dispatch("run", ["--zzz"])).out).toBe("tickmarkr run: Unknown option '--zzz'. tickmarkr run --help lists the options.");
  });
  test.each([["veryfi", "verify"], ["plna", "plan"], ["Status", "status"], ["ru", "run"], ["satus", "status"], ["x", undefined], ["deploy", undefined], ["", undefined]])("%s means %s", (typed, meant) => {
    expect(didYouMean(typed, ["run", "plan", "status", "verify", "resume"])).toBe(meant && ` — did you mean ${meant}?`);
  });
});

describe("verify", () => {
  const check = (dir: string, ...args: string[]) => { vi.spyOn(console, "error").mockImplementation(() => {}); return verify(["--no-review", ...args], dir); };

  test("outside a repository, and in one without a commit, says what is missing", async () => {
    await expect(check(makeTestTempDir("first-hour-none-"))).rejects.toThrow("this folder is not in a Git repository. Run git init, then commit your project. verify checks what a branch adds");
    await expect(check(repository("main", 0))).rejects.toThrow("this repository has no commit yet. Commit your project first. verify checks what a branch adds");
    expect(await repositoryGap(repository("main"))).toBeUndefined();
  });
  test("compares with master where there is no main, and says so", async () => {
    const dir = repository("master");
    expect(await defaultBase(dir)).toBe("master");
    await expect(check(dir)).rejects.toThrow("nothing to verify — HEAD is contained in master");
    expect(vi.mocked(console.error).mock.calls.flat()).toContain("verify: no branch main here; comparing with master (--base names another)");
    await expect(check(dir, "--base", "main")).rejects.toThrow("--base main is not a resolvable ref");
    git(dir, "branch", "main");
    expect(await defaultBase(dir)).toBe("main");
  });
  test("compares with the remote's default branch in a clone that has only the work's branch", async () => {
    const dir = repository("trunk");
    expect(await defaultBase(dir)).toBe("main");
    git(dir, "update-ref", "refs/remotes/origin/develop", "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    expect(await defaultBase(dir)).toBe("origin/develop");
  });
  test("names a criteria file that is not there", async () => {
    const dir = repository("main");
    git(dir, "switch", "-q", "-c", "work");
    writeFileSync(join(dir, "b.txt"), "b"); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "work");
    await expect(check(dir, "--criteria", "none.txt")).rejects.toThrow("--criteria none.txt: no such file");
  });
});
