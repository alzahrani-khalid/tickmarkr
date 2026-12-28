// Queue row 607: a command that is stopped stops the agents, tests and shells it started. They run in their own process groups, so
// neither Ctrl-C in the terminal nor a signal to tickmarkr reaches them by itself.
import { setTimeout as sleep } from "node:timers/promises";
import { constants } from "node:os";
import { runningSeats } from "../drivers/subprocess.js";
import { executionSignal, Stopped, withStopSignal } from "../run/execution-budget.js";
import { runningShells } from "../run/git.js";

/** The commands that start such work and wait for it. A run stops its own (src/run/daemon.ts), and a screen has its own keys. */
const WORKS = new Set(["verify", "do", "scope", "start", "doctor", "init", "fleet qualify"]);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
/** How long the work may take to end after the first signal, and the same with no process of it left (an open question, say). */
export const STOP_BOUND_MS = 30_000;
const IDLE_BOUND_MS = 10_000;

/** What a command answered; see `CommandResult` in ./index.ts for `report`. */
interface Answer { out: string; code: number; report?: true }

export interface InterruptHost {
  on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown;
  off: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown;
  say: (line: string) => void;
  /** The terminal can be gone, and what is said to it then must not end the cleanup. */
  quiet: () => void;
  exit: (code: number) => void;
}
const running = () => [...runningShells(), ...runningSeats];
const systemHost: InterruptHost = {
  on: (signal, listener) => process.on(signal, listener), off: (signal, listener) => process.off(signal, listener),
  say: (line) => console.error(line), quiet: () => { for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {}); }, exit: (code) => process.exit(code),
};

const works = ([command, sub]: readonly string[]) => WORKS.has(command) || WORKS.has(`${command} ${sub}`);

/**
 * The answer of `command` is there and only has to be written out, which a slow reader can hold up. The first signal waits for
 * that and the second one leaves. Returns what to call once it is written: from then on the first one leaves too.
 */
export function letItPrint(command: readonly string[], code: number, host: InterruptHost = systemHost): () => void {
  let last = code > 128; // it was stopped before
  if (works(command)) for (const signal of SIGNALS) host.on(signal, () => { if (last) host.exit(128 + constants.signals[signal]); last = true; });
  return () => { last = true; };
}

/**
 * Runs `command`. The first signal stops its work and waits for that, the second one leaves at once. A stopped command says only
 * that it was stopped and exits as one that the signal ended: what it still found out came from work that had been stopped. The
 * exception is one that had begun to record its answer (`pastStopping`).
 */
export async function stoppable(args: readonly string[], run: () => Promise<Answer>, host: InterruptHost = systemHost): Promise<Answer> {
  if (!works(args)) return run();
  const [command] = args;
  const stop = new AbortController();
  let by: NodeJS.Signals | undefined;
  const timers: NodeJS.Timeout[] = [];
  let idleMs = 0;
  const code = () => 128 + constants.signals[by!];
  const leave = () => {
    const left = running();
    if (left.length) host.say(`tickmarkr ${command}: left without waiting; may still run: ${left.join(", ")}`);
    host.exit(code());
  };
  const listener = (signal: NodeJS.Signals) => {
    if (by !== undefined) return leave();
    by = signal;
    host.quiet();
    host.say(`tickmarkr ${command}: stopping what it started${signal === "SIGINT" ? "; press Ctrl-C again to leave at once" : ""}`);
    timers.push(setTimeout(leave, STOP_BOUND_MS), setInterval(() => {
      idleMs = running().length ? 0 : idleMs + 500;
      if (idleMs >= IDLE_BOUND_MS) leave();
    }, 500));
    stop.abort(new Stopped(signal));
  };
  const listen = () => { for (const signal of SIGNALS) host.on(signal, listener); };
  const unlisten = () => { for (const signal of SIGNALS) host.off(signal, listener); };
  const unattended = <T>(work: () => T): T => {
    unlisten();
    const result = (() => { try { return work(); } catch (error) { listen(); throw error; } })();
    if (!(result instanceof Promise)) { listen(); return result; }
    return result.finally(listen) as T;
  };
  listen();
  try {
    const { result, stopped } = await withStopSignal(stop.signal, async () => ({ result: await run(), stopped: executionSignal()!.reason as unknown }), unattended);
    if (!(stopped instanceof Stopped)) return result;
    while (running().length) await sleep(50); // the timers bound it
    return { out: result.out.includes(stopped.message) ? result.out : `tickmarkr ${command}: ${stopped.message}`, code: code() };
  } finally {
    timers.forEach(clearTimeout);
    unlisten();
  }
}
