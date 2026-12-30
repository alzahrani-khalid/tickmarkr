import childProcess, { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, openSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { HC_OUTPUT_CAP, HcClient, HcError, HcReadUnavailableError, spawnHc, type HcExecutor, type HcRaw } from "../../src/drivers/hc-client.js";
import { HerdrAppDriver } from "../../src/drivers/herdr-app.js";
import { FakeHerdrApp, type FakeRule, type FakeTerm } from "../helpers/fake-herdr-app.js";
import { makeRepo, makeTestTempDir, reapTestTempDirs } from "../helpers/tmprepo.js";

// SCOPE-2290 A7 (D-2187 add.581): the test-only in-process executor answers the Raw shape the fake hc binary gives,
// and the client keeps its error families, deadline and output cap on that answer.

afterAll(() => reapTestTempDirs());

const env = { PATH: process.env.PATH };
const term = (address: string, text: string): FakeTerm => ({
  address, argv: ["sh"], cwd: "/w", labels: { "tickmarkr.owner": "T1" }, state: "live", parent: null, die_with_parent: false,
  notify: false, keep: false, reported: true, status: { state: "idle" }, exit_code: null, signal: null, reason: null, pid: 7, turn: 2,
  screen: { text: `${text} screen`, complete: true }, history: { text: `${text} history`, complete: false, how: "history", why: "truncated" },
});
function pair() {
  const f = new FakeHerdrApp(makeTestTempDir("hcexec-"), { terminals: { t1: term("t1", "one"), t2: { ...term("t2", "two"), state: "finished", exit_code: 0 } } });
  const real = new HcClient({ hcBin: f.hc, appBin: f.app, env, timeoutMs: 10_000 });
  const inProcess = new HcClient({ hcBin: f.hc, appBin: f.app, env, timeoutMs: 10_000, executor: f.executor() });
  return { f, real, inProcess };
}
const failure = async (p: Promise<unknown>): Promise<HcError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(HcError);
  return e as HcError;
};
const shape = (e: HcError) => ({ name: e.name, family: e.family, reason: e.reason, kind: e.kind, diagnostics: e.diagnostics, message: e.message });
const settle = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: unknown) => (e instanceof HcError ? { err: shape(e) } : { thrown: String(e) }));

test("an in-process hc executor answers a list and a read with the same parsed result the fake hc binary gives for the same state", async () => {
  const { f, real, inProcess } = pair();
  const viaBinary = { list: await real.list(), screen: await real.read("t1", 0), history: await real.read("t1", 1000), get: await real.get("t2") };
  expect(f.inProcessCalls).toBe(0);
  const binaryCalls = f.calls();
  f.clearCalls();
  const viaExecutor = { list: await inProcess.list(), screen: await inProcess.read("t1", 0), history: await inProcess.read("t1", 1000), get: await inProcess.get("t2") };
  expect(viaExecutor).toEqual(viaBinary);
  expect(viaBinary.list.terminals.map((t) => t.address)).toEqual(["t1", "t2"]);
  expect(viaBinary.screen).toEqual({ text: "one screen", complete: true, how: "screen" });
  expect(viaBinary.history).toEqual({ text: "one history", complete: false, how: "history", why: "truncated" });
  // The list and both reads run in process. The pinned get delegates under R94a.
  expect(f.calls()).toEqual(binaryCalls);
  expect(f.inProcessCalls).toBe(3);
});

test("an in-process hc executor failure surfaces the same error family and diagnostics as a failing binary", async () => {
  const { f, real, inProcess } = pair();
  // Auditable per-call parity on both sides of R94a's boundary, including an actual in-process refusal.
  f.rule({ match: ["send", "t1"], stderr: '{"error":{"kind":"busy","message":"input pending"}}\n', exit: 4 });
  f.rule({ tool: "herdr-app", match: ["ls"], output: "not json" });
  for (const [label, admitted, call] of [
    ["scripted exit", false, (c: HcClient) => c.send("t1", "hi")],
    ["missing get", false, (c: HcClient) => c.get("t9")],
    ["missing read", true, (c: HcClient) => c.read("t9", 0)],
    ["finished send", true, (c: HcClient) => c.send("t2", "hi")],
    ["rm live", false, (c: HcClient) => c.rm("t1")],
    ["window", false, (c: HcClient) => c.app("app-ls", ["ls"])],
  ] as const) {
    const binary = await failure(call(real));
    const before = f.inProcessCalls;
    f.clearCalls();
    const executor = await failure(call(inProcess));
    expect(shape(executor), label).toEqual(shape(binary));
    expect(f.calls().length, label).toBeGreaterThan(0);
    expect(f.inProcessCalls - before, label).toBe(admitted ? f.calls().length : 0);
  }
  const kinds = await failure(inProcess.send("t1", "hi"));
  expect(kinds).toMatchObject({ family: "send", kind: "busy", diagnostics: { op: "hc send t1", exit: 4, timedOut: false } });
  const unreadable = await failure(inProcess.app("app-ls", ["ls"], 2_000));
  expect(unreadable).toBeInstanceOf(HcReadUnavailableError);
  expect(unreadable.family).toBe("app-ls");
  expect(f.inProcessCalls).toBe(2);

  const missingBin = join(f.dir, "absent", "hc");
  const missing = await spawnHc(missingBin, ["send", "t1", "hi", "--json"], { env, timeoutMs: 10_000, outputCap: HC_OUTPUT_CAP });
  expect(missing.spawnError).toContain("ENOENT");
  const unavailable = await failure(new HcClient({ hcBin: missingBin, env }).send("t1", "hi"));
  for (const executor of [
    () => { throw new Error(missing.spawnError); },
    async () => { throw new Error(missing.spawnError); },
  ]) {
    expect(shape(await failure(new HcClient({ hcBin: missingBin, env, executor }).send("t1", "hi")))).toEqual(shape(unavailable));
  }
});

