import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { makeTestTempDir } from "./tmprepo.js";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/** The ROOT entry: read only when it is current, and no test ever writes it (v2.29.0 T2, SCOPE-2290 A3, R64 Q1). */
export const ENTRY = join(ROOT, "dist/cli/index.js");
const SRC = join(ROOT, "src");

/**
 * Newest mtime of any FILE under `dir`, nested included — a source edit two levels down is still a
 * source edit. Directories are skipped: their own mtime moves when a child is added, which would
 * make every freshly-created tree look infinitely stale.
 */
export function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const rel of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const s = statSync(join(dir, rel));
    if (s.isFile() && s.mtimeMs > newest) newest = s.mtimeMs;
  }
  return newest;
}

/** The bounded real build: this checkout's sources compiled into `<dir>/dist`, beside a copy of its package.json and a
 * link to its node_modules, so the entry resolves its package and dependencies as the root build does. */
export const BUILD_TIMEOUT_MS = 240_000;
export function buildInto(dir: string): void {
  copyFileSync(join(ROOT, "package.json"), join(dir, "package.json"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "--project", join(ROOT, "tsconfig.json"),
    "--outDir", join(dir, "dist"), "--declaration", "false"], { cwd: ROOT, stdio: "pipe", timeout: BUILD_TIMEOUT_MS });
}

// v2.29.0 T2 (SCOPE-2290 A3, R64 Q1): the built-cli files pool beside the fan-out, so none may write ROOT dist while
// another reads it (OBS-96). A build goes to a temporary tree owned by the calling test file; vitest gives every file its
// own module instance, so the memo and disposeBuiltCli() below are that file's alone.
const owned: string[] = [];
let memo: string | undefined;

/** A private entry built into a file-owned temporary outDir; built once per file unless a seam build is given. */
export function privateBuiltCli(build?: (dir: string) => void): string {
  if (!build && memo) return memo;
  const dir = makeTestTempDir("tickmarkr-built-cli-");
  owned.push(dir);
  (build ?? buildInto)(dir);
  const entry = join(dir, "dist/cli/index.js");
  if (!existsSync(entry)) throw new Error(`private build wrote no entry at ${entry}`);
  if (!build) memo = entry;
  return entry;
}

/** Tears down every private tree this file built; each reader file calls it from afterAll. */
export function disposeBuiltCli(): void {
  memo = undefined;
  for (const dir of owned.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * The one place every built-CLI reader decides which entry it spawns. The property is CURRENCY, not
 * presence: a dist entry that merely EXISTS but predates a source edit spawns yesterday's binary,
 * and the assertion diff that follows reads as a command-line regression (it bit 2.1.3 — a verb's
 * help text had moved in source and not in the build). A current ROOT entry is returned as is (no
 * test writes it); a missing or stale one is never rebuilt in place: the reader gets a private entry
 * instead. The seams exist for the currency drills in cli.test.ts — real callers pass nothing.
 */
export function prepareBuiltCli(opts: { entry?: string; srcDir?: string; build?: (dir: string) => void } = {}): string {
  const entry = opts.entry ?? ENTRY;
  const entryMtimeMs = statSync(entry, { throwIfNoEntry: false })?.mtimeMs;
  if (entryMtimeMs !== undefined && newestMtimeMs(opts.srcDir ?? SRC) <= entryMtimeMs) return entry;
  return privateBuiltCli(opts.build);
}

export interface BuiltCliResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  stdout: string;
  error?: Error;
  durationMs: number;
}

export function spawnCli(args: string[]): BuiltCliResult {
  const start = Date.now();
  const r = spawnSync(process.execPath, [process.env.TICKMARKR_BUILT_CLI_ENTRY || "", ...args], { encoding: "utf8" });
  const durationMs = Date.now() - start;
  return {
    status: r.status,
    signal: r.signal,
    stderr: r.stderr || "",
    stdout: r.stdout || "",
    error: r.error,
    durationMs,
  };
}

export function assertCliSuccess(r: BuiltCliResult, testCase: string): void {
  if (r.status !== 0 || r.error) {
    const msg = [
      `built CLI failed: ${testCase}`,
      `exit status: ${r.status}`,
      `signal: ${r.signal || "none"}`,
      `elapsed: ${r.durationMs}ms`,
      r.error ? `spawn error: ${r.error.message}` : "",
      r.stderr ? `stderr:\n${r.stderr}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    expect.fail(msg);
  }
}

export function assertCliExit(r: BuiltCliResult, expectedStatus: number, testCase: string): void {
  if (r.status !== expectedStatus || r.error) {
    const msg = [
      `built CLI exit mismatch: ${testCase}`,
      `expected: ${expectedStatus}, got: ${r.status}`,
      `signal: ${r.signal || "none"}`,
      `elapsed: ${r.durationMs}ms`,
      r.error ? `spawn error: ${r.error.message}` : "",
      r.stderr ? `stderr:\n${r.stderr}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    expect.fail(msg);
  }
}
