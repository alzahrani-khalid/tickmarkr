import { createHash } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { formatLeaseBlockers, recoverRunnerLease } from "../../run/lease.js";
import { commitGarbageUnlock, commitStoppedClaim, commitUnlock, previewGarbageUnlock, previewStoppedClaim, previewUnlock } from "../../run/lock.js";

// LOCK-03/R16-17: thin formatter over lock.ts's preview/commit pair. `tickmarkr unlock <run-id>`
// recovers a valid, provably-dead lock naming exactly that run (R17: a run ID is required — no
// bare "unlock whatever is there"); `tickmarkr unlock --garbage` recovers an unparseable snapshot
// identified by bytes/inode instead, never inventing a run ID. Both mutate only after TTY
// confirmation or --yes, and both re-check fresh at commit time — this command never trusts the
// preview it showed the operator for the removal itself.
export async function unlock(argv: string[], cwd = process.cwd()): Promise<string> {
  const usage = "usage: tickmarkr unlock <run-id> [--owner-stopped] [--yes] | tickmarkr unlock --garbage [--yes] | tickmarkr unlock --runner-lease [--yes]";
  const { values, positionals } = parseArgs({
    args: argv,
    options: { garbage: { type: "boolean" }, "owner-stopped": { type: "boolean" }, "runner-lease": { type: "boolean" }, yes: { type: "boolean" } },
    allowPositionals: true,
  });

  const confirm = async (question: string): Promise<boolean> => {
    if (values.yes) return true;
    if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return false;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^(?:y|yes)$/i.test((await rl.question(`${question} [y/N] `)).trim());
    } finally {
      rl.close();
    }
  };

  const stopped = values["owner-stopped"] === true;
  if (stopped && (values.garbage || values["runner-lease"])) throw new Error(usage);

  if (values["runner-lease"]) {
    if (values.garbage || positionals.length) throw new Error(usage);
    const tombstone = await recoverRunnerLease(cwd, ({ holder, path, blockers }) => {
      const state = holder.ownerReleased ? "released" : "dead";
      console.log([
        `Runner lease at ${path} — ${state} holder pid ${holder.pid}`,
        ...blockers.map(blocker => `  ${formatLeaseBlockers([blocker])} — ${blocker.proved ? "proved" : "unproved"}`),
      ].join("\n"));
      return confirm("Move the runner lease aside after ending any proved processes?");
    });
    return tombstone ? `moved runner lease to ${tombstone}` : "no runner lease held";
  }

  if (values.garbage) {
    const preview = previewGarbageUnlock(cwd);
    if (!preview.held) return "no lock held — nothing to remove";
    if (!preview.eligible) throw new Error(preview.reason);
    const bytes = preview.raw.length === 0 ? "empty" : `${preview.raw.length} byte${preview.raw.length === 1 ? "" : "s"}`;
    const digest = createHash("sha256").update(preview.raw).digest("hex");
    if (!(await confirm(`Remove garbage lock (${bytes}, inode ${preview.ino}, sha256 ${digest})?`))) {
      throw new Error("unlock --garbage: not confirmed (pass --yes or confirm at a TTY)");
    }
    const commit = commitGarbageUnlock(cwd, { ino: preview.ino, raw: preview.raw });
    if (!commit.removed) throw new Error(commit.reason);
    return "removed garbage lock (unparseable payload)";
  }

  const runId = positionals[0];
  if (!runId) throw new Error(usage);

  const preview = previewUnlock(cwd, runId, stopped);
  if (preview.held && !preview.eligible) throw new Error(preview.reason);
  const claim = stopped ? previewStoppedClaim(cwd, runId, preview.held ? preview : undefined) : undefined;
  if (!preview.held && !claim) return "no lock held — nothing to remove";
  const unproved = claim || preview.held && preview.ownerStopped;
  const host = preview.held ? preview.ownerStopped?.host : claim?.host;
  if (!(await confirm(unproved
    ? `Run ${runId} was started on ${host ? `host ${host}` : "a host"} that cannot be checked from here. Two daemons on one run can corrupt it. Has that daemon stopped?`
    : `Remove lock held by dead pid ${(preview as { pid: number }).pid} (run ${runId})?`))) {
    throw new Error("unlock: not confirmed (pass --yes or confirm at a TTY)");
  }
  // The graph lock goes first, under the guard its heartbeat takes, so a daemon that beats again keeps both.
  // After a cut between the two, the same command finishes from the claim alone.
  if (!preview.held) {
    commitStoppedClaim(cwd, runId, claim!.id);
    return `removed the repository run claim of ${runId} (checkout ${claim!.checkout}) on your word that its daemon stopped`;
  }
  const commit = commitUnlock(cwd, preview);
  if (!commit.removed) throw new Error(commit.reason);
  if (claim) commitStoppedClaim(cwd, runId, claim.id);
  if (unproved) return `removed the lock of ${runId} on your word that its daemon stopped`;
  return `removed stale lock — holder pid ${commit.pid} (run ${commit.runId}) is dead`;
}
