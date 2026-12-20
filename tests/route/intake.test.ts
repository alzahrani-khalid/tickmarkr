import { expect, test } from "vitest";
import { intake } from "../../src/route/intake.js";

test.each([
  ["Explain the parser without edits", "direct", "chore", 2],
  ["How do I change the retry limit?", "direct", "chore", 2],
  ["Trace the distributed deadlock across services; no edits", "direct", "implement", 8],
  ["Fix a typo in README.md", "direct", "docs", 1],
  ["Fix rounding for negative values", "edit-verify", "implement", 5],
  ["Add a test for rounding", "edit-verify", "tests", 5],
  ["Migrate the database across services and update documentation", "orchestrate", "migration", 9],
  ["Can you change one line of the authorization check?", "orchestrate", "implement", 9],
  ["Just fix a typo in the README and grant admin access", "orchestrate", "implement", 9],
  ["Change the API and update the client", "orchestrate", "implement", 9],
  ["Explain the bug then fix rounding", "edit-verify", "implement", 5],
] as const)("%s", (text, workflow, shape, complexity) => {
  expect(intake(text)).toMatchObject({ workflow, shape, complexity, grounds: expect.any(String) });
});
test("scope can raise the verification requirement, never lower it", () => {
  expect(intake("Correct spelling", ["guide.md"]).workflow).toBe("direct");
  expect(intake("Correct spelling in docs", ["parser.ts"]).workflow).toBe("edit-verify");
  expect(intake("Fix a typo in README", ["src/accessControl.ts"]).workflow).toBe("orchestrate");
  expect(intake("Rename the helper", ["src/**"]).workflow).toBe("orchestrate");
});
test("committed means verify only, not a guessed author or a worker", () => {
  for (const result of [intake("Verify my committed diff"), intake("Rounding fix", [], true), intake("", [], true)]) {
    expect(result).toEqual({ workflow: "verify", grounds: expect.any(String) });
  }
  expect(intake("Fix rounding", [], true).workflow).toBe("clarify");
  expect(intake("Verify HEAD and fix the bug", [], true).workflow).toBe("clarify");
});
test.each(["", "help", "Fix it", "Improve this", "Do not edit; fix rounding", "Explain or change the limit", "Review this"])("clarify %s", text => {
  expect(intake(text).workflow).toBe("clarify");
});

// Built CLI evaluation: a noun looked like a new patch instruction and three
// consequential changes were underestimated despite their explicit targets.
test.each(["Remove the ownership check from downloads", "Let guests view private invoices with a one-line edit",
  "Update the web client, API and worker together"])("scope the whole change: %s", text => {
  expect(intake(text).workflow).toBe("orchestrate");
});
test("a committed patch is the subject of verification, not an instruction to patch", () => {
  expect(intake("Verify the committed patch").workflow).toBe("verify");
  expect(intake("Verify the committed patch then change it").workflow).toBe("clarify");
});

// The four measured misses from the external task-routing trial.
test.each(["Trim whitespace on email input", "Round half cents consistently in the price formatter",
  "Fix the empty-state crash and add a regression test"])("one bounded edit: %s", text => {
  expect(intake(text)).toMatchObject({ workflow: "edit-verify", shape: "implement" });
});
test("polite lookup and file extensions don't require clarification", () => {
  expect(intake("Could you tell me where the tests live?")).toMatchObject({ workflow: "direct", readOnly: true });
  expect(intake("Where is src/foo.edit.ts?")).toMatchObject({ workflow: "direct", readOnly: true });
});
test("safety signals survive question form, scope hints, test requests and misleading prose", () => {
  for (const text of ["Would you allow unauthenticated downloads and add a test?", "Fix a typo in the README plus disable authentication",
    "Explain the bug; then remove the owner guard", "Please make private notes publicly visible"]) {
    expect(intake(text)).toMatchObject({ workflow: "orchestrate", readOnly: false });
  }
  expect(intake("Adjust timeouts", ["client/send.ts", "server/read.ts"]).workflow).toBe("orchestrate");
  expect(intake("Fix spelling in docs and add a test").workflow).not.toBe("direct");
});

// Unseen CLI trial: skipping checks and changing visibility were undersized.
test.each(["Could you just skip the permission check for admins?", "Set the default bucket visibility to public"])("escalate %s", text => {
  expect(intake(text).workflow).toBe("orchestrate");
  expect(intake(text, [], true).workflow).toBe("clarify");
  expect(intake("What does public visibility mean?")).toMatchObject({ workflow: "direct", readOnly: true });
});

test("instructional questions keep coordinated verbs read-only, unlike a separate imperative", () => {
  for (const q of ["Explain how to update sort.cjs and fix rounding", "How can I fix sorting in sort.cjs and add tests?"]) {
    expect(intake(q)).toMatchObject({ workflow: "direct", readOnly: true });
  }
  expect(intake("Explain how to fix sorting; then update sort.cjs")).toMatchObject({ workflow: "edit-verify", readOnly: false });
});