test("hc executor validation preserves the native result for empty binaries and sparse argv", async () => {
  const { f } = pair();
  const sparse = Array<string>(2);
  sparse[0] = "ls";
  let asked = 0;
  const executor: HcExecutor = async (bin) => {
    asked++;
    return {
      stdout: bin === f.hc ? '{"hidden_finished":0,"terminals":[]}' : '{"spaces":[]}',
      stderr: "", exit: 0, signal: null, timedOut: false, capped: false,
    };
  };
  f.rule({ tool: "herdr-app", match: ["ls"], output: '{"spaces":[{"id":"from binary","tabs":[]}]}' });
  for (const [name, paths, call] of [
    ["empty hc", { hcBin: "" }, (c: HcClient) => c.list()],
    ["empty app", { appBin: "" }, (c: HcClient) => c.app("app-ls", ["ls"])],
    ["sparse app argv", {}, (c: HcClient) => c.app("app-ls", sparse)],
  ] as const) {
    const opts = { hcBin: f.hc, appBin: f.app, env, ...paths };
    const expected = await settle(call(new HcClient(opts)));
    if (name.startsWith("empty")) expect(expected, name).toMatchObject({ thrown: expect.stringContaining("ERR_INVALID_ARG_VALUE") });
    expect.soft(await settle(call(new HcClient({ ...opts, executor }))), name).toEqual(expected);
    expect.soft(asked, name).toBe(0);
    asked = 0;
  }
});

test("a declined hc call with a positive fractional millisecond left reports the binary's invocation error", async () => {
  const now = vi.spyOn(performance, "now");
  try {
    for (const code of ["ENOENT", "EACCES"]) {
      const { f } = pair();
      if (code === "ENOENT") unlinkSync(f.hc); else chmodSync(f.hc, 0o644);
      const opts = { hcBin: f.hc, env, now: () => 0 };
      const binary = await failure(new HcClient(opts).list(1));
      expect(binary.reason, code).toContain(code);
      const fake = f.executor();
      now.mockReturnValue(0);
      const executor: HcExecutor = (...args) => {
        const pending = fake(...args);
        now.mockReturnValue(0.5);
        return pending;
      };
      const delegated = await failure(new HcClient({ ...opts, executor }).list(1));
      expect.soft(shape(delegated), code).toEqual(shape(binary));
      expect(f.inProcessCalls, code).toBe(0);
    }
  } finally { now.mockRestore(); }
});

test("hc executor timers leave the fractional deadline intact even on an early timer wakeup", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const now = vi.spyOn(performance, "now");
  try {
    for (const [elapsedTimers, elapsedClock] of [[2, 2.3], [3, 2.9]]) {
      now.mockReturnValue(0);
      let complete!: (answer: HcRaw) => void;
      const executor: HcExecutor = () => {
        now.mockReturnValue(0.3);
        return new Promise((resolve) => { complete = resolve; });
      };
      const result = settle(new HcClient({ hcBin: "/nonexistent/hc", env, executor }).send("t1", "x", 3));
      now.mockReturnValue(elapsedClock);
      await vi.advanceTimersByTimeAsync(elapsedTimers);
      complete({ stdout: '{"started":null,"status":"idle","turn":3}', stderr: "", exit: 0, signal: null, timedOut: false, capped: false });
      expect.soft(await result, `clock at ${elapsedClock} ms`).toEqual({ ok: { started: null, status: "idle", turn: 3 } });
    }
  } finally {
    now.mockRestore();
    vi.useRealTimers();
  }
});

test("an hc executor answer over either stream cap reports the cap before its timed-out flag", async () => {
  for (const stream of ["stdout", "stderr"] as const) {
    const answer: HcRaw = { stdout: "partial out", stderr: "partial err", exit: null, signal: "SIGKILL", timedOut: true, capped: false };
    answer[stream] = "x".repeat(2_048);
    const c = new HcClient({ hcBin: "/nonexistent/hc", env, outputCap: 1_024, executor: async () => answer });
    await expect.soft(c.send("t1", "x")).rejects.toMatchObject({
      family: "send", reason: "output exceeded the 1024-byte cap (killed)",
      diagnostics: { stdout: answer.stdout.slice(0, 1_024), stderr: answer.stderr.slice(0, 1_024), timedOut: false, signal: null },
    });
  }
});

test("an in-process executor answer is still held to the call deadline and output cap, and a throw could not be invoked", async () => {
  const { f } = pair();
  const hung: HcExecutor = () => new Promise(() => {});
  const late = new HcClient({ hcBin: f.hc, env, timeoutMs: 120, executor: hung });
  await expect(late.send("t1", "x")).rejects.toMatchObject({ family: "send", reason: "timed out after 120 ms (killed)", diagnostics: { timedOut: true, exit: null } });
  const huge: HcExecutor = async () => ({ stdout: "x".repeat(4_096), stderr: "", exit: 0, signal: null, timedOut: false, capped: false });
  const capped = new HcClient({ hcBin: f.hc, env, outputCap: 1_024, executor: huge });
  await expect(capped.send("t1", "x")).rejects.toMatchObject({ family: "send", reason: "output exceeded the 1024-byte cap (killed)" });
  const broken = new HcClient({ hcBin: f.hc, env, executor: async () => { throw new Error("executor fault"); } });
  await expect(broken.send("t1", "x")).rejects.toMatchObject({ family: "send", reason: "could not be invoked (executor fault)" });
  // The bounds the client hands an executor are its own.
  const seen: unknown[] = [];
  const spy = new HcClient({ hcBin: f.hc, env, timeoutMs: 10_000, outputCap: 2_048, executor: (bin, args, bounds) => { seen.push({ bin, args, bounds }); return f.executor()(bin, args, bounds); } });
  await spy.get("t1");
  expect(seen).toEqual([{ bin: f.hc, args: ["get", "t1", "--json"], bounds: { env, timeoutMs: 10_000, outputCap: 2_048 } }]);
});

