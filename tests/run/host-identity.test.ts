import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { ensureHostIdentity, readHostIdentity } from "../../src/run/host-identity.js";
import { Journal, type JournalEvent } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

const fixture = vi.hoisted(() => ({
  root: "",
  boot: "bf3d466f-2e2e-4131-8633-d270379630e0",
  namespace: "pid:[4026531836]",
  dataDevice: 0,
  volumeType: 0x01021994,
  beforeLink: undefined as (() => void) | undefined,
}));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  const ancestors = new Set(["/", "/run", "/run/user", "/dev", "/dev/shm", "/proc", "/proc/sys",
    "/proc/sys/kernel", "/proc/sys/kernel/random", "/private", "/private/var", "/private/var/tmp", "/private/var/db"]);
  const map = (path: string) => join(fixture.root, path);
  const virtual = (path: unknown): path is string => !!fixture.root && typeof path === "string"
    && (ancestors.has(path) || path === "/proc/sys/kernel/random/boot_id"
      || /^\/(run\/user|dev\/shm|private\/var\/tmp)\//.test(path));
  return {
    ...real,
    lstatSync: (path: string, options?: Parameters<typeof real.lstatSync>[1]) => {
      if (!virtual(path)) return real.lstatSync(path, options);
      const stat = real.lstatSync(map(path));
      if (ancestors.has(path)) stat.uid = 0;
      if (path === "/private/var/db") stat.dev += fixture.dataDevice;
      return stat;
    },
    // Real repository paths need the caller's bigint mode for the disk-space preflight.
    statfsSync: (path: string, options?: Parameters<typeof real.statfsSync>[1]) => fixture.root && path.startsWith("/proc/")
      ? { type: 0x9fa0 }
      : virtual(path) ? { type: fixture.volumeType } : real.statfsSync(path, options),
    mkdirSync: (path: string, options: Parameters<typeof real.mkdirSync>[1]) =>
      real.mkdirSync(virtual(path) ? map(path) : path, options),
    openSync: (path: string, flags: string | number, mode?: number) =>
      real.openSync(virtual(path) ? map(path) : path, flags, mode),
    linkSync: (source: string, destination: string) => {
      if (!virtual(destination)) return real.linkSync(source, destination);
      const before = fixture.beforeLink;
      fixture.beforeLink = undefined;
      before?.();
      return real.linkSync(map(source), map(destination));
    },
    unlinkSync: (path: string) => real.unlinkSync(virtual(path) ? map(path) : path),
    readlinkSync: (path: string) => fixture.root && path === "/proc/self/ns/pid"
      ? fixture.namespace : real.readlinkSync(path),
  };
});

vi.mock("../../src/run/host-identity.js", async (original) => {
  const actual = await original<typeof import("../../src/run/host-identity.js")>();
  return { ...actual, ensureHostIdentity: vi.fn(actual.ensureHostIdentity) };
});

const roots: string[] = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const runtime = (root: string) => join(root, "run/user", String(process.getuid!()));
const identityFile = (dir: string) => join(dir, "tickmarkr-host-id");
const missing = { id: null, name: hostname() };

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  fixture.root = "";
  fixture.namespace = "pid:[4026531836]";
  fixture.dataDevice = 0;
  fixture.volumeType = 0x01021994;
  fixture.beforeLink = undefined;
  vi.mocked(ensureHostIdentity).mockReset();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function localFixture(platform: "linux" | "darwin" = "linux") {
  const root = fs.mkdtempSync(join(tmpdir(), "tickmarkr-host-"));
  roots.push(root);
  fixture.root = root;
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  for (const path of ["run/user", "dev/shm", "proc/sys/kernel/random", "private/var/tmp", "private/var/db"]) {
    fs.mkdirSync(join(root, path), { recursive: true });
  }
  for (const path of ["dev/shm", "private/var/tmp"]) fs.chmodSync(join(root, path), 0o1777);
  if (platform === "linux") {
    fs.mkdirSync(runtime(root), { mode: 0o700 });
    fs.writeFileSync(join(root, "proc/sys/kernel/random/boot_id"), fixture.boot + "\n");
  }
  return root;
}

