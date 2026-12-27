import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";

const collateralMap = z.record(z.string(), z.array(z.string()));

/** Only a missing pre-dispatch pin permits a scan. A corrupt pin is evidence,
 * and replacing it with predictions from the edited tree changes attribution. */
export function readCollateralPin(path: string, runId: string): Map<string, string[]> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const parsed = collateralMap.parse(JSON.parse(readFileSync(fd, "utf8")));
    return new Map(Object.entries(parsed));
  } catch (cause) {
    if (fd === undefined && (cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`refusing to resume ${runId}: cannot read the pinned predictions at ${path}. `
      + "Preserve the damaged file and restore the original from this run's backup before resuming. "
      + "If no backup exists, start a new run. Rescanning edited files would change attribution.", { cause });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Commit a complete pin once. A cut before the link leaves no partial pin,
 * and a competing publisher can never replace an existing map. */
export function writeCollateralPin(path: string, predictions: Map<string, string[]>): void {
  const staged = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(Object.fromEntries(predictions), null, 2));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    linkSync(staged, path);
  } finally { unlinkSync(staged); }
}
