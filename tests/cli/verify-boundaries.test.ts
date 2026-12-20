import { expect, test } from "vitest";
import { watchSubject } from "../../src/cli/verify-subject.js";
import { evaluateVerification } from "../../src/cli/do-proof.js";
import type { Plan } from "../../src/cli/do-plan.js";
import { gateSatisfied, phaseSatisfied } from "../../src/gates/satisfaction.js";
import { UNCONFIGURED_PROOF } from "../../src/run/outcome.js";

test("restored HEAD and dirty bytes permanently invalidate this subject", async () => {
  const initial = { code: 0, lines: ["abc", "previous"] };
  let observed = initial, dirty: string | undefined;
  const start = () => watchSubject("abc", initial, { head: async () => "abc", witness: async () => observed, dirt: async () => dirty });
  const check = start();
  expect(await check()).toBeUndefined();
  observed = { code: 0, lines: ["abc", "intermediate", "previous"] };
  expect(await check()).toMatch(/restored/);
  observed = initial;
  expect(await check()).toMatch(/restored/);
  const check2 = start();
  dirty = "uncommitted change";
  expect(await check2()).toBe(dirty);
  dirty = undefined;
  expect(await check2()).toBe("uncommitted change");
});

const names = ["build", "test", "lint", "scope", "evidence", "acceptance"];
const rows = names.map(gate => ({ gate, pass: true, details: "ok" }));
const plan = { base: "a", mergeBase: "a", testIntent: "configured", commands: { build: "b", lint: "l", test: "t" } } as Plan;
const check = (results: unknown[], current = plan) => evaluateVerification({ code: 0,
  out: JSON.stringify({ green: true, base: "a", mergeBase: "a", head: "b", results }) }, "b", current).ok;

test("standalone phase and wire reader reject incomplete and inconclusive sets, even under a green flag", () => {
  expect(check(rows)).toBe(true);
  expect(phaseSatisfied(rows, names)).toBe(true);
  for (const meta of [{ skipped: true, infra: true }, { infra: true }, { testOwed: true }, { noVerdict: true }, { gateOwed: "review" }]) {
    const bad = rows.map(r => ({ ...r, meta }));
    if (meta.infra) expect(gateSatisfied(bad[0])).toBe(false);
    expect(phaseSatisfied(bad, names)).toBe(false);
    expect(check(bad)).toBe(false);
  }
  expect(check(rows.slice(1))).toBe(false);
  expect(check([...rows, { ...rows[0], gate: "review" }])).toBe(false);
  expect(() => check([...rows, rows[0]])).toThrow(/Duplicate/);
  const noSuite = rows.map(r => r.gate !== "test" ? r : { ...r, pass: undefined, meta: { testProof: UNCONFIGURED_PROOF } });
  expect(() => check(noSuite)).toThrow();
  expect(check(noSuite, { ...plan, testIntent: "declared-no-tests" })).toBe(true);
});