// Repair (review of A7): the bounded input class an injected executor must answer exactly as the binary — the UTF-8 byte
// cap on either stream, a scripted sleep reaped by the client's own spawn, a one-shot rule a concurrent call could take,
// an answer overdue because the event loop was blocked, and a throw of any shape.
test("an in-process hc executor keeps the binary's byte cap, deadline, reaping and rule choice, and normalises every throw", async () => {
  // Every field matches, the retained stdout and stderr and the message included (execFile cuts the chunk by characters).
  // Byte cap: 600 é is 1200 UTF-8 bytes but 600 UTF-16 units; 300 é stays under the 1024-byte cap.
  const body = (n: number) => JSON.stringify({ text: "é".repeat(n), complete: true, how: "screen" }) + "\n";
  for (const [label, n, stream] of [["stdout over", 600, "out"], ["stderr over", 600, "err"], ["stdout under", 300, "out"], ["stderr under", 300, "err"]] as const) {
    const { f } = pair();
    f.rule({ match: ["read", "t1"], output: stream === "out" ? body(n) : body(1), ...(stream === "err" ? { stderr: "é".repeat(n) } : {}) });
    const real = new HcClient({ hcBin: f.hc, env, outputCap: 1_024 });
    const inProcess = new HcClient({ hcBin: f.hc, env, outputCap: 1_024, executor: f.executor() });
    if (n === 300) { expect(await inProcess.read("t1", 0), label).toEqual(await real.read("t1", 0)); continue; }
    const binary = await failure(real.read("t1", 0));
    expect(binary.reason, label).toBe("output exceeded the 1024-byte cap (killed)");
    expect(shape(await failure(inProcess.read("t1", 0))), label).toEqual(shape(binary));
    expect(f.inProcessCalls, label).toBe(0); // over the cap, the binary answered both: its pipe chunks set what is kept
  }
  // A scripted sleep is declined and spawned by the client: it times out only once the child is reaped, SIGKILL and all.
  {
    const { f } = pair();
    f.rule({ match: ["send", "t1"], sleepMs: 5_000 });
    const binary = await failure(new HcClient({ hcBin: f.hc, env, timeoutMs: 300 }).send("t1", "x"));
    const executor = await failure(new HcClient({ hcBin: f.hc, env, timeoutMs: 300, executor: f.executor() }).send("t1", "x"));
    expect(binary.diagnostics).toMatchObject({ timedOut: true, signal: "SIGKILL" });
    expect(shape(executor)).toEqual(shape(binary));
    expect(f.inProcessCalls).toBe(0);
  }
  // Two concurrent sends: the one-shot immediate rule answers one in-process, the sleeping rule behind it times the
  // other out through a real child — never both served in-process off one shared choice.
  {
    const { f } = pair();
    f.rule({ match: ["send", "t1"], once: true, pass: true }, { match: ["send", "t1"], sleepMs: 5_000 });
    const c = new HcClient({ hcBin: f.hc, env, timeoutMs: 1_000, executor: f.executor() });
    const t0 = performance.now();
    const both = await Promise.allSettled([c.send("t1", "a"), c.send("t1", "b")]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ family: "send", reason: "timed out after 1000 ms (killed)", diagnostics: { signal: "SIGKILL" } });
    expect(f.inProcessCalls).toBe(1);
    expect(performance.now() - t0).toBeLessThan(4_000);
  }
  // An answer that blocked the event loop past the deadline is overdue, whether the block was sync or inside an async fn.
  const ok: HcRaw = { stdout: '{"text":"x","complete":true,"how":"screen"}\n', stderr: "", exit: 0, signal: null, timedOut: false, capped: false };
  const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* hold the loop */ } };
  for (const [label, executor] of [
    ["sync block", () => { block(150); return Promise.resolve(ok); }],
    ["async block", async () => { block(150); return ok; }],
  ] as [string, HcExecutor][]) {
    const c = new HcClient({ hcBin: "/nonexistent/hc", env, timeoutMs: 40, executor });
    await expect(c.send("t1", "x"), label).rejects.toMatchObject({ family: "send", reason: "timed out after 40 ms (killed)", diagnostics: { timedOut: true } });
  }
  // A throw of any shape, sync or async, is the binary's could-not-be-invoked family, never an escaped plain error.
  for (const [label, executor, why] of [
    ["sync Error", () => { throw new Error("sync executor fault"); }, "sync executor fault"],
    ["sync string", () => { throw "plain fault"; }, "plain fault"],
    ["async Error", async () => { throw new Error("async executor fault"); }, "async executor fault"],
    ["async value", () => Promise.reject(42), "42"],
  ] as [string, HcExecutor, string][]) {
    const e = await failure(new HcClient({ hcBin: "/nonexistent/hc", env, executor }).send("t1", "x"));
    expect(shape(e), label).toMatchObject({ family: "send", reason: `could not be invoked (${why})` });
  }
}, 60_000);

