import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  FOCUSED_CLIENT_LIMIT_MS, FOCUSED_POLL_MS, FOCUSED_VERIFY_DIR, FOCUSED_VERIFY_TOKEN,
  focusedRequestPending, focusedResult, readFocusedOwner, readFocusedResult, submitFocusedRequest,
  type FocusedRequest, type FocusedResult,
} from "../../run/focused-verify.js";
import { isPidLive } from "../../run/lock.js";

const workerHead = async (cwd: string): Promise<string> => {
  const { stdout } = await promisify(execFile)("git", ["--no-replace-objects", "rev-parse", "--verify", "HEAD"], { cwd, timeout: 30_000 });
  return stdout.trim();
};

export async function focusedVerify(paths: string[], cwd = process.cwd(), env = process.env): Promise<{ out: string; code: number }> {
  const dir = env[FOCUSED_VERIFY_DIR];
  const attemptToken = env[FOCUSED_VERIFY_TOKEN];
  const reply = ({ attemptToken: _token, ...result }: FocusedResult) => ({
    out: JSON.stringify(result), code: result.verdict === "green" ? 0 : result.verdict === "red" ? 1 : 2,
  });
  const unavailable = () => ({ out: JSON.stringify({
    version: 1, verdict: "inconclusive", requestId: null, head: null, testedCommit: null, exitCode: null, firstFailingAssertion: null,
  }), code: 2 });
  if (!dir || !attemptToken) return unavailable();
  const owner = readFocusedOwner(dir, attemptToken);
  if (!owner) return unavailable();

  const head = await workerHead(cwd).catch(() => undefined);
  if (!head) return unavailable();
  const request: FocusedRequest = { version: 1, attemptToken, requestId: randomUUID(), head, paths };
  if (!submitFocusedRequest(dir, request)) return reply(focusedResult(request));

  const until = Math.min(owner.deadline, Date.now() + FOCUSED_CLIENT_LIMIT_MS);
  while (Date.now() < until && isPidLive(owner.pid)) {
    // The broker publishes the copy before releasing its request slot. If the slot has disappeared,
    // read once more to cover publication racing the first read.
    let result = readFocusedResult(dir, request);
    if (!result && !focusedRequestPending(dir)) {
      result = readFocusedResult(dir, request);
      if (!result) break;
    }
    if (result) {
      const current = await workerHead(cwd).catch(() => undefined);
      return reply(current === head ? result : focusedResult(request));
    }
    await delay(FOCUSED_POLL_MS);
  }
  return reply(focusedResult(request));
}
