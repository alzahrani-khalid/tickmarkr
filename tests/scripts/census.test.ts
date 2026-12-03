import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { readCensusFiles, readCensusOwner, renderCensusTop, type CensusRecord, type CensusSidecar } from "../../scripts/ci/census.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { makeTestTempDir, quietGitInit } from "../helpers/tmprepo.js";

const ROOT = join(import.meta.dirname, "../..");
const VITEST = join(ROOT, "node_modules/vitest/vitest.mjs");
const CLI = ["--import", join(ROOT, "node_modules/tsx/dist/loader.mjs"), "scripts/ci/cli.ts", "census"];
const PASSING = `import { test } from "vitest"; test("probe", () => {});`;

function fixture(files: Record<string, string>): string {
  const tree = realpathSync(makeTestTempDir("census-repo-"));
  for (const directory of ["src", "scripts"]) cpSync(join(ROOT, directory), join(tree, directory), { recursive: true });
  for (const file of ["package.json", "vitest.config.ts", "tests/setup.ts", "tests/helpers/tmprepo.ts"]) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    cpSync(join(ROOT, file), join(tree, file));
  }
  symlinkSync(realpathSync(join(ROOT, "node_modules")), join(tree, "node_modules"), "dir");
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), source);
  }
  return tree;
}

function commitFixture(tree: string): string {
  quietGitInit(tree);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: tree, encoding: "utf8", stdio: "pipe" }).trim();
  writeFileSync(join(tree, "tracked.txt"), "base\n");
  writeFileSync(join(tree, ".gitignore"), "*\n!tracked.txt\n!untracked.txt\n");
  git("add", "tracked.txt");
  git("-c", "user.name=Census Test", "-c", "user.email=census@example.test", "commit", "-qm", "fixture", "--no-gpg-sign");
  return git("rev-parse", "HEAD");
}

async function child(cwd: string, argv: string[], extra: NodeJS.ProcessEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("VITEST") && !key.startsWith("TICKMARKR_CI_") && key !== "TICKMARKR_TEST_CENSUS"));
  // R108 Q2: keep compile-cache writes out of the census fixtures' filesystem observations.
  env.NODE_COMPILE_CACHE = "";
  env.NODE_DISABLE_COMPILE_CACHE = "1";
  const run = await runOwned(process.execPath, argv, {
    cwd, ms: 60_000,
    env: { ...env, VITEST_MAX_FORKS: "2", GIT_CEILING_DIRECTORIES: dirname(cwd), NO_COLOR: "1", FORCE_COLOR: "0", ...extra },
  });
  expect(ownedFailures(run, "census fixture"), run.out + run.err).toEqual([]);
  return run;
}

const snapshot = (directory: string): Record<string, string> => Object.fromEntries(
  readdirSync(directory).sort().map((name) => [name, readFileSync(join(directory, name), "utf8")]),
);

/** Row 602 (R208 am.2, am.3): the fixture's OWN files; no link is ever followed. */
const fixtureListing = (tree: string): string[] => {
  const paths: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(tree, relative), { withFileTypes: true })) {
      const path = relative ? join(relative, entry.name) : entry.name;
      paths.push(path);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk("");
  return paths.sort();
};