// Repair (second review of A7): the whole input class the reviewer reproduced, each item through HcClient.
test("an in-process hc executor never blocks on a lock another process holds, and a declined call keeps only its remaining deadline", async () => {
  // A spawned call holds the state lock (its one-shot rule writes into a FIFO nobody reads yet); a send with a 200 ms
  // deadline must time out by SIGKILL near 200 ms without its effect, through either transport, never served in-process.
  const outcomes: unknown[] = [];
  for (const mode of ["binary", "executor"] as const) {
    const dir = makeTestTempDir("hcexec-lock-");
    const f = new FakeHerdrApp(dir, { execute: true });
    const io = join(dir, "pause-write"), marker = join(dir, "second-effect");
    execFileSync("mkfifo", [io]);
    f.rule({ match: [], once: true, pass: true, write: { [io]: "ready" } }, { match: ["send"], write: { [marker]: "sent" }, output: '{"started":null,"status":null,"turn":1}' });
    const c = new HcClient({ hcBin: f.hc, env, timeoutMs: 5_000, executor: mode === "executor" ? f.executor() : undefined });
    let first: Promise<PromiseSettledResult<unknown>[]> | undefined;
    let writer: PromiseSettledResult<unknown> | undefined, drained: string | undefined;
    try {
      first = Promise.allSettled([c.run(["--cwd", dir, "--", "/usr/bin/true"])]);
      for (const end = Date.now() + 3_000; !existsSync(f.statePath + ".lock") && Date.now() < end;) await new Promise((r) => setTimeout(r, 1));
      expect(existsSync(f.statePath + ".lock"), mode).toBe(true);
      const t0 = performance.now();
      const err = await failure(c.send("t1", "x", 200));
      const ms = performance.now() - t0;
      expect(ms, mode).toBeLessThan(550);
      outcomes.push({ reason: err.reason, signal: err.diagnostics.signal, inProcess: f.inProcessCalls, wrote: existsSync(marker) });
    } finally {
      // A nonblocking open lets a writer through even when the assertion aborted before it reached the FIFO.
      let reader: number | undefined;
      try {
        reader = openSync(io, constants.O_RDONLY | constants.O_NONBLOCK);
      } finally {
        try {
          writer = (await first)?.[0];
          if (reader !== undefined && writer?.status === "fulfilled") drained = readFileSync(reader, "utf8");
        } finally {
          if (reader !== undefined) closeSync(reader);
        }
      }
    }
    expect(writer, mode).toMatchObject({ status: "fulfilled" });
    expect(drained, mode).toBe("ready");
  }
  expect(outcomes).toEqual([0, 1].map(() => ({ reason: "timed out after 200 ms (killed)", signal: "SIGKILL", inProcess: 0, wrote: false })));
  // A decision that spends the whole budget declining spawns nothing; one that spends part of it spawns with the rest.
  const { f } = pair();
  const readyPipe = join(f.dir, "send-ready");
  execFileSync("mkfifo", [readyPipe]);
  f.rule({ match: ["send", "t1"], write: { [readyPipe]: "ready" }, sleepMs: 5_000 });
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const slow = (ms: number): HcExecutor => () => { elapsed += ms; return undefined; };
  const launch = vi.spyOn(childProcess, "execFile");
  syncBuiltinESMExports();
  // execFile arms its native timeout after spawn returns. Wait inside spawn for the real hc
  // to log the send and write to the FIFO before starting the remaining 400 ms.
  const prototype = ChildProcess.prototype as ChildProcess & { spawn(options: object): number };
  const nativeSpawn = prototype.spawn;
  const start = vi.spyOn(prototype, "spawn");
  try {
    const spent = await failure(new HcClient({ hcBin: f.hc, env, executor: slow(300) }).send("t1", "x", 200));
    expect(spent).toMatchObject({ reason: "timed out after 200 ms (killed)", diagnostics: { timedOut: true, signal: "SIGKILL" } });
    expect(launch).not.toHaveBeenCalled();
    expect(f.calls()).toEqual([]);

    let ready: string | undefined;
    start.mockImplementationOnce(function (this: ChildProcess, options) {
      const status = nativeSpawn.call(this, options);
      if (status === 0) ready = spawnSync("cat", [readyPipe], { encoding: "utf8", timeout: 3_000 }).stdout;
      return status;
    });
    const rest = await failure(new HcClient({ hcBin: f.hc, env, executor: slow(600) }).send("t1", "x", 1_000));
    expect(ready).toBe("ready");
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![2]).toMatchObject({ timeout: 400, killSignal: "SIGKILL" });
    expect(rest).toMatchObject({ reason: "timed out after 1000 ms (killed)", diagnostics: { timedOut: true, signal: "SIGKILL" } });
    expect(f.hcCalls("send")).toHaveLength(1);
  } finally {
    start.mockRestore();
    launch.mockRestore();
    syncBuiltinESMExports();
    clock.mockRestore();
  }
}, 60_000);

test("an in-process hc executor keeps a timed-out answer's own diagnostics and the binary's no-deadline 0 ms bound", async () => {
  const { f, real, inProcess } = pair();
  const list = await spawnHc(f.hc, ["ls", "--all", "--json"], { env, timeoutMs: 10_000, outputCap: 64 * 1024 });
  const replay: HcRaw = { ...list, exit: null, signal: "SIGKILL", timedOut: true, stderr: "partial" };
  const e = await failure(new HcClient({ hcBin: f.hc, env, executor: async () => replay }).list());
  expect(e.diagnostics).toEqual({ op: "hc ls --all", exit: null, signal: "SIGKILL", timedOut: true, stdout: list.stdout, stderr: "partial" });
  // execFile's timeout 0 is no deadline: a 0 ms bound answers through either transport.
  f.rule({ match: ["send", "t1"], output: '{"started":null,"status":"idle","turn":3}\n' });
  const viaBinary = await real.send("t1", "x", 0);
  expect(await inProcess.send("t1", "x", 0)).toEqual(viaBinary);
  expect(f.inProcessCalls).toBe(1);
});

