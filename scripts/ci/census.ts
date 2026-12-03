// SCOPE-2290 A1. An observer's census is independent of the gate's test report.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { isRecord, readJson } from "./json.js";
import { headOf } from "./reporter.js";
import { isCanonicalPath } from "./shard.js";

const OWNER_FILE = "owner.json";
export const CENSUS_SCHEMA = "census/1";
export interface CensusContext { directory: string; nonce: string }
interface CensusOwner { pid: number; nonce: string }
export interface CensusFile {
  file: string;
  pid: number;
  wallSeconds: number;
  cpu: NodeJS.CpuUsage; // microseconds, as returned by process.cpuUsage()
  spawns: Record<string, { count: number; seconds: number }>;
  sites?: CensusFile["spawns"];
}
export interface CensusSidecar extends CensusFile { nonce: string }
export interface CensusRecord {
  schema: typeof CENSUS_SCHEMA;
  nonce: string;
  head: string;
  dirtyPaths: string[];
  forkCap: number;
  cores: number;
  load1: number;
  wallSeconds: number;
  files: CensusFile[];
}

function tryRead(path: string): unknown {
  try { return readJson(readFileSync(path, "utf8")); } catch { return undefined; }
}

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nonnegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function readCensusOwner(directory: string): CensusOwner | undefined {
  const owner = tryRead(join(directory, OWNER_FILE));
  if (isRecord(owner) && positiveInteger(owner.pid) && typeof owner.nonce === "string" && owner.nonce) {
    return { pid: owner.pid, nonce: owner.nonce };
  }
}

// Shared by setup and the runner across Vitest's file-level module resets within one fork.
const CENSUS_FORK = Symbol.for("tickmarkr.test-census.fork");
interface FileCapture {
  settle(argv0: string, site: string, seconds: number): void;
  finish(): void;
}
interface CensusFork { installed?: true; current?: FileCapture }
const worker = globalThis as { [CENSUS_FORK]?: CensusFork };
export const censusFork = (worker[CENSUS_FORK] ??= {});

// Vitest 3.2.7's runner entry reads worker state at import time. Config and the CLI use the
// exports above without initializing that entry, which can only load inside a Vitest worker.
const WorkerRunner = "__vitest_worker__" in globalThis ? (await import("vitest/runners")).VitestTestRunner : undefined;
export default WorkerRunner && class CensusRunner extends WorkerRunner {
  override onAfterRunFiles(): void {
    // Vitest invokes this even after failed collection or a skipped file, when afterAll would be skipped.
    try {
      super.onAfterRunFiles();
    } finally {
      const capture = censusFork.current;
      censusFork.current = undefined;
      capture?.finish();
    }
  }
}

function isSpawnMap(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((spawn) =>
    isRecord(spawn) && positiveInteger(spawn.count) && nonnegative(spawn.seconds));
}

function isCensusFile(row: unknown): row is CensusFile {
  return isRecord(row) && typeof row.file === "string" && isCanonicalPath(row.file) && positiveInteger(row.pid)
    && nonnegative(row.wallSeconds) && isRecord(row.cpu) && nonnegative(row.cpu.user) && nonnegative(row.cpu.system)
    && isSpawnMap(row.spawns) && (row.sites === undefined || isSpawnMap(row.sites));
}

/** Join completed snapshots belonging to the supplied owner, with no writes to the input directory. */
export function readCensusFiles({ directory, nonce }: CensusContext): CensusFile[] {
  const files: CensusFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === OWNER_FILE || !entry.name.endsWith(".json")) continue;
    const row = tryRead(join(directory, entry.name));
    if (!isRecord(row) || row.nonce !== nonce || !isCensusFile(row)) continue;
    const { file, pid, wallSeconds, cpu, spawns, sites } = row;
    files.push({ file, pid, wallSeconds, cpu, spawns, ...(sites === undefined ? {} : { sites }) });
  }
  return files.sort((a, b) => a.file.localeCompare(b.file) || a.pid - b.pid);
}

/** Launch the repository's Vitest directly so its pid matches the owner it writes at config load. */
export function runCensus(directory: string, files: readonly string[]): { record: CensusRecord; status: number } {
  const root = process.cwd();
  directory = resolve(directory);
  if (existsSync(join(directory, OWNER_FILE))) throw new Error(`census directory already owned: ${directory}`);
  const filters = files.map((file) => {
    const path = resolve(root, file);
    if (!isCanonicalPath(file) || !file.endsWith(".test.ts") || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`expected an existing repository-relative .test.ts file, got ${JSON.stringify(file)}`);
    }
    return path;
  });
  const head = headOf(root);
  if (!head) throw new Error("census run requires a Git HEAD");
  const dirtyPaths = execFileSync("git", [
    "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames",
  ], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).map((row) => row.slice(3)).sort();
  const forkCap = 6;
  const cores = availableParallelism();
  const load1 = loadavg()[0]!;
  const started = performance.now();
  const child = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", "--configLoader", "runner", ...filters], {
    cwd: root,
    env: { ...process.env, TICKMARKR_TEST_CENSUS: directory, VITEST_MAX_FORKS: String(forkCap) },
    stdio: ["inherit", 2, 2],
  });
  const wallSeconds = (performance.now() - started) / 1_000;
  if (child.error) throw child.error;
  if (child.status === null) throw new Error(`census Vitest process terminated by ${child.signal}`);
  const owner = readCensusOwner(directory);
  if (!owner || owner.pid !== child.pid) throw new Error(`census owner missing for Vitest pid ${child.pid}`);
  const rows = readCensusFiles({ directory, nonce: owner.nonce });
  return {
    status: child.status,
    record: { schema: CENSUS_SCHEMA, nonce: owner.nonce, head, dirtyPaths, forkCap, cores, load1, wallSeconds, files: rows },
  };
}

export function renderCensusTop(record: unknown, limit: number): string[] {
  if (!positiveInteger(limit)) throw new Error("census top limit must be a positive integer");
  if (!isRecord(record) || record.schema !== CENSUS_SCHEMA || !Array.isArray(record.files) || !record.files.every(isCensusFile)) {
    throw new Error(`expected a ${CENSUS_SCHEMA} record with valid file rows`);
  }
  const rows = [...record.files].sort((a, b) => b.wallSeconds - a.wallSeconds || a.file.localeCompare(b.file) || a.pid - b.pid)
    .slice(0, limit);
  const totals = ["file\tpid\twall (s)\tcpu (s)\targv0 (count, child s)", ...rows.map((row) => {
    const children = Object.entries(row.spawns).sort(([a], [b]) => a.localeCompare(b))
      .map(([argv0, { count, seconds }]) => `${JSON.stringify(argv0)} (${count}, ${seconds.toFixed(3)})`).join(", ");
    return [JSON.stringify(row.file), row.pid, row.wallSeconds.toFixed(3),
      ((row.cpu.user + row.cpu.system) / 1_000_000).toFixed(3), children || "-"].join("\t");
  })];
  const sites = rows.flatMap((row) => Object.entries(row.sites ?? {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([site, { count, seconds }]) =>
      [JSON.stringify(row.file), row.pid, JSON.stringify(site), count, seconds.toFixed(3)].join("\t")));
  return sites.length ? [...totals, "", "file\tpid\tsite\tcount\tchild (s)", ...sites] : totals;
}
