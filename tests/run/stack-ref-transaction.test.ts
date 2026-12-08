import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { acquireApprovalSerialization, acquireRunLock, releaseRunLock } from "../../src/run/lock.js";
import {
  qualifyStackRefBackend, settleStackRefPreparation, StackRefParked,
  withPreparedStackRefs, withStackRefRecoveryBarrier, withStackScratchRecoveryBarrier,
  type StackRefOperation, type StackRefQualification,
} from "../../src/run/stack-ref-transaction.js";

const runId = "run-T7";
const integration = "refs/heads/integration";
const memberRef = "refs/heads/member";
const scratchRef = `refs/tickmarkr/scratch/${runId}`;
const key = (transactionKey: string) => ({ runId, attemptKey: "attempt-1", transactionKey });
const interrupted = new Error("simulated interruption");
type Publication = Extract<StackRefOperation, { kind: "publication" }>;
type Scratch = Extract<StackRefOperation, { kind: "scratch" }>;

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function fixture(fn: (data: {
  repo: string; qualification: StackRefQualification; publication: Publication; scratch: Scratch;
  lock: (ref: string) => string;
}) => Promise<void>) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "tickmarkr-ref-transaction-")));
  try {
    git(repo, "init", "--quiet");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "base");
    const expected = git(repo, "rev-parse", "HEAD");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "proposal");
    const proposed = git(repo, "rev-parse", "HEAD");
    git(repo, "update-ref", "--create-reflog", "-m", "base", integration, expected);
    git(repo, "update-ref", memberRef, proposed);
    const qualification = await qualifyStackRefBackend(repo);
    acquireRunLock(repo, runId);
    try {
      const approval = await acquireApprovalSerialization(repo, runId);
      try {
        await fn({
          repo, qualification,
          publication: { kind: "publication", integration, expected, proposed, member: { ref: memberRef, oid: proposed }, message: "T7 transition" },
          scratch: { kind: "scratch", ref: scratchRef, expected: null, proposed },
          lock: ref => join(repo, ".git", `${ref}.lock`),
        });
      } finally {
        approval.release();
      }
    } finally {
      releaseRunLock(repo);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function kill({ pid }: { pid: number }): never {
  process.kill(pid, "SIGKILL");
  throw interrupted;
}

test("a real Git child cannot prepare before its keyed PID start identity and exact ref set are durable and regular abort releases the barrier", async () => {
  await fixture(async ({ repo, qualification, publication, lock }) => {
    const publicationKey = key("normal");
    let sawBefore = false;
    let sawPrepared = false;
    await withPreparedStackRefs(repo, qualification, publicationKey, publication, ({ pid, readHistory }) => {
      sawPrepared = true;
      expect(sawBefore).toBe(true);
      expect(readHistory()).toContain(publication.expected);
      for (const ref of [integration, memberRef]) {
        expect(lstatSync(lock(ref)).isFile()).toBe(true);
        expect(readFileSync(lock(`${ref}~pid`), "utf8")).toBe(`pid ${pid}\n`);
      }
      expect(() => git(repo, "update-ref", integration, publication.proposed, publication.expected)).toThrow();
      return "abort";
    }, {
      beforePrepare(pid, record) {
        sawBefore = true;
        expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({
          repository: join(repo, ".git"), key: publicationKey, refs: [integration, memberRef],
          operation: publication, owner: { pid, start: expect.stringMatching(new RegExp(`^${pid}:.+`)), host: expect.any(String) },
        });
        expect(existsSync(lock(integration))).toBe(false);
        expect(existsSync(lock(memberRef))).toBe(false);
      },
    });
    expect(sawPrepared).toBe(true);
    expect(git(repo, "rev-parse", integration)).toBe(publication.expected);
    for (const ref of [integration, memberRef]) {
      expect(existsSync(lock(ref))).toBe(false);
      expect(existsSync(lock(`${ref}~pid`))).toBe(false);
    }

    let prepared = false;
    const failed = key("interrupted-before-prepare");
    await expect(withPreparedStackRefs(repo, qualification, failed, publication, () => {
      prepared = true;
      return "commit";
    }, {
      beforePrepare() { throw interrupted; },
    })).rejects.toBe(interrupted);
    expect(prepared).toBe(false);
    expect(existsSync(lock(integration))).toBe(false);
    await settleStackRefPreparation(repo, qualification, failed, publication, 0);
  });
}, 45_000);

test("SIGKILL after publication prepare allows safe release of owned locks and a new verify-only lock at regular E or S with no ref write. A scratch-child kill or lost acknowledgement resolves only to its expected old state or installed regular S", async () => {
  await fixture(async ({ repo, qualification, publication, scratch, lock }) => {
    const killedKey = key("killed-publication");
    await expect(withPreparedStackRefs(repo, qualification, killedKey, publication, kill)).rejects.toBe(interrupted);
    expect(existsSync(lock(memberRef))).toBe(true);
    await settleStackRefPreparation(repo, qualification, killedKey, publication);
    expect(existsSync(lock(memberRef))).toBe(false);
    const oldHistory = await withStackRefRecoveryBarrier(repo, qualification, key("verify-e"), publication, (at, barrier) => {
      expect(at).toBe("expected");
      expect(existsSync(lock(integration))).toBe(true);
      expect(() => git(repo, "update-ref", integration, publication.proposed)).toThrow();
      return barrier.readHistory();
    });
    expect(git(repo, "rev-parse", integration)).toBe(publication.expected);
    await withPreparedStackRefs(repo, qualification, key("publication"), publication, () => "commit");
    await withStackRefRecoveryBarrier(repo, qualification, key("verify-s"), publication, (at, barrier) => {
      expect(at).toBe("proposed");
      expect(barrier.readHistory().slice(oldHistory.length)).toMatch(
        new RegExp(`^${publication.expected} ${publication.proposed} [^\n]+\tT7 transition\n$`),
      );
    });
    expect(git(repo, "rev-parse", integration)).toBe(publication.proposed);

    const scratchKill = key("killed-scratch");
    await expect(withPreparedStackRefs(repo, qualification, scratchKill, scratch, kill)).rejects.toBe(interrupted);
    expect(existsSync(lock(scratchRef))).toBe(true);
    await settleStackRefPreparation(repo, qualification, scratchKill, scratch);
    await withStackScratchRecoveryBarrier(repo, qualification, key("verify-absent"), scratch, at => {
      expect(at).toBe("expected");
      expect(existsSync(lock(scratchRef))).toBe(true);
      expect(() => git(repo, "show-ref", "--verify", scratchRef)).toThrow();
    });

    git(repo, "update-ref", scratchRef, publication.expected);
    const existing = { ...scratch, expected: publication.expected };
    const killedExisting = key("killed-existing");
    await expect(withPreparedStackRefs(repo, qualification, killedExisting, existing, kill)).rejects.toBe(interrupted);
    await settleStackRefPreparation(repo, qualification, killedExisting, existing);
    expect(git(repo, "rev-parse", scratchRef)).toBe(publication.expected);
    const lost = key("lost-scratch-ack");
    await expect(withPreparedStackRefs(repo, qualification, lost, existing, () => "commit", {
      afterCommit() { throw interrupted; },
    })).rejects.toBe(interrupted);
    await settleStackRefPreparation(repo, qualification, lost, existing);
    await withStackScratchRecoveryBarrier(repo, qualification, key("verify-installed"), existing, at => {
      expect(at).toBe("proposed");
      expect(git(repo, "rev-parse", scratchRef)).toBe(publication.proposed);
      expect(existsSync(lock(scratchRef))).toBe(true);
    });
  });
}, 45_000);

test("a live reused or unidentified owner mismatched or stale binding changed lock identity and unexpected or symbolic ref refuse lock removal and name the required lock path", async () => {
  await fixture(async ({ repo, qualification, publication, lock }) => {
    const tx = key("refusals");
    let record = "";
    let original = "";
    const settle = () => settleStackRefPreparation(repo, qualification, tx, publication, 0);
    const refused = async (promise = settle()) => {
      await expect(promise).rejects.toMatchObject({ name: "StackRefParked", paths: expect.arrayContaining([lock(integration)]) });
      expect(existsSync(lock(integration))).toBe(true);
    };
    await expect(withPreparedStackRefs(repo, qualification, tx, publication, async () => {
      await refused();
      const data = JSON.parse(original);
      writeFileSync(record, JSON.stringify({ ...data, owner: { ...data.owner, start: `${data.owner.pid}:${process.platform === "darwin" ? "1.000000" : "1"}` } }));
      await refused();
      writeFileSync(record, JSON.stringify({ ...data, owner: { ...data.owner, start: "" } }));
      await refused();
      writeFileSync(record, original);
      return kill({ pid: data.owner.pid });
    }, {
      beforePrepare(_pid, path) {
        record = path;
        original = readFileSync(path, "utf8");
      },
    })).rejects.toBe(interrupted);

    await refused(settleStackRefPreparation(repo, qualification, key("unrelated"), publication, 0));
    await refused(settleStackRefPreparation(repo, qualification, tx, { ...publication, message: "different binding" }, 0));
    const attribution = join(dirname(record), "attribution.json");
    renameSync(attribution, `${attribution}.saved`);
    await refused();
    renameSync(`${attribution}.saved`, attribution);

    const loose = lock(integration).slice(0, -5);
    writeFileSync(loose, `${"1".repeat(publication.proposed.length)}\n`);
    await refused();
    writeFileSync(loose, `ref: ${memberRef}\n`);
    await refused();
    writeFileSync(loose, `${publication.expected}\n`);

    const backendLock = lock(integration);
    renameSync(backendLock, `${backendLock}.saved`);
    writeFileSync(backendLock, readFileSync(`${backendLock}.saved`));
    await refused();
    unlinkSync(backendLock);
    renameSync(`${backendLock}.saved`, backendLock);
    await settle();
    expect(existsSync(backendLock)).toBe(false);
  });
}, 45_000);

test("interleaved reclaimers protect a live successor and an unqualified backend fails qualification rather than assuming atomic history or lock ownership", async () => {
  await fixture(async ({ repo, qualification, publication, lock }) => {
    const stale = key("stale");
    let signalOldPrepared!: () => void;
    let killOld!: () => void;
    const oldPrepared = new Promise<void>(resolve => { signalOldPrepared = resolve; });
    const stopOld = new Promise<void>(resolve => { killOld = resolve; });
    const old = withPreparedStackRefs(repo, qualification, stale, publication, async owner => {
      signalOldPrepared();
      await stopOld;
      return kill(owner);
    });
    const oldExit = expect(old).rejects.toBe(interrupted);
    let signalPrepared!: () => void;
    let releaseSuccessor!: () => void;
    const prepared = new Promise<void>(resolve => { signalPrepared = resolve; });
    const release = new Promise<void>(resolve => { releaseSuccessor = resolve; });
    let successor: Promise<void> | undefined;
    try {
      await Promise.race([oldPrepared, old]);
      const first = settleStackRefPreparation(repo, qualification, stale, publication, 5_000).then(() => {
        successor = withPreparedStackRefs(repo, qualification, key("successor"), publication, async () => {
          signalPrepared();
          await release;
          return "abort" as const;
        });
        return Promise.race([prepared, successor]);
      });
      const second = settleStackRefPreparation(repo, qualification, stale, publication, 5_000)
        .catch(error => { if (!(error instanceof StackRefParked)) throw error; });
      killOld();
      await oldExit;
      await Promise.all([first, second]);
      await expect(settleStackRefPreparation(repo, qualification, stale, publication, 0)).rejects.toBeInstanceOf(StackRefParked);
      expect(existsSync(lock(integration))).toBe(true);
      expect(() => git(repo, "update-ref", integration, publication.proposed)).toThrow();
    } finally {
      killOld();
      releaseSuccessor();
      await successor;
      await oldExit;
    }

    const fake = { repository: qualification.repository };
    await expect(withPreparedStackRefs(repo, fake, key("fake"), publication, () => "commit")).rejects.toThrow(/requires qualification/);
    const config = join(repo, ".git", "config");
    const original = readFileSync(config);
    git(repo, "config", "extensions.refStorage", "unknown-test-backend");
    try {
      await expect(qualifyStackRefBackend(repo)).rejects.toThrow(/ref storage|refstorage/i);
    } finally {
      writeFileSync(config, original);
    }
    const historyPath = join(repo, ".git", "logs", integration);
    mkdirSync(dirname(historyPath), { recursive: true });
    const history = readFileSync(historyPath, "utf8");
    writeFileSync(historyPath, history + history.replace(publication.expected, publication.proposed));
    await expect(withStackRefRecoveryBarrier(repo, qualification, key("bad-history"), publication, (_at, barrier) => barrier.readHistory()))
      .rejects.toThrow(/discontinuous|disagrees/);
    expect(git(repo, "rev-parse", integration)).toBe(publication.expected);
  });
}, 45_000);

test("R286: publication records its marker with --create-reflog while scratch and verify kinds create no reflog", async () => {
  await fixture(async ({ repo, qualification, publication, scratch }) => {
    const before = readFileSync(join(repo, ".git", "logs", integration), "utf8");
    await withPreparedStackRefs(repo, qualification, key("reflog-verify"), { ...publication, kind: "verify", at: "expected" }, () => "abort");
    expect(readFileSync(join(repo, ".git", "logs", integration), "utf8")).toBe(before);
    await withPreparedStackRefs(repo, qualification, key("reflog-publication"), publication, () => "commit");
    expect(readFileSync(join(repo, ".git", "logs", integration), "utf8").slice(before.length)).toMatch(
      new RegExp(`^${publication.expected} ${publication.proposed} [^\n]+\tT7 transition\n$`));
    await withPreparedStackRefs(repo, qualification, key("reflog-scratch"), scratch, () => "commit");
    expect(git(repo, "rev-parse", scratchRef)).toBe(scratch.proposed);
    expect(existsSync(join(repo, ".git", "logs", scratchRef))).toBe(false);
  });
}, 45_000);
