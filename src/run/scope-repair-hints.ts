import { timeoutShaped } from "../gates/timeout-shaped.js";
import { normalizeGateFailure, type JournalEvent } from "./journal.js";
import { grantableRepairPath } from "./repair-disposition.js";
import { repairSelectionDecision } from "./repair-selection.js";

/** An isolated run confirms a group if any member fails. That permits a park.
 * An individual file needs its own failure before appearing in a mixed grant.
 * These are repair candidates only. No path proves that editing a test is appropriate. */
export function splitRepairHints(task: string, reds: readonly JournalEvent[], history: readonly JournalEvent[]) {
  const hints = new Set<string>();
  const held = new Set<string>();
  const records = history.filter(e => e.taskId === task).reverse();
  for (const red of reds) {
    const files = repairSelectionDecision([red], task, true).requiredFiles;
    const fingerprint = normalizeGateFailure(String(red.data.details));
    const at = records.findIndex(e => e.event === "gate-result" && e.data.gate === "test"
      && e.data.commit === red.data.commit && e.data.pass === false && e.ts === red.ts
      && normalizeGateFailure(String(e.data.details)) === fingerprint);
    let observed: JournalEvent["data"] | undefined;
    for (let i = at - 1; i >= 0; --i) {
      const row = records[i]!;
      if (row.event === "task-dispatch" || row.event === "task-human" || (row.event === "phase-start" && row.data.phase === "gates")) break;
      if (row.event === "gate-reobserved" && row.data.gate === "test" && row.data.commit === red.data.commit
        && row.data.fingerprint === fingerprint) { observed = row.data; break; }
    }
    const same = (paths: unknown) => Array.isArray(paths) && paths.length === files.length && files.every(f => paths.includes(f));
    const repeated = observed?.outcome === "reproduced" && same(observed.selection) && same(observed.files)
      && Array.isArray(observed.reproducedFiles) ? observed.reproducedFiles : [];
    const titles = Array.isArray(red.data.failingTests) ? red.data.failingTests : [];
    for (const file of files) {
      if (!grantableRepairPath(file)) continue;
      const own = titles.filter(entry => typeof entry === "string" && entry.startsWith(`FAIL ${file} > `));
      const timing = own.length ? own.every(entry => timeoutShaped(entry))
        : files.length === 1 && timeoutShaped(String(red.data.details));
      if (timing || (files.length > 1 && (!repeated.includes(file) || (titles.length && !own.length)))) held.add(file);
      else hints.add(file);
    }
  }
  return { repairHint: [...hints].filter(f => !held.has(f)).sort(), unattributedFiles: [...held].sort() };
}
