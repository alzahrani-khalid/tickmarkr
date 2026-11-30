import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { agentShellCommand } from "../../src/drivers/agent-env.js";
import { parseOwnGitArgv, resetSpawnForTests, setSpawnForTests, shell, shGit, type ShellOptions } from "../../src/run/git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (["BASH_ENV", "ENV", "BASHOPTS", "SHELLOPTS"].includes(key) || key.startsWith("BASH_FUNC_")) vi.stubEnv(key, undefined);
  }
});
afterEach(() => { resetSpawnForTests(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** The table observes even NUL at the spawn boundary, before Node validates the arguments.
 * The integration cases also record which executable emitted spawn. */
function recordSpawns(standIn = false) {
  const attempts: string[][] = [], started: string[] = [];
  setSpawnForTests(((file: string, args: string[], options: SpawnOptions) => {
    attempts.push([file, ...args]);
    if (standIn) {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => { child.emit("spawn"); child.emit("close", 0, null); });
      return child;
    }
    const child = spawn(file, args, options);
    child.once("spawn", () => started.push(file));
    return child;
  }) as typeof spawn);
  return { attempts, started };
}

const separators = ["\0", "\n", "\r", "\u2028", "\u2029"];
const forbidden = [...separators, "\ud800", "\udfff"];

test("shq-quoted arbitrary byte strings parse back byte-equal through the own-git argv parser or are refused", () => {
  const alphabet = [...Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)), "'", "\\", "λ", "🍒", ...forbidden];
  const samples = ["", ...alphabet, "''", "'\\''", "a\\'b", "\ud800\udfff", "\udfff\ud800"];
  let seed = 581;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let n = 0; n < 1024; n++) {
    samples.push(Array.from({ length: next() % 64 }, () => alphabet[next() % alphabet.length]).join(""));
  }
  for (const value of samples) {
    const parsed = parseOwnGitArgv("git " + shq(value));
    const bytes = Buffer.from(value);
    if (bytes.toString() !== value || separators.some(c => value.includes(c))) {
      expect(parsed, JSON.stringify(value)).toBeUndefined();
    } else {
      expect(parsed, JSON.stringify(value)).toHaveLength(1);
      expect(Buffer.from(parsed![0]!)).toEqual(bytes);
    }
  }
});

test("the own-git argv closed table sends each refused class to bash with its original bytes and only its accepted cells to a direct git argv", async () => {
  vi.stubEnv("PATH", "/bin:/usr/bin");
  const cwd = makeTestTempDir("git-grammar-");
  const { attempts } = recordSpawns(true);
  const accepted: [string, string[]][] = [
    ["git", []], ["git Az0._/:=@^+-", ["Az0._/:=@^+-"]], ["git ''", [""]],
    ["git 'two words'", ["two words"]], ["git 'a'\\''b'", ["a'b"]],
    ["git show 'a\tb' '$(echo *)' '~' k=v", ["show", "a\tb", "$(echo *)", "~", "k=v"]],
  ];
  for (const [cmd, args] of accepted) {
    await shGit(cmd, cwd);
    expect(attempts.splice(0), cmd).toEqual([["git", ...args]]);
  }
  const refused = [
    "", "Git show", "'git' show", "/usr/bin/git show", "gitfoo", " git show", "git  show", "git show ", "git\tshow",
    "GIT_INDEX_FILE=index git show", "git 'a''b'", "git 'a'b", "git a'b'", "git '", "git 'a'\\'", 'git "a"',
    ...["~", "~/file", "~user", "k=~", "$v", "`id`", "\\x", "*.ts", "?x", "[xy]", "{a,b}", "#x", "a;b", "a|b",
      ">out", "<in", "a&&b", "(x)", "a!", "é", "a\tb"].map(word => "git show " + word),
    ...forbidden.flatMap(c => ["git show" + c, "git " + shq("a" + c + "b")]),
  ];
  for (const cmd of refused) {
    await shGit(cmd, cwd);
    expect(attempts.splice(0), JSON.stringify(cmd)).toEqual([["bash", "-c", cmd]]);
  }

  const cmd = "git status";
  await shell(cmd, cwd, 1000);
  await shell(cmd, cwd, 1000, true);
  const agent: ShellOptions = { agent: true };
  await shGit(cmd, cwd, 1000, {}, agent);
  expect(attempts).toEqual([["bash", "-c", cmd], ["bash", "-lc", cmd], ["bash", "-c", agentShellCommand(cmd)]]);
});

