import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { isMap, isNode, parseDocument } from "yaml";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { stateDirName, tickmarkrDir, saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";

export const COMMIT = "git add -A && git commit --no-gpg-sign -m";
export const authedModels = (models: Iterable<string>) => Object.fromEntries([...models].map((model) => [model, { authed: true, probedAt: "2026-07-16T00:00:00.000Z" }]));

export const T = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: id, goal: id, shape: "implement", complexity: 3, acceptance: ["done"], ...over,
});

const TEMPS = Symbol.for("tickmarkr.test-temp-dirs");
type RepoSeed = { dir: string; key: string; systemConfig: string | null };
interface TestTemps {
  dirs: Set<string>;
  root?: string;
  liveTmpDir?: string;
  inheritedTmpDir?: string;
  inheritedBase?: string;
  initialGitInputs?: string;
  seed?: RepoSeed | null;
}
const worker = globalThis as { [TEMPS]?: TestTemps };
// The setup hook and a later import after vi.resetModules must own the same temporaries and seed.
const temps = (worker[TEMPS] ??= { dirs: new Set() });

/**
 * OBS-1155: tests/setup.ts relocates TMPDIR into one recorded directory per test file so every
 * direct child-process temporary (mktemp, tsx, git) is reaped with the file. The pre-relocation value
 * is pinned in this env var: a following file in the same fork (or a nested runner) reads its base
 * from here instead of nesting under a live or stale relocation, which keeps every path short.
 */
export const TEST_BASE_TMPDIR_ENV = "TICKMARKR_TEST_BASE_TMPDIR";

/**
 * OBS-1054: every temp directory this runner creates lives under ONE namespace root keyed by this
 * process's pid plus a nonce, so two parallel runners of the same suite file never share a flat
 * prefix — a sweep of one runner's root cannot touch another runner's fixture repository.
 */
export const TEST_TEMP_ROOT = (temps.root ??= join(process.env[TEST_BASE_TMPDIR_ENV] ?? tmpdir(), "tkr", `${process.pid}-${randomBytes(4).toString("hex")}`));

/**
 * The temp-directory seam for tests. Create test-owned temp directories through this helper
 * so tests/setup.ts can reap them at suite teardown; production source has no cleanup role.
 */
export function makeTestTempDir(prefix: string): string {
  const root = (temps.root ??= TEST_TEMP_ROOT);
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, prefix));
  temps.dirs.add(dir);
  return dir;
}

/** Create a fixture for commands that must find no repository above their working directory. */
export function makeNoRepoDir(root = TEST_TEMP_ROOT): string {
  // Resolve aliases such as /tmp before walking the same ancestors as commands run from this cwd.
  mkdirSync(root, { recursive: true });
  const parent = realpathSync(root);
  for (let current = parent; ; current = dirname(current)) {
    const state = join(current, stateDirName(current));
    if (lstatSync(state, { throwIfNoEntry: false })) {
      throw new Error(`No-repository fixture blocked by state folder ${state}`);
    }
    const git = join(current, ".git");
    if (lstatSync(git, { throwIfNoEntry: false })) {
      throw new Error(`No-repository fixture blocked by repository marker ${git}`);
    }
    if (dirname(current) === current) break;
  }
  const dir = mkdtempSync(join(parent, "beat-none-"));
  temps.dirs.add(dir);
  return dir;
}

/** Points TMPDIR at a fresh recorded directory. The leaf is short (`t-XXXXXX` under a `tkr/<pid>-<nonce>`
 * root) so tsx's `<TMPDIR>/tsx-<uid>/<pid>.pipe` stays under macOS's 104-byte sun_path. */
export function relocateTestTmpDir(): void {
  temps.inheritedTmpDir = process.env.TMPDIR;
  temps.inheritedBase = process.env[TEST_BASE_TMPDIR_ENV];
  // The marker is always an absolute effective base: a nested runner must never resolve a relative root.
  process.env[TEST_BASE_TMPDIR_ENV] ??= temps.inheritedTmpDir || tmpdir();
  temps.liveTmpDir = makeTestTempDir("t-");
  process.env.TMPDIR = temps.liveTmpDir;
  captureRepoSeedInputs();
}

