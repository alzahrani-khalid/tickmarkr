import type { GateName } from "../graph/schema.js";
import { gateVerdict } from "../gates/satisfaction.js";
import type { GateResult } from "../gates/types.js";
import { isUnconfiguredProof, UNCONFIGURED_PROOF_TEXT } from "../run/outcome.js";

/** Presentation only. A skipped gate can be non-blocking without having passed. */
export function verifySummary(rows: GateResult[], opts: {
  green: boolean; range: string; artifact?: string; recordRefused?: boolean; verbose: boolean; gates: GateName[]; disabledAcceptance: boolean;
  /** What to do first: the installed packages are not those that the project names. */ first?: string;
}): string[] {
  const subject = opts.recordRefused ? "battery" : "verify";
  const lines = [`${subject} ${opts.green ? "GREEN" : "RED"} — ${opts.range} (no merge)`];
  for (const row of rows) {
    const { gate, details, meta } = row;
    const verdict = gateVerdict(row);
    const skipped = verdict === "SKIP", pass = verdict === "PASS";
    const reused = meta?.reused === true;
    const unconfigured = isUnconfiguredProof(meta?.testProof);
    const label = `${verdict} ${gate}`;
    if (unconfigured) lines.push(`${label} — ${UNCONFIGURED_PROOF_TEXT}`);
    else if (opts.verbose) lines.push(label, ...details.split("\n").map(line => `  ${line}`));
    else {
      const source = skipped ? "" : reused ? " (reused)" : pass ? " (ran)" : "";
      // Keep findings, execution caveats and every refusal. A reused command's
      // identity belongs in diagnostics, not on the verdict line.
      const show = skipped || !pass || gate === "review" || meta?.infra === true || meta?.judgeIndependent === false
        || (gate === "scope" && details.startsWith("out-of-scope"))
        || /WARNING|forgiven|unreadable|unknown proof|teardown fingerprint/i.test(details);
      lines.push(`${label}${source}${show ? ` — ${details}` : ""}`);
    }
    // An unseated judge can also carry judgeIndependent: false. Do not credit
    // a judgment in that case, or infer independence from the criterion text.
    if (gate === "acceptance") {
      if (meta?.unseated === true) lines.push("Warning: no acceptance judge was seated; there is no judge verdict.");
      else if (meta?.judgeIndependent === false) lines.push("Warning: the acceptance judge was not independent.");
    }
  }
  const omitted = [
    !opts.gates.includes("scope") && "scope (no allowlist)",
    !opts.gates.includes("acceptance") && `acceptance (${opts.disabledAcceptance ? "disabled" : "no criteria"})`,
    !opts.gates.includes("review") && "review (disabled)",
  ].filter(Boolean);
  if (omitted.length) lines.push(`Omitted: ${omitted.join(", ")}`);
  const missing = opts.gates.filter(gate => !rows.some(r => r.gate === gate));
  if (missing.length) lines.push(`No result: ${missing.join(", ")}`);
  if (opts.first) lines.push(`Packages: ${opts.first}`);
  if (!opts.green) lines.push("Next: address the failed check, commit any fixes and rerun verify.");
  lines.push(`Details: ${opts.artifact ?? "artifact unavailable"}${opts.verbose ? "" : " (rerun with --verbose for diagnostics)"}`);
  return lines;
}
