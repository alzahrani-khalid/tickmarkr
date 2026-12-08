import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { StackRefQualification } from "../../src/run/stack-ref-transaction.js";
import { readStackRef, type StackRefHooks, type StackRefPreparation } from "../../src/run/stack-verify.js";

export const lostScratchAcknowledgement = "scratch commit acknowledgement lost";

/** Pause the real Git transaction while it holds its prepared lock, or after it commits but before its ack is consumed. */
export function controlStackScratchChild(
  repo: string, qualification: StackRefQualification, phase: "prepared" | "committed",
) {
  let announce!: (value: StackRefPreparation) => void;
  let fail!: (error: Error) => void;
  const reached = new Promise<StackRefPreparation>((resolve, reject) => { announce = resolve; fail = reject; });
  let resume!: (error?: Error) => void;
  const resumed = new Promise<Error | undefined>(resolve => { resume = resolve; });
  let preparation: StackRefPreparation;
  async function pause() {
    announce(preparation);
    const error = await resumed;
    if (error) throw error;
  }
  const hooks: StackRefHooks = {
    beforePrepare(value) { preparation = value; },
    prepared: phase === "prepared" ? pause : undefined,
    afterCommit: phase === "committed" ? async () => {
      const { ref, operation } = preparation;
      const lock = join(qualification.repository, `${ref}.lock`);
      const deadline = performance.now() + 5_000;
      do {
        if (!existsSync(lock)) {
          const state = readStackRef(repo, ref);
          if (state.kind === "regular" && state.commit === operation.rawS) {
            await pause();
            return;
          }
        }
        await delay(10);
      } while (performance.now() < deadline);
      const error = new Error("real scratch commit was not observed");
      fail(error);
      throw error;
    } : undefined,
  };
  return {
    hooks,
    reached,
    release() { resume(); },
    async killPrepared() {
      const { pid } = await reached;
      process.kill(pid, "SIGKILL");
      resume(new Error("prepared scratch child killed"));
    },
    loseAcknowledgement() { resume(new Error(lostScratchAcknowledgement)); },
  };
}
