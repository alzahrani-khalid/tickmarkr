import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { compile } from "../../src/cli/commands/compile.js";
import { graphDefinitionHash, graphPath, loadGraph, tickmarkrDir } from "../../src/graph/graph.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import {
  acquireRunLock, commitUnlock,
  previewUnlock, releaseRunLock, repositoryClaimPath,
} from "../../src/run/lock.js";
import { makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const dead = 2_147_483_000;
const runId = "run-lock-race";
const owner = (pid: number, id = runId) => JSON.stringify({ pid, runId: id, startedAt: 1 });
const children = new Set<ReturnType<typeof worker>>();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function worker(repo: string, source: string, simulateMissingPerl = true) {
  const marks = makeTestTempDir("tickmarkr-race-marks-");
  const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
    import childProcess from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const spawnSync = childProcess.spawnSync;
    childProcess.spawnSync = (file, ...args) => ${simulateMissingPerl} && file === "/usr/bin/perl"
      ? { error: Object.assign(new Error("spawnSync /usr/bin/perl ENOENT"), { code: "ENOENT" }) }
      : spawnSync(file, ...args);
    syncBuiltinESMExports();
    const [repo, marks] = process.argv.slice(1);
    const mark = (name) => fs.writeFileSync(marks + "/" + name, String(process.pid));
    const pause = (name) => {
      mark(name);
      const end = Date.now() + 25000;
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(marks + "/go-" + name)) {
        if (Date.now() > end) throw new Error("timed out waiting at " + name);
        Atomics.wait(cell, 0, 0, 5);
      }
    };
    ${source}
  `, repo, marks], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  proc.stdout.on("data", (data) => { output += data; });
  proc.stderr.on("data", (data) => { output += data; });
  let closed = false;
  const done = new Promise<{ status: number | null; output: string }>((resolve) => {
    proc.once("close", (status) => { closed = true; resolve({ status, output }); });
  });
  const handle = {
    proc, done,
    saw: (name: string) => existsSync(join(marks, name)),
    go: (name: string) => writeFileSync(join(marks, `go-${name}`), ""),
    async at(name: string) {
      for (const end = Date.now() + 20000; Date.now() < end && !closed; ) {
        if (handle.saw(name)) return;
        await sleep(10);
      }
      throw new Error(`worker never reached ${name}: ${output}`);
    },
    async stop() {
      if (!closed) proc.kill("SIGKILL");
      await done;
    },
  };
  children.add(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all([...children].map((child) => child.stop()));
  children.clear();
});

const pauseReclaim = (name: string) => `
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    if (String(path).endsWith("/${name}.lock") && JSON.parse(fs.readFileSync(path, "utf8")).pid === ${dead}) pause("dead");
    return unlink(path);
  };
  syncBuiltinESMExports();
