import type { Interface } from "node:readline/promises";
import { executionSignal } from "../run/execution-budget.js";

/** Asks for a yes. Ctrl-C at the question stops the command: readline reads that key itself, so no signal comes of it. */
export async function confirmed(prompt: Interface, question: string): Promise<boolean> {
  const interrupt = () => { process.kill(process.pid, "SIGINT"); };
  prompt.on("SIGINT", interrupt);
  try {
    return /^y(?:es)?$/i.test((await prompt.question(`${question} [y/N] `, { signal: executionSignal() })).trim());
  } finally { prompt.off("SIGINT", interrupt); }
}
