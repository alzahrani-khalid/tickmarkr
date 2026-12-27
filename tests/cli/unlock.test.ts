import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const { mockCreateInterface, mockQuestion } = vi.hoisted(() => {
  const mockQuestion = vi.fn();
  const mockCreateInterface = vi.fn(() => ({ question: mockQuestion, close: vi.fn() }));
  return { mockCreateInterface, mockQuestion };
});
vi.mock("node:readline/promises", () => ({ createInterface: mockCreateInterface }));

import { unlock } from "../../src/cli/commands/unlock.js";
import { processIdentity } from "../../src/run/git.js";
import { describeLeaseWait, LeaseOrphanTimeout, REPOSITORY_LEASE_TOKEN_ENV, repositoryLeasePath, type RepositoryLeaseHolder } from "../../src/run/lease.js";
import { acquireRunLock, releaseRunLock, repositoryClaimPath } from "../../src/run/lock.js";
import { LOCAL_RUN } from "../helpers/local-run.js";
import { makeRepo } from "../helpers/tmprepo.js";

// zero-token: real foreign pids only (spawnSync("true") = reaped-dead), no CLIs, no staleness wait —
// unlock is a liveness-checked delete, not a heartbeat-expiry reclaim.
const tmp = () => mkdtempSync(join(tmpdir(), "tickmarkr-unlock-"));
const lockOf = (dir: string) => join(dir, ".tickmarkr", "graph.lock");

function plantLock(dir: string, payload: unknown, ageMs = 0): string {
  mkdirSync(join(dir, ".tickmarkr"), { recursive: true });
  const p = lockOf(dir);
  writeFileSync(p, typeof payload === "string" ? payload : JSON.stringify(payload));
  if (ageMs) { const t = new Date(Date.now() - ageMs); utimesSync(p, t, t); }
  return p;
}

// Two real dead (reaped) pids, spawned once and reused by every test below that just needs "a pid
// known to be dead" — a fresh spawnSync per assertion adds real-process fork pressure this file
// doesn't need; only the holder-replacement tests, which plant two distinct pids in the SAME lock,
// need both.
let cachedDeadPidA: number | undefined;
let cachedDeadPidB: number | undefined;
const deadPidA = () => cachedDeadPidA ??= spawnSync("true").pid!;
const deadPidB = () => cachedDeadPidB ??= spawnSync("true").pid!;