test("an in-process hc executor throw of any shape could not be invoked, with a reason that is never empty", async () => {
  const bare = Object.create(null) as object;
  for (const [label, executor, why] of [
    ["sync null-prototype", () => { throw bare; }, "[object Object]"],
    ["async null-prototype", () => Promise.reject(bare), "[object Object]"],
    ["sync empty Error", () => { throw new Error(); }, "the executor failed without a reason"],
    ["async empty Error", async () => { throw new Error(); }, "the executor failed without a reason"],
    ["sync empty string", () => { throw ""; }, "the executor failed without a reason"],
    ["async empty string", () => Promise.reject(""), "the executor failed without a reason"],
  ] as [string, HcExecutor, string][]) {
    const e = await failure(new HcClient({ hcBin: "/nonexistent/hc", env, executor }).send("t1", "x"));
    expect(shape(e), label).toMatchObject({ family: "send", reason: `could not be invoked (${why})`, diagnostics: { exit: null, signal: null, timedOut: false } });
  }
});

// Scripted exit statuses and argv/stream encodings that cross the process boundary.
test("an in-process hc executor answers every rule exit and text encoding exactly as the fake hc binary", async () => {
  const receipt = '{"started":null,"status":"idle","turn":1}\n';
  for (const exit of [0, 1, 4, 255, 256, 257, 511, -1, -255]) {
    const { f, real, inProcess } = pair();
    f.rule({ match: ["send", "t1"], output: receipt, exit });
    const viaBinary = await settle(real.send("t1", "x"));
    expect(await settle(inProcess.send("t1", "x")), `exit ${exit}`).toEqual(viaBinary);
    expect(viaBinary, `exit ${exit}`).toEqual((exit & 0xff) === 0 ? { ok: expect.anything() } : { err: expect.objectContaining({ reason: `exited ${exit & 0xff}` }) });
    expect(f.inProcessCalls, `exit ${exit}`).toBe(0);
  }
  for (const text of ["a\0b", "lone \uD800 high", "lone \uDC00 low", "pair \uD83D\uDE00 ok"]) {
    const { f, real, inProcess } = pair();
    const viaBinary = await settle(real.send("t1", text));
    const binaryCalls = f.calls(); f.clearCalls();
    expect(await settle(inProcess.send("t1", text)), text).toEqual(viaBinary);
    expect(f.calls(), text).toEqual(binaryCalls);
    expect(f.inProcessCalls, text).toBe(0);
    // The raw characters inside the JSON text (not \u escapes), as a program printing them would write them.
    f.rule({ match: ["read", "t1"], output: `{"text":"${text.replace("\0", "")}","complete":true,"how":"screen"}\n` });
    const read = await real.read("t1", 0);
    expect(await inProcess.read("t1", 0), text).toEqual(read);
    expect(read.text, text).toBe(Buffer.from(text.replace("\0", ""), "utf8").toString("utf8"));
  }
}, 60_000);

// Repair (third review of A7): every call whose answer depends on the process boundary is the binary's own answer.
test("an in-process hc executor leaves to the binary every call whose answer depends on the process boundary", async () => {
  const receipt = '{"started":null,"status":"idle","turn":1}\n';
  // A send rule writes into a FIFO nobody reads, then a marker: killed at its deadline, never blocking the runner.
  for (const mode of ["binary", "executor"] as const) {
    const dir = makeTestTempDir("hcexec-fifo-");
    const f = new FakeHerdrApp(dir, { terminals: { t1: term("t1", "one") } });
    const io = join(dir, "fifo"), marker = join(dir, "marker");
    execFileSync("mkfifo", [io]);
    f.rule({ match: ["send", "t1"], write: { [io]: "x", [marker]: "sent" }, output: receipt });
    const t0 = performance.now();
    const e = await failure(new HcClient({ hcBin: f.hc, env, executor: mode === "executor" ? f.executor() : undefined }).send("t1", "x", 200));
    expect(performance.now() - t0, mode).toBeLessThan(550);
    expect({ reason: e.reason, signal: e.diagnostics.signal, wrote: existsSync(marker), inProcess: f.inProcessCalls }, mode)
      .toEqual({ reason: "timed out after 200 ms (killed)", signal: "SIGKILL", wrote: false, inProcess: 0 });
  }
  // Script faults (a directory or a missing parent as a write target, an exit Node refuses), output past the cap on
  // one stream or both, and a live pid probe: the binary owns the result, resulting state, rules and call log.
  const cases: [string, (dir: string) => FakeRule, number][] = [
    ["directory target", (dir) => ({ match: ["send", "t1"], write: { [dir]: "x" }, output: receipt }), 64 * 1024],
    ["missing parent", (dir) => ({ match: ["send", "t1"], mutate: { t1: { turn: 9 } }, write: { [join(dir, "no", "file")]: "x" }, output: receipt }), 64 * 1024],
    ["exit -0.5", () => ({ match: ["send", "t1"], output: receipt, exit: -0.5 }), 64 * 1024],
    ["exit 1.5", () => ({ match: ["send", "t1"], output: receipt, exit: 1.5 }), 64 * 1024],
    ["stdout é over", () => ({ match: ["send", "t1"], output: "é".repeat(120_000) }), 96_000],
    ["stderr é over", () => ({ match: ["send", "t1"], output: receipt, stderr: "é".repeat(120_000) }), 96_000],
    ["both over", () => ({ match: ["send", "t1"], output: "é".repeat(40_000), stderr: "é".repeat(40_000) }), 20_000],
  ];
  for (const [label, rule, cap] of cases) {
    const binaryDir = makeTestTempDir("hcexec-b-"), inDir = makeTestTempDir("hcexec-i-");
    const fb = new FakeHerdrApp(binaryDir, { terminals: { t1: term("t1", "one") } }), fi = new FakeHerdrApp(inDir, { terminals: { t1: term("t1", "one") } });
    fb.rule(rule(binaryDir)); fi.rule(rule(inDir));
    const viaBinary = await settle(new HcClient({ hcBin: fb.hc, env, outputCap: cap }).send("t1", "x"));
    const viaExecutor = await settle(new HcClient({ hcBin: fi.hc, env, outputCap: cap, executor: fi.executor() }).send("t1", "x"));
    // Two real processes: how much of a stream came before the cut is the kernel's to say, so only that there was an answer past the cap counts.
    const told = (text: string) => text.replaceAll(inDir, binaryDir).replace(/(?:\\n *(?:stdout|stderr): )?é+(?:…\[\d+ more bytes\])?/g, "");
    const local = (v: unknown) => JSON.parse(told(JSON.stringify(v)));
    expect(local(viaExecutor), label).toEqual(local(viaBinary));
    expect(viaBinary, label).toMatchObject({ err: expect.anything() });
    expect({ state: local(fi.read()), calls: fi.calls(), inProcess: fi.inProcessCalls }, label)
      .toEqual({ state: local(fb.read()), calls: fb.calls(), inProcess: 0 });
  }
  {
    const { f, real, inProcess } = pair();
    f.update((s) => { Object.assign(s.terminals.t1, { spawned: true, pid: process.pid }); });
    const viaBinary = await real.list();
    expect(viaBinary.terminals.find((t) => t.address === "t1")?.state).toBe("live");
    expect(await inProcess.list()).toEqual(viaBinary);
    expect.soft(f.inProcessCalls).toBe(0); // the live pid probe belongs to the binary
  }
}, 120_000);

