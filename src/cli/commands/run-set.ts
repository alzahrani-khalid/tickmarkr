import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tickmarkrDir } from "../../graph/graph.js";
import { Journal, physicalLine, type JournalEvent } from "../../run/journal.js";
import { acquireApprovalSerialization, runLockOwner } from "../../run/lock.js";
import { parseSlotRequest, recordedSlots, toldSlots } from "../../run/slots.js";

const USAGE = "usage: tickmarkr run --set concurrency=<N|auto>";
const CONFIRM_MS = 10_000;
const POLL_MS = 250;

/**
 * `tickmarkr run --set concurrency=<N|auto>`: tells the live run to work on another number of tasks at once. It starts no run and
 * signals no process. The request is a journal row, as an approval is, and the run's own daemon acts on it.
 */
export async function setOnLiveRun(setting: string, cwd: string, confirmMs = CONFIRM_MS): Promise<string> {
  const [, value] = /^concurrency=(.*)$/s.exec(setting) ?? [];
  const requested = parseSlotRequest(value);
  if (requested === undefined) throw new Error(`--set ${setting} is not a setting a live run takes; ${USAGE}`);
  const live = (): { runId: string; pid?: number } => {
    const owner = runLockOwner(cwd);
    if (owner?.runId && owner.live && !owner.unverified) return { runId: owner.runId, pid: owner.pid };
    throw new Error(`no run is known to be live in this repository, so nothing was changed. To continue a stopped run with another count: tickmarkr resume ${owner?.runId ?? "<run-id>"} --concurrency ${requested}`);
  };
  const { runId } = live();
  const starting = `run ${runId} is still starting, so nothing was changed. Ask again in a moment`;
  if (!existsSync(join(tickmarkrDir(cwd), "runs", runId, "journal.jsonl"))) throw new Error(starting); // it holds the lock and has written nothing yet
  const journal = Journal.open(cwd, runId);
  const { release } = await acquireApprovalSerialization(cwd, runId);
  const ask = randomUUID(); // the run goes on writing while this appends, so the row's own line is read back, not foretold
  const again = `tickmarkr resume ${runId} --concurrency ${requested}`;
  try {
    const owner = live();
    if (owner.runId !== runId) throw new Error(`run ${runId} ended meanwhile, so nothing was changed`);
    const events = journal.read();
    // A daemon that has not recorded its start yet took its count from the rows before this one, which are of an earlier session.
    const session = events.filter(startsSession).at(-1);
    if (!session || session.data.pid !== owner.pid) throw new Error(starting);
    if (lastSessionRow(events)?.event === "run-end") throw new Error(`run ${runId} has ended and is closing, so nothing was changed. To continue it: ${again}`);
    if (!recordedSlots(session)) throw new Error(`run ${runId} was started by an older tickmarkr that cannot change its count while it runs. Stop it and use: ${again}`);
    journal.append("concurrency-set", undefined, { requested, pid: process.pid, ask });
  } finally { release(); }
  // The daemon looks every two seconds. Say what it did, not only what was asked.
  for (const end = Date.now() + confirmMs; ; await new Promise((go) => setTimeout(go, POLL_MS))) {
    const gone = !stillRuns(cwd, runId); // before the read, so an answer given just before the end is seen
    const events = journal.read();
    const answer = answerTo(ask, events);
    // A run that failed records its end, with or without the request before it, and holds the lock until it has cleaned up.
    const stopped = gone || lastSessionRow(events)?.event === "run-end";
    const kept = `A plain \`tickmarkr resume ${runId}\` takes concurrency ${toldSlots(events)?.requested ?? requested}`; // a later request may be the newer word
    if (answer && "refused" in answer) throw new Error(`run ${runId} did not take concurrency ${requested}: ${answer.refused}`);
    if (answer && !stopped && !answer.resumed) return `run ${runId} ${answer.now}; tasks already running go on`;
    if (answer) return `run ${runId} ${answer.was} and has ${stopped ? "stopped" : "been resumed"} since. ${kept}`;
    if (stopped) throw new Error(`run ${runId} stopped before it answered. ${kept}`);
    if (Date.now() >= end) return `run ${runId} was asked for concurrency ${requested} and has not answered yet; \`tickmarkr status ${runId}\` shows when it does. ${kept}`;
  }
}

const startsSession = (e: JournalEvent): boolean => e.event === "run-start" || e.event === "run-resume";
const lastSessionRow = (events: readonly JournalEvent[]): JournalEvent | undefined =>
  events.filter((e) => startsSession(e) || e.event === "run-end").at(-1);

const stillRuns = (cwd: string, runId: string): boolean => {
  const owner = runLockOwner(cwd);
  return owner?.runId === runId && owner.live;
};

/** What the run did about this request, and what a later one has made of it since: in words for a run that goes on, and for one that has not. */
function answerTo(ask: string, events: readonly JournalEvent[]): { now: string; was: string; resumed: boolean } | { refused: string } | undefined {
  const at = events.findIndex((e) => e.event === "concurrency-set" && e.data.ask === ask);
  if (at < 0) return undefined;
  const refusal = events.slice(at).find((e) => e.event === "concurrency-set-refused" && e.data.request === physicalLine(events, at));
  if (refusal) return { refused: String(refusal.data.reason) };
  const changes = events.slice(at).filter((e) => e.event === "concurrency-changed");
  const mine = changes.findIndex((e) => e.data.request === physicalLine(events, at));
  if (mine < 0) return undefined;
  const { from, to } = changes[mine]!.data;
  const last = changes.at(-1)!.data.to;
  const was = `went to ${to} at once (was ${from})${mine === changes.length - 1 ? "" : `, and a later request has made it ${last}`}`;
  const resumed = events.slice(events.indexOf(changes[mine]!)).some(startsSession); // that session has its own count
  return { was, resumed, now: mine === changes.length - 1 ? `now works on ${to} task${to === 1 ? "" : "s"} at once (was ${from})` : was };
}