const withTTY = async (fn: () => Promise<void>) => {
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
  try {
    await fn();
  } finally {
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
};

afterEach(() => { mockQuestion.mockReset(); mockCreateInterface.mockClear(); });

describe("tickmarkr unlock <run-id> — matching-run recovery (LOCK-03, R16-17, AC1)", () => {
  test("usage: no run-id and no --garbage refuses (R17 — a run ID is required)", async () => {
    const dir = tmp();
    await expect(unlock([], dir)).rejects.toThrow(/usage/i);
  });

  test("no lock → neutral 'no lock held', even though a run-id was named", async () => {
    const dir = tmp();
    expect(await unlock(["run-x", "--yes"], dir)).toMatch(/no lock held/);
  });

  test("seeded dead-holder success: preview names the pid/run, --yes removes it, receipt names the actual (re-read) holder", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-dead", startedAt: Date.now() });
    const out = await unlock(["run-dead", "--yes"], dir);
    expect(out).toContain(String(dead));
    expect(out).toContain("run-dead");
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  test("TTY confirmation (y) removes; declining (n) refuses and preserves the lock", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-dead", startedAt: Date.now() });
    mockQuestion.mockResolvedValueOnce("y");
    await withTTY(async () => {
      const out = await unlock(["run-dead"], dir);
      expect(out).toContain(String(dead));
    });
    expect(existsSync(lockOf(dir))).toBe(false);

    const dir2 = tmp();
    const dead2 = deadPidB();
    plantLock(dir2, { pid: dead2, runId: "run-dead2", startedAt: Date.now() });
    mockQuestion.mockResolvedValueOnce("n");
    await withTTY(async () => {
      await expect(unlock(["run-dead2"], dir2)).rejects.toThrow(/not confirmed/);
    });
    expect(existsSync(lockOf(dir2))).toBe(true);
  });

  test("non-interactive without --yes refuses and preserves the lock", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-dead", startedAt: Date.now() });
    await expect(unlock(["run-dead"], dir)).rejects.toThrow(/not confirmed/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("live holder (our own pid) → refuses naming the pid; the lock file is preserved", async () => {
    const dir = tmp();
    plantLock(dir, { pid: process.pid, runId: "run-x", startedAt: Date.now() });
    await expect(unlock(["run-x", "--yes"], dir)).rejects.toThrow(String(process.pid));
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("EPERM holder (pid 1, alive-but-not-ours) → refuses naming pid 1; file preserved", async () => {
    const dir = tmp();
    plantLock(dir, { pid: 1, runId: "run-init", startedAt: Date.now() });
    await expect(unlock(["run-init", "--yes"], dir)).rejects.toThrow(/\b1\b/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("different-run case refuses even though the holder is dead — the operator must name the actual holder", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-actual", startedAt: Date.now() });
    await expect(unlock(["run-guessed", "--yes"], dir)).rejects.toThrow(/run-actual/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("garbage payload via the ordinary named route refuses (never silently recovered) and points at --garbage", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    await expect(unlock(["run-x", "--yes"], dir)).rejects.toThrow(/--garbage/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("unreadable lock content refuses rather than reporting the neutral 'no lock held' receipt, and never redirects to --garbage", async () => {
    const dir = tmp();
    const p = plantLock(dir, { pid: process.pid, runId: "run-x", startedAt: Date.now() });
    chmodSync(p, 0o000);
    try {
      // a valid live lock made unreadable must never be steered into the garbage route, which
      // would delete it without ever observing its actual (live) bytes
      await expect(unlock(["run-x", "--yes"], dir)).rejects.toThrow(/could not be read/);
    } finally {
      chmodSync(p, 0o644);
    }
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("holder replaced between preview and commit (same run, new dead pid) refuses and leaves the new holder intact", async () => {
    const dir = tmp();
    const first = deadPidA();
    plantLock(dir, { pid: first, runId: "run-dead", startedAt: Date.now() });
    const replacement = deadPidB();
    mockQuestion.mockImplementationOnce(async () => {
      plantLock(dir, { pid: replacement, runId: "run-dead", startedAt: Date.now() }); // concurrent reclaim mid-confirm
      return "y";
    });
    await withTTY(async () => {
      await expect(unlock(["run-dead"], dir)).rejects.toThrow(/changed since preview/);
    });
    expect(existsSync(lockOf(dir))).toBe(true);
    expect(JSON.parse(readFileSync(lockOf(dir), "utf8")).pid).toBe(replacement);
  });

  test("holder replaced with a LIVE process between preview and commit refuses and leaves it intact (the discriminating pair's other half)", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-dead", startedAt: Date.now() });
    mockQuestion.mockImplementationOnce(async () => {
      plantLock(dir, { pid: process.pid, runId: "run-dead", startedAt: Date.now() }); // now live
      return "y";
    });
    await withTTY(async () => {
      await expect(unlock(["run-dead"], dir)).rejects.toThrow(/changed since preview/);
    });
    expect(existsSync(lockOf(dir))).toBe(true);
    expect(JSON.parse(readFileSync(lockOf(dir), "utf8")).pid).toBe(process.pid);
  });
});

describe("tickmarkr unlock --garbage — malformed-snapshot recovery (LOCK-03, R16-17, AC2)", () => {
  test("the garbage confirmation names a sha256 digest of the observed lock bytes beside the inode, so two malformed payloads of equal length produce different prompts and the prompt whose digest was confirmed is the one committed", async () => {
    const dir = tmp();
    const p = plantLock(dir, "");
    // Equal length and identical lossy UTF-8 text, with an unchanged inode and mtime.
    const first = Buffer.from([0x80, 0x01]);
    const second = Buffer.from([0x81, 0x01]);
    const digest = (raw: Buffer) => createHash("sha256").update(raw).digest("hex");
    const ino = statSync(p).ino;
    const time = new Date(1_700_000_000_000);
    const prompts: string[] = [];
    writeFileSync(p, first);
    utimesSync(p, time, time);
    mockQuestion.mockImplementationOnce(async (question: string) => {
      prompts.push(question);
      writeFileSync(p, second); // confirm the first prompt after its bytes were replaced
      utimesSync(p, time, time);
      return "y";
    });
    await withTTY(async () => {
      await expect(unlock(["--garbage"], dir)).rejects.toThrow(/changed since preview/);
    });
    expect(readFileSync(p)).toEqual(second);
    expect(statSync(p).ino).toBe(ino);
    mockQuestion.mockImplementationOnce(async (question: string) => {
      prompts.push(question);
      return "y";
    });
    await withTTY(async () => {
      expect(await unlock(["--garbage"], dir)).toMatch(/removed garbage lock/);
    });
    expect(existsSync(p)).toBe(false);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(`inode ${ino}, sha256 ${digest(first)}`);
    expect(prompts[1]).toContain(`inode ${ino}, sha256 ${digest(second)}`);
    expect(prompts[0]).not.toBe(prompts[1]);
  });

  test("absent lock returns a neutral receipt, without requiring a run id", async () => {
    const dir = tmp();
    expect(await unlock(["--garbage", "--yes"], dir)).toMatch(/no lock held/);
  });

  test("malformed seeded bytes with explicit confirmation are removed", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    const out = await unlock(["--garbage", "--yes"], dir);
    expect(out).toMatch(/garbage/i);
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  test("zero-byte payload (torn write) → removes", async () => {
    const dir = tmp();
    plantLock(dir, "");
    await unlock(["--garbage", "--yes"], dir);
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  test("a positional run id passed alongside --garbage is never invented into the receipt or the identity check", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    const out = await unlock(["some-guessed-run", "--garbage", "--yes"], dir);
    expect(out).not.toContain("some-guessed-run");
    expect(existsSync(lockOf(dir))).toBe(false);
  });

  test("ordinary well-formed lock refuses --garbage (dead holder) and preserves the file, pointing at the named route", async () => {
    const dir = tmp();
    const dead = deadPidA();
    plantLock(dir, { pid: dead, runId: "run-dead", startedAt: Date.now() });
    await expect(unlock(["--garbage", "--yes"], dir)).rejects.toThrow(/run-dead/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("ordinary well-formed lock refuses --garbage (live holder) and preserves the file", async () => {
    const dir = tmp();
    plantLock(dir, { pid: process.pid, runId: "run-x", startedAt: Date.now() });
    await expect(unlock(["--garbage", "--yes"], dir)).rejects.toThrow(/run-x/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("unreadable file is identified (not reported neutral) but refused — its bytes were never observed, so --garbage never deletes it blind", async () => {
    const dir = tmp();
    const p = plantLock(dir, { totally: "not our schema" });
    chmodSync(p, 0o000);
    try {
      await expect(unlock(["--garbage", "--yes"], dir)).rejects.toThrow(/could not be read/);
    } finally {
      chmodSync(p, 0o644);
    }
    expect(existsSync(lockOf(dir))).toBe(true);
  });

  test("changed bytes/inode since preview refuses and preserves the new file", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    mockQuestion.mockImplementationOnce(async () => {
      plantLock(dir, "still garbage but different {{{{"); // rewritten mid-confirm
      return "y";
    });
    await withTTY(async () => {
      await expect(unlock(["--garbage"], dir)).rejects.toThrow(/changed since preview/);
    });
    expect(existsSync(lockOf(dir))).toBe(true);
    expect(readFileSync(lockOf(dir), "utf8")).toBe("still garbage but different {{{{");
  });

  test("replacement with a valid live holder between preview and commit refuses and preserves the new holder", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    mockQuestion.mockImplementationOnce(async () => {
      plantLock(dir, { pid: process.pid, runId: "run-live", startedAt: Date.now() }); // now a real, live lock
      return "y";
    });
    await withTTY(async () => {
      await expect(unlock(["--garbage"], dir)).rejects.toThrow(/well-formed payload/);
    });
    expect(existsSync(lockOf(dir))).toBe(true);
    expect(JSON.parse(readFileSync(lockOf(dir), "utf8")).runId).toBe("run-live");
  });

  test("non-interactive without --yes refuses and preserves the lock", async () => {
    const dir = tmp();
    plantLock(dir, "not json {{{");
    await expect(unlock(["--garbage"], dir)).rejects.toThrow(/not confirmed/);
    expect(existsSync(lockOf(dir))).toBe(true);
  });
});

describe("tickmarkr unlock <run-id> --owner-stopped", () => {
  test("releases an interrupted run's lock and repository claim after its host identity changed, asking first", async () => {
    const repo = realpathSync(makeRepo({ "a.txt": "a\n" }));
    const claim = repositoryClaimPath(repo)!;
    const owner = { host: { id: `linux:${randomUUID()}:4026531836:${randomUUID()}`, name: "builder-1" }, pid: 2_147_483_000,
      engagementId: randomUUID(), runId: "run-cut", startedAt: 1 };
    plantLock(repo, owner, 600_000);
    writeFileSync(claim, JSON.stringify({ ...owner, checkout: repo }));
    expect(() => acquireRunLock(repo, "run-cut")).toThrow("tickmarkr unlock run-cut --owner-stopped");
    await expect(unlock(["run-cut", "--yes"], repo)).rejects.toThrow("--owner-stopped");
    mockQuestion.mockResolvedValueOnce("n");
    await withTTY(async () => { await expect(unlock(["run-cut", "--owner-stopped"], repo)).rejects.toThrow(/not confirmed/); });
    expect(String(mockQuestion.mock.calls[0]![0])).toMatch(/host builder-1.*Has that daemon stopped/);
    expect([existsSync(lockOf(repo)), existsSync(claim)]).toEqual([true, true]);
    expect(await unlock(["run-cut", "--owner-stopped", "--yes"], repo)).toMatch(/on your word/);
    expect([existsSync(lockOf(repo)), existsSync(claim)]).toEqual([false, false]);
    acquireRunLock(repo, "run-cut");
    releaseRunLock(repo);
  });

  test("a claim is never released from another checkout while its own still holds the run's lock, and is once that lock or checkout is gone", async () => {
    const repo = realpathSync(makeRepo({ "a.txt": "a\n" }));
    const other = realpathSync(tmp());
    const claim = repositoryClaimPath(repo)!;
    const owner = { host: { id: randomUUID(), name: "remote" }, pid: 2_147_483_000, engagementId: randomUUID(), runId: "run-far", startedAt: 1 };
    const release = () => unlock(["run-far", "--owner-stopped", "--yes"], repo);
    for (const checkout of [other, join(other, "removed")]) {
      writeFileSync(claim, JSON.stringify({ ...owner, checkout }));
      if (checkout === other) {
        for (const lock of [owner, { ...LOCAL_RUN, pid: process.pid, runId: "run-far", startedAt: 1 }, "not json {{{"]) {
          plantLock(other, lock, 600_000);
          await expect(release()).rejects.toThrow(other);
          expect(existsSync(claim)).toBe(true);
        }
        unlinkSync(lockOf(other));
      }
      expect(await release()).toMatch(/repository run claim/);
      expect(existsSync(claim)).toBe(false);
    }
  });

  test("confirming one stopped engagement never releases the claim of another engagement of the same run", async () => {
    const repo = realpathSync(makeRepo({ "a.txt": "a\n" }));
    const claim = repositoryClaimPath(repo)!;
    const owner = { host: { id: randomUUID(), name: "remote" }, pid: 2_147_483_000, engagementId: randomUUID(), runId: "run-far", startedAt: 1 };
    plantLock(repo, owner, 600_000);
    const { engagementId: _none, ...partial } = owner;
    for (const [lock, held] of [[owner, { ...owner, engagementId: randomUUID() }], [owner, { ...owner, host: { id: randomUUID(), name: "third" } }],
      [partial, { ...partial, host: { id: randomUUID(), name: "third" } }]] as const) {
      plantLock(repo, lock, 600_000);
      writeFileSync(claim, JSON.stringify({ ...held, checkout: repo }));
      await unlock(["run-far", "--owner-stopped", "--yes"], repo);
      expect([existsSync(lockOf(repo)), existsSync(claim)]).toEqual([false, true]);
    }
  });

  test("cannot be combined with the garbage or runner-lease route", async () => {
    for (const flag of ["--garbage", "--runner-lease"]) await expect(unlock(["--owner-stopped", flag], tmp())).rejects.toThrow(/^usage/);
  });
});

const runnerUnlock = ["--runner-lease"];
const recoveryCommand = "tickmarkr unlock --runner-lease";
const runnerFixture = async () => {
  const repo = realpathSync(makeRepo({ "a.txt": "a\n" }));
  const path = await repositoryLeasePath(repo);
  const holder: RepositoryLeaseHolder = { pid: deadPidA(), cwd: repo, at: 1, token: "unlock-" + createHash("sha256").update(repo).digest("hex") };
  const plant = (fields: Partial<RepositoryLeaseHolder> = {}) => {
    const bytes = Buffer.from(JSON.stringify({ ...holder, ...fields }, null, 2) + "\n");
    writeFileSync(path, bytes);
    return bytes;
  };
  return { repo, path, holder, plant };
};

describe("tickmarkr unlock --runner-lease", () => {
  afterEach(() => vi.restoreAllMocks());

  test("unlock runner lease moves the lease of a dead holder aside after confirmation and keeps its bytes", async () => {
    const { repo, path, plant, holder } = await runnerFixture();
    const raw = plant();
    const ino = statSync(path).ino;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mockQuestion.mockImplementationOnce(async () => {
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`dead holder pid ${holder.pid}`));
      expect(readFileSync(path)).toEqual(raw);
      return "yes";
    });
    await withTTY(async () => {
      const receipt = await unlock(runnerUnlock, repo);
      const tombstone = receipt.replace(/^moved runner lease to /, "");
      expect(tombstone).toMatch(/tickmarkr-runner\.lease\.dead-/);
      expect(readFileSync(tombstone)).toEqual(raw);
      expect(statSync(tombstone).ino).toBe(ino);
    });
    expect(existsSync(path)).toBe(false);
    expect(await unlock(runnerUnlock, repo)).toMatch(/no runner lease/);
  });

  test("unlock runner lease previews the left processes and ends only the proved ones after confirmation", async () => {
    const { repo, path, plant, holder } = await runnerFixture();
    const children = [true, false].map(ignoreTerm => {
      const child = spawn(process.execPath, ["-e", `
        if (${ignoreTerm}) process.on("SIGTERM", () => {});
        process.stdout.write("ready");
        setInterval(() => {}, 1000);
      `, "--", "private-argument"], {
        cwd: repo, detached: true, stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, [REPOSITORY_LEASE_TOKEN_ENV]: holder.token },
      });
      return { child, ready: once(child.stdout!, "data"), closed: once(child, "close") };
    });
    const [owned, copied] = children.map(({ child }) => child.pid!);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const kill = vi.spyOn(process, "kill");
    const signals = () => kill.mock.calls.filter(([, signal]) => signal !== 0);
    try {
      await Promise.all(children.map(({ ready }) => ready));
      const identity = await processIdentity(owned);
      expect(identity).toBeTruthy();
      const raw = plant({ protectOrphans: true, roots: [owned], rootBirths: { [owned]: identity!.split(":").slice(1).join(":") } });
      mockQuestion.mockImplementationOnce(async () => {
        expect(signals()).toEqual([]);
        expect(readFileSync(path)).toEqual(raw);
        const preview = log.mock.lastCall![0] as string;
        expect(preview).toContain(`pid ${owned} `);
        expect(preview).toContain(`pid ${copied} `);
        expect(preview).toContain(`cwd ${repo}`);
        expect(preview.split("\n").find(line => line.includes(`pid ${owned} `))).toMatch(/node.* — proved$/);
        expect(preview.split("\n").find(line => line.includes(`pid ${copied} `))).toMatch(/node.* — unproved$/);
        expect(preview).not.toContain("private-argument");
        return "n";
      });
      await withTTY(async () => {
        await expect(unlock(runnerUnlock, repo)).rejects.toThrow(/not confirmed/);
        expect(signals()).toEqual([]);
        mockQuestion.mockResolvedValueOnce("y");
        await expect(unlock(runnerUnlock, repo)).rejects.toThrow(`pid ${copied} is unproved`);
      });
      expect(signals()).toEqual([[owned, "SIGTERM"], [owned, "SIGKILL"]]);
      await children[0]!.closed;
      expect(readFileSync(path)).toEqual(raw);
      expect(process.kill(copied, 0)).toBe(true);
      children[1]!.child.kill("SIGTERM");
      await children[1]!.closed;
      expect(await unlock([...runnerUnlock, "--yes"], repo)).toMatch(/moved runner lease/);
    } finally {
      for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await Promise.allSettled(children.map(({ closed }) => closed));
    }
  }, 20_000);

  test("unlock runner lease refuses a live or unreadable holder and leaves the lease untouched", async () => {
    const { repo, path, plant, holder } = await runnerFixture();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const probe = process.kill;
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === holder.pid) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return probe(pid, signal);
    });
    for (const pid of [process.pid, holder.pid]) {
      const raw = plant({ pid });
      const ino = statSync(path).ino;
      await expect(unlock([...runnerUnlock, "--yes"], repo)).rejects.toThrow(`live or unreadable holder pid ${pid}`);
      expect(readFileSync(path)).toEqual(raw);
      expect(statSync(path).ino).toBe(ino);
    }
    expect(log).not.toHaveBeenCalled();
    kill.mockClear();
    plant({ pid: holder.pid, ownerReleased: true });
    expect(await unlock([...runnerUnlock, "--yes"], repo)).toMatch(/moved runner lease/);
    expect(kill).not.toHaveBeenCalled();
  });

  test("unlock runner lease refuses a malformed lease or one that changed after the preview", async () => {
    const { repo, path, plant } = await runnerFixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const bytes of ["{truncated", JSON.stringify({ pid: -1, cwd: repo, at: 1, token: "invalid" })]) {
      writeFileSync(path, bytes);
      await expect(unlock([...runnerUnlock, "--yes"], repo)).rejects.toThrow(`malformed runner lease at ${path}`);
      expect(readFileSync(path, "utf8")).toBe(bytes);
    }
    unlinkSync(path);
    symlinkSync("missing-fixture-target", path);
    await expect(unlock([...runnerUnlock, "--yes"], repo)).rejects.toThrow(`runner lease at ${path} could not be read`);
    unlinkSync(path);

    for (const change of ["bytes", "inode"]) {
      const raw = plant();
      const ino = statSync(path).ino;
      mockQuestion.mockImplementationOnce(async () => {
        if (change === "bytes") writeFileSync(path, Buffer.concat([raw, Buffer.from(" ")]));
        else {
          writeFileSync(`${path}.replacement`, raw);
          renameSync(`${path}.replacement`, path);
        }
        return "y";
      });
      await withTTY(async () => {
        await expect(unlock(runnerUnlock, repo)).rejects.toThrow(/changed since preview/);
      });
      if (change === "bytes") {
        expect(statSync(path).ino).toBe(ino);
        expect(readFileSync(path)).toEqual(Buffer.concat([raw, Buffer.from(" ")]));
      } else {
        expect(statSync(path).ino).not.toBe(ino);
        expect(readFileSync(path)).toEqual(raw);
      }
    }
  });

  test("unlock runner lease without a terminal needs yes and refuses a run id or garbage beside it", async () => {
    const { repo, path, plant } = await runnerFixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const raw = plant();
    await expect(unlock(runnerUnlock, repo)).rejects.toThrow(/not confirmed.*--yes/);
    expect(mockCreateInterface).not.toHaveBeenCalled();
    for (const extra of ["run-example", "--garbage"]) {
      await expect(unlock([...runnerUnlock, "--yes", extra], repo)).rejects.toThrow(/usage/);
      expect(readFileSync(path)).toEqual(raw);
    }
    expect(await unlock([...runnerUnlock, "--yes"], repo)).toMatch(/moved runner lease/);
  });

  test("the orphan timeout names the runner lease recovery command", async () => {
    const { repo, holder } = await runnerFixture();
    const blockers = [{ pid: process.pid, executable: process.execPath, cwd: repo }];
    const error = new LeaseOrphanTimeout(holder, blockers, 60_000);
    expect(error.message).toContain(recoveryCommand);
    expect(error.message).toContain(`pid ${process.pid}`);
    expect(describeLeaseWait(holder, blockers)).toContain(recoveryCommand);
  });
});