function binDir() {
  const dir = makeTestTempDir("git-argv-bin-");
  symlinkSync("/bin/bash", join(dir, "bash"));
  return dir;
}

test("a sample of admitted commands run both ways hands git the same argv through bash as through the direct path", async () => {
  const dir = binDir();
  vi.stubEnv("PATH", dir);
  writeFileSync(join(dir, "git"), '#!/bin/sh\nif [ "$#" -gt 0 ]; then printf "%s\\0" "$@"; fi\n', { mode: 0o755 });
  const { started } = recordSpawns();
  const samples = [[], ["status", "-z"], ["", " ", "''", "end\\"], ["$HOME", "*.ts", "a;b", "a\tb", "é\u0301", "🍒"]];
  for (const args of samples) {
    const cmd = ["git", ...args.map(s => s === "status" || s === "-z" ? s : shq(s))].join(" ");
    const direct = await shGit(cmd, dir, 10_000, {}, { bytes: true });
    const bash = await shell(cmd, dir, 10_000, false, { bytes: true });
    expect(started.splice(0)).toEqual(["git", "bash"]);
    expect(direct.code, direct.stderr).toBe(0);
    expect(bash.code, bash.stderr).toBe(0);
    expect(direct.stdoutBytes).toEqual(bash.stdoutBytes);
    expect(direct.stdoutBytes).toEqual(Buffer.from(args.map(s => s + "\0").join("")));
  }
});

test("a child environment carrying a bash startup-file variable, an exported function, inherited bash options or an absent or relative PATH entry keeps the own-git command on bash", async () => {
  const dir = binDir();
  const cmd = "git version";
  writeFileSync(join(dir, "git"), "#!/bin/sh\nprintf ran\n", { mode: 0o755 });
  vi.stubEnv("PATH", dir);
  const { attempts } = recordSpawns(true);
  const vars: [string, string | undefined][] = [
    ["BASH_ENV", ""], ["ENV", ""], ["BASH_FUNC_git%%", "() { :; }"], ["BASH_FUNC_any", ""],
    ["SHELLOPTS", ""], ["BASHOPTS", ""], ...[undefined, "", dir + ":", ":" + dir, dir + "::/bin",
      ".", "./bin:/bin", dir + ":relative"].map((path): [string, string | undefined] => ["PATH", path]),
  ];
  for (const [key, value] of vars) {
    const env: NodeJS.ProcessEnv = { PATH: dir, [key]: value };
    if (value === undefined) delete env[key];
    const options: ShellOptions = { env };
    await shGit(cmd, dir, 10_000, {}, options);
    expect(attempts.splice(0), key + "=" + value).toEqual([["bash", "-c", cmd]]);
  }

  const { started } = recordSpawns();
  vi.stubEnv("SHELLOPTS", "braceexpand");
  expect(await shGit(cmd, dir)).toMatchObject({ code: 0, stdout: "ran" });
  vi.stubEnv("SHELLOPTS", "noexec");
  expect(await shGit(cmd, dir)).toMatchObject({ code: 0, stdout: "" });
  expect(started).toEqual(["bash", "bash"]);
});