/** Restores the inherited TMPDIR and marker, then reaps the relocated directory with everything else recorded. */
export function restoreTestTmpDir(): void {
  if (temps.inheritedBase === undefined) delete process.env[TEST_BASE_TMPDIR_ENV]; else process.env[TEST_BASE_TMPDIR_ENV] = temps.inheritedBase;
  if (temps.inheritedTmpDir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temps.inheritedTmpDir;
  temps.liveTmpDir = undefined;
  reapTestTempDirs();
  temps.root = undefined;
  temps.initialGitInputs = undefined;
  temps.seed = undefined;
}

/** OBS-1155: a child vitest run, launched by tests/config/tmpdir.test.ts, records where its temporaries land.
 * It lives here, not in that test file: importing a test file re-registers its tests in the importer. */
export const TMPDIR_CHILD_ENV = "TICKMARKR_TMPDIR_CHILD";
export const TMPDIR_CHILD_TEST = "child runner: record this file's TMPDIR and one child-process temporary";
export interface TmpdirChildRecord { at: number; pid: number; tmpdir: string; base: string | undefined; mktemp: string; mkdtemp: string }
export const recordTmpdirChild = (name: string): TmpdirChildRecord => {
  const record: TmpdirChildRecord = {
    at: Date.now(), pid: process.pid, tmpdir: process.env.TMPDIR ?? "", base: process.env[TEST_BASE_TMPDIR_ENV],
    // a real child process (not this runner) resolving the temp dir from its inherited environment
    mktemp: execFileSync(process.execPath, ["-e", "process.stdout.write(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'child-')))"], { encoding: "utf8" }).trim(),
    mkdtemp: mkdtempSync(join(tmpdir(), "tickmarkr-child-")),
  };
  writeFileSync(join(process.env[TMPDIR_CHILD_ENV]!, name), JSON.stringify(record));
  return record;
};

/** The child-report reader's deadline: 600 polls at 100 ms, the bound tmprepo.test.ts always waited. */
export const CHILD_REPORT_DEADLINE_MS = 60_000;
const CHILD_REPORT_POLL_MS = 100;

/**
 * OBS-1200: a child runner's report is created before it is complete — `writeFileSync` opens (an
 * empty file exists) and then writes, and a reader that parses on first sight throws on the empty
 * or partial bytes. Read until the file parses as JSON; a report still unparseable at the deadline
 * fails with its last bytes named, so a permanently malformed report is one bounded failure.
 */
export async function readChildReport<T = unknown>(file: string, deadlineMs = CHILD_REPORT_DEADLINE_MS): Promise<T> {
  const until = Date.now() + deadlineMs;
  let last = "";
  for (;;) {
    if (existsSync(file)) {
      last = readFileSync(file, "utf8");
      try { return JSON.parse(last) as T; } catch { /* created, not yet complete — poll again */ }
    }
    if (Date.now() >= until) throw new Error(`child report ${file} incomplete after ${deadlineMs} ms: ${JSON.stringify(last.slice(-200))}`);
    await new Promise((r) => setTimeout(r, Math.min(CHILD_REPORT_POLL_MS, Math.max(1, until - Date.now()))));
  }
}

/** Removes exactly the directories this runner recorded — never a prefix sweep, never the root's other
 * children, and never the live TMPDIR (mid-file callers would strand every later temporary). */
export function reapTestTempDirs(): void {
  for (const dir of temps.dirs) {
    if (dir === temps.liveTmpDir) continue;
    rmSync(dir, { recursive: true, force: true });
    temps.dirs.delete(dir);
  }
  try { rmdirSync(temps.root ?? TEST_TEMP_ROOT); } catch { /* not empty (unrecorded siblings) or never created — leave it */ }
}

export const NO_TESTS_DECLARATION = { noTests: true } as const;

// one fixture for every daemon suite: graph + config overlay + scripted fake adapter
export function setupRepo(tasks: unknown[], script: object, extraCfg = "", { declareNoTests = true } = {}): { repo: string; fake: FakeAdapter; scriptPath: string } {
  const repo = makeRepo();
  saveGraph(repo, validateGraph({ version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks }));
  // fake adapter is judge+reviewer+consult too
  const yaml = `judge: { adapter: fake, model: fake-1 }\nconsult: { adapter: fake, model: fake-1 }\n${extraCfg}`;
  let configYaml = yaml;
  if (declareNoTests) {
    const config = parseDocument(yaml);
    if (config.errors.length) throw config.errors[0];
    if (!config.has("gates")) {
      // Some fixtures append their own gates mapping later. An explicit YAML merge gives them
      // a default without introducing a duplicate key when they append an override.
      configYaml = `${yaml.trimEnd()}\n!!merge <<: ${JSON.stringify({ gates: NO_TESTS_DECLARATION })}\n`;
    } else if (!config.hasIn(["gates", "noTests"])) {
      // Preserve fixture text that callers edit between runs.
      const gates = config.get("gates", true);
      if (!isMap(gates) || !gates.range) throw new Error("Expected a fixture gates mapping");
      const declaration = `noTests: ${NO_TESTS_DECLARATION.noTests}`;
      if (gates.flow) {
        const offset = gates.range[0] + 1;
        configYaml = yaml.slice(0, offset) + declaration + (gates.items.length ? ", " : "") + yaml.slice(offset);
      } else {
        const key = gates.items[0]?.key;
        if (!isNode(key) || !key.range) throw new Error("Expected a fixture gate key");
        const offset = key.range[0];
        const lineStart = yaml.lastIndexOf("\n", offset - 1) + 1;
        const indent = yaml.slice(lineStart, offset);
        configYaml = yaml.slice(0, offset) + declaration + "\n" + indent + yaml.slice(offset);
      }
    }
  }
  writeFileSync(join(tickmarkrDir(repo), "config.yaml"), configYaml);
  const sdir = makeTestTempDir("tickmarkr-script-");
  const scriptPath = join(sdir, "s.json");
  writeFileSync(scriptPath, JSON.stringify({ judge: { pass: true, criteria: [{ criterion: "c1", met: true, reason: "ok" }] }, review: { approve: true, issues: [] }, ...script }));
  return { repo, fake: new FakeAdapter(scriptPath), scriptPath };
}

/**
 * OBS-1067: every fixture repo is created here or by a caller of this. `git commit` may spawn git's
 * detached auto-maintenance (`gc --auto`), which writes and removes `.git/objects/maintenance.lock`
 * while a test is still walking the tree — a recursive readdir then dies with ENOENT on an entry that
 * vanished under it, and the gate reports "authoring" on whichever suite lost the race. Fixtures never
 * need maintenance; switch it off at init so no background git process ever runs inside one.
 */
let fixtureGitCalls = 0;
/** How many git commands the fixture builders have run in this file (the seed's are counted once). */
export const fixtureGitCommandCount = (): number => fixtureGitCalls;

function fixtureGit(dir: string, args: string[]): void {
  fixtureGitCalls++;
  try {
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
  } catch (cause) {
    const failure = cause as { status?: number | null; signal?: string | null; stderr?: string | Buffer | null };
    throw new Error(`command: ${JSON.stringify(["git", ...args].join(" "))}, status: ${failure.status ?? null}, signal: ${failure.signal ?? null}, stderr: ${JSON.stringify(failure.stderr?.toString() ?? "")}`, { cause });
  }
}

export function quietGitInit(dir: string, branch = "main"): void {
  fixtureGit(dir, ["init", "-q", "-b", branch]);
  fixtureGit(dir, ["config", "gc.auto", "0"]);
  fixtureGit(dir, ["config", "maintenance.auto", "false"]);
}

/** setupRepo's files: the one input makeRepo answers from a per-file seed. */
const DEFAULT_FILES: Record<string, string> = { "base.txt": "base\n" };
const CONFIG_REFERENCE = /^(include\.|includeif\.|init\.templatedir$|core\.(hookspath|excludesfile|attributesfile)$)/i;

// Keep symlink resolution in the filesystem's order, including a '..' after a symlink.
const from = (cwd: string, path: string) => isAbsolute(path) ? path : `${cwd}/${path}`;

function gitExecutable(cwd: string): string[] | undefined {
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    const candidate = `${dir ? from(cwd, dir) : cwd}/git`;
    try { accessSync(candidate, constants.X_OK); } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    const path = realpathSync.native(candidate);
    const stat = statSync(path, { bigint: true });
    if (stat.isFile()) return [path, stat.dev.toString(), stat.ino.toString(), stat.size.toString(), stat.mtimeNs.toString()];
  }
}