test("test: a census run of a fixture file spawning git three times through sync and async calls records three settled git spawns and their summed seconds in a census/1 record naming its head cap and launch load", { timeout: 90_000 }, async () => {
  const file = "tests/git.test.ts";
  const tree = fixture({
    [file]: `import { spawnSync, execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { test, expect } from "vitest";
test("three git calls", async () => {
  const args = ["-c", "alias.census=!sleep 0.12", "census"];
  expect(spawnSync("git", args).status).toBe(0);
  execFileSync("git", args);
  await promisify(execFile)("git", args);
  expect(spawnSync("missing-census-executable").error.code).toBe("ENOENT");
});`,
    "tests/unselected.test.ts": `throw new Error("bounded census ran an unselected file");`,
  });
  const head = commitFixture(tree);
  writeFileSync(join(tree, "tracked.txt"), "changed\n");
  writeFileSync(join(tree, "untracked.txt"), "new\n");
  const directory = makeTestTempDir("census-data-");
  const run = await child(tree, [...CLI, "run", directory, file]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  const record: CensusRecord = JSON.parse(run.out);
  expect(record).toMatchObject({
    schema: "census/1", head, forkCap: 6, cores: availableParallelism(), dirtyPaths: ["tracked.txt", "untracked.txt"],
    nonce: readCensusOwner(directory)?.nonce, load1: expect.any(Number),
  });
  expect(Number.isFinite(record.load1) && record.load1 >= 0).toBe(true);
  expect(record.files).toEqual([expect.objectContaining({
    file, spawns: { git: { count: 3, seconds: expect.any(Number) } },
  })]);
  const row = record.files[0]!;
  expect(row.spawns.git!.seconds).toBeGreaterThanOrEqual(0.36);
  expect(row.spawns.git!.seconds).toBeLessThanOrEqual(row.wallSeconds);
  expect(record.wallSeconds).toBeGreaterThan(row.wallSeconds);
});

async function censusPs(body: string) {
  const file = "tests/ps.test.ts";
  const tree = fixture({
    [file]: `import { execFile, execFileSync, spawn, spawnSync, fork } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { expect, test } from "vitest";
test("ps calls", async () => {
  ${body}
});`,
  });
  commitFixture(tree);
  const directory = makeTestTempDir("census-ps-");
  const run = await child(tree, [...CLI, "run", directory, file]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  const record: CensusRecord = JSON.parse(run.out);
  expect(record.files.map((row) => row.file)).toEqual([file]);
  return { directory, record, row: record.files[0]! };
}

const spawnCount = (count: number) => ({ count, seconds: expect.any(Number) });

test("test: a planted file that runs ps under two allow-listed flag sets shows a per-site row each while program totals stay as before", { timeout: 90_000 }, async () => {
  const { directory, record, row } = await censusPs(`
    expect(spawnSync("ps", ["-o", "pid=", "-A"]).status).toBe(0);
    execFileSync("ps", ["-A", "-o", "comm="]);
    await promisify(execFile)("ps", ["-p", String(process.pid)]);
    expect(await once(spawn("ps", ["-p", String(process.pid)], { stdio: "ignore" }), "exit")).toEqual([0, null]);
  `);
  expect(row.spawns).toEqual({ ps: spawnCount(4) });
  expect(row.sites).toEqual({ "ps -A -o": spawnCount(2), "ps -p": spawnCount(2) });
  expect(row.sites!["ps -A -o"]!.seconds + row.sites!["ps -p"]!.seconds).toBeCloseTo(row.spawns.ps!.seconds, 10);
  const path = join(directory, "record.json");
  writeFileSync(path, JSON.stringify(record));
  const top = await child(ROOT, [...CLI, "top", path, "--limit", "1"]);
  expect(top.exitCode, top.err).toBe(0);
  const [header, totals, blank, siteHeader, ...sites] = top.out.trimEnd().split("\n");
  expect(header).toBe("file\tpid\twall (s)\tcpu (s)\targv0 (count, child s)");
  expect(totals).toContain(`"ps" (4, ${row.spawns.ps!.seconds.toFixed(3)})`);
  expect(blank).toBe("");
  expect(siteHeader).toBe("file\tpid\tsite\tcount\tchild (s)");
  expect(sites).toEqual(["ps -A -o", "ps -p"].map((site) =>
    `"${row.file}"\t${row.pid}\t"${site}"\t2\t${row.sites![site]!.seconds.toFixed(3)}`));
});

test("test: an allow-listed token used as an option value or after a double dash is dropped beside a kept genuine use and ps -t -x keeps only the program", { timeout: 90_000 }, async () => {
  const { row } = await censusPs(`
    spawnSync("ps", ["-A", "-o", "-x"]);
    spawnSync("ps", ["-o", "pid=", "-A", "--", "-x", "private-operand"]);
    spawnSync("ps", ["-x", "-o", "pid=", "-A"]);
    spawnSync("ps", ["-t", "-x"]);
  `);
  expect(row.spawns).toEqual({ ps: spawnCount(4) });
  expect(row.sites).toEqual({ ps: spawnCount(1), "ps -A -o": spawnCount(2), "ps -A -x -o": spawnCount(1) });
});

test("test: a forked child and a shell-form child record no flags while a spawned ps in the same test records its flags", { timeout: 90_000 }, async () => {
  const { row } = await censusPs(`
    await once(fork("-x", { execPath: "ps", execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] }), "exit");
    expect(spawnSync("ps", ["-x"], { shell: true, argv0: "ps", stdio: "ignore" }).status).toBe(0);
    expect(await once(spawn("ps", ["-A"], { stdio: "ignore" }), "exit")).toEqual([0, null]);
  `);
  expect(row.spawns).toEqual({ ps: spawnCount(3) });
  expect(row.sites).toEqual({ ps: spawnCount(2), "ps -A": spawnCount(1) });
});

test("census settles forks that write more than a pipe can hold to stdout or stderr", { timeout: 90_000 }, async () => {
  // The original ps -x fork stalled when its unread stdout filled the pipe on busy hosts.
  const writer = `const { writeSync } = require("node:fs");
const chunk = Buffer.alloc(64 * 1024);
for (let i = 0; i < 64; i++) writeSync(Number(process.argv[1]), chunk);`;
  const { row } = await censusPs(`
    for (const fd of ["1", "2"]) {
      const child = fork(fd, {
        execArgv: ["-e", ${JSON.stringify(writer)}],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      expect(await once(child, "exit")).toEqual([0, null]);
    }
  `);
  expect(row.spawns).toEqual({ [process.execPath]: spawnCount(2) });
  expect(row.sites).toEqual({ [process.execPath]: spawnCount(2) });
});

test("test: a census sidecar written before the site table renders its program totals and no site rows", () => {
  const directory = makeTestTempDir("census-legacy-");
  const nonce = "legacy";
  const row = { file: "tests/old.test.ts", pid: 12, wallSeconds: 1,
    cpu: { user: 100_000, system: 0 }, spawns: { ps: { count: 2, seconds: 0.5 } } };
  writeFileSync(join(directory, "legacy.json"), JSON.stringify({ nonce, ...row }));
  const files = readCensusFiles({ directory, nonce });
  expect(files).toEqual([row]);
  expect(renderCensusTop({ schema: "census/1", files }, 1)).toEqual([
    "file\tpid\twall (s)\tcpu (s)\targv0 (count, child s)",
    '"tests/old.test.ts"\t12\t1.000\t0.100\t"ps" (2, 0.500)',
  ]);
});

test("test: a run with the census variable unset writes no sidecar and starts no extra process", { timeout: 90_000 }, async () => {
  const file = "tests/off.test.ts";
  const tree = fixture({
    "observe.cjs": `if (process.send) {
  const childProcess = require("node:child_process");
  globalThis.originalSpawn = childProcess.spawn;
  // Tinypool's worker bootstrap probes physical cores once before collecting the file.
  const startup = new Set([
    "sysctl -n hw.physicalcpu_max",
    'cat /proc/cpuinfo | grep "physical id" | sort | uniq | wc -l',
    // Tinypool's Linux physical-id probe spawns "sort |uniq" (no space; R210, CI 46419837347).
    'cat /proc/cpuinfo | grep "physical id" | sort |uniq | wc -l',
    'cat /proc/cpuinfo | grep "core id" | sort | uniq | wc -l',
  ]);
  const note = ({ args: [argv0, flag, command] }) => {
    if (argv0 === "/bin/sh" && flag === "-c" && startup.delete(command)) return;
    require("node:fs").appendFileSync(process.env.EXTRA_SPAWN, argv0 + "\\n");
  };
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (...args) {
    note(args[0]);
    return Reflect.apply(spawn, this, args);
  };
  const binding = process.binding("spawn_sync");
  const sync = binding.spawn;
  binding.spawn = function (...args) {
    note(args[0]);
    return Reflect.apply(sync, this, args);
  };
}`,
    [file]: `import { spawn } from "node:child_process";
import { expect, inject, test } from "vitest";
test("off", () => {
  expect(inject("testCensus")).toBeUndefined();
  expect(spawn).toBe(globalThis.originalSpawn);
});`,
  });
  const extraSpawn = join(tree, "extra-spawn");
  const filesBefore = fixtureListing(tree);
  const run = await child(tree, [VITEST, "run", "--configLoader", "runner", "--no-cache", file], {
    EXTRA_SPAWN: extraSpawn, NODE_OPTIONS: `--require ${JSON.stringify(join(tree, "observe.cjs"))}`,
  });
  expect(run.exitCode, run.out + run.err).toBe(0);
  expect(existsSync(extraSpawn), existsSync(extraSpawn) ? readFileSync(extraSpawn, "utf8") : "").toBe(false);
  expect(fixtureListing(tree)).toEqual(filesBefore);
});

// Row 602 (R208 am.2): the census-unset listing compares the fixture's own files only.
function linkedTree(): { tree: string; linked: string } {
  const tree = realpathSync(makeTestTempDir("census-listing-"));
  const linked = realpathSync(makeTestTempDir("census-linked-modules-"));
  writeFileSync(join(tree, "own.txt"), "own\n");
  symlinkSync(linked, join(tree, "node_modules"), "dir");
  return { tree, linked };
}

test("test: a file created under the linked node_modules between the two listings does not fail the census-unset comparison", () => {
  const { tree, linked } = linkedTree();
  const before = fixtureListing(tree);
  mkdirSync(join(linked, ".cache", "node-compile-cache"), { recursive: true });
  writeFileSync(join(linked, ".cache", "node-compile-cache", "entry"), "cache\n");
  expect(fixtureListing(tree)).toEqual(before);
});

test("test: a sidecar written inside the fixture tree between the two listings still fails the census-unset comparison", () => {
  const { tree } = linkedTree();
  const before = fixtureListing(tree);
  writeFileSync(join(tree, "census-sidecar.json"), "{}\n");
  expect(fixtureListing(tree)).not.toEqual(before);
});

test("test: a real directory that replaces the linked node_modules between the two listings and holds a sidecar fails the census-unset comparison", () => {
  const { tree } = linkedTree();
  const before = fixtureListing(tree);
  rmSync(join(tree, "node_modules"));
  mkdirSync(join(tree, "node_modules"));
  writeFileSync(join(tree, "node_modules", "census-sidecar.json"), "{}\n");
  expect(fixtureListing(tree)).not.toEqual(before);
});

test("test: a nested runner started by a census-on test sees no census variable and any sidecar with an absent or foreign nonce is left out", { timeout: 90_000 }, async () => {
  const file = "tests/parent.test.ts";
  const nested = fixture({
    "tests/nested.test.ts": `import { writeFileSync } from "node:fs";
import { expect, inject, test } from "vitest";
test("inner", () => {
  expect(process.env.TICKMARKR_TEST_CENSUS).toBeUndefined();
  expect(inject("testCensus")).toBeUndefined();
  writeFileSync("nested-ran", "yes");
});`,
  });
  const tree = fixture({
    [file]: `import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, inject, test } from "vitest";
test("nested", async () => {
  const census = inject("testCensus");
  expect(census.nonce).toBeTruthy();
  expect(process.env.TICKMARKR_TEST_CENSUS).toBeUndefined();
  await promisify(execFile)(process.execPath, [${JSON.stringify(VITEST)}, "run", "--configLoader", "runner", "tests/nested.test.ts"],
    { cwd: ${JSON.stringify(nested)} });
  const row = { file: "foreign.test.ts", pid: 1, wallSeconds: 1, cpu: { user: 1, system: 0 }, spawns: {} };
  writeFileSync(join(census.directory, "missing.json"), JSON.stringify(row));
  writeFileSync(join(census.directory, "foreign.json"), JSON.stringify({ ...row, nonce: "foreign:" + census.nonce }));
});`,
  });
  commitFixture(tree);
  const directory = makeTestTempDir("census-nested-");
  const run = await child(tree, [...CLI, "run", directory, file]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  expect(readFileSync(join(nested, "nested-ran"), "utf8")).toBe("yes");
  const record: CensusRecord = JSON.parse(run.out);
  expect(record.files.map((row) => row.file)).toEqual([file]);
  const before = snapshot(directory);
  expect(Object.keys(before)).toHaveLength(4); // owner, parent file, and two rejected sidecars
  expect(readCensusFiles({ directory, nonce: record.nonce })).toEqual(record.files);
  expect(snapshot(directory)).toEqual(before);
});

test("test: a second census owner on a directory already owned fails closed before any fork writes", { timeout: 90_000 }, async () => {
  const file = "tests/owner.test.ts";
  const tree = fixture({
    [file]: PASSING,
    "fork.cjs": `if (process.send) require("node:fs").appendFileSync(process.env.FORK_LOG, process.pid + "\\n");`,
  });
  const directory = makeTestTempDir("census-owned-");
  const env = { TICKMARKR_TEST_CENSUS: directory, NODE_OPTIONS: `--require ${JSON.stringify(join(tree, "fork.cjs"))}` };
  const argv = [VITEST, "run", "--configLoader", "runner", file];
  const firstLog = join(tree, "first-forks");
  const first = await child(tree, argv, { ...env, FORK_LOG: firstLog });
  expect(first.exitCode, first.out + first.err).toBe(0);
  const before = snapshot(directory);
  expect(Object.keys(before)).toHaveLength(2);
  expect(readCensusOwner(directory)).toMatchObject({ pid: first.pid, nonce: expect.any(String) });
  const [row] = readCensusFiles({ directory, nonce: readCensusOwner(directory)!.nonce });
  expect(readFileSync(firstLog, "utf8").trim().split("\n")).toContain(String(row!.pid));

  const secondLog = join(tree, "second-forks");
  const second = await child(tree, argv, { ...env, FORK_LOG: secondLog });
  expect(second.exitCode).not.toBe(0);
  expect(second.err).toContain("census directory already owned");
  expect(existsSync(secondLog)).toBe(false);
  expect(snapshot(directory)).toEqual(before);
});

test("test: a file whose test throws and a parallel fork each leave their own closed pid-keyed sidecar", { timeout: 90_000 }, async () => {
  const fail = "tests/throws.test.ts";
  const pass = "tests/parallel.test.ts";
  const probe = (own: string, other: string, body: string) => `import { existsSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { execSync, exec, spawn, fork } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { test, expect } from "vitest";
test("parallel probe", async () => {
  writeFileSync(${JSON.stringify(own)}, String(process.pid));
  while (!existsSync(${JSON.stringify(other)})) await setTimeout(20);
  ${body}
});`;
  const tree = fixture({
    [fail]: probe("fail.pid", "pass.pid", `
      expect(() => execSync("exit 3", { shell: "/bin/bash" })).toThrow();
      await promisify(exec)("exit 0", { shell: "/bin/bash" });
      throw new Error("intentional census fixture failure");`),
    [pass]: probe("pass.pid", "fail.pid", `
      expect(await once(spawn(process.execPath, ["-e", ""], { argv0: "probe-node" }), "exit")).toEqual([0, null]);
      expect(await once(fork("./forked.cjs", { execArgv: [] }), "exit")).toEqual([0, null]);`),
    "forked.cjs": "",
  });
  const directory = makeTestTempDir("census-parallel-");
  const run = await child(tree, [VITEST, "run", "--configLoader", "runner", fail, pass], { TICKMARKR_TEST_CENSUS: directory });
  expect(run.exitCode, run.out + run.err).toBe(1);
  expect(run.err).toContain("intentional census fixture failure");
  const owner = readCensusOwner(directory)!;
  const files = Object.entries(snapshot(directory)).filter(([name]) => name !== "owner.json");
  expect(files).toHaveLength(2);
  const pids = new Map([[fail, Number(readFileSync(join(tree, "fail.pid"), "utf8"))],
    [pass, Number(readFileSync(join(tree, "pass.pid"), "utf8"))]]);
  expect(new Set(pids.values()).size).toBe(2);
  for (const [name, text] of files) {
    const row: CensusSidecar = JSON.parse(text);
    expect(row.nonce).toBe(owner.nonce);
    expect(row.pid).toBe(pids.get(row.file));
    expect(name.startsWith(owner.nonce + "-")).toBe(true);
    expect(name.endsWith(`-${row.pid}.json`)).toBe(true);
    expect(row.wallSeconds).toBeGreaterThan(0);
    expect(row.cpu.user + row.cpu.system).toBeGreaterThan(0);
    expect(row.spawns).toMatchObject(row.file === fail
      ? { "/bin/bash": { count: 2, seconds: expect.any(Number) } }
      : { "probe-node": { count: 1 }, [process.execPath]: { count: 1 } });
  }
});

test("test: census top renders each file's spawn counts and summed child seconds beside its wall and cpu", { timeout: 90_000 }, async () => {
  const path = join(makeTestTempDir("census-top-"), "record.json");
  const row = { pid: 12, cpu: { user: 300_000, system: 25_000 } };
  const record: CensusRecord = {
    schema: "census/1", head: "a".repeat(40), nonce: "top", dirtyPaths: [], forkCap: 6, cores: 8, load1: 1, wallSeconds: 5,
    files: [
      { ...row, file: "tests/second.test.ts", wallSeconds: 2, spawns: { node: { count: 4, seconds: 1 } } },
      { ...row, file: "tests/third.test.ts", wallSeconds: 1, spawns: {} },
      { ...row, file: "tests/first.test.ts", wallSeconds: 4, spawns: { git: { count: 3, seconds: 0.75 }, sh: { count: 2, seconds: 0.5 } } },
    ],
  };
  writeFileSync(path, JSON.stringify(record));
  const run = await child(ROOT, [...CLI, "top", path, "--limit", "2"]);
  expect(run.exitCode, run.err).toBe(0);
  expect(run.out.trim().split("\n")).toEqual([
    "file\tpid\twall (s)\tcpu (s)\targv0 (count, child s)",
    '"tests/first.test.ts"\t12\t4.000\t0.325\t"git" (3, 0.750), "sh" (2, 0.500)',
    '"tests/second.test.ts"\t12\t2.000\t0.325\t"node" (4, 1.000)',
  ]);
});
