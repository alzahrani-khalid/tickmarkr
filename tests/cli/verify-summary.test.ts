import { expect, test } from "vitest";
import { verifySummary } from "../../src/cli/verify-summary.js";
import type { GateResult } from "../../src/gates/types.js";

for (const verbose of [false, true]) {
  const mode = verbose ? "verbose" : "compact";
  const render = (row: Omit<GateResult, "gate">) => verifySummary([{ gate: "acceptance", ...row }], {
    answer: row.pass ? "GREEN" : "RED", range: "base..head", gates: ["acceptance"], verbose, disabledAcceptance: false,
  });
  const notIndependent = "Warning: the acceptance judge was not independent.";
  const unseated = "Warning: no acceptance judge was seated; there is no judge verdict.";

  test(`${mode} owed or infrastructure rows cannot display as passed or intentionally omitted`, () => {
    for (const meta of [{ skipped: true, infra: true }, { gateOwed: "acceptance" }, { noVerdict: true }]) {
      expect(render({ pass: true, details: "unavailable", meta })[1]).toMatch(/^FAIL acceptance/);
    }
  });

  test(`${mode} acceptance explicitly discloses non-independence without discarding the verdict or criterion`, () => {
    const lines = render({ pass: true, details: "criterion met", meta: { judge: "fake:fake-1", judgeIndependent: false } });
    expect(lines[0]).toBe("verify GREEN — base..head (no merge)");
    expect(lines.slice(1, verbose ? 4 : 3)).toEqual([
      ...(verbose ? ["PASS acceptance", "  criterion met"] : ["PASS acceptance (ran) — criterion met"]),
      notIndependent,
    ]);
    expect(lines).not.toContain(unseated);
  });

  test(`${mode} unseated acceptance is not a judgment by a non-independent judge`, () => {
    const lines = render({ pass: false, details: "no eligible judge", meta: { unseated: true, judgeIndependent: false } });
    expect(lines[0]).toBe("verify RED — base..head (no merge)");
    expect(lines).toContain(unseated);
    expect(lines).not.toContain(notIndependent);
    expect(lines).toContain(verbose ? "  no eligible judge" : "FAIL acceptance — no eligible judge");
  });

  test(`${mode} deterministic and independent outcomes carry no independence warning`, () => {
    for (const meta of [undefined, { judge: "fake:fake-2" }, { judge: "fake:fake-2", judgeIndependent: true }]) {
      const lines = render({ pass: true, details: "met", meta });
      expect(lines.filter(line => line.startsWith("Warning:"))).toEqual([]);
    }
  });
}
