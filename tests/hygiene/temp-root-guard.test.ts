import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Reporter, SerializedError, VitestPluginContext } from "vitest/node";
import { tempRootGuard } from "../../vitest.config.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

function fixture() {
  const root = realpathSync(makeTestTempDir("temp-guard-"));
  const base = join(root, "base");
  const alias = join(root, "alias");
  const state = join(base, ".tickmarkr");
  const nested = join(state, "supervision", "nested");
  const beat = join(nested, "watch.beat");
  mkdirSync(base);
  symlinkSync(base, alias, "dir");
  const seed = () => {
    mkdirSync(nested, { recursive: true });
    writeFileSync(beat, "first");
  };
  return { root, base, alias, state, nested, beat, seed };
}

async function runGuard(roots: string[], during: () => void) {
  const project = {};
  const reporters: Reporter[] = [];
  const catchError = vi.fn();
  const context = {
    project,
    vitest: { projects: [project], config: { root: roots[0], reporters }, state: { catchError } },
  } as unknown as VitestPluginContext;
  const configure = tempRootGuard(roots).configureVitest;
  if (typeof configure !== "function") throw new Error("Expected the Vitest configuration hook");
  configure(context);
  const [reporter] = reporters;
  const errors: SerializedError[] = [];
  const legacyErrors: unknown[] = [];
  const previousExit = process.exitCode;
  try {
    process.exitCode = undefined;
    await reporter!.onTestRunStart!([]);
    during();
    await reporter!.onTestRunEnd!([], errors, "passed");
    await reporter!.onFinished!([], legacyErrors);
    expect(legacyErrors).toEqual(errors);
    expect(catchError.mock.calls).toEqual(errors.map((error) => [error, "Unhandled Error"]));
    return { exitCode: process.exitCode, messages: errors.map(({ message }) => message) };
  } finally {
    process.exitCode = previousExit;
  }
}

test("test: a suite run fails and names the path when a state folder appears or changes in a temp root", async () => {
  const absent = fixture();
  const occupied = fixture();
  occupied.seed();
  const added = join(occupied.nested, "added.beat");
  const removed = join(occupied.nested, "removed.beat");
  writeFileSync(removed, "remove me");
  const result = await runGuard([absent.alias, absent.base, occupied.base], () => {
    absent.seed();
    writeFileSync(occupied.beat, "other");
    writeFileSync(added, "new");
    rmSync(removed);
  });
  expect(result.exitCode).toBe(1);
  expect(result.messages).toHaveLength(1);
  const [message] = result.messages;
  expect(message?.match(/changed:/g)).toHaveLength(2);
  expect(message).toContain(absent.state);
  expect(message).toContain(occupied.state);
  for (const entry of ["watch.beat", "added.beat", "removed.beat"]) expect(message).toContain(entry);
  expect(readFileSync(absent.beat, "utf8")).toBe("first");
  expect(readFileSync(occupied.beat, "utf8")).toBe("other");
});

test("test: a state folder that was there before the run and stays unchanged does not fail the run", async () => {
  const absent = fixture();
  const occupied = fixture();
  occupied.seed();
  expect(await runGuard([absent.base, occupied.base], () => {
    expect(readFileSync(occupied.beat, "utf8")).toBe("first");
    writeFileSync(join(absent.base, "unrelated"), "allowed");
  })).toEqual({ exitCode: undefined, messages: [] });
});

test.each(["removed", "replaced"])("the temp root guard reports a state folder %s during the run", async (action) => {
  const { root, base, state, seed } = fixture();
  seed();
  const result = await runGuard([base], () => {
    renameSync(state, join(root, "original"));
    if (action === "replaced") seed(); // byte-identical contents in a new directory
  });
  expect(result.exitCode).toBe(1);
  expect(result.messages[0]).toContain(state);
  expect(result.messages[0]).toContain("watch.beat");
});

test.each(["start", "end"])("the temp root guard reports an unreadable snapshot at %s", async (when) => {
  const { base, state } = fixture();
  // A symlink loop is unreadable even when the test runner has elevated privileges.
  if (when === "start") symlinkSync(state, state, "dir");
  const result = await runGuard([base], () => {
    if (when === "start") rmSync(state);
    else symlinkSync(state, state, "dir");
  });
  expect(result.exitCode).toBe(1);
  expect(result.messages[0]).toContain(`${state} unreadable at ${when}`);
});
