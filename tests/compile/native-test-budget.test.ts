import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import { compileSource } from "../../src/compile/index.js";
import { RunGraphSchema } from "../../src/graph/schema.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

function compileBudget(items: string) {
  const spec = join(makeTestTempDir("budget-"), "budget.spec.md");
  writeFileSync(spec, `<!-- tickmarkr:spec -->
## T1: Exercise the retry deadline
- files: tests/a.test.ts, tests/b.test.ts, tests/c.test.ts
- testBudget:
${items}
- acceptance:
  - command: true
## T2: Handle a request
- acceptance:
  - command: true
`);
  return compileSource(spec);
}

test("a task testBudget labels its own listed files and one without a reason fails compile", () => {
  const files = "  - files: tests/a.test.ts,\n    tests/b.test.ts";
  const graph = compileBudget(`  - reason: Wait for the retry\n    deadline.\n${files}`);
  expect(graph.tasks[0].testBudget).toEqual({
    reason: "Wait for the retry deadline.",
    files: ["tests/a.test.ts", "tests/b.test.ts"],
  });
  expect(graph.tasks[1]).not.toHaveProperty("testBudget");
  for (const items of [files, `${files}\n  - reason:   `, ""]) {
    expect(() => compileBudget(items)).toThrow(/T1.*testBudget.*reason/);
  }
  expect(() => compileBudget("  - reason: Wait for the deadline.")).toThrow(/T1.*testBudget.*file/);

  const shipped = z.fromJSONSchema(JSON.parse(readFileSync("schema/rungraph.schema.json", "utf8")));
  for (const schema of [RunGraphSchema, shipped]) {
    expect(schema.safeParse(graph).success).toBe(true);
    for (const testBudget of [{ files: ["a"] }, { reason: "  ", files: ["a"] }, { reason: "slow", files: [] }]) {
      expect(schema.safeParse({ ...graph, tasks: [{ ...graph.tasks[0], testBudget }] }).success).toBe(false);
    }
  }
});
