import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { verifyStateDir } from "../../src/cli/commands/verify.js";
import { confirmed } from "../../src/cli/confirm.js";
import { type InterruptHost, letItPrint, stoppable } from "../../src/cli/interrupt.js";
import { type CatalogFetcher, refreshCatalogCommand } from "../../src/adapters/catalog-remote.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import type { ExecutorDriver, Slot } from "../../src/drivers/types.js";
import { runViaDriver } from "../../src/gates/llm.js";
import { captureTestManifest } from "../../src/gates/test-manifest.js";
import { pastStopping, Stopped, unattended, withoutExecutionBudget, withStopSignal } from "../../src/run/execution-budget.js";
import { runningShells, sh } from "../../src/run/git.js";
import { COMMIT, makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const ROOT = join(import.meta.dirname, "../..");
const entry = ["--import", pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href, join(ROOT, "src/cli/index.ts")];
const runs = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const checking = ["verify", "--base", "main", "--no-review", "--no-acceptance"];
/** `verify` on a branch whose build is `build`, once that has written its pid for the `launches`th time: on the base, then on the branch. */
async function verifying(build: string, launches = 1, more: string[] = []) {
  const repo = realpathSync(makeRepo({ "src.txt": "base\n" }));
  execFileSync("bash", ["-c", `git checkout -qb feature && echo feature >> src.txt && ${COMMIT} feature`], { cwd: repo });
  const log = join(makeTestTempDir("tickmarkr-interrupt-"), "pids");
  mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
  writeFileSync(join(repo, ".tickmarkr", ".gitignore"), "*\n");
  writeFileSync(join(repo, ".tickmarkr", "config.yaml"), `gates:\n  noTests: true\n  build: ${JSON.stringify(`echo $$ >> '${log}'; ${build}`)}\n`);
  const cli = spawn(process.execPath, [...entry, ...checking, ...more], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const stream of [cli.stdout, cli.stderr]) stream.on("data", (bytes) => { said += bytes; });
  const ended = new Promise<number | null>((resolve) => cli.on("close", resolve));
  await vi.waitFor(() => expect(existsSync(log) && readFileSync(log, "utf8"), said).toMatch(new RegExp(`^(?:\\d+\\n){${launches}}`)), { timeout: 60_000, interval: 50 });
  return { repo, cli, ended, said: () => said, pid: Number(readFileSync(log, "utf8").trim().split("\n").at(-1)) };
}

describe("a stopped command stops what it started", () => {
  test.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("verify on %s ends the running check, removes its checkout, publishes nothing and exits %i", async (signal, code) => {
    const { repo, cli, ended, said, pid } = await verifying("sleep 120");
    cli.kill(signal);
    expect(await ended, said()).toBe(code);
    expect(said()).toContain("tickmarkr verify: stopping what it started");
    await vi.waitFor(() => expect(runs(pid)).toBe(false), { timeout: 5_000 });
    expect(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
    expect(readdirSync(verifyStateDir(repo)).filter((name) => name.startsWith("base-"))).toEqual([]);
    expect(said()).not.toMatch(/✓|✗|green|passed/i);
  }, 120_000);

  test("what was measured on the base when it was stopped forgives nothing afterwards", async () => {
    const { repo, cli, ended, said } = await verifying("[ -n \"$GO\" ] || sleep 120; ! grep -q feature src.txt");
    cli.kill("SIGTERM");
    expect(await ended, said()).toBe(143);
    // The same check again, on a machine where the base builds at once. The branch does not build.
    const again = spawnSync(process.execPath, [...entry, ...checking], { cwd: repo, encoding: "utf8", env: { ...process.env, GO: "1" }, timeout: 60_000 });
    expect(again.status, again.stdout + again.stderr).toBe(2);
    expect(again.stdout).toContain("FAIL build");
  }, 120_000);

  test("a check of the branch that was stopped is shown as neither red nor green, in JSON too, and leaves no copy of the stored verdicts", async () => {
    const { repo, cli, ended, said, pid } = await verifying("[ \"$(git rev-parse --abbrev-ref HEAD)\" != feature ] || sleep 120", 2, ["--json", "--verbose"]);
    cli.kill("SIGTERM");
    expect(await ended, said()).toBe(143);
    await vi.waitFor(() => expect(runs(pid)).toBe(false), { timeout: 5_000 });
    expect(said()).toContain("tickmarkr verify: stopped by SIGTERM");
    expect(said()).not.toMatch(/✗|"green"/);
    expect(readdirSync(verifyStateDir(repo), { recursive: true }).filter((name) => String(name).endsWith("staged-verdicts"))).toEqual([]);
  }, 120_000);

  test("a closed terminal, which can no longer be written to, does not end the cleanup", async () => {
    const { repo, cli, pid } = await verifying("sleep 120");
    const ended = new Promise((resolve) => cli.on("exit", resolve));
    cli.stdout.destroy();
    cli.stderr.destroy();
    cli.kill("SIGHUP");
    expect(await ended).toBe(129);
    await vi.waitFor(() => expect(runs(pid)).toBe(false), { timeout: 5_000 });
    expect(execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  }, 120_000);

});

test("a report larger than a pipe takes at once is printed whole before a red verify exits", () => {
  const repo = makeRepo({ "src.txt": "base\n" });
  mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
  writeFileSync(join(repo, ".tickmarkr", ".gitignore"), "*\n");
  writeFileSync(join(repo, ".tickmarkr", "config.yaml"), "gates:\n  noTests: true\n");
  mkdirSync(join(repo, "outside"));
  for (let i = 0; i < 2_000; i++) writeFileSync(join(repo, "outside", `${"a-long-name-".repeat(6)}${i}.txt`), "x");
  execFileSync("bash", ["-c", `git checkout -qb feature && git add outside && ${COMMIT} feature`], { cwd: repo });
  const { status, stdout, stderr } = spawnSync(process.execPath, [...entry, ...checking, "--files", "src.txt", "--json"], { cwd: repo, encoding: "utf8", timeout: 60_000, maxBuffer: 2 ** 26 });
  expect(status, stderr).toBe(2);
  expect(stdout.length).toBeGreaterThan(150_000);
  expect(JSON.parse(stdout).green).toBe(false);
}, 90_000);

test("a test listing that was stopped is not taken for a runner that cannot list", async () => {
  const dir = makeTestTempDir("tickmarkr-interrupt-listing-");
  const bin = join(dir, "vitest"), listing = join(dir, "listing");
  writeFileSync(bin, `#!/bin/sh\n: > '${listing}'\nexec sleep 60\n`, { mode: 0o755 });
  const stop = new AbortController();
  const waiting = setInterval(() => { if (existsSync(listing)) { clearInterval(waiting); stop.abort(new Stopped("SIGTERM")); } }, 20);
  await expect(withStopSignal(stop.signal, () => captureTestManifest(`'${bin}' run`, dir))).rejects.toThrow("stopped by SIGTERM");
});

test("a stopped catalog refresh asks no further source and leaves the cache as it was", async () => {
  const repoRoot = makeTestTempDir("tickmarkr-interrupt-catalog-");
  const stop = new AbortController();
  const asked: string[] = [];
  const fetcher: CatalogFetcher = async (url, init) => {
    asked.push(String(url));
    expect(init!.signal!.aborted).toBe(false);
    stop.abort(new Stopped("SIGINT"));
    expect(init!.signal!.aborted).toBe(true);
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as Awaited<ReturnType<CatalogFetcher>>;
  };
  await expect(withStopSignal(stop.signal, () => refreshCatalogCommand({ repoRoot, fetcher, artificialAnalysisKey: "k" }))).rejects.toThrow("stopped by Ctrl-C");
  expect(asked).toHaveLength(1);
  expect(readdirSync(repoRoot)).toEqual([]);
});

test.each([false, true])("an agent in a pane of its own is closed too when its command is stopped, kept panes (%s) included", async (keep) => {
  const cwd = makeTestTempDir("tickmarkr-interrupt-pane-");
  const script = join(cwd, "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const stop = new AbortController();
  const said: string[] = [];
  const slot = { id: "p1", name: "scope", cwd } as Slot;
  const driver = {
    id: "panes", interactive: true, slot: async () => slot, run: async () => { said.push("run"); },
    waitOutput: () => { said.push("wait"); return new Promise(() => {}); }, read: async () => "", status: async () => "working", notify: async () => {},
    close: async () => { await sh("true", cwd); said.push("closed"); }, // as a real driver does, with a command of its own
  } as unknown as ExecutorDriver;
  const seat = withStopSignal(stop.signal, () => runViaDriver(new FakeAdapter(script), "fake-1", "draft a spec", cwd, { driver, name: "scope", keep }));
  const refused = expect(seat).rejects.toThrow("stopped by Ctrl-C");
  await vi.waitFor(() => expect(said).toContain("wait"), { timeout: 10_000 });
  stop.abort(new Stopped("SIGINT"));
  await refused;
  expect(said).toEqual(["run", "wait", "closed"]);
});

describe("stoppable", () => {
  function host() {
    const listeners = new Map<string, (signal: NodeJS.Signals) => void>();
    const said: string[] = [], exits: number[] = [];
    const fake: InterruptHost = {
      on: (signal, listener) => listeners.set(signal, listener), off: (signal) => listeners.delete(signal),
      say: (line) => { said.push(line); }, quiet: () => {}, exit: (code) => { exits.push(code); },
    };
    return { fake, listeners, said, exits };
  }

  test("an answer that is being written out is finished after a first signal, not after a second one", () => {
    const { fake: to, listeners: heard, exits } = host();
    letItPrint(["status"], 0, to);
    expect(heard.size).toBe(0);
    letItPrint(["verify"], 2, to);
    heard.get("SIGTERM")!("SIGTERM");
    expect(exits).toEqual([]);
    heard.get("SIGTERM")!("SIGTERM");
    expect(exits).toEqual([143]);
    letItPrint(["verify"], 2, to)(); // written
    heard.get("SIGINT")!("SIGINT");
    expect(exits).toEqual([143, 130]);
    letItPrint(["verify"], 143, to); // it had been stopped before
    heard.get("SIGINT")!("SIGINT");
    expect(exits).toEqual([143, 130, 130]);
  });

  test("only the commands that start such work listen, and none after it has ended", async () => {
    for (const words of [["run"], ["resume", "x"], ["status"], ["wait"], ["fleet"], ["fleet", "scan"], []]) {
      const { fake, listeners } = host();
      await stoppable(words, async () => { expect(listeners.size).toBe(0); return { out: "", code: 0 }; }, fake);
    }
    const { fake, listeners } = host();
    await expect(stoppable(["fleet", "qualify"], async () => { expect(listeners.size).toBe(3); throw new Error("no"); }, fake)).rejects.toThrow("no");
    expect(listeners.size).toBe(0);
  });

  test("a stopped command says only that, unless it had begun to record its answer", async () => {
    const stopped = async (run: () => void, out = "a report of stopped work") => {
      const { fake, listeners } = host();
      return stoppable(["verify"], async () => { run(); listeners.get("SIGINT")!("SIGINT"); return { out, code: 0 }; }, fake);
    };
    expect(await stopped(() => {})).toEqual({ out: "tickmarkr verify: stopped by Ctrl-C", code: 130 });
    const json = '{"refused":"stopped by Ctrl-C"}';
    expect(await stopped(() => {}, json)).toEqual({ out: json, code: 130 });
    expect(await stopped(pastStopping)).toEqual({ out: "a report of stopped work", code: 0 });
    const { fake, listeners } = host();
    await stoppable(["verify"], async () => {
      listeners.get("SIGTERM")!("SIGTERM");
      expect(() => pastStopping()).toThrow("stopped by SIGTERM");
      expect(() => sh("true", ".")).toThrow("stopped by SIGTERM");
      return { out: "", code: 0 };
    }, fake);
  });

  test("a second signal leaves at once and names what may still run", async () => {
    const { fake, listeners, said, exits } = host();
    await stoppable(["verify"], async () => {
      const cleanup = withoutExecutionBudget(() => sh("echo $$; sleep 1", "."));
      await vi.waitFor(() => expect(runningShells()).toHaveLength(1), { timeout: 5_000 });
      listeners.get("SIGINT")!("SIGINT");
      expect(exits).toEqual([]);
      listeners.get("SIGINT")!("SIGINT");
      expect(exits).toEqual([130]);
      expect(said.at(-1)).toBe(`tickmarkr verify: left without waiting; may still run: ${(await cleanup).stdout.trim()}`);
      return { out: "", code: 0 };
    }, fake);
  });

  test("a shell that the stop killed gives its caller no exit code to judge", async () => {
    const { fake, listeners } = host();
    await stoppable(["verify"], async () => {
      const shell = sh("sleep 60", ".");
      setTimeout(() => listeners.get("SIGINT")!("SIGINT"), 200);
      await expect(shell).rejects.toThrow("stopped by Ctrl-C");
      return { out: "", code: 0 };
    }, fake);
  });

  test("a signal is not held back by work that blocks, and is listened for again afterwards", async () => {
    const { fake, listeners } = host();
    await stoppable(["doctor"], async () => {
      expect(unattended(() => listeners.size)).toBe(0);
      expect(listeners.size).toBe(3);
      await unattended(async () => { await Promise.resolve(); expect(listeners.size).toBe(0); });
      expect(listeners.size).toBe(3);
      expect(() => unattended(() => { throw new Error("no"); })).toThrow("no");
      expect(listeners.size).toBe(3);
      return { out: "", code: 0 };
    }, fake);
    expect(unattended(() => 7)).toBe(7); // and without such a command
  });

  test("Ctrl-C at a question, which readline reads itself, stops the command", async () => {
    const { fake, said } = host();
    const real: InterruptHost = { ...fake, on: (signal, listener) => process.on(signal, listener), off: (signal, listener) => process.off(signal, listener) };
    const input = new PassThrough();
    const prompt = createInterface({ input, output: new PassThrough(), terminal: true });
    try {
      const asked = stoppable(["scope", "x.md"], async () => {
        const answer = confirmed(prompt, "Draft it?");
        input.write("\u0003");
        return answer.then(() => ({ out: "answered", code: 0 }), (error: Error) => ({ out: error.message, code: 1 }));
      }, real);
      expect(await asked).toEqual({ out: "tickmarkr scope: stopped by Ctrl-C", code: 130 });
      expect(said[0]).toContain("stopping what it started");
      const yes = confirmed(prompt, "And now?");
      input.write("yes\n");
      expect(await yes).toBe(true);
    } finally { prompt.close(); }
  });

  test("a command that waits for a person's answer leaves by itself", async () => {
    vi.useFakeTimers();
    try {
      const { fake, listeners, exits } = host();
      void stoppable(["scope", "x.md"], () => new Promise(() => {}), fake);
      listeners.get("SIGTERM")!("SIGTERM");
      await vi.advanceTimersByTimeAsync(9_000);
      expect(exits).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(exits[0]).toBe(143);
    } finally { vi.useRealTimers(); }
  });
});
