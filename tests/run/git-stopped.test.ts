import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { gitSync, shGit } from "../../src/run/git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

test("Git that is stopped while it holds a branch takes its lock away, so the next command can move the branch", async () => {
  const repo = makeRepo({ "a.txt": "a" }), stop = new AbortController(), lock = join(repo, ".git/refs/heads/task.lock");
  gitSync(repo, ["branch", "task"]);
  // The transaction stays open until its input ends, with the lock taken.
  const running = shGit("(printf 'start\\nupdate refs/heads/task HEAD\\nprepare\\n'; exec sleep 30) | git update-ref --stdin", repo, 60_000, {}, { signal: stop.signal });
  await expect.poll(() => existsSync(lock), { timeout: 20_000 }).toBe(true);
  const at = Date.now();
  stop.abort(new Error("stopped"));
  await running.catch(() => undefined);
  expect(Date.now() - at).toBeLessThan(10_000);
  expect(existsSync(lock)).toBe(false);
  expect(gitSync(repo, ["branch", "-f", "task", "HEAD"]).status).toBe(0);
}, 60_000);

test("what does not end when it is asked to is killed, also when its shell has ended", async () => {
  const repo = makeRepo({ "a.txt": "a" }), stop = new AbortController(), told = join(makeTestTempDir("git-stopped-"), "pid");
  // It writes nowhere that tickmarkr reads, so the shell alone decides when the command is over.
  const running = shGit(`sh -c 'trap "" TERM; echo $$ > ${told}; while :; do sleep 0.1; done' > /dev/null 2>&1 & while :; do sleep 0.1; done`, repo, 60_000, {}, { signal: stop.signal });
  const pid = () => existsSync(told) ? Number(readFileSync(told, "utf8")) || 0 : 0;
  await expect.poll(pid, { timeout: 20_000 }).toBeGreaterThan(0);
  const lives = () => { try { process.kill(pid(), 0); return true; } catch { return false; } };
  expect(lives()).toBe(true);
  stop.abort(new Error("stopped"));
  await running.catch(() => undefined);
  await expect.poll(lives, { timeout: 15_000 }).toBe(false);
}, 60_000);
