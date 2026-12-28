import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { shq } from "../adapters/types.js";
import { readCapacity, type RunCapacity, sameCapacity, sameVerification, shGit, type VerificationProtocol } from "./git.js";
import { executionSignal } from "./execution-budget.js";
import type { JournalEvent } from "./journal.js";
import { readVerificationCommandRecord } from "./merge.js";
import { readCandidateHistory } from "./recovery.js";

/** Written before a publication: the world its fully green candidate ran in, measured before and after the run. */
export const CANDIDATE_TIP_PROOF_EVENT = "candidate-tip-proof";

export interface CandidateTipAnswer { executionKey: string; taskId: string; test: JournalEvent["data"] }

/**
 * CANDIDATE-FINAL-REUSE: the last publication's own candidate run may answer the final check, and only when this same
 * process ran it, it was fully green on this exact commit with these commands in this world, and its proof files still
 * verify. Anything else — a restart, whose environment nobody compared in full, a moved tip, a forgiven or missing
 * proof, a separate final suite, or another final check since — answers nothing and the commands run.
 */
export function publishedCandidateProof(runDir: string, history: JournalEvent[], commands: Record<string, string>, tip: string,
  capacity: RunCapacity, verification: VerificationProtocol, hash: (commands: Record<string, string>) => string, sameWorld: (stamp: JournalEvent["data"]) => boolean,
): CandidateTipAnswer | undefined {
  if (commands.tipTest || !commands.test) return;
  const at = history.map((row) => row.event).lastIndexOf("merge");
  const merge = history[at];
  const executionKey = merge?.data.executionKey;
  if (!merge?.taskId || merge.data.commit !== tip || typeof executionKey !== "string"
    // Its own earlier answer does not disqualify it, any other final check since the publication does.
    || history.slice(at + 1).some((row) => row.event.startsWith("tip-verify") && row.data.candidateExecution !== executionKey)) return;
  // An absent capacity reads as compatible elsewhere; evidence that skips a run has to state it.
  const under = (recorded: unknown) => readCapacity(recorded).state === "present" && sameCapacity(recorded, capacity);
  const stamps = history.slice(0, at).filter((row) => row.event === CANDIDATE_TIP_PROOF_EVENT && row.data.executionKey === executionKey);
  const stamp = stamps[0];
  if (stamps.length !== 1 || stamp!.taskId !== merge.taskId || stamp!.data.S !== tip || stamp!.data.cmdHash !== hash(commands)
    || !under(stamp!.data.capacity) || !sameWorld(stamp!.data)) return;
  let execution;
  try { execution = readCandidateHistory(join(runDir, "journal.jsonl"), history)?.executions.get(executionKey); }
  catch { return; }
  if (execution?.outcome !== "green" || execution.job.rawS !== tip) return;
  const { jobKey } = execution.job;
  const lastOf = (match: (row: JournalEvent) => boolean) => history.map(match).lastIndexOf(true);
  if (lastOf((row) => row.event === "stack-job-start" && row.data.jobKey === jobKey)
    <= lastOf((row) => row.event === "run-start" || row.event === "run-resume")) return;
  // The run-start command set, and the capacity and npm lifecycle each command was really given, must be the ones this check would use.
  const recorded = readVerificationCommandRecord(runDir).runStartCommands;
  const admitted = (invocationId: string) => {
    const rows = history.filter((row) => row.event === "candidate-invocation-admission" && row.data.jobKey === jobKey && row.data.invocationId === invocationId);
    return rows.length === 1 && under(rows[0]!.data.capacity) && sameVerification(rows[0]!.data.verification, verification);
  };
  if (!recorded || hash(recorded) !== hash(commands)
    || !execution.proofs.every((proof) => admitted(proof.opening.invocationId))) return;
  const proved = (gate: string) => execution.proofs.filter((proof) => proof.opening.gate === gate).at(-1)?.decision.verdict.kind === "green";
  return Object.keys(commands).every(proved) ? { executionKey, taskId: merge.taskId, test: execution.row.data } : undefined;
}

/** Everything a command is handed besides the checkout: this process's whole environment and npm's project, user and
 * global settings. It can hold secrets, so its digest stays in memory and is never written. Undefined when npm is missing
 * or its settings cannot be placed: nothing is the same as an unknown world. */
export async function commandWorld(repo: string, env: NodeJS.ProcessEnv = process.env, signal = executionSignal()): Promise<string | undefined> {
  // Any of npm's files can move another one, so npm is asked every time, and names each file it really loaded.
  // A busy machine takes its time, and a run goes on with its other tasks meanwhile. A stop does not wait for it.
  if (signal?.aborted) return;
  const said = await new Promise<string | undefined>((done) => {
    const npm = execFile("npm", ["config", "list", "--no-json", "--no-long"], { cwd: repo, env, encoding: "utf8" }, (error, stdout) => {
      clearTimeout(limit);
      signal?.removeEventListener("abort", stop);
      done(error ? undefined : stdout);
    });
    // An npm that is a script can ignore a polite end, or leave something behind that holds its output open. What it had
    // said by then may not be all, so it is no answer.
    const stop = () => {
      done(undefined);
      npm.kill("SIGKILL");
      npm.stdout?.destroy();
      npm.stderr?.destroy();
    };
    const limit = setTimeout(stop, 120_000);
    signal?.addEventListener("abort", stop, { once: true });
  });
  if (said === undefined) return;
  if (!/^; cwd = /m.test(said)) return;
  const pathsIn = (line: RegExp) => [...said.matchAll(line)].map(([, path]) => path!);
  const loaded = pathsIn(/^; "\w+" config from (.+)$/gm);
  // Another commit can hold other settings, and only the root file is compared with it, so one kept elsewhere inside
  // the checkout leaves the answer open.
  const roots = [repo, realpathSync(repo)];
  if ([...loaded, ...pathsIn(/^(?:; )?(?:userconfig|globalconfig|prefix) = "(.+?)"/gm)]
    .some((path) => roots.some((root) => path.startsWith(root + sep)) && !roots.some((root) => path === join(root, ".npmrc")))) return;
  // The list hides secrets, so the files themselves are compared as well.
  const files = loaded.map((path) => { try { return readFileSync(path, "utf8"); } catch { return ""; } });
  // A check runs without some of these variables. A place named by one of them may be another place there.
  const given = Object.entries(env).flatMap(([name, value]) => /^npm_config_/i.test(name) ? `${name.slice(11)}=${value}` : []);
  if ([...files, ...given].some((text) => /^\s*["']?(?:userconfig|globalconfig|prefix)["']?\s*=.*\$\{(?!HOME\})/im.test(text))) return;
  return createHash("sha256").update(JSON.stringify([Object.entries(env).sort(([a], [b]) => a < b ? -1 : 1), said, files])).digest("hex");
}

/** The environment is measured in the main checkout, so it speaks for `commit` only when both carry the same .npmrc. */
export async function sameNpmConfig(repo: string, commit: string): Promise<boolean> {
  const committed = await shGit(`git show ${shq(`${commit}:.npmrc`)}`, repo);
  const path = join(repo, ".npmrc");
  if (committed.code !== 0) return !existsSync(path);
  try { return readFileSync(path, "utf8") === committed.stdout; } catch { return false; }
}