test("a direct-argv own-git child in a linked checkout sees its pinned environment and ref store view, and its recheck refuses a commondir rewritten during its run", async () => {
  const repo = makeRepo();
  const dir = binDir(), linked = join(dir, "linked"), report = join(dir, "pin");
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  execFileSync(realGit, ["worktree", "add", "-q", "-b", "witness", linked], { cwd: repo });
  const common = realpathSync(join(repo, ".git")), gitdir = join(common, "worktrees", "linked");
  const head = execFileSync(realGit, ["rev-parse", "HEAD"], { cwd: linked, encoding: "utf8" }).trim();
  // Emulate a pin-capable git even on hosts whose installed git predates the files:// backend.
  writeFileSync(join(dir, "git"), `#!/bin/sh
set -eu
case "$1" in
  symbolic-ref) if [ "$2" = refs/tickmarkr/ref-pin-probe ]; then printf '%s\\n' refs/tickmarkr/ref-pin-honoured; exit 0; fi ;;
  inspect)
    view=\${GIT_REFERENCE_BACKEND#files://}
    test -f "$view/HEAD.lock"
    {
      printf '%s\\n' "$GIT_DIR" "$GIT_COMMON_DIR" "$GIT_WORK_TREE" "$GIT_CONFIG_PARAMETERS" "$view"
      readlink "$view/refs"
      cat "$view/refs/heads/witness"
    } > ${shq(report)}
    if [ "$2" = rewrite ]; then
      printf '%s\\n' "$GIT_COMMON_DIR" > "$GIT_DIR/new-commondir"
      mv "$GIT_DIR/new-commondir" "$GIT_DIR/commondir"
    fi
    printf '%s' "$view"
    exit 0 ;;
esac
exec ${shq(realGit)} "$@"
`, { mode: 0o755 });
  vi.stubEnv("PATH", dir + ":/usr/bin:/bin");
  const { started } = recordSpawns();
  for (const mode of ["bash", "direct", "rewrite"]) {
    vi.stubEnv("SHELLOPTS", mode === "bash" ? "braceexpand" : undefined);
    const run = shGit("git inspect " + mode, linked, 10_000);
    if (mode === "rewrite") await expect(run).rejects.toMatchObject({ name: "GitTrustRefusal", path: join(gitdir, "commondir") });
    else expect(await run).toMatchObject({ code: 0, stdout: common });
    expect(started.splice(0)).toEqual([mode === "bash" ? "bash" : "git"]);
    const [gitDir, commonDir, workTree, config, view, refs, pinnedHead] = readFileSync(report, "utf8").trimEnd().split("\n");
    expect([gitDir, commonDir, workTree, refs, pinnedHead]).toEqual([gitdir, common, realpathSync(linked), join(common, "refs"), head]);
    expect(config).toContain("'core.fsmonitor=false' 'core.hooksPath=/dev/null' 'gc.auto=0' 'maintenance.auto=false'");
    expect(existsSync(view!)).toBe(false);
  }
});

test("a missing or non-executable git falls back to bash once before start, and a started direct child that times out is killed with its process group in its single run", async () => {
  const dir = binDir(), git = join(dir, "git"), cmd = "git probe";
  vi.stubEnv("PATH", dir);
  const { attempts, started } = recordSpawns();
  for (const code of [127, 126]) {
    if (code === 126) writeFileSync(git, "not executable", { mode: 0o644 });
    const baseline = await shell(cmd, dir, 10_000);
    expect(baseline.code).toBe(code);
    const own = await shGit(cmd, dir, 10_000);
    expect(own).toMatchObject({ code, stderr: baseline.stderr });
    expect(attempts.splice(0)).toEqual([["bash", "-c", cmd], ["git", "probe"], ["bash", "-c", cmd]]);
    expect(started.splice(0)).toEqual(["bash", "bash"]);
  }

  const slow = binDir();
  vi.stubEnv("PATH", slow);
  writeFileSync(join(slow, "git"), '#!/bin/sh\n[ "$1" = fail ] && exit 127\n/bin/sleep 5 &\nprintf "%s %s\\n" "$$" "$!"\nwait\n', { mode: 0o755 });
  expect((await shGit("git fail", slow, 10_000)).code).toBe(127);
  expect(attempts.splice(0)).toEqual([["git", "fail"]]);
  expect(started.splice(0)).toEqual(["git"]);
  const kill = vi.spyOn(process, "kill");
  let leader: number | undefined;
  // Advance the production ceiling only once the real child has started its descendant.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const options: ShellOptions = {
    onSpawn: pid => { leader = pid; },
    onOutput: () => vi.advanceTimersByTime(1000),
  };
  try {
    const result = await shGit(cmd, slow, 1000, {}, options);
    expect(result).toMatchObject({ timedOut: true, signalExit: true });
    expect(result.stdout.trim()).toMatch(new RegExp(`^${leader} [0-9]+$`));
    const groupKill = kill.mock.calls.findIndex(([pid, signal]) => pid === -leader! && signal === "SIGKILL");
    expect(kill.mock.results[groupKill]).toMatchObject({ type: "return", value: true });
    expect(attempts).toEqual([["git", "probe"]]);
    expect(started).toEqual(["git"]);
  } finally {
    vi.useRealTimers();
    if (leader) {
      try { process.kill(-leader, "SIGKILL"); } catch (e) { expect((e as NodeJS.ErrnoException).code).toBe("ESRCH"); }
    }
  }
});
