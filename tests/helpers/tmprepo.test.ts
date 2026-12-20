import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { stateDirName } from "../../src/graph/graph.js";

const CHILD_ENV = "TICKMARKR_TMPREPO_CHILD";
const CHILD_TEST = "child runner: plant one fixture repository and hold it until released";
const SEED_CHILD_REPORT = "TICKMARKR_TMPREPO_SEED_CHILD_REPORT";
const SEED_CHILD_TEST = "child runner: exercise seed inputs and report repositories for teardown";
const SEED_CHILD_FAILURE = "deliberate failure after creating fixture repositories across a module reset";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";

// The setup file has already relocated TMPDIR. This home is owned by that file's teardown.
const home = mkdtempSync(join(tmpdir(), "git-home-"));
const gitConfig = join(home, "gitconfig");
const xdgGit = join(home, "xdg", "git");
const bin = join(home, "bin");
const gitEntry = join(bin, "git");
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
mkdirSync(xdgGit, { recursive: true });
mkdirSync(bin);
writeFileSync(gitConfig, '[filter "fixture"]\n\tclean = sed s/base/replaced/\n');
writeFileSync(gitEntry, `#!/bin/sh\nexec ${quote(realGit)} "$@"\n`, { mode: 0o755 });

const gitEnv = {
  HOME: home,
  PATH: `${bin}:${process.env.PATH}`,
  XDG_CONFIG_HOME: dirname(xdgGit),
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
};
const beforeGitEnv = new Map(
  [...new Set([...Object.keys(gitEnv), "EMAIL", ...Object.keys(process.env).filter(key => key.startsWith("GIT_"))])]
    .map(key => [key, process.env[key]] as const),
);
for (const key of beforeGitEnv.keys()) delete process.env[key];
Object.assign(process.env, gitEnv);
const {
  captureRepoSeedInputs, CHILD_REPORT_DEADLINE_MS, fixtureGitCommandCount, makeNoRepoDir, makeRepo, makeTestTempDir, quietGitInit,
  readChildReport, recordTmpdirChild, TEST_TEMP_ROOT, TMPDIR_CHILD_ENV, TMPDIR_CHILD_TEST,
} = await import("./tmprepo.js");
captureRepoSeedInputs();
afterAll(() => {
  for (const [key, value] of beforeGitEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("test: a fixture repository whose git call fails by exit or by signal fails with an error carrying four labelled values, the git command, its exit status, its signal and its standard error, the status or signal null and the standard error empty where they do not apply, whether the shared quiet init's call or the repository builder's own call failed, so a helper that rethrows the bare command failure or drops any of the four fails", () => {
  const bin = makeTestTempDir("git-failure-bin-");
  const dir = makeTestTempDir("git-failure-repo-");
  const fakeGit = join(bin, "git");
  const calls = [
    ["init", "-q", "-b", "main"],
    ["config", "gc.auto", "0"],
    ["config", "maintenance.auto", "false"],
    ["config", "user.email", "tickmarkr@test.local"],
    ["config", "user.name", "tickmarkr-test"],
    ["add", "-A"],
    ["commit", "-m", "init", "--no-gpg-sign"],
  ];
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  try {
    for (const args of calls) for (const mode of ["exit", "signal"] as const) for (const stderr of ["", 'fixture git failed: "quoted"\n']) {
      writeFileSync(fakeGit, `#!${process.execPath}\n
if (JSON.stringify(process.argv.slice(2)) === ${JSON.stringify(JSON.stringify(args))}) {
  require('node:fs').writeSync(2, ${JSON.stringify(stderr)});
  ${mode === "exit" ? "process.exit(23);" : "process.kill(process.pid, 'SIGKILL');"}
}
`);
      chmodSync(fakeGit, 0o755);
      const expected = `command: ${JSON.stringify(["git", ...args].join(" "))}, status: ${mode === "exit" ? 23 : null}, signal: ${mode === "signal" ? "SIGKILL" : null}, stderr: ${JSON.stringify(stderr)}`;
      // Exercise the shared init directly as well as every call reached through makeRepo.
      const helpers = [() => makeRepo({ "a.txt": "a\n" })];
      if (calls.indexOf(args) < 3) helpers.push(() => { quietGitInit(dir); return dir; });
      for (const helper of helpers) {
        let failure: unknown;
        try { helper(); } catch (error) { failure = error; }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(expected);
      }
    }
    // A shell would split this into another command; the argv helper passes it as one branch.
    const branch = 'branch with spaces; echo "split"';
    writeFileSync(fakeGit, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(join(bin, "argv.jsonl"))}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
    quietGitInit(dir, branch);
    expect(readFileSync(join(bin, "argv.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      ["init", "-q", "-b", branch], calls[1], calls[2],
    ]);
  } finally { vi.unstubAllEnvs(); }
}, 60_000);

// Runs only inside a child vitest spawned by the parallel-runner test below: plants a fixture
// repository, reports its path + pid, then holds the fixture until the parent releases it.
test.skipIf(!process.env[CHILD_ENV])(CHILD_TEST, async () => {
  const outFile = process.env[CHILD_ENV]!;
  const repo = makeRepo({ "f.txt": "x\n" });
  writeFileSync(outFile, JSON.stringify({ pid: process.pid, repo, root: TEST_TEMP_ROOT }));
  for (let i = 0; i < 300 && !existsSync(`${outFile}.release`); i++) await sleep(100);
}, 60_000);

// OBS-1155: the second, green file of tests/config/tmpdir.test.ts's single-fork child run.
test.skipIf(!process.env[TMPDIR_CHILD_ENV])(TMPDIR_CHILD_TEST, () => { recordTmpdirChild("passing.json"); });

function spawnRunner(outFile: string): Promise<number | null> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST")));
  const child = spawn(
    join("node_modules", ".bin", "vitest"),
    ["run", "--project", "suite", "tests/helpers/tmprepo.test.ts", "-t", CHILD_TEST],
    { cwd: process.cwd(), env: { ...env, [CHILD_ENV]: outFile }, stdio: "ignore" },
  );
  return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
}

type Report = { pid: number; repo: string; root: string };
const waitFor = (file: string) => readChildReport<Report>(file);

describe("child-report reader (OBS-1200)", () => {
  test("test: the tmprepo child-report reader returns a complete report when its writer creates an empty file before delayed JSON completion but fails a permanently malformed report at the existing deadline, so an early parse exception or unbounded wait fails", async () => {
    const dir = makeTestTempDir("tickmarkr-report-");
    const report = { pid: 7, repo: join(dir, "r"), root: dir };

    // the writer's create-then-write schedule: an empty file, then a partial prefix, then the whole report
    const delayed = join(dir, "delayed.json");
    writeFileSync(delayed, "");
    const writer = (async () => {
      await sleep(250);
      writeFileSync(delayed, JSON.stringify(report).slice(0, 12));
      await sleep(250);
      writeFileSync(delayed, JSON.stringify(report));
    })();
    const started = Date.now();
    await expect(readChildReport<Report>(delayed)).resolves.toEqual(report);
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    await writer;

    // a report that never completes fails at the deadline, naming its bytes — never before, never later
    const malformed = join(dir, "malformed.json");
    writeFileSync(malformed, "{ not json");
    const deadline = 700;
    const before = Date.now();
    await expect(readChildReport(malformed, deadline)).rejects.toThrow(/incomplete after 700 ms: "\{ not json"/);
    const elapsed = Date.now() - before;
    expect(elapsed).toBeGreaterThanOrEqual(deadline);
    // ANL-022 §3 T1 #9 (EV, T-F1): no upper ceiling. The long path — the 60 s production default
    // taken instead of the 700 ms argument — fails by the test's own 20 s timeout (L > T), and the
    // rejection naming 700 ms plus the lower bound above stay as the witness.
    expect(CHILD_REPORT_DEADLINE_MS).toBe(60_000); // the production caller keeps the 600 × 100 ms bound
  }, 20_000);
});

describe("battery hygiene: per-runner temp namespaces (OBS-1054)", () => {
  test("test: two vitest runners of one suite file started in parallel each create their fixtures under a namespace root that carries that runner's process id and a nonce, and a deliberate removal of one runner's whole namespace root leaves the other runner's fixture repository and its .git/objects intact, so a helper whose directories share one flat prefix across runners fails", async () => {
    const scratch = makeTestTempDir("tickmarkr-runners-");
    const outA = join(scratch, "a.json");
    const outB = join(scratch, "b.json");
    const exitA = spawnRunner(outA);
    const exitB = spawnRunner(outB);
    try {
      const [a, b] = await Promise.all([waitFor(outA), waitFor(outB)]);
      expect(a.pid).not.toBe(b.pid);
      for (const r of [a, b]) {
        expect(dirname(r.repo)).toBe(r.root); // the fixture sits directly under the runner's root
        expect(dirname(r.root)).toBe(join(dirname(TEST_TEMP_ROOT))); // shared parent, distinct roots
        expect(basename(r.root)).toMatch(new RegExp(`^${r.pid}-[0-9a-f]{8}$`)); // pid + nonce
      }
      expect(a.root).not.toBe(b.root);
      expect(existsSync(join(b.repo, ".git", "objects"))).toBe(true);
      expect(existsSync(join(a.repo, ".git", "objects"))).toBe(true);

      rmSync(a.root, { recursive: true, force: true }); // wipe runner A wholesale
      expect(existsSync(a.repo)).toBe(false);
      expect(existsSync(b.repo)).toBe(true);
      expect(readdirSync(join(b.repo, ".git", "objects")).length).toBeGreaterThan(0);
      expect(readFileSync(join(b.repo, "f.txt"), "utf8")).toBe("x\n");
    } finally {
      writeFileSync(`${outA}.release`, "");
      writeFileSync(`${outB}.release`, "");
      await Promise.all([exitA, exitB]);
    }
  }, 120_000);

  test("test: reapTestTempDirs removes exactly the directories this runner recorded, proven by an unrecorded sibling directory planted under the same namespace root that survives the reap while every recorded directory is gone, so a teardown that sweeps by prefix or by parent directory fails", async () => {
    const { reapTestTempDirs } = await import("./tmprepo.js");
    const recorded = [makeTestTempDir("tickmarkr-recorded-"), makeTestTempDir("tickmarkr-recorded-")];
    const sibling = join(TEST_TEMP_ROOT, "tickmarkr-recorded-unrecorded");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "keep.txt"), "keep\n");
    try {
      reapTestTempDirs();
      for (const d of recorded) expect(existsSync(d)).toBe(false);
      expect(statSync(sibling).isDirectory()).toBe(true);
      expect(readFileSync(join(sibling, "keep.txt"), "utf8")).toBe("keep\n");
      expect(existsSync(TEST_TEMP_ROOT)).toBe(true);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  });
});

describe("default repository seed (SCOPE-2290 A8)", () => {
  const DEFAULT = { "base.txt": "base\n" };
  const git = (repo: string, ...args: string[]) => execFileSync(realGit, args, { cwd: repo, encoding: "utf8" }).trim();

  test("an explicit file record commits its own enumerable entries even when it inherits the default file", () => {
    const files = Object.assign(Object.create(DEFAULT), { "wanted.txt": "wanted\n" });
    const repo = makeRepo(files);
    expect(git(repo, "ls-files")).toBe("wanted.txt");
    expect(git(repo, "show", "HEAD:wanted.txt")).toBe("wanted");
  });

  test("a repository whose git executable, identity or date input is overridden is made fresh even with the default files", async () => {
    // These inputs are present when the helper is re-imported, before the file builds its seed.
    const wrapper = makeTestTempDir("override-git-");
    const calls = join(wrapper, "calls");
    writeFileSync(join(wrapper, "git"), "#!/bin/sh\necho git >> " + quote(calls) + "\nexec " + quote(realGit) + ' "$@"\n', { mode: 0o755 });
    const config = join(wrapper, "override.gitconfig");
    writeFileSync(config, "[init]\n\tdefaultObjectFormat = sha256\n");
    const overrides = [
      ["PATH", wrapper + ":" + process.env.PATH, "%s", /^init$/],
      ["GIT_AUTHOR_NAME", "inherited-author", "%an", /^inherited-author$/],
      ["GIT_COMMITTER_DATE", "2026-02-02T00:00:00Z", "%cI", /^2026-02-02T00:00:00Z$/],
      ["GIT_CONFIG_GLOBAL", config, "%s", /^init$/],
      ["TZ", "Asia/Tokyo", "%aI", /\+09:00$/],
      ["GIT_INDEX_VERSION", "4", "%s", /^init$/],
    ] as const;
    for (const [key, value, format, expected] of overrides) {
      vi.stubEnv(key, value);
      try {
        vi.resetModules();
        const reloaded = await import("./tmprepo.js");
        for (const _ of [1, 2]) {
          const before = reloaded.fixtureGitCommandCount();
          const repo = reloaded.makeRepo();
          expect(git(repo, "log", "-1", "--format=" + format), key).toMatch(expected);
          if (key === "GIT_CONFIG_GLOBAL") expect(git(repo, "rev-parse", "--show-object-format")).toBe("sha256");
          if (key === "GIT_INDEX_VERSION") expect(readFileSync(join(repo, ".git", "index")).readUInt32BE(4)).toBe(4);
          expect(reloaded.fixtureGitCommandCount() - before, key).toBe(7);
        }
      } finally { vi.unstubAllEnvs(); }
    }
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(14);
  });

  test("a file making three default repositories runs the seed's git commands once", () => {
    const before = fixtureGitCommandCount();
    const repos = [makeRepo(), makeRepo(undefined), makeRepo()];
    expect(fixtureGitCommandCount() - before).toBe(7);
    expect(new Set(repos).size).toBe(3);
    for (const repo of repos) expect(git(repo, "ls-files")).toBe("base.txt");

    for (const files of [DEFAULT, { "base.txt": "other\n" }]) {
      const before = fixtureGitCommandCount();
      expect(git(makeRepo(files), "show", "HEAD:base.txt")).toBe(files["base.txt"].trim());
      expect(fixtureGitCommandCount() - before).toBe(7);
    }
  });

  test("two default repositories made from one seed keep their own refs, index, objects and config", () => {
    const before = fixtureGitCommandCount();
    const [a, b] = [makeRepo(), makeRepo()];
    expect(fixtureGitCommandCount() - before).toBeLessThanOrEqual(7);
    expect(a).not.toBe(b);
    expect(git(a, "rev-parse", "HEAD")).toBe(git(b, "rev-parse", "HEAD"));
    for (const repo of [a, b]) {
      expect(git(repo, "log", "--format=%an <%ae> %s")).toBe("tickmarkr-test <tickmarkr@test.local> init");
      expect(git(repo, "config", "gc.auto")).toBe("0");
      expect(git(repo, "status", "--porcelain")).toBe("");
    }
    writeFileSync(join(a, "only-a.txt"), "a\n");
    git(a, "add", "-A");
    git(a, "commit", "-q", "--no-gpg-sign", "-m", "a only");
    git(a, "config", "fixture.owner", "a");
    git(a, "branch", "side");
    const blob = git(a, "rev-parse", "HEAD:only-a.txt");
    expect(git(b, "rev-parse", "HEAD")).not.toBe(git(a, "rev-parse", "HEAD"));
    expect(git(b, "log", "--format=%s")).toBe("init");
    expect(git(b, "ls-files")).toBe("base.txt");
    expect(() => execFileSync(realGit, ["config", "fixture.owner"], { cwd: b, stdio: "pipe" })).toThrow();
    expect(() => execFileSync(realGit, ["cat-file", "-e", blob], { cwd: b, stdio: "pipe" })).toThrow();
    expect(git(b, "branch", "--list", "side")).toBe("");
  });

  test("a replaced Git executable at the same PATH entry cannot supply the old seed's commit", () => {
    makeRepo();
    const saved = gitEntry + ".original";
    renameSync(gitEntry, saved);
    try {
      writeFileSync(gitEntry, "#!/bin/sh\nGIT_AUTHOR_NAME=wrapper-two exec " + quote(realGit) + ' "$@"\n', { mode: 0o755 });
      for (const _ of [1, 2]) expect(git(makeRepo(), "log", "-1", "--format=%an")).toBe("wrapper-two");
    } finally { renameSync(saved, gitEntry); }
    const before = fixtureGitCommandCount();
    expect(git(makeRepo(), "log", "-1", "--format=%an")).toBe("tickmarkr-test");
    expect(fixtureGitCommandCount() - before).toBe(0);
  });

  test("a seed key tracks arbitrary environment entries and the bytes or absence of each XDG Git input", () => {
    makeRepo();
    const key = "TICKMARKR_FIXTURE_KEY_SAMPLE";
    for (const value of ["", "set"]) {
      vi.stubEnv(key, value);
      try {
        const before = fixtureGitCommandCount();
        expect(git(makeRepo(), "ls-files")).toBe("base.txt");
        expect(fixtureGitCommandCount() - before, "env value " + JSON.stringify(value)).toBe(7);
      } finally { vi.unstubAllEnvs(); }
    }
    for (const [file, bytes, base] of [
      ["config", "", "base"], // an empty file and an absent file have different keys
      ["attributes", "base.txt filter=fixture\n", "replaced"],
      ["ignore", "unrelated.txt\n", "base"],
    ] as const) {
      const path = join(xdgGit, file);
      writeFileSync(path, bytes);
      try {
        const before = fixtureGitCommandCount();
        expect(git(makeRepo(), "show", "HEAD:base.txt")).toBe(base);
        expect(fixtureGitCommandCount() - before, file).toBe(7);
      } finally { rmSync(path); }
    }
    const before = fixtureGitCommandCount();
    expect(git(makeRepo(), "show", "HEAD:base.txt")).toBe("base");
    expect(fixtureGitCommandCount() - before).toBe(0);
  });

  test("adding the default file to the XDG ignore makes both default and explicit builds fail to commit", () => {
    makeRepo();
    const ignore = join(xdgGit, "ignore");
    writeFileSync(ignore, "base.txt\n");
    try {
      for (const files of [undefined, DEFAULT]) expect(() => makeRepo(files)).toThrow(/git commit -m init --no-gpg-sign/);
    } finally { rmSync(ignore); }
  });

  test("changed init-template configuration and its referenced contents reach every fresh repository", () => {
    makeRepo();
    const template = makeTestTempDir("seed-template-");
    mkdirSync(join(template, "info"));
    const exclude = join(template, "info", "exclude");
    const original = readFileSync(gitConfig);
    const config = "[init]\n\ttemplateDir = " + template + "\n";
    for (const path of [gitConfig, join(home, ".gitconfig")]) {
      writeFileSync(path, config);
      if (path !== gitConfig) vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
      try {
        for (const marker of ["first-template\n", "changed-template\n"]) {
          writeFileSync(exclude, marker);
          const repo = makeRepo();
          expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe(marker);
        }
      } finally {
        vi.unstubAllEnvs();
        if (path === gitConfig) writeFileSync(path, original);
        else rmSync(path);
      }
    }
  });

  const childReport = process.env[SEED_CHILD_REPORT];
  test.skipIf(!childReport)(SEED_CHILD_TEST, async () => {
    if (basename(childReport!) === "hooks.json") {
      const hooks = makeTestTempDir("fixture-hooks-");
      const calls = join(hooks, "calls");
      writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho commit >> " + quote(calls) + "\n", { mode: 0o755 });
      writeFileSync(gitConfig, "[core]\n\thooksPath = " + hooks + "\n");
      captureRepoSeedInputs();
      for (const _ of [1, 2, 3]) makeRepo();
      writeFileSync(childReport!, JSON.stringify(readFileSync(calls, "utf8").trim().split("\n")));
      return;
    }

    const systemConfig = join(home, "system.gitconfig");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
    vi.stubEnv("GIT_CONFIG_SYSTEM", systemConfig);
    try {
      captureRepoSeedInputs();
      // The system file is absent when the seed is built. The next import keeps that same seed.
      const first = makeRepo();
      vi.resetModules();
      const reloaded = await import("./tmprepo.js");
      const second = reloaded.makeRepo();
      const callsBeforeChange = reloaded.fixtureGitCommandCount();
      writeFileSync(systemConfig, "[init]\n\tdefaultObjectFormat = sha256\n");
      const fresh = reloaded.makeRepo();
      const paths = readdirSync(TEST_TEMP_ROOT).map(name => join(TEST_TEMP_ROOT, name));
      writeFileSync(childReport!, JSON.stringify({
        paths, root: TEST_TEMP_ROOT, repo: fresh, callsBeforeChange,
        formats: [first, second, fresh].map(repo => git(repo, "rev-parse", "--show-object-format")),
      }));
      if (basename(childReport!) === "failure.json") throw new Error(SEED_CHILD_FAILURE);
    } finally { vi.unstubAllEnvs(); }
  });

  test("seed-time hooks run for each repository and afterAll reaps seeds and copies across module resets", async () => {
    const dir = makeTestTempDir("seed-child-");
    const config = join(dir, "vitest.config.mjs");
    writeFileSync(config, "export default " + JSON.stringify({
      root: process.cwd(), cacheDir: join(dir, "cache"), test: { setupFiles: ["tests/setup.ts"], maxWorkers: 1 },
    }));
    const run = (report: string) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
      const child = spawn(process.execPath, [
        "node_modules/vitest/vitest.mjs", "run", "--config", config, "--configLoader", "runner",
        "tests/helpers/tmprepo.test.ts", "-t", SEED_CHILD_TEST,
      ], {
        env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", [SEED_CHILD_REPORT]: report },
        detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      child.stderr.on("data", chunk => { output += chunk; });
      const timer = setTimeout(() => {
        if (child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
          }
        }
      }, 25_000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("close", code => { clearTimeout(timer); resolve({ code, output }); });
    });

    const hooks = join(dir, "hooks.json");
    const hookRun = await run(hooks);
    expect(hookRun.code, hookRun.output).toBe(0);
    expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual(["commit", "commit", "commit"]);

    for (const [name, code] of [["success.json", 0], ["failure.json", 1]] as const) {
      const report = join(dir, name);
      const result = await run(report);
      expect(result.code, result.output).toBe(code);
      if (code === 1) expect(result.output).toContain(SEED_CHILD_FAILURE);
      const { paths, root, repo, callsBeforeChange, formats } = JSON.parse(readFileSync(report, "utf8"));
      expect(callsBeforeChange).toBe(0);
      expect(formats).toEqual(["sha1", "sha1", "sha256"]);
      expect(paths.filter((path: string) => basename(path).startsWith("tickmarkr-repo-"))).toHaveLength(4);
      for (const path of [...paths, repo, root]) expect(existsSync(path), path).toBe(false);
    }
  }, 90_000);
});

test("test: the no-repository helper fails and names the state folder when an ancestor holds one", () => {
  const root = makeTestTempDir("no-repo-");
  const state = join(root, stateDirName(root));
  const nested = join(root, "a", "b");
  mkdirSync(nested, { recursive: true });
  mkdirSync(state);
  expect(() => makeNoRepoDir(nested)).toThrow(state);
  expect(readdirSync(nested)).toEqual([]);
});