function configBytes(cwd: string, path: string | null): string | null {
  if (!path) return null;
  const file = from(cwd, path);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() && realpathSync.native(file) !== "/dev/null") throw new Error("Git input is not a regular file");
  return readFileSync(file).toString("base64");
}

function gitInputs(cwd: string): string | undefined {
  try {
    const executable = gitExecutable(cwd);
    if (!executable) return undefined;
    const { HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL } = process.env;
    const global = GIT_CONFIG_GLOBAL ?? (HOME === undefined ? null : `${HOME}/.gitconfig`);
    const xdg = XDG_CONFIG_HOME || (HOME === undefined ? null : `${HOME}/.config`);
    const paths = [global, ...["config", "ignore", "attributes"].map(file => xdg && `${xdg}/git/${file}`)];
    const env = Object.keys(process.env).sort().map(key => [key, process.env[key]]);
    return JSON.stringify([env, executable, paths.map(path => configBytes(cwd, path))]);
  } catch { return undefined; } // an input we cannot read cannot establish equality
}

/** File setup pins its inputs before the first call. The fixture tests pin them after installing their test-owned Git environment. */
export function captureRepoSeedInputs(): void {
  if (temps.liveTmpDir) temps.initialGitInputs = gitInputs(temps.liveTmpDir);
}