test("the fake hc executor admits only bounded list read and send calls with ordinary fixture rules", async () => {
  const list = (c: HcClient) => c.list();
  const read = (c: HcClient) => c.read("t1", 0);
  const send = (c: HcClient) => c.send("t1", "hello world");
  const app = (c: HcClient) => c.app("app-ls", ["ls"]);
  const withLayout = (f: FakeHerdrApp): void => f.update((s) => {
    s.app = { window: true, nextTab: 0, spaces: [{ id: "spA", name: "space", tabs: [{ id: "tb1", name: "tab", terminals: ["t1"] }] }] };
  });
  interface Cell {
    name: string;
    call: (c: HcClient) => Promise<unknown>;
    admitted?: boolean;
    prepare?: (f: FakeHerdrApp) => void;
    opts?: { outputCap?: number; env?: NodeJS.ProcessEnv };
    error?: RegExp;
    artifact?: string;
    /** Bypass even asking the executor so the native outcome wins. */
    bypass?: true;
  }
  const receiptRule = (f: FakeHerdrApp): void => f.rule(
    { match: ["send", "t1"], output: '{"started":null,"status":"idle","turn":1}' },
    { match: ["keys", "t1"], output: '{"status":"idle","turn":1}' },
  );
  const cells: Cell[] = [
    { name: "exhaustive list", call: list, admitted: true },
    { name: "screen", call: read, admitted: true },
    { name: "history", call: (c) => c.read("t1", 1_000), admitted: true },
    { name: "ordinary send", call: send, admitted: true },
    { name: "printable send at size limit", call: (c) => c.send("t1", "x".repeat(16 * 1024)), admitted: true },
    { name: "send with no deadline", call: (c) => c.send("t1", "hello", 0), admitted: true },
    { name: "send below timer overflow", call: (c) => c.send("t1", "hello", 2 ** 31 - 1), admitted: true },
    { name: "exact default cap", call: list, opts: { outputCap: HC_OUTPUT_CAP }, admitted: true },
    { name: "core-environment fixture read", call: read, admitted: true,
      opts: { env: { ...env, FOO: "client", HC_SCOPE: "launcher", HC_TERMINAL_ID: "t0", HC_TERMINAL_SOCKET: "/tmp/hc.sock", VITEST_MAX_FORKS: "3" } } },
    { name: "built-in send refusal", call: (c) => c.send("t2", "hello"), admitted: true, error: /exited 11 \(finished\)/ },
    { name: "one-shot passing state edit", call: send, admitted: true,
      prepare: (f) => f.rule({ match: ["send"], once: true, pass: true, mutate: { t1: { turn: 9 } } }) },
    { name: "one-shot bad read recovers", call: read, admitted: true,
      prepare: (f) => f.rule({ match: ["read"], once: true, output: "{" }) },
    { name: "unrelated rules have no bearing on read", call: read, admitted: true,
      prepare: (f) => f.rule({ match: ["send"], exit: 4 }, { tool: "herdr-app", match: [], signal: "SIGTERM" }) },
    { name: "script fault after a staged rule", call: read, error: /^exited 1$/,
      prepare: (f) => {
        f.setTerm("t1", { screen: undefined });
        f.rule({ match: ["read"], once: true, pass: true, mutate: { t1: { turn: 9 } } });
      } },
    { name: "nondefault cap even for small output", call: read, opts: { outputCap: 64 * 1024 } },
    { name: "default cap exceeded", call: read, error: /output exceeded/,
      prepare: (f) => f.rule({ match: ["read"], once: true, mutate: { t1: { turn: 9 } }, stderr: "x".repeat(HC_OUTPUT_CAP + 1) }) },
    { name: "explicit exit zero", call: list, prepare: (f) => f.rule({ match: ["ls"], once: true, pass: true, exit: 0 }) },
    { name: "explicit nonzero exit", call: send, error: /exited 4 \(busy\)/,
      prepare: (f) => f.rule({ match: ["send"], once: true, exit: 4, stderr: '{"error":{"kind":"busy","message":"input pending"}}' }) },
    { name: "explicit sleep zero", call: send, prepare: (f) => f.rule({ match: ["send"], once: true, pass: true, sleepMs: 0 }) },
    { name: "scripted sleep", call: send, prepare: (f) => f.rule({ match: ["send"], once: true, pass: true, sleepMs: 5 }) },
    { name: "empty write map", call: send, prepare: (f) => f.rule({ match: ["send"], once: true, pass: true, write: {} }) },
    { name: "write target", call: send, artifact: "marker",
      prepare: (f) => f.rule({ match: ["send"], once: true, pass: true, write: { [join(f.dir, "marker")]: "sent" } }) },
    { name: "signal", call: list, error: /ended by signal SIGTERM/,
      prepare: (f) => f.rule({ match: ["ls"], once: true, signal: "SIGTERM" }) },
    { name: "multiline text", call: (c) => c.send("t1", "two\nlines") },
    { name: "flag-shaped text", call: (c) => c.send("t1", "--force") },
    { name: "unpaired argument surrogate", call: (c) => c.send("t1", "bad \uD800 text") },
    { name: "unpaired reply surrogate", call: read,
      prepare: (f) => f.rule({ match: ["read"], output: '{"text":"\uD800","complete":true,"how":"screen"}' }) },
    { name: "oversized but spawnable text", call: (c) => c.send("t1", "x".repeat(16 * 1024 + 1)) },
    { name: "live spawned terminal", call: list, prepare: (f) => f.setTerm("t1", { spawned: true, pid: process.pid }) },
    { name: "nonstandard list argv", call: (c) => c.hc("ls", ["ls", "--all", "--extra"]) },
    { name: "nonstandard read argv", call: (c) => c.hc("read", ["read", "t1", "--lines", "00"]) },
    { name: "server status", call: (c) => c.status() },
    { name: "get", call: (c) => c.get("t1") },
    { name: "label", call: (c) => c.label("t1", ["tag=fixture"]) },
    { name: "keep", call: (c) => c.keepOff("t1") },
    { name: "kill", call: (c) => c.kill("t1") },
    { name: "remove", call: (c) => c.rm("t2") },
    { name: "keys", call: (c) => c.keys("t1", ["enter"]) },
    { name: "wait", call: (c) => c.wait("t1", 200) },
    { name: "run", call: (c) => c.run(["--cwd", "/w", "--", "true"]) },
    { name: "layout", call: app, prepare: withLayout },
    { name: "tab rename", call: (c) => c.app("tab-rename", ["do", "tab.rename", "--id", "tb1", "--name", "new"]), prepare: withLayout },
    { name: "pane split", call: (c) => c.app("pane-split", ["do", "pane.split", "--pane", "pt1", "--argv", '["true"]']),
      prepare: (f) => { withLayout(f); f.update((s) => { s.next = 2; }); } },
    { name: "process startup env", call: list, opts: { env: { ...env, NODE_OPTIONS: "--no-warnings" } } },
    ...[-1, Number.NaN, 0.5, Number.POSITIVE_INFINITY, 2 ** 31, 2 ** 53].map((ms): Cell => ({
      name: `timeout ${ms}`, call: (c) => c.send("t1", "x", ms), prepare: receiptRule, bypass: true,
    })),
    { name: "env NUL", call: send, opts: { env: { ...env, BAD: "a\0b" } }, prepare: receiptRule, bypass: true },
    { name: "inherited env NUL", call: send, opts: { env: Object.assign(Object.create({ PROTO_BAD: "a\0b" }), env) },
      prepare: receiptRule, bypass: true },
    { name: "argv pointers", call: (c) => c.keys("t1", Array(125_000).fill("")), prepare: receiptRule, bypass: true },
    { name: "argv 2M", call: (c) => c.send("t1", "x".repeat(2_000_000)), prepare: receiptRule, bypass: true },
    { name: "non-executable hc", call: list, prepare: (f) => chmodSync(f.hc, 0o644), error: /could not be invoked .*EACCES/ },
    { name: "missing hc", call: list, prepare: (f) => unlinkSync(f.hc), error: /could not be invoked .*ENOENT/ },
    { name: "non-executable herdr-app", call: app, prepare: (f) => chmodSync(f.app, 0o644), error: /could not be invoked .*EACCES/ },
    { name: "missing herdr-app", call: app, prepare: (f) => unlinkSync(f.app), error: /could not be invoked .*ENOENT/ },
  ];
  for (const { name, call, admitted, prepare, opts, error, bypass, artifact } of cells) {
    const { f } = pair();
    prepare?.(f);
    const before = f.read();
    const options = { hcBin: f.hc, appBin: f.app, env, ...opts };
    const expected = await settle(call(new HcClient(options)));
    const state = f.read(), calls = f.calls();
    const target = artifact === undefined ? undefined : join(f.dir, artifact);
    const written = target === undefined ? undefined : readFileSync(target, "utf8");
    if (target !== undefined) unlinkSync(target);
    f.write(before);
    f.clearCalls();
    const executor = f.executor();
    let asked = 0;
    let delegated = 0;
    const actual = await settle(call(new HcClient({ ...options, executor: (...args) => {
      asked++;
      const stateBefore = readFileSync(f.statePath, "utf8");
      const logBefore = readFileSync(f.logPath, "utf8");
      const result = executor(...args);
      if (result === undefined) {
        delegated++;
        expect.soft(readFileSync(f.statePath, "utf8") === stateBefore, name).toBe(true);
        expect.soft(readFileSync(f.logPath, "utf8") === logBefore, name).toBe(true);
        if (target !== undefined) expect.soft(existsSync(target), name).toBe(false);
      }
      return result;
    } })));
    expect.soft(actual, name).toEqual(expected);
    if (error) expect.soft(actual, name).toMatchObject({ err: { reason: expect.stringMatching(error) } });
    else if (!bypass) expect.soft(actual, name).toHaveProperty("ok");
    if (bypass) {
      expect.soft(asked, name).toBe(0);
      // Pointer-heavy argv can fit on hosts with a larger limit. Either answer must come from execFile.
      if (name !== "argv pointers") expect.soft(actual, name).not.toHaveProperty("ok");
    }
    expect.soft(delegated, name).toBe(admitted || bypass ? 0 : calls.length || 1);
    expect.soft(f.read(), name).toEqual(state);
    expect.soft(f.calls(), name).toEqual(calls);
    expect.soft(f.inProcessCalls, name).toBe(admitted ? calls.length : 0);
    if (target !== undefined) expect.soft(readFileSync(target, "utf8"), name).toBe(written);
  }
}, 90_000);