test("concurrent first daemon identity creators read the same complete validated winner", () => {
  const root = localFixture();
  expect(readHostIdentity()).toEqual(missing);
  expect(fs.readdirSync(runtime(root))).toEqual([]);
  let second: ReturnType<typeof ensureHostIdentity> | undefined;
  // Both calls stage independently before either can observe an identity file.
  fixture.beforeLink = () => { second = ensureHostIdentity(); };
  const first = ensureHostIdentity();
  expect(first.id).toMatch(/^linux:[a-f0-9-]+:4026531836:[a-f0-9-]{36}$/);
  expect(second).toEqual(first);
  expect(readHostIdentity()).toEqual(first);
  expect(fs.readdirSync(runtime(root))).toEqual(["tickmarkr-host-id"]);
  expect(first.id?.endsWith(fs.readFileSync(identityFile(runtime(root)), "utf8"))).toBe(true);
});

test("a shared XDG setting cannot create an equal qualified host identity and an equal store and boot ID under another PID namespace is not local", () => {
  const firstRoot = localFixture();
  const shared = join(firstRoot, "shared");
  fs.mkdirSync(shared);
  vi.stubEnv("XDG_CONFIG_HOME", shared);
  vi.stubEnv("XDG_RUNTIME_DIR", shared);
  const first = ensureHostIdentity();
  expect(first.id).toEqual(expect.any(String));
  const secondRoot = localFixture();
  const second = ensureHostIdentity();
  expect(second.id).toEqual(expect.any(String));
  expect(second.id).not.toBe(first.id);
  expect(fs.readdirSync(shared)).toEqual([]);
  fixture.root = firstRoot;
  fixture.namespace = "pid:[4026532241]";
  const foreign = readHostIdentity();
  expect(foreign.id).toEqual(expect.any(String));
  expect(foreign.id).not.toBe(first.id);
  expect(foreign.id?.split(":").at(-1)).toBe(first.id?.split(":").at(-1));
  expect(fs.existsSync(identityFile(runtime(secondRoot)))).toBe(true);
});

function daemonRepo() {
  return setupRepo([T("T1", { acceptance: [{ oracle: "command", command: "test -f ok.txt" }] })], {
    tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "ok" } }] },
  });
}

test("the daemon lock and lifecycle rows carry one sampled identity per engagement", async () => {
  const { repo, fake } = daemonRepo();
  const runId = "run-host-engagement";
  const hosts = [{ id: "first-sample", name: "first" }, { id: "second-sample", name: "second" }];
  vi.mocked(ensureHostIdentity).mockReturnValueOnce(hosts[0]!).mockReturnValueOnce(hosts[1]!);
  const locks: unknown[] = [];
  const narrate = (row: JournalEvent) => {
    if (row.event === "run-start" || row.event === "run-resume") {
      locks.push(JSON.parse(fs.readFileSync(join(tickmarkrDir(repo), "graph.lock"), "utf8")));
    }
  };
  const options = { adapters: [fake], runId, narrate };
  await runDaemon(repo, options);
  await runDaemon(repo, { ...options, resume: true });

  expect(ensureHostIdentity).toHaveBeenCalledTimes(2);
  const lifecycle = Journal.open(repo, runId).read().filter((row) => row.event === "run-start" || row.event === "run-resume");
  expect(lifecycle.map((row) => row.event)).toEqual(["run-start", "run-resume"]);
  expect(lifecycle.map((row) => row.data.host)).toEqual(hosts);
  expect(locks).toHaveLength(2);
  for (const [index, row] of lifecycle.entries()) {
    expect(row.data.pid).toBe(process.pid);
    expect(row.data.engagementId).toMatch(/^[a-f0-9-]{36}$/);
    expect(locks[index]).toMatchObject({ host: row.data.host, pid: row.data.pid, engagementId: row.data.engagementId, runId });
  }
  expect(lifecycle[0]!.data.engagementId).not.toBe(lifecycle[1]!.data.engagementId);
});