function seedConfig(cwd: string): { systemConfig: string | null } | undefined {
  const env = { ...process.env };
  // GIT_CONFIG redirects only the config subcommand. Inspect what init/add/commit actually read.
  delete env.GIT_CONFIG;
  const options = { cwd, env, encoding: "utf8" } as const;
  let systemConfig: string | null = null;
  if (env.GIT_CONFIG_NOSYSTEM !== "1") {
    const report = spawnSync("git", ["var", "GIT_CONFIG_SYSTEM"], options);
    if (report.status === 0) systemConfig = report.stdout.replace(/\n$/, "");
    else if (report.status !== 1 || report.stdout || report.stderr) return undefined;
  }
  const config = spawnSync("git", ["config", "--null", "--list", "--no-includes"], options);
  if (config.status !== 0 || config.stdout.split("\0").some(row => CONFIG_REFERENCE.test(row.split("\n", 1)[0]!))) return undefined;
  return { systemConfig };
}

function seedKey(cwd: string, inputs: string, systemConfig: string | null): string | undefined {
  try { return JSON.stringify([inputs, configBytes(cwd, systemConfig)]); } catch { return undefined; }
}

/**
 * SCOPE-2290 A8: omitted files can use a private copy of this file's seed. The startup snapshot keeps an override
 * before the first call from becoming the baseline. Once seeded, the full key includes Git's system file as well.
 */
export function makeRepo(files?: Record<string, string>): string {
  if (files !== undefined) return freshRepo(files);
  const cwd = temps.liveTmpDir;
  if (!cwd || temps.seed === null) return freshRepo(DEFAULT_FILES);
  const inputs = gitInputs(cwd);
  if (inputs === undefined) return freshRepo(DEFAULT_FILES);

  if (temps.seed === undefined) {
    if (inputs !== temps.initialGitInputs) return freshRepo(DEFAULT_FILES);
    const config = seedConfig(cwd);
    const key = config && seedKey(cwd, inputs, config.systemConfig);
    if (!config || key === undefined) {
      temps.seed = null;
      return freshRepo(DEFAULT_FILES);
    }
    temps.seed = { dir: freshRepo(DEFAULT_FILES), key, systemConfig: config.systemConfig };
  } else if (seedKey(cwd, inputs, temps.seed.systemConfig) !== temps.seed.key || !existsSync(temps.seed.dir)) {
    return freshRepo(DEFAULT_FILES);
  }

  const dir = makeTestTempDir("tickmarkr-repo-");
  cpSync(temps.seed.dir, dir, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
  return dir;
}

function freshRepo(files: Record<string, string>): string {
  const dir = makeTestTempDir("tickmarkr-repo-");
  quietGitInit(dir);
  fixtureGit(dir, ["config", "user.email", "tickmarkr@test.local"]);
  fixtureGit(dir, ["config", "user.name", "tickmarkr-test"]);
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  fixtureGit(dir, ["add", "-A"]);
  fixtureGit(dir, ["commit", "-m", "init", "--no-gpg-sign"]);
  return dir;
}
