import { publishRunFile, readRunFile } from "./run-file.js";
import { z } from "zod";

const collateralMap = z.record(z.string(), z.array(z.string()));

/** Only a missing pre-dispatch pin permits a scan. A corrupt pin is evidence,
 * and replacing it with predictions from the edited tree changes attribution. */
export function readCollateralPin(path: string, runId: string): Map<string, string[]> | undefined {
  try {
    const parsed = collateralMap.parse(JSON.parse(readRunFile(path).toString("utf8")));
    return new Map(Object.entries(parsed));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`refusing to resume ${runId}: cannot read the pinned predictions at ${path}. `
      + "Preserve the damaged file and restore the original from this run's backup before resuming. "
      + "If no backup exists, start a new run. Rescanning edited files would change attribution.", { cause });
  }
}

/** Commit a complete pin once. A cut before the link leaves no partial pin,
 * and a competing publisher can never replace an existing map. */
export function writeCollateralPin(path: string, predictions: Map<string, string[]>): void {
  publishRunFile(path, JSON.stringify(Object.fromEntries(predictions), null, 2));
}
