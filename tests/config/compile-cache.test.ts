import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const ROOT = join(import.meta.dirname, "../..");
const VITEST = join(ROOT, "node_modules/vitest/vitest.mjs");
const CACHE = "NODE_COMPILE_CACHE";
const DISABLE = "NODE_DISABLE_COMPILE_CACHE";
const defaultCache = (cwd: string) => join(cwd, "node_modules", ".cache", "node-compile-cache", process.version);
const tempDir = () => realpathSync(makeTestTempDir("compile-cache-"));

test("test: every cell of the closed compile cache override table reaches a real node child as the table states", async () => {
  const cwd = tempDir();
  mkdirSync(join(cwd, "node_modules"));
  mkdirSync(join(cwd, "tests"));
  symlinkSync(join(ROOT, "node_modules/vitest"), join(cwd, "node_modules/vitest"), "dir");
  symlinkSync(join(ROOT, "scripts"), join(cwd, "scripts"), "dir");
  writeFileSync(join(cwd, "tests/setup.ts"), "");
  // Report the fork's values and the values inherited by a plain Node child in a different cwd.
  const snapshot = "JSON.stringify([process.env.NODE_COMPILE_CACHE, process.env.NODE_DISABLE_COMPILE_CACHE])";
  writeFileSync(join(cwd, "tests/env.test.ts"), `
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test } from "vitest";
test("report compile cache environment", () => {
  const child = execFileSync(process.execPath, ["-p", ${JSON.stringify(snapshot)}], {
    cwd: "tests", encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
  writeFileSync("env.json", JSON.stringify({
    fork: typeof process.send === "function",
    worker: ${snapshot},
    child: child.trim(),
  }));
});
`);

  const fallback = defaultCache(cwd);
  const custom = join(cwd, "custom cache ");
  const disable = "1";
  const table = [
    [undefined, undefined, fallback],
    [undefined, "", fallback],
    [undefined, disable, undefined],
    ["", undefined, fallback],
    ["", "", fallback],
    ["", disable, ""],
    [custom, undefined, custom],
    [custom, "", custom],
    [custom, disable, custom],
    [undefined, " ", undefined], // a nonempty value is kept byte for byte
  ] as const;
  const args = [VITEST, "run", "--config", join(ROOT, "vitest.config.ts"),
    "--configLoader", "runner", "--no-cache", "--project", "suite", "tests/env.test.ts"];
  const evidence = join(cwd, "env.json");
  for (const [cache, disabled, expectedCache] of table) {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, VITEST_MAX_FORKS: "1", GIT_CEILING_DIRECTORIES: dirname(cwd),
    };
    if (cache !== undefined) env[CACHE] = cache;
    if (disabled !== undefined) env[DISABLE] = disabled;
    rmSync(evidence, { force: true });
    const run = await runOwned(process.execPath, args, { cwd, env, ms: 25_000 });
    const label = JSON.stringify([cache, disabled]);
    expect(ownedFailures(run, label)).toEqual([]);
    expect(run.exitCode, `${label}\n${run.out}${run.err}`).toBe(0);
    const expected = JSON.stringify([expectedCache, disabled]);
    expect(JSON.parse(readFileSync(evidence, "utf8")), label)
      .toEqual({ fork: true, worker: expected, child: expected });
  }
}, 360_000);

function writeProbe(file: string, value = "alpha") {
  writeFileSync(file, `console.log(${JSON.stringify(value)}); console.error("probe stderr"); process.exitCode = 13;\n`);
}

function nodeChild(file: string, env: NodeJS.ProcessEnv) {
  const { pid, status, signal, stdout, stderr, error } = spawnSync(process.execPath, [file], {
    env, encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
  });
  expect(error).toBeUndefined();
  expect(signal).toBeNull();
  return { pid, output: { status, stdout, stderr } };
}

function cacheEntry(directory: string): string {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  expect(files).toHaveLength(1);
  return files[0]!;
}

const probeOutput = { status: 13, stdout: "alpha\n", stderr: "probe stderr\n" };

test("test: a second fresh node child reuses the cache its first run wrote under the running node version", () => {
  const cwd = tempDir();
  const file = join(cwd, "probe.cjs");
  writeProbe(file);
  const directory = defaultCache(cwd);
  const env = { [CACHE]: directory };
  const first = nodeChild(file, env);
  expect(first.output).toEqual(probeOutput);
  expect(readFileSync(cacheEntry(directory)).length).toBeGreaterThan(0);

  const second = nodeChild(file, { ...env, NODE_DEBUG_NATIVE: "COMPILE_CACHE" });
  expect(second.pid).not.toBe(first.pid);
  expect(second.output).toMatchObject({ status: probeOutput.status, stdout: probeOutput.stdout });
  // Node 22 and 26 both report V8's verdict for this source file in the native trace.
  expect(second.output.stderr).toContain(`${file} was accepted`);
}, 25_000);

test("test: an unwritable or corrupt compile cache leaves a fresh child's output and exit as without one", () => {
  const cwd = tempDir();
  const file = join(cwd, "probe.cjs");
  writeProbe(file);
  const baseline = nodeChild(file, { [DISABLE]: "1" }).output;
  expect(baseline).toEqual(probeOutput);

  const blocked = join(cwd, "blocked");
  writeFileSync(blocked, "a regular file blocks creation even under root");
  expect(nodeChild(file, { [CACHE]: join(blocked, "cache") }).output).toEqual(baseline);

  const directory = defaultCache(cwd);
  const env = { [CACHE]: directory };
  expect(nodeChild(file, env).output).toEqual(baseline);
  const entry = cacheEntry(directory);
  const corrupt = Buffer.from("corrupt");
  writeFileSync(entry, corrupt);
  expect(nodeChild(file, env).output).toEqual(baseline);
  expect(readFileSync(entry)).not.toEqual(corrupt);
}, 45_000);

test("test: a changed source runs its new bytes through a warm compile cache", () => {
  const cwd = tempDir();
  const file = join(cwd, "probe.cjs");
  const directory = defaultCache(cwd);
  const env = { [CACHE]: directory };
  const mtime = new Date("2020-01-01T00:00:00Z");
  writeProbe(file);
  utimesSync(file, mtime, mtime);
  expect(nodeChild(file, env).output).toEqual(probeOutput);
  const entry = cacheEntry(directory);
  const oldCache = readFileSync(entry);

  // Change the bytes at the same path without changing the size or mtime.
  writeProbe(file, "bravo");
  utimesSync(file, mtime, mtime);
  expect(nodeChild(file, env).output).toEqual({ ...probeOutput, stdout: "bravo\n" });
  expect(readFileSync(entry)).not.toEqual(oldCache);
}, 25_000);