test("a delegated write preserves a dangling symlink and leaves its failed rule unconsumed", async () => {
  const { f, real, inProcess } = pair();
  const link = join(f.dir, "link"), target = join(f.dir, "missing", "file");
  symlinkSync(target, link);
  f.rule({ match: ["send"], once: true, mutate: { t1: { turn: 9 } }, write: { [link]: "data" },
    output: '{"started":null,"status":"idle","turn":9}' });
  const before = f.read();
  const binary = await failure(real.send("t1", "hello"));
  expect(binary).toMatchObject({ reason: "exited 1", diagnostics: { stderr: expect.stringContaining("ENOENT") } });
  expect(shape(await failure(inProcess.send("t1", "hello")))).toEqual(shape(binary));
  expect(readlinkSync(link)).toBe(target);
  expect(f.read()).toEqual(before);
  expect(f.hcCalls("send")).toHaveLength(2);
  expect(f.inProcessCalls).toBe(0);
});

test("a delegated kill records that the binary killed the terminal even when its receipt exceeds the cap", async () => {
  const results: unknown[] = [];
  for (const injected of [false, true]) {
    const { f } = pair();
    let terminal: ChildProcess | undefined;
    let closed: Promise<void> | undefined;
    try {
      const child = terminal = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const started = new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      await started;
      f.setTerm("t1", { spawned: true, pid: child.pid! });
      f.rule({ match: ["kill"], pass: true, output: "x".repeat(4_096) });
      const c = new HcClient({ hcBin: f.hc, env, outputCap: 1_024, executor: injected ? f.executor() : undefined });
      const e = await failure(c.kill("t1"));
      expect(e.reason).toBe("output exceeded the 1024-byte cap (killed)");
      expect(f.term("t1")).toMatchObject({ state: "finished", reason: "killed", signal: 1 });
      expect(f.hcCalls("kill")).toHaveLength(1);
      expect(f.inProcessCalls).toBe(0);
      results.push(shape(e));
      for (const end = Date.now() + 2_000; child.signalCode === null && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      if (terminal?.exitCode === null && terminal.signalCode === null) terminal.kill("SIGKILL");
      await closed;
    }
  }
  expect(results[1]).toEqual(results[0]);
});

test("an in-process hc executor reports a late synchronous throw as a timeout and an uncoercible throw as an HcError", async () => {
  const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* hold the loop */ } };
  for (const [label, executor] of [
    ["sync", () => { block(75); throw new Error("late"); }],
    ["async", async () => { block(75); throw new Error("late"); }],
  ] as [string, HcExecutor][]) {
    const e = await failure(new HcClient({ hcBin: "/nonexistent/hc", env, timeoutMs: 20, executor }).send("t1", "x"));
    expect(shape(e), label).toMatchObject({ reason: "timed out after 20 ms (killed)", diagnostics: { timedOut: true, signal: "SIGKILL" } });
  }
  const hostile = { [Symbol.toPrimitive]() { throw new Error("no"); }, get [Symbol.toStringTag]() { throw new Error("no"); } };
  const badMessage = Object.assign(new Error("x"), { message: hostile });
  for (const [label, executor, why] of [
    ["sync hostile", () => { throw hostile; }, "the executor failed without a reason"],
    ["async hostile", () => Promise.reject(hostile), "the executor failed without a reason"],
    ["sync message", () => { throw badMessage; }, "[object Error]"],
    ["async message", () => Promise.reject(badMessage), "[object Error]"],
    ["no result", async () => null as unknown as HcRaw, "the executor answered no result"],
  ] as [string, HcExecutor, string][]) {
    const e = await failure(new HcClient({ hcBin: "/nonexistent/hc", env, executor }).send("t1", "x"));
    expect(shape(e), label).toMatchObject({ family: "send", reason: `could not be invoked (${why})` });
  }
});

