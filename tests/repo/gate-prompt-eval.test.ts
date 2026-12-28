import { expect, test } from "vitest";
import { carriedFindings, recordedSubject, scored } from "../../scripts/gate-prompt-eval.mjs";
import * as gate from "../../src/gates/review.js";
import type { StructuredFinding } from "../../src/run/journal.js";
import { reviewPrompt } from "../../src/gates/review-prompt.js";

const subject = "## Task T1: say hello (complexity 2)\n## Goal\nSay hello. A quoted VERDICT_NONCE: 00000000\n\n## Diff\n```diff\n+hello\n```";

test("a recorded brief gives back its subject, so replaying it changes only the wording", () => {
  const brief = reviewPrompt({ nonce: "0a1b2c3d", vendor: "codex", subject });
  expect(recordedSubject(brief)).toEqual({ nonce: "0a1b2c3d", vendor: "codex", subject });
  expect(reviewPrompt(recordedSubject(brief))).toBe(brief);
  expect(() => recordedSubject("some other prompt")).toThrow("not a recorded review brief");
});

test("only a finding that blocks counts as a catch, and an unreadable verdict counts as neither", () => {
  const known = { kind: "miss", defect: "hidden property" };
  const outcome = (entry: object, verdict: unknown, carried: object[] = []) => scored(entry, verdict, carried, gate).outcome;
  const verdict = (severity: string, defer: unknown, note = "src/a.ts:1 a hidden property") => ({ approve: false, findings: [{ note, severity, defer, ...(defer === true ? { rationale: "later" } : {}) }] });
  expect(outcome(known, verdict("material", false))).toBe("caught");
  expect(outcome(known, verdict("minor", true))).toBe("deferred");
  expect(outcome(known, verdict("material", false, "something else"))).toBe("other");
  expect(outcome(known, { approve: true, findings: [] })).toBe("missed");
  expect(outcome({ kind: "clean" }, { approve: true, findings: [] })).toBe("approved");
  expect(outcome({ kind: "clean" }, verdict("material", false))).toBe("blocked");
  expect(outcome(known, null)).toBe("no-verdict");
  // The gate's own reading of the shapes a first look misjudges.
  expect(outcome({ kind: "clean" }, { approve: false, issues: ["regression"] })).toBe("blocked");
  const id = "review:material|src/a.ts|0a1b";
  const carried = [{ fingerprint: id, observedFingerprints: [id], note: "Note: src/auth.ts:41 accepts a hidden property" }];
  expect(outcome({ kind: "clean" }, { approve: true, findings: [], resolved: [], reraised: [id] }, carried)).toBe("blocked");
  expect(outcome({ kind: "clean" }, { approve: true, findings: [], resolved: [id], reraised: [] }, carried)).toBe("approved");
  expect(outcome(known, { approve: false, findings: [], resolved: [], reraised: [id] }, carried)).toBe("caught"); // raised again by its id, it is still that finding
  expect(outcome({ kind: "clean" }, { approve: true, findings: [], resolved: [], reraised: [] }, carried)).toBe("no-verdict"); // the earlier finding was not answered
  expect(outcome({ kind: "clean" }, { approve: true, findings: [], reraised: ["unrelated"] })).toBe("approved"); // nothing was carried, so nothing can be raised again
  expect(outcome(known, { approve: false, issues: ["unrelated", { note: "a hidden property" }] })).toBe("other"); // only a string is an issue
  expect(outcome(known, verdict("material", "false"))).toBe("no-verdict");
});

test("a re-review's earlier findings are read from its own brief, never from the diff it quotes", () => {
  const finding = (fingerprint: string, observedFingerprints: string[]) => ({ fingerprint, observedFingerprints, note: "src/a.ts:1 wrong", class: "review:material", path: "src/a.ts", symbol: "x" }) as unknown as StructuredFinding;
  const prior = gate.renderPriorMaterials([finding("one", ["one"]), finding("two", ["two", "two, spelled again"])]);
  expect(carriedFindings(`## Task T1\n\n${prior}\n\n## Incremental diff since the reviewed commit (abc)\nx`)).toEqual([
    { fingerprint: "one", observedFingerprints: ["one"], note: "1. src/a.ts:1 wrong" },
    { fingerprint: "two", observedFingerprints: ["two", "two, spelled again"], note: "2. src/a.ts:1 wrong" }]);
  expect(carriedFindings(`## Task T1\n\n## Diff\n${prior}`)).toEqual([]);
});
