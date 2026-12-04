import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { RunBoard } from "../board/read.js";
import { checkBoard } from "../board/wire.js";

export const REMOTE_TIMEOUT_MS = 10_000;
export const REMOTE_STDOUT_CAP = 4 * 1024 * 1024;
export const REMOTE_DRAIN_GRACE_MS = 250;

type RemoteResult = { ok: true; stdout: string } | { ok: false; reason: string };
type RemoteBoardResult = { ok: true; board: RunBoard } | { ok: false; reason: string };
const RUN_ID = /^run-[A-Za-z0-9][A-Za-z0-9_-]*$/; // Matches RUN_ID in src/board/read.ts.

export function runRemoteCommand(
  command: string,
  options: { timeoutMs?: number } = {},
): Promise<RemoteResult> {
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.min(REMOTE_TIMEOUT_MS, Math.max(0, options.timeoutMs ?? REMOTE_TIMEOUT_MS))
    : REMOTE_TIMEOUT_MS;

  return new Promise((resolve) => {
    function refuse(reason: string): void {
      resolve({ ok: false, reason });
    }

    // R239 and PORT-RULES R16: one argv spawn, with stderr discarded at the descriptor.
    let shell;
    try {
      shell = spawn("/bin/sh", ["-c", command], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      refuse("could not start");
      return;
    }

    const { pid, stdout } = shell;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let exited = false;
    let outputEnded = false;
    let settled = false;
    let timedOut = false;
    let overCap = false;
    let capBeforeExit = false;
    let killedBeforeExit = false;
    let code: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    function killGroup(): boolean {
      if (pid === undefined) return false;
      try {
        return process.kill(-pid, "SIGKILL");
      } catch {
        // The group may already have gone.
        return false;
      }
    }

    function finish(startFailed = false): void {
      if (settled) return;
      settled = true;
      clearTimeout(bound);
      clearTimeout(drainTimer);
      killGroup();
      stdout.destroy();

      if (startFailed) refuse("could not start");
      else if (timedOut) refuse(`timed out after ${timeoutMs / 1000} s`);
      else if (signal && Object.hasOwn(constants.signals, signal) && !(signal === "SIGKILL" && killedBeforeExit)) {
        refuse(`killed by ${signal}`);
      } else if (overCap && (capBeforeExit || code === 0)) refuse("printed more than 4 MiB");
      else if (code === 0) resolve({ ok: true, stdout: Buffer.concat(chunks, bytes).toString("utf8") });
      else if (code !== null && Number.isInteger(code)) refuse(`exited ${code}`);
      else refuse("could not start");
    }

    const bound = setTimeout(() => {
      timedOut = true;
      killedBeforeExit = killGroup() || killedBeforeExit;
    }, timeoutMs);

    stdout.on("data", (chunk: Buffer) => {
      if (overCap) return;
      bytes += chunk.length;
      if (bytes > REMOTE_STDOUT_CAP) {
        overCap = true;
        capBeforeExit = !exited;
        const sent = killGroup();
        if (capBeforeExit) killedBeforeExit = sent || killedBeforeExit;
      } else {
        chunks.push(chunk);
      }
    });
    function endOutput(): void {
      outputEnded = true;
      if (exited) finish();
    }
    stdout.once("end", endOutput);
    stdout.once("error", endOutput);

    shell.once("error", () => finish(true));
    shell.once("exit", (exitCode, exitSignal) => {
      exited = true;
      code = exitCode;
      signal = exitSignal;
      clearTimeout(bound);

      // R239 and PORT-RULES R16: bound the drain before killing the remaining group.
      // A descendant holding stdout open cannot extend the shell's execution timer.
      if (outputEnded) finish();
      else drainTimer = setTimeout(finish, REMOTE_DRAIN_GRACE_MS);
    });
  });
}

export async function readRemoteBoard(
  command: string,
  options: { timeoutMs?: number } = {},
): Promise<RemoteBoardResult> {
  let ran: RemoteResult;
  try {
    ran = await runRemoteCommand(command, options);
  } catch {
    return { ok: false, reason: "could not start" };
  }
  if (!ran.ok) return ran;

  // R239 and PORT-RULES R17: line count, JSON syntax, checkBoard's first failure,
  // the reader's RUN_ID rule, then recency presence. Only allowlisted versions
  // and schema paths may enter format reasons. Discard parser messages.
  const lines = ran.stdout.trim().split(/\r?\n/).filter(line => line.trim() !== "");
  if (lines.length === 0) return { ok: false, reason: "printed nothing" };
  if (lines.length > 1) return { ok: false, reason: `printed ${lines.length} lines, expected one board JSON line` };

  let board: unknown;
  try {
    board = JSON.parse(lines[0]);
  } catch {
    return { ok: false, reason: "printed malformed JSON" };
  }

  const checked = checkBoard(board);
  if (!checked.ok) {
    switch (checked.code) {
      case "not-object": return { ok: false, reason: "printed a misshapen answer" };
      case "version": {
        const { version } = board as { version?: unknown };
        if ((typeof version === "number" && Number.isInteger(version) && version >= 0 && version <= 999)
          || (typeof version === "string" && /^[0-9]{1,3}$/.test(version))) {
          return { ok: false, reason: `printed wire version ${version}, expected 1` };
        }
        return { ok: false, reason: "printed an unreadable wire version" };
      }
      case "empty-shape": return { ok: false, reason: "printed a misshapen empty answer" };
      case "snapshot-field": return { ok: false, reason: `printed a misshapen snapshot (${checked.field})` };
    }
  }
  if (checked.kind === "snapshot") {
    if (!RUN_ID.test((board as { runId: string }).runId)) {
      return { ok: false, reason: "printed a misshapen snapshot (runId)" };
    }
    if (checked.recency === "absent") return { ok: false, reason: "is older than tickmarkr 2.31.0" };
  }
  return { ok: true, board: board as RunBoard };
}
