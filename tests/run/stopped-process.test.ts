import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { sh } from "../../src/run/git.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const machine = vi.hoisted(() => ({ answers: true }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawnSync: ((command: string, args: string[], options: object) => command === "/bin/ps" && args.includes("-p") && !machine.answers
    ? { status: null, stdout: "", stderr: "", error: new Error("spawnSync /bin/ps ETIMEDOUT") }
    : real.spawnSync(command, args, options)) as typeof real.spawnSync };
});
afterEach(() => { vi.restoreAllMocks(); machine.answers = true; });

const ended = async (dir: string): Promise<void> => {
  const pid = readFileSync(join(dir, "pid"), "utf8").trim();
  const state = () => String(spawnSync("/bin/ps", ["-o", "stat=", "-A", "-o", "pid="], { encoding: "utf8" }).stdout).split("\n")
    .map((line) => line.trim().split(/\s+/)).find(([, number]) => number === pid)?.[0] ?? "gone";
  await vi.waitFor(() => expect(state()).toMatch(/^(gone|Z.*)$/), { timeout: 10_000, interval: 100 });
};

// Linux reads /proc instead, which answers at once.
test.skipIf(process.platform === "linux")("a shell that the machine never told anything about ends too, with what it started", async () => {
  const dir = makeTestTempDir("stopped-process-");
  machine.answers = false;
  const ran = await sh("bash -c 'echo $$ > pid; while :; do sleep 0.2; done' & wait", dir, 1_500, { oracleToken: "silent-machine" });
  expect(ran.code).not.toBe(0);
  await ended(dir);
}, 60_000);

test.skipIf(process.platform === "linux")("a cleanup leaves no process stopped when the machine stops answering in between", async () => {
  const dir = makeTestTempDir("stopped-process-");
  const kill = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    const sent = kill(pid, signal);
    if (signal === "SIGSTOP") machine.answers = false;
    return sent;
  });
  const ran = await sh("echo $$ > pid; while :; do sleep 0.2; done", dir, 1_500, { oracleToken: "busy-machine" });
  expect(ran.code).not.toBe(0);
  await ended(dir);
}, 60_000);
