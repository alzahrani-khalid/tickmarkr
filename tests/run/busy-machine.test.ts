import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { commandWorld } from "../../src/run/candidate-tip.js";
import { runnerLifecycle } from "../../src/run/git.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => { vi.restoreAllMocks(); });

/** A project whose npm does what `body` says; every start of it leaves a line in `asked`. */
function npm(body: string) {
  const dir = makeTestTempDir("busy-machine-");
  const bin = join(dir, "bin"), asked = join(dir, "asked"), busy = join(dir, "busy");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho x >> ${shq(asked)}\nif [ -e ${shq(busy)} ]; then exit 1; fi\n${body}\n`, { mode: 0o755 });
  return { dir, busy, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir }, asked: () => existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").length : 0 };
}

test("npm's settings are asked again some minutes after npm gave no answer, and once only when it did", async () => {
  const { dir, busy, env, asked } = npm("echo false");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  writeFileSync(busy, "");
  expect(runnerLifecycle(env, dir)).toEqual({ lifecycle: "unknown", source: "unknown" });
  expect(runnerLifecycle(env, dir).lifecycle).toBe("unknown");
  expect(asked()).toBe(1);
  rmSync(busy);
  clock.mockReturnValue(1_000_000 + 300_000);
  const answer = runnerLifecycle(env, dir);
  expect(answer).toMatchObject({ source: "npm-config" });
  clock.mockReturnValue(1_000_000 + 9_000_000);
  expect(runnerLifecycle(env, dir)).toEqual(answer);
  expect(asked()).toBe(2);
});

test("an npm that says nothing is asked again later too", () => {
  const { dir, env, asked } = npm("true");
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  expect(runnerLifecycle(env, dir).lifecycle).toBe("unknown");
  expect(runnerLifecycle(env, dir).lifecycle).toBe("unknown");
  expect(asked()).toBe(1);
  clock.mockReturnValue(1_000_000 + 300_000);
  expect(runnerLifecycle(env, dir).lifecycle).toBe("unknown");
  expect(asked()).toBe(2);
});

test("a stop does not wait for npm's settings", async () => {
  const { dir, env } = npm("exec sleep 30");
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 300);
  const from = performance.now();
  expect(await commandWorld(dir, env, stop.signal)).toBeUndefined();
  expect(performance.now() - from).toBeLessThan(20_000);
});

test("a stop does not wait for what npm left behind either", async () => {
  const { dir, env } = npm("sleep 20 &\nexec sleep 30");
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 300);
  const from = performance.now();
  expect(await commandWorld(dir, env, stop.signal)).toBeUndefined();
  expect(performance.now() - from).toBeLessThan(10_000);
}, 40_000);

test("nothing of the question to npm stays behind after a stop or an answer", async () => {
  const held = () => process.getActiveResourcesInfo().filter((kind) => /Pipe|Process/.test(kind)).length;
  const before = held();
  const { dir, env } = npm("sleep 20 &\nexit 0"); // npm itself has ended, its helper holds the output open
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 1_000);
  expect(await commandWorld(dir, env, stop.signal)).toBeUndefined();
  await vi.waitFor(() => expect(held()).toBeLessThanOrEqual(before), { timeout: 8_000 });

  const answered = new AbortController();
  await commandWorld(dir, npm("echo '; no settings'").env, answered.signal);
  expect(getEventListeners(answered.signal, "abort")).toEqual([]);
  expect(await commandWorld(dir, npm("exec sleep 30").env, AbortSignal.abort())).toBeUndefined();
}, 40_000);

test("after two minutes npm gives no answer, whatever it said until then", async () => {
  for (const body of ["trap '' TERM\nwhile :; do sleep 1; done", 'echo "; cwd = $PWD"\nsleep 20 &\nexit 0']) {
    const { dir, env, asked } = npm(body);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answer = commandWorld(dir, env);
      while (!asked()) await new Promise((next) => { setImmediate(next); });
      vi.advanceTimersByTime(120_000);
      expect(await answer).toBeUndefined();
    } finally { vi.useRealTimers(); }
  }
}, 40_000);

test("a run goes on with its other work while npm lists its settings", async () => {
  const { dir, env, asked } = npm("sleep 1\necho '; no settings'");
  let worked = false;
  setTimeout(() => { worked = true; }, 5);
  await commandWorld(dir, env);
  expect(asked()).toBe(1);
  expect(worked).toBe(true);
});
