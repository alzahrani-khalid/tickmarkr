import type { TickmarkrConfig } from "../config/config.js";
import type { GateName, Shape } from "../graph/schema.js";

import type { GateResult } from "./types.js";

// Non-blocking is not proof of execution. Infrastructure failures never
// authorize progress, even if the underlying process returned success.
export const gateSatisfied = (row: GateResult) => (row.pass === true || row.meta?.skipped === true) && row.meta?.infra !== true;

/** Only for a complete standalone phase. Recovery rounds have their own
 * enabled sets and journal obligations; never infer completeness from rows. */
export function phaseSatisfied(rows: GateResult[], expected: readonly string[]) {
  const names = new Set(rows.map(r => r.gate));
  return rows.length > 0 && names.size === rows.length && names.size === expected.length
    && expected.every(g => names.has(g)) && rows.every(r => gateVerdict(r) !== "FAIL");
}

export function gateVerdict(row: GateResult) {
  const meta = row.meta;
  if (!gateSatisfied(row) || meta?.subjectChanged || meta?.gateOwed !== undefined || meta?.testOwed === true || meta?.noVerdict === true) return "FAIL";
  return meta?.skipped === true ? "SKIP" : "PASS";
}

export function enabledByShape(cfg: TickmarkrConfig, shape: Shape, gate: GateName) {
  return (gate !== "acceptance" && gate !== "review") || cfg.gates.byShape?.[shape]?.[gate] !== false;
}