`;

test("a stranded guard with a live non-owner PID bounds waiting callers and leaves non-waiting projection available to retry", async () => {
  const sleeper = worker(makeTestTempDir("tickmarkr-guard-sleeper-"), 'pause("sleeping");');
  await sleeper.at("sleeping");
  const pid = sleeper.proc.pid!;
  const markerBytes = JSON.stringify({ pid, startedAt: 1 });
  const cases = [
    ["graph", 'locks.acquireRunLock(repo, "compile")'],
    ["graph", 'unlock([runId, "--yes"], repo)'],
    ["graph", 'unlock(["--garbage", "--yes"], repo)'],
    ["approval", 'approve([runId, "T1"], repo)'],
    ["approval", 'locks.withApprovalRecoveryLock(repo, runId, () => { throw new Error("entered recovery"); })'],
  ] as const;
  await Promise.all(cases.map(async ([kind, command]) => {
    const { repo } = setupRepo([T("T1")], { tasks: {} });
    const journal = Journal.create(repo, runId);
    journal.append("task-human", "T1", { kind: "human-gate", reason: "operator decision needed" });
    const path = join(tickmarkrDir(repo), `${kind}.lock`);
    const marker = `${path}.guard.0`;
    const bytes = command.includes("--garbage") ? Buffer.from([0x80, 1]) : Buffer.from(owner(dead));
    writeFileSync(path, bytes);
    writeFileSync(marker, markerBytes);
    const contender = worker(repo, `
      import assert from "node:assert/strict";
      const locks = await import("./src/run/lock.ts");
      const { approve } = await import("./src/cli/commands/approve.ts");
      const { unlock } = await import("./src/cli/commands/unlock.ts");
      const runId = ${JSON.stringify(runId)};
      if ("${kind}" === "graph") {
        const start = performance.now();
        assert.equal(locks.tryAcquireGraphProjection(repo), undefined);
        assert.ok(performance.now() - start < 1000, "non-waiting projection blocked");
      }
      const start = performance.now();
      await assert.rejects(async () => ${command}, (error) => {
        assert.ok(error.message.includes(${JSON.stringify(marker)}), error.message);
        assert.match(error.message, /pid ${pid}\\b/);
        assert.match(error.message, /no longer a tickmarkr process.*remove .* by hand/);
        return true;
      });
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= 9500 && elapsed < 12000, "guard wait took " + elapsed + " ms");
    `);
    const result = await contender.done;
    expect(result.status, result.output).toBe(0);
    expect(readFileSync(path)).toEqual(bytes);
    expect(readFileSync(marker, "utf8")).toBe(markerBytes);
    expect(journal.read().map((row) => row.event)).toEqual(["task-human"]);
  }));
}, 18000);

test("two independently paused cross-process reclaimers of the same dead approval owner maintain one owner and a stale reclaim or release cannot remove a live successor", async () => {
  const repo = makeTestTempDir("tickmarkr-approval-race-");
  const path = join(tickmarkrDir(repo), "approval.lock");
  writeFileSync(path, owner(dead));
  const take = (id: string) => `
    const { acquireApprovalSerialization } = await import("./src/run/lock.ts");
    mark("trying");
    const held = await acquireApprovalSerialization(repo, "${id}");
    if (!held.contended) throw new Error("expected contention");
    pause("held");
    held.release();
    pause("released");
    held.release();
  `;
  const first = worker(repo, pauseReclaim("approval") + take("first"));
  await first.at("dead");
  // The second worker has sampled the same dead record before entering the guard.
  const second = worker(repo, `
    const open = fs.openSync;
    let resumed = false;
    let reads = 0;
    fs.openSync = (path, ...args) => {
      if (!resumed && String(path).endsWith("/approval.lock.guard.0")) {
        if (JSON.parse(fs.readFileSync(repo + "/.tickmarkr/approval.lock")).pid !== ${dead}) throw new Error("expected dead generation");
        pause("observed");
        resumed = true;
      }
      if (resumed && String(path).endsWith("/approval.lock") && ++reads === 2) mark("waiting");
      return open(path, ...args);
    };
    syncBuiltinESMExports();
  ` + take("second"));
  await second.at("observed");
  const third = worker(repo, take("third"));
  await third.at("trying");
  await sleep(75);
  expect(third.saw("held")).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(owner(dead));
  await first.stop(); // SIGKILL strands the guard marker without changing the dead approval record.
  await third.at("held");
  const successor = readFileSync(path);
  expect(JSON.parse(successor.toString())).toMatchObject({ pid: third.proc.pid, runId: "third" });
  second.go("observed");
  await second.at("waiting");
  expect(second.saw("held")).toBe(false);
  expect(readFileSync(path)).toEqual(successor);

  third.go("held");
  await third.at("released");
  await second.at("held");
  const latest = readFileSync(path);
  expect(JSON.parse(latest.toString())).toMatchObject({ pid: second.proc.pid, runId: "second" });
  third.go("released");
  expect(await third.done).toMatchObject({ status: 0 });
  expect(readFileSync(path)).toEqual(latest);
  second.go("held");
  await second.at("released");
  second.go("released");
  expect(await second.done).toMatchObject({ status: 0 });
  expect(existsSync(path)).toBe(false);
}, 60000);

test("a guard reader paused across normal release and process exit cannot retire the replacement guard", async () => {
  const repo = makeTestTempDir("tickmarkr-guard-race-");
  const path = join(tickmarkrDir(repo), "approval.lock");
  const take = `
    const { acquireApprovalSerialization } = await import("./src/run/lock.ts");
    const held = await acquireApprovalSerialization(repo, "${runId}");
    held.release();
  `;
  writeFileSync(path, owner(dead));
  const first = worker(repo, pauseReclaim("approval") + take);
  await first.at("dead");
  const reader = worker(repo, `
    const open = fs.openSync;
    const link = fs.linkSync;
    let observed = false;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (String(path).endsWith("/approval.lock.guard.0")) {
        if (observed) mark("retried");
        else {
          observed = true;
          pause("sampled");
        }
      }
      return fd;
    };
    fs.linkSync = (from, to) => {
      if (String(to).endsWith("/approval.lock.guard.0.retired")) throw new Error("retired a live replacement");
      return link(from, to);
    };
    syncBuiltinESMExports();
  ` + take);
  await reader.at("sampled");
  first.go("dead");
  expect(await first.done).toMatchObject({ status: 0 });

  writeFileSync(path, owner(dead));
  const replacement = worker(repo, pauseReclaim("approval") + take);
  await replacement.at("dead");
  const guard = `${path}.guard.0`;
  const bytes = readFileSync(guard);
  const { ino } = statSync(guard);
  reader.go("sampled");
  await reader.at("retried");
  expect(readFileSync(guard)).toEqual(bytes);
  expect(statSync(guard).ino).toBe(ino);
  expect(readFileSync(path, "utf8")).toBe(owner(dead));
  replacement.go("dead");
  expect(await replacement.done).toMatchObject({ status: 0 });
  expect(await reader.done).toMatchObject({ status: 0 });
  expect(existsSync(path)).toBe(false);
}, 60000);

const specFile = "feature.prd.md";
function writeSpec(repo: string, goal: string): void {
  writeFileSync(join(repo, specFile), `# Race fixture

