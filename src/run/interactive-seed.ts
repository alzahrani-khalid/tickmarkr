import { FOCUSED_VERIFY_DIR, FOCUSED_VERIFY_TOKEN, resolveSeatPermission, withSeatPermission, seatExchangeEnvironment } from "../adapters/seat-permissions.js";
import { matchesTrustDialog, type Assignment, type FocusedVerifyLaunch, type WorkerAdapter } from "../adapters/types.js";
import { paneLaunchCommand } from "../brand.js";
import { agentShellCommand } from "../drivers/agent-env.js";
import { DeliveryReadinessError } from "../drivers/herdr.js";
import type { ExecutorDriver, Slot } from "../drivers/types.js";
import { pythonWorktreeExport } from "./git.js";
import { modulesExport } from "./local-files.js";
import { answerTrustDialog, type TrustAnswer } from "./trust-dialog.js";

export interface InteractiveSeedResult {
  output: string;
  seedFailed: boolean;
  seedError?: string;
  sessionId?: string;
  // v1.89 T19: whether THIS launch answered the adapter's declared trust modal. The daemon's
  // per-slot latch is initialized from it — a latch that starts false after the seed already
  // pressed Enter hands the next modal on that slot a free approval.
  trustAnswered: boolean;
}

// The workspace-trust prompt is a STARTUP gate: it renders before the readiness banner and blocks
// it, so this wait is the only window in which anything can answer it. Observation therefore runs
// for the WHOLE readiness budget. Review round 7 (material): a 60-second cutoff here was a window
// in which a real modal is simply never read — with a two-minute deadline and the modal at 61s the
// seed sent zero keys and failed on readiness. A cycle is a bounded readiness wait plus one pane
// read, so readiness still returns the instant it appears and the cadence only bounds how long a
// modal sits unanswered; the loop's total cost is one pane read per second of a launch that is
// blocked anyway, and it ends at the first of readiness, a modal, or the deadline.
const TRUST_POLL_MS = 1_000;
const TRUST_PANE_ROWS = 80;

type SeedDriver = Pick<ExecutorDriver, "run" | "waitOutput" | "read" | "sendKey">;

// OBS-1205 add.1: a launch whose readiness never appeared never received the brief, so its deadline is
// the delivery-readiness class (OBS-142: the interface never became interactive), not a launched
// worker. Thrown as that class, the daemon's existing catch journals `delivery-readiness-failed`,
// closes the slot and walks the escalation ladder to a failover — with no `worker-launch` row, which is
// where a funded repair's findings expire, so the repair the seed never delivered stays owed.
export class SeedReadinessError extends DeliveryReadinessError {
  constructor(waitedMs: number, transcript: string, readinessMatch: string) {
    super(waitedMs, transcript);
    this.name = "SeedReadinessError";
    this.message = `seed readiness pattern not seen after ${waitedMs}ms: ${readinessMatch}`;
  }
}

// v1.89 T19 / OBS-406: wait for readiness, answering a fingerprint-matched trust modal at most ONCE
// on the way. The daemon's own trust loop runs only after runInteractiveSeed returns, and this wait
// is exactly the window the modal blocks in — a declaration consulted only there is unreachable
// (kimi.ts states that gap at its own `trustDialog`).
async function awaitReadiness(opts: {
  driver: SeedDriver;
  slot: Slot;
  adapter: WorkerAdapter;
  readinessMatch: string;
  deadline: number;
  onTrustAnswered?: (answer: TrustAnswer) => void;
}): Promise<{ ready: boolean; trustAnswered: boolean }> {
  const { driver, slot, readinessMatch, deadline } = opts;
  const dialog = opts.adapter.trustDialog;
  const left = () => Math.max(0, deadline - Date.now());
  // Every wait below is awaited, and the budget can run out inside any of them (OrcaDriver.waitOutput
  // checks its sweep before its clock). Readiness a wait returns after the deadline is expired — it may
  // be what a key pressed at the edge produced — and a launch whose deadline passed has already
  // failed, so neither a key nor a seed follows it. Both branches apply it.
  const expired = () => Date.now() >= deadline;
  const readyInTime = async (ms: number) => (await driver.waitOutput(slot, readinessMatch, ms)) && !expired();
  // Nothing this launch could answer (no declaration, an honest {kind:"none"}, or a driver with no
  // keystroke surface): the single long wait, pre-T19 behaviour plus the post-await deadline check.
  if (!dialog || dialog.kind === "none" || !driver.sendKey) {
    return { ready: await readyInTime(left()), trustAnswered: false };
  }
  let trustAnswered = false;
  while (!trustAnswered && !expired()) {
    if (await readyInTime(Math.min(TRUST_POLL_MS, left()))) {
      return { ready: true, trustAnswered };
    }
    let paneText: string;
    // OBS-1205: a cursor-drawn modal has text only on the RENDERED frame, so the slot's screen read
    // is preferred when its driver has one. An unreadable or foreign frame is a failed read, never
    // a cue to match the stream instead; drivers without a screen keep polling `read`.
    const readFrame = () => (slot.readScreen ? slot.readScreen() : driver.read(slot, TRUST_PANE_ROWS));
    try {
      paneText = await readFrame();
    } catch {
      continue; // a failed read is not a matched modal — keep observing, spend nothing
    }
    if (expired()) break; // the wait or the read outlived the budget: no key after the deadline
    if (!matchesTrustDialog(paneText, dialog)) continue;
    // Review round 7 (material): the latch is spent BEFORE the awaited send, not after it. A send
    // that dispatches the key and THEN rejects is ambiguous — the keystroke may already be in the
    // slot — so a retry is a possible SECOND Enter landing on whatever modal is showing next, the
    // exact harm this contract exists to prevent. Ambiguity fails closed: one attempt per launch,
    // and the attempt (not the resolution) is what the daemon's per-slot latch inherits.
    trustAnswered = true;
    // Review round 8 (material): the RETURN VALUE is not the only path out of this function — the
    // seed-line delivery below it throws DeliveryReadinessError, and a daemon that learns of the
    // answer only from a result it never receives initializes its latch false with the key already
    // sent. So the answer is reported the instant the sequence ends, before anything that can throw.
    // Queue row 342 (D-2180): the shared answer decides the keys (Claude's verified Down → re-read → Enter, every
    // other adapter's single key) and never throws; a dispatched-then-rejected send is never retried here, nor by the
    // daemon. A refused or unconfirmed answer is carried out explicitly, so the daemon pages instead of recording trust.
    let answer: TrustAnswer = { outcome: "refused", reason: "trust answer did not complete" };
    const sendKey = driver.sendKey.bind(driver);
    try {
      answer = await answerTrustDialog({ dialog, frame: paneText, read: readFrame, sendKey: (key) => sendKey(slot, key), deadline });
    } finally {
      opts.onTrustAnswered?.(answer);
    }
  }
  // An expired budget gets no closing sweep: a zero-length wait still reads the terminal once.
  return { ready: !expired() && await readyInTime(left()), trustAnswered };
}

