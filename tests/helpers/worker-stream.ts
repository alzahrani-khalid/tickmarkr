import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import type { JournalEvent } from "../../src/run/journal.js";

// The fake worker prints its fresh launch nonce on three lines. Verify the receipt against
// the original bytes first, then keep every other byte significant across the paired runs.
export function comparableWorkerDigest(dir: string, events: readonly JournalEvent[], result: JournalEvent): string {
  const { attempt, workerDispatchOrdinal, stream, streamSha256 } = result.data;
  const path = `prompts/${result.taskId}-a${attempt}.out`;
  expect(stream).toBe(path);
  const bytes = readFileSync(join(dir, path));
  expect(streamSha256).toBe(createHash("sha256").update(bytes).digest("hex"));

  const launch = events.find(e => e.event === "worker-launch" && e.taskId === result.taskId
    && e.data.attempt === attempt && e.data.workerDispatchOrdinal === workerDispatchOrdinal);
  const nonce = launch?.data.nonce;
  expect(nonce).toMatch(/^[0-9a-f]{8}$/);
  let output = bytes.toString("latin1"); // one code unit per byte, including non-UTF-8 output
  for (const marker of ["DISPATCH", "RESULT", "EXIT"]) {
    const prefix = `TICKMARKR_${marker}_`;
    expect(output).toContain(prefix + nonce);
    output = output.replace(prefix + nonce, prefix + "<NONCE>");
  }
  return createHash("sha256").update(output, "latin1").digest("hex");
}