## T1: ${goal}
- shape: implement
- complexity: 3
- files: owned.txt
- humanGate: true
- acceptance:
  - record the requested result
`);
}

test("compile, resume, approval and both unlock routes work on a host without Perl", async () => {
  const { repo, fake, scriptPath } = setupRepo([T("T1")], { tasks: {} });
  writeSpec(repo, "Compile without a lock helper");
  await compile([specFile], repo);
  await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 0 });
  const graphLock = join(tickmarkrDir(repo), "graph.lock");
  const approvalLock = join(tickmarkrDir(repo), "approval.lock");
  const approvalRun = "run-no-perl-approval";
  const journal = Journal.create(repo, approvalRun);
  journal.append("task-human", "T1", { kind: "human-gate", reason: "operator decision needed" });
  writeSpec(repo, "Install a graph without a lock helper");

  const cases = [
    { lock: graphLock, bytes: owner(dead), command: `
      const { runDaemon } = await import("./src/run/daemon.ts");
      const { FakeAdapter } = await import("./src/adapters/fake.ts");
      await runDaemon(repo, { adapters: [new FakeAdapter(${JSON.stringify(scriptPath)})],
        runId: "${runId}", resume: true, approvalWindowMs: 0 });
    `, verify: () => expect(Journal.open(repo, runId).read().some((row) => row.event === "run-resume")).toBe(true) },
    { lock: graphLock, bytes: owner(dead), command: `
      const { compile } = await import("./src/cli/commands/compile.ts");
      await compile(["${specFile}"], repo);
    `, verify: () => expect(loadGraph(repo).tasks[0]?.goal).toContain("Install a graph") },
    { lock: approvalLock, bytes: owner(dead, approvalRun), command: `
      const { approve } = await import("./src/cli/commands/approve.ts");
      await approve(["${approvalRun}", "T1"], repo);
    `, verify: () => expect(journal.read().filter((row) => row.event === "task-approved")).toHaveLength(1) },
    ...[owner(dead), Buffer.from([0x80, 1])].map((bytes) => ({
      lock: graphLock, bytes, command: `
        const { unlock } = await import("./src/cli/commands/unlock.ts");
        console.log(await unlock(["${typeof bytes === "string" ? runId : "--garbage"}", "--yes"], repo));
      `, verify: (output: string) => expect(output).toMatch(/removed (stale|garbage) lock/),
    })),
  ];
  for (const { lock, bytes, command, verify } of cases) {
    writeFileSync(lock, bytes);
    const result = await worker(repo, command).done;
    expect.soft(result.status, result.output).toBe(0);
    if (result.status === 0) {
      expect(existsSync(lock)).toBe(false);
      verify(result.output);
    }
  }
}, 60000);

test("an append-only journal writer recovers a crashed CLI approval on a host without Perl", async () => {
  const { repo } = setupRepo([T("T1"), T("T2")], { tasks: {} });
  const journal = Journal.create(repo, runId);
  journal.append("task-human", "T1", { kind: "human-gate", reason: "operator decision needed" });
  const path = join(journal.dir, "journal.jsonl");
  const prefix = readFileSync(path);
  const seed = worker(repo, `
    const append = fs.appendFileSync;
    fs.appendFileSync = (path, body, ...args) => {
      if (String(path).endsWith("/journal.jsonl") && String(body).includes('"event":"task-approved"')) {
        append(path, Buffer.from(body).subarray(0, -1), ...args);
        process.kill(process.pid, "SIGKILL");
      }
      return append(path, body, ...args);
    };
    syncBuiltinESMExports();
    const { approve } = await import("./src/cli/commands/approve.ts");
    await approve(["${runId}", "T1", "--by", "crashed-operator"], repo);
  `, false);
  expect(await seed.done).toMatchObject({ status: null });
  expect(journal.read().map((row) => row.event)).toEqual(["task-human"]);
  const torn = readFileSync(path);
  expect(torn.length).toBeGreaterThan(prefix.length);
  expect(torn.subarray(0, prefix.length)).toEqual(prefix);
  const writer = worker(repo, `
    const { Journal } = await import("./src/run/journal.ts");
    const journal = Journal.open(repo, "${runId}");
    journal.append("task-dispatch", "T2", { attempt: 1 });
    journal.append("task-dispatch", "T2", { attempt: 2 });
  `);
  const result = await writer.done;
  expect(result.status, result.output).toBe(0);
  expect(readFileSync(path).subarray(0, torn.length + 1)).toEqual(Buffer.concat([torn, Buffer.from("\n")]));
  expect(journal.read().map((row) => row.event)).toEqual(["task-human", "task-approved", "task-dispatch", "task-dispatch"]);
  expect(journal.read()[1]?.data.by).toBe("crashed-operator");
  expect(existsSync(join(tickmarkrDir(repo), "approval.lock"))).toBe(false);

  journal.append("superseded", undefined, { by: "run-successor" });
  const superseded = readFileSync(path);
  const refused = await worker(repo, `
    import assert from "node:assert/strict";
    const { approve } = await import("./src/cli/commands/approve.ts");
    await assert.rejects(approve(["${runId}", "T1"], repo), /superseded by run-successor/);
  `).done;
  expect(refused.status, refused.output).toBe(0);
  expect(readFileSync(path)).toEqual(superseded);
  expect(existsSync(join(tickmarkrDir(repo), "approval.lock"))).toBe(false);
}, 30000);

test("a real compiler competing during resume can replace the graph only after daemon release. Its stale attempt preserves the daemon generation and repository claim. A paused real CLI scope projection serializes compile or daemon behind its save if it owns the graph. A newer graph installed before projection acquires ownership survives byte for byte. Preserve the idle projection oracles in tests/cli/approve-scope-merge.test.ts and tests/cli/approve-files-hint.test.ts.", async () => {
  const { repo, fake, scriptPath } = setupRepo([T("T1")], { tasks: {} });
  writeSpec(repo, "Keep the original graph");
  await compile([specFile], repo);
  await runDaemon(repo, { adapters: [fake], runId, approvalWindowMs: 0 });
  const lock = join(tickmarkrDir(repo), "graph.lock");
  const claim = repositoryClaimPath(repo)!;
  writeFileSync(lock, owner(dead));
  // Pause before the guarded mutation, at the entry to the compiler's lock acquisition.
  const compiler = worker(repo, `
    const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (String(path).endsWith("/graph.lock.guard.0")) {
        fs.openSync = open;
        syncBuiltinESMExports();
        if (JSON.parse(fs.readFileSync(repo + "/.tickmarkr/graph.lock")).pid !== ${dead}) throw new Error("expected dead graph");
        pause("observed");
      }
      return open(path, ...args);
    };
    syncBuiltinESMExports();
    const { compile } = await import("./src/cli/commands/compile.ts");
    await compile([${JSON.stringify(specFile)}], repo);
  `);
  await compiler.at("observed");
  const guardedCompiler = worker(repo, pauseReclaim("graph") + `
    const { compile } = await import("./src/cli/commands/compile.ts");
    await compile([${JSON.stringify(specFile)}], repo);
  `);
  await guardedCompiler.at("dead");
  const daemon = worker(repo, `
    const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      if (String(path).endsWith("/graph.lock.guard.0")) mark("attempt");
      return open(path, ...args);
    };
    syncBuiltinESMExports();
    const { runDaemon } = await import("./src/run/daemon.ts");
    const { FakeAdapter } = await import("./src/adapters/fake.ts");
    await runDaemon(repo, { adapters: [new FakeAdapter(${JSON.stringify(scriptPath)})],
      runId: ${JSON.stringify(runId)}, resume: true, approvalWindowMs: 0,
      narrate: (row) => { if (row.event === "run-resume") pause("resume"); } });
  `);
  await daemon.at("attempt");
  await sleep(75);
  expect(daemon.saw("resume")).toBe(false);
  expect(readFileSync(lock, "utf8")).toBe(owner(dead));
  expect(existsSync(claim)).toBe(false);
  await guardedCompiler.stop();
  await daemon.at("resume");
  const graphBefore = readFileSync(graphPath(repo));
  const generation = readFileSync(lock);
  const claimBytes = readFileSync(claim);
  expect(JSON.parse(generation.toString()).pid).toBe(daemon.proc.pid);
  writeSpec(repo, "Compile a newer graph");
  compiler.go("observed");
  expect(await compiler.done).toMatchObject({ status: 1, output: expect.stringMatching(/graph\.lock held by pid/) });
  expect(readFileSync(lock)).toEqual(generation);
  expect(readFileSync(claim)).toEqual(claimBytes);
  expect(readFileSync(graphPath(repo))).toEqual(graphBefore);
  daemon.go("resume");
  expect(await daemon.done).toMatchObject({ status: 0 });
  expect(existsSync(lock)).toBe(false);
  expect(existsSync(claim)).toBe(false);
  await compile([specFile], repo);
  expect(loadGraph(repo).tasks[0]?.goal).toContain("Compile a newer graph");

  for (const pauseAt of ["before-ownership", "save"]) {
    const scope = setupRepo([T("T1", { files: ["owned.txt"] })], { tasks: {} }).repo;
    writeSpec(scope, "Use the newly compiled graph");
    const journal = Journal.create(scope, runId);
    const hash = graphDefinitionHash(loadGraph(scope));
    journal.append("run-start", undefined, { graphDefinitionHash: hash });
    journal.append("task-human", "T1", { kind: "scope-request", paths: ["added.txt"], graphDefinitionHash: hash });
    const cli = worker(scope, `
      const open = fs.openSync;
      const rename = fs.renameSync;
      fs.openSync = (path, ...args) => {
        if ("${pauseAt}" === "before-ownership" && String(path).endsWith("/graph.lock.guard.0")) pause("projection");
        return open(path, ...args);
      };
      fs.renameSync = (from, to) => {
        if ("${pauseAt}" === "save" && String(to).endsWith("/graph.json")) pause("projection");
        return rename(from, to);
      };
      syncBuiltinESMExports();
      const { approve } = await import("./src/cli/commands/approve.ts");
      await approve([${JSON.stringify(runId)}, "T1", "--files", "added.txt"], repo);
    `);
    await cli.at("projection");
    expect(journal.read().slice(-2).map(({ event }) => event)).toEqual(["task-approved", "graph-rehash"]);
    if (pauseAt === "save") {
      await expect(compile([specFile], scope)).rejects.toThrow(/graph\.lock held by pid/);
      cli.go("projection");
      expect(await cli.done).toMatchObject({ status: 0 });
      expect(loadGraph(scope).tasks[0]?.files).toEqual(["owned.txt", "added.txt"]);
      await compile([specFile], scope);
    } else {
      await compile([specFile], scope);
      const bytes = readFileSync(graphPath(scope));
      cli.go("projection");
      expect(await cli.done).toMatchObject({ status: 0 });
      expect(readFileSync(graphPath(scope))).toEqual(bytes);
    }
  }
}, 90000);

test("the named and garbage routes refuse stale previews for a live successor", async () => {
  for (const route of ["named", "garbage"] as const) {
    const root = makeTestTempDir("tickmarkr-unlock-race-");
    const path = join(tickmarkrDir(root), "graph.lock");
    writeFileSync(path, route === "named" ? owner(dead) : Buffer.from([0x80, 1]));
    const unlocker = worker(root, `
      const { commitGarbageUnlock, commitUnlock, previewGarbageUnlock, previewUnlock } = await import("./src/run/lock.ts");
      const preview = "${route}" === "named" ? previewUnlock(repo, "${runId}") : previewGarbageUnlock(repo);
      if (!preview.held || !preview.eligible) throw new Error("expected eligible preview");
      pause("preview");
      const rename = fs.renameSync;
      const unlink = fs.unlinkSync;
      fs.renameSync = (path, ...args) => {
        if (String(path).endsWith("/graph.lock")) throw new Error("stale unlock displaced live generation");
        return rename(path, ...args);
      };
      fs.unlinkSync = (path) => {
        if (String(path).endsWith("/graph.lock")) throw new Error("stale unlock tried to unlink live generation");
        return unlink(path);
      };
      syncBuiltinESMExports();
      const result = "pid" in preview ? commitUnlock(repo, preview) : commitGarbageUnlock(repo, preview);
      if (result.removed || !/changed since preview|well-formed payload/.test(result.reason)) throw new Error(JSON.stringify(result));
    `);
    await unlocker.at("preview");
    unlinkSync(path); // operator recovered the old generation before this confirmation
    acquireRunLock(root, "compile");
    try {
      const bytes = readFileSync(path);
      const inode = statSync(path).ino;
      unlocker.go("preview");
      expect(await unlocker.done).toMatchObject({ status: 0 });
      expect(readFileSync(path)).toEqual(bytes);
      expect(statSync(path).ino).toBe(inode);
    } finally { releaseRunLock(root); }
  }
}, 30000);

test("named unlock refuses changed bytes even when inode, mtime, run and pid match the preview", () => {
  const root = makeTestTempDir("tickmarkr-unlock-bytes-");
  const path = join(tickmarkrDir(root), "graph.lock");
  writeFileSync(path, owner(dead));
  const time = new Date(1_700_000_000_000);
  utimesSync(path, time, time);
  const preview = previewUnlock(root, runId);
  if (!preview.held || !preview.eligible) throw new Error("expected eligible preview");
  writeFileSync(path, owner(dead) + " ");
  utimesSync(path, time, time);
  expect(commitUnlock(root, preview).removed).toBe(false);
  expect(readFileSync(path, "utf8")).toBe(owner(dead) + " ");
  expect(statSync(path).ino).toBe(preview.ino);
});

test("the live successor survives stale release or heartbeat", async () => {
  const root = makeTestTempDir("tickmarkr-heartbeat-race-");
  const path = join(tickmarkrDir(root), "graph.lock");
  const previous = worker(root, `
    const { acquireRunLock, releaseRunLock, HEARTBEAT_MS } = await import("./src/run/lock.ts");
    const interval = globalThis.setInterval;
    let beat;
    globalThis.setInterval = (fn, ms, ...args) => {
      if (ms === HEARTBEAT_MS) beat = fn;
      return interval(fn, ms, ...args);
    };
    acquireRunLock(repo, "compile");
    globalThis.setInterval = interval;
    pause("held");
    beat();
    releaseRunLock(repo);
  `);
  await previous.at("held");
  renameSync(path, `${path}.previous`); // simulate a replaced entry while the former owner is paused
  acquireRunLock(root, "compile");
  try {
    const old = new Date(1_700_000_000_000);
    utimesSync(path, old, old);
    const bytes = readFileSync(path);
    const before = statSync(path);
    previous.go("held");
    expect(await previous.done).toMatchObject({ status: 0 });
    expect(readFileSync(path)).toEqual(bytes);
    expect(statSync(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  } finally { releaseRunLock(root); }
}, 30000);