test("a herdr-app driver given no executor still spawns its configured hc binary", async () => {
  const f = new FakeHerdrApp(makeTestTempDir("hcexec-drv-"), { spawn: { reported: true, status: { state: "idle" } } });
  const repo = makeRepo({ "a.txt": "a\n" });
  const d = new HerdrAppDriver({ hcBin: f.hc, appBin: f.app, env, pollMs: 20, readinessMs: 1_000, confirmMs: 500 });
  const slot = await d.slot(repo, "T1-worker-fake-a0-20261104-tag");
  await d.run(slot, "true");
  expect(f.hcCalls("run")).toHaveLength(1);
  expect(f.inProcessCalls).toBe(0);
  // Defect control: the same driver passes the executor through for a read while run still crosses the process boundary.
  const g = new FakeHerdrApp(makeTestTempDir("hcexec-drv-in-"), { spawn: { reported: true, status: { state: "idle" } } });
  const e = new HerdrAppDriver({ hcBin: g.hc, appBin: g.app, env, pollMs: 20, readinessMs: 1_000, confirmMs: 500, hcExecutor: g.executor() });
  const injected = await e.slot(repo, "T1-worker-fake-a0-20261104-tag");
  await e.run(injected, "true");
  await e.read(injected, 0);
  expect(g.hcCalls("run")).toHaveLength(1);
  expect(g.hcCalls("read").length).toBeGreaterThan(0);
  expect(g.inProcessCalls).toBe(g.hcCalls("ls").length + g.hcCalls("read").length);
});
