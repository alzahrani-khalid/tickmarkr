import { z } from "zod";
import { gateVerdict, phaseSatisfied } from "../gates/satisfaction.js";
import { isUnconfiguredProof } from "../run/outcome.js";
import { parseResponse } from "./do-model.js";
import type { Plan } from "./do-plan.js";

const verdict = z.object({ green: z.boolean(), base: z.string(), head: z.string(), mergeBase: z.string(),
  results: z.array(z.object({ gate: z.string(), pass: z.boolean().optional(), details: z.string(), meta: z.object({
    infra: z.boolean().optional(), subjectChanged: z.unknown().optional(), noVerdict: z.boolean().optional(),
    gateOwed: z.unknown().optional(), testOwed: z.boolean().optional(), testProof: z.unknown().optional(), skipped: z.boolean().optional(), judgeIndependent: z.boolean().optional(), reviewer: z.string().optional(), judge: z.string().optional(),
  }).optional() })).min(1), artifactPath: z.string().optional(), artifactAvailability: z.string().optional(),
  verdict: z.string().optional(), notRun: z.array(z.object({ gate: z.string(), why: z.string() })).optional() });

// Consume the standalone verifier's wire contract. The single unconfigured
// row has no pass field; it may discharge a declared absence, never a suite.
export function evaluateVerification(checked: { out: string; code: number }, head: string, current: Plan) {
  const raw = parseResponse(checked.out);
  if (raw === null) throw new Error(`Verification refused: ${checked.out.split("\n")[0]}`);
  const parsed = verdict.safeParse(raw);
  if (!parsed.success || parsed.data.head !== head || parsed.data.base !== current.base || parsed.data.mergeBase !== current.mergeBase) {
    throw new Error("Missing or mismatched verification result.");
  }
  const { green, results, artifactPath, artifactAvailability, notRun = [] } = parsed.data;
  if (new Set(results.map(r => r.gate)).size !== results.length) throw new Error("Duplicate gate results.");
  const required = ["build", "lint", "test", "scope", "evidence", "acceptance", ...(current.checks ? ["review"] : [])];
  const rows = results.map(r => {
    const absent = r.gate === "test" && current.testIntent === "declared-no-tests" && r.pass === undefined && isUnconfiguredProof(r.meta?.testProof);
    if (absent) return { ...r, pass: false, meta: { ...r.meta, skipped: true } };
    if (r.pass === undefined || isUnconfiguredProof(r.meta?.testProof)) throw new Error("Missing or conflicting gate evidence.");
    return { ...r, pass: r.pass };
  });
  const passed = (gate: string) => rows.some(r => r.gate === gate && r.pass && !r.meta?.skipped);
  const suite = current.testIntent === "configured" ? passed("test")
    : results.some(r => r.gate === "test" && isUnconfiguredProof(r.meta?.testProof) && r.pass === undefined);
  const ok = checked.code === 0 && green && phaseSatisfied(rows, required) && suite && passed("evidence") && passed("scope") && passed("acceptance")
    && ["build", "lint"].every(gate => current.commands?.[gate] ? passed(gate) : results.some(r => r.gate === gate && r.meta?.skipped))
    && (!current.checks || (passed("review") && results.find(r => r.gate === "review")?.meta?.reviewer === current.checks.reviewer))
    // Only downgrades emit judgeIndependent:false. The exact approved independent seat is still required.
    && (!current.checks?.judge || results.some(r => r.gate === "acceptance" && r.meta?.judge === current.checks?.judge && r.meta?.judgeIndependent !== false));
  return { ok, raw, artifactPath, artifactAvailability, rows, notRun, incomplete: parsed.data.verdict === "INCOMPLETE" };
}

export function describeVerification(current: Plan, { ok, rows, artifactPath, artifactAvailability, notRun, incomplete }: ReturnType<typeof evaluateVerification>) {
  return [`${ok ? "Passed" : incomplete ? "Incomplete" : "Failed"} · ${current.reviewOmitted ? "local checks only; review omitted" : "standalone verification"} · nothing merged`,
    ...rows.map(r => {
      const label = gateVerdict(r), open = label === "PASS" ? notRun.find(({ gate }) => gate === r.gate) : undefined; // its command ended with 0, and that proves nothing
      return open ? `SKIP ${r.gate} — ${open.why}` : `${label} ${r.gate}${label === "PASS" ? "" : ` — ${r.details}`}`;
    }),
    artifactAvailability === "available" && artifactPath ? `Evidence: ${artifactPath}` : "Evidence file unavailable."].join("\n");
}