// v1.69 T6: launch-then-seed handoff for adapters whose real TUI cannot be argv-seeded.
// Both the launch command and the seed line are delivered through the driver's existing `run`
// primitive (pane-run on herdr). After the seed line is injected we read the pane back and
// treat a seed that is still sitting in the input box as a hard failure (OBS-105 discipline).
export async function runInteractiveSeed(opts: {
  driver: SeedDriver;
  slot: Slot;
  adapter: WorkerAdapter;
  assignment: Assignment;
  promptFile: string;
  taskTimeoutMinutes: number;
  focusedVerify?: FocusedVerifyLaunch;
  launchCommand?: string;
  installedRelease?: string;
  // Fired the instant the trust key is spent, so a caller keeping a per-slot latch learns of the
  // answer even when this call ends by THROWING (the seed-line delivery below can) rather than
  // returning. `trustAnswered` on the result carries the same fact for every returning path; the
  // answer says whether the submit key was sent or the sequence was refused (queue row 342).
  onTrustAnswered?: (answer: TrustAnswer) => void;
}): Promise<InteractiveSeedResult> {
  const seed = opts.adapter.interactiveSeed!;
  // Queue row 439; D-2187 add.176: the seal travels with the launch, so a terminal created, adopted or recovered starts
  // the agent without the key; the recorded launch intent keeps a prefixed launch a shell line, never a typed turn.
  const request = { adapter: opts.adapter.id, role: "worker", launchMode: "interactive-seed", installedRelease: opts.installedRelease } as const;
  const command = opts.launchCommand ?? withSeatPermission({
    ...request, profile: resolveSeatPermission(request),
    invocation: { cwd: opts.slot.cwd, promptFile: opts.promptFile, focusedVerify: opts.focusedVerify },
  }, () => seed.launch(opts.assignment.model));
  // Real profiled adapters scrub reused panes. Legacy fake launches only need a wrapper
  // when an exchange is supplied or the caller carries inherited credentials.
  const needsExchangeEnvironment = opts.adapter.id === "codex" || opts.adapter.id === "claude-code" ||
    opts.adapter.id === "agy" || opts.focusedVerify || FOCUSED_VERIFY_DIR in process.env || FOCUSED_VERIFY_TOKEN in process.env;
  const sets = [needsExchangeEnvironment ? seatExchangeEnvironment("worker", opts.focusedVerify) : "", pythonWorktreeExport(opts.slot.cwd), modulesExport(opts.slot.cwd)].filter(Boolean);
  const launch = sets.length ? `( ${[...sets, command].join("; ")} )` : command;
  await opts.driver.run(opts.slot, paneLaunchCommand(agentShellCommand(launch)));

  // `trustAnswered` rides EVERY return below, including both early ones: the daemon initializes its
  // per-slot latch from it, and an omission there reads as "no key was sent" — the second-Enter defect.
  // The readiness deadline throws instead; `onTrustAnswered` already carried the latch out.
  const launchedAt = Date.now();
  const { ready, trustAnswered } = await awaitReadiness({
    driver: opts.driver,
    slot: opts.slot,
    adapter: opts.adapter,
    readinessMatch: seed.readinessMatch,
    deadline: Date.now() + opts.taskTimeoutMinutes * 60_000,
    ...(opts.onTrustAnswered ? { onTrustAnswered: opts.onTrustAnswered } : {}),
  });
  const banner = await opts.driver.read(opts.slot, 1000);
  if (!ready) throw new SeedReadinessError(Date.now() - launchedAt, banner, seed.readinessMatch);

  let sessionId: string | undefined;
  if (seed.confirmBanner) {
    const confirm = seed.confirmBanner(banner, opts.assignment.model);
    if (!confirm.ok) {
      return { output: banner, seedFailed: true, seedError: confirm.error, trustAnswered };
    }
    sessionId = confirm.sessionId;
  }

  const seedText = seed.seedLine(opts.promptFile);
  await opts.driver.run(opts.slot, seedText);

  let output = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise((r) => setTimeout(r, 200));
    output = await opts.driver.read(opts.slot, 1000);
    const bottom = output.trimEnd().split("\n").pop() ?? "";
    if (!bottom.includes(seedText)) {
      return { output, seedFailed: false, trustAnswered, ...(sessionId ? { sessionId } : {}) };
    }
  }
  return { output, seedFailed: true, seedError: "seed line never left the input box", trustAnswered, ...(sessionId ? { sessionId } : {}) };
}