test("invalid or unavailable local identity keeps the daemon usable without claiming locality", async () => {
  const root = localFixture();
  const path = identityFile(runtime(root));
  const invalid = "x".repeat(36);
  fs.writeFileSync(path, invalid, { mode: 0o600 });
  expect(readHostIdentity()).toEqual(missing);
  expect(ensureHostIdentity()).toEqual(missing);
  expect(fs.readFileSync(path, "utf8")).toBe(invalid);
  fs.unlinkSync(path);
  const other = join(root, "valid");
  fs.writeFileSync(other, "bf3d466f-2e2e-4131-8633-d270379630e0", { mode: 0o600 });
  fs.symlinkSync(other, path);
  expect(ensureHostIdentity()).toEqual(missing);
  fs.rmSync(runtime(root), { recursive: true });
  const fallback = join(root, "dev/shm", `tickmarkr-${process.getuid!()}`);
  expect(readHostIdentity()).toEqual(missing);
  expect(fs.existsSync(fallback)).toBe(false);
  fixture.volumeType = 0;
  expect(ensureHostIdentity()).toEqual(missing);
  expect(fs.existsSync(fallback)).toBe(false);
  fixture.volumeType = 0x01021994;
  expect(ensureHostIdentity().id).toEqual(expect.any(String));
  expect(fs.existsSync(identityFile(fallback))).toBe(true);
  fs.chmodSync(fallback, 0o755);
  const unavailable = ensureHostIdentity();
  expect(unavailable).toEqual(missing);

  fixture.root = "";
  Object.defineProperty(process, "platform", platform);
  const { repo, fake } = daemonRepo();
  const runId = "run-host-unavailable";
  vi.mocked(ensureHostIdentity).mockReturnValue(unavailable);
  const lockPath = join(tickmarkrDir(repo), "graph.lock");
  const locks: unknown[] = [];
  await runDaemon(repo, { adapters: [fake], runId, narrate: (row) => {
    if (row.event === "run-start") locks.push(JSON.parse(fs.readFileSync(lockPath, "utf8")));
  } });
  const rows = Journal.open(repo, runId).read();
  expect(rows.map((row) => row.event)).toEqual(expect.arrayContaining(["run-start", "task-dispatch", "run-end"]));
  expect(rows.find((row) => row.event === "run-start")?.data.host).toEqual(missing);
  expect(locks).toEqual([expect.objectContaining({ host: missing })]);
  expect(fs.existsSync(lockPath)).toBe(false);
});

test("Darwin requires the system Data device and a trusted canonical temp directory", () => {
  const root = localFixture("darwin");
  const store = join(root, "private/var/tmp", `tickmarkr-${process.getuid!()}`);
  fixture.dataDevice = 1;
  expect(ensureHostIdentity()).toEqual(missing);
  expect(fs.existsSync(store)).toBe(false);
  fixture.dataDevice = 0;
  expect(readHostIdentity()).toEqual(missing);
  expect(fs.existsSync(store)).toBe(false);
  const local = ensureHostIdentity();
  expect(local.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(readHostIdentity()).toEqual(local);
  fs.chmodSync(dirname(store), 0o777);
  expect(readHostIdentity()).toEqual(missing);
});

test("the host identity module creates and reads with every spawning built-in mocked to throw", async () => {
  const refuse = vi.fn(() => { throw new Error("unexpected spawn"); });
  vi.doMock("node:child_process", () => {
    const exports = { spawn: refuse, spawnSync: refuse, exec: refuse, execSync: refuse, execFile: refuse,
      execFileSync: refuse, fork: refuse, ChildProcess: refuse };
    return { ...exports, default: exports };
  });
  vi.doMock("node:cluster", () => ({ fork: refuse, default: { fork: refuse } }));
  vi.doMock("node:worker_threads", () => ({ Worker: refuse, default: { Worker: refuse } }));
  vi.resetModules();
  try {
    const identity = await import("../../src/run/host-identity.js");
    localFixture();
    const created = identity.ensureHostIdentity();
    expect(created.id).toEqual(expect.any(String));
    expect(identity.readHostIdentity()).toEqual(created);
    expect(refuse).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("node:child_process");
    vi.doUnmock("node:cluster");
    vi.doUnmock("node:worker_threads");
  }
});
