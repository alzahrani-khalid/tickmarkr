import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { compileSource } from "../../src/compile/index.js";
import { blocksCompile, ownershipFindings, renderOwnershipFinding } from "../../src/compile/ownership.js";
import { TaskSchema } from "../../src/graph/schema.js";

function task(id: string, files: string[], deps: string[] = [], suites: string[] = []) {
  return TaskSchema.parse({
    id, files, deps, title: id, goal: id, shape: "implement", complexity: 2,
    acceptance: suites.length
      ? suites.map((landing, index) => ({ oracle: "test", test: `behavior ${index}`, landing }))
      : [{ oracle: "test", test: "legacy behavior" }],
  });
}

const firstSuite = "tests/widget/first.test.ts";
const secondSuite = "tests/widget/second.test.ts";

const earlierFindings = (...tasks: ReturnType<typeof task>[]) =>
  ownershipFindings(tasks).filter((finding) => finding.code === "unowned-earlier-suite");

test("a later task whose glob overlaps an earlier task's literal source draws one finding per earlier suite it does not own", () => {
  const findings = earlierFindings(
    task("T1", ["src/widget.ts", firstSuite, secondSuite, "tests/widget/owned.test.ts"], [],
      [firstSuite, secondSuite, "tests/widget/owned.test.ts"]),
    task("T2", ["src/wid*.ts", "tests/widget/own*.test.ts"], ["T1"]),
  );

  expect(findings.map(({ test }) => test)).toEqual([firstSuite, secondSuite]);
  for (const finding of findings) {
    expect(finding).toMatchObject({ earlierTaskId: "T1", taskId: "T2", source: "src/widget.ts" });
    expect(renderOwnershipFinding(finding)).toContain(finding.test);
    expect(blocksCompile(finding)).toBe(false);
  }
});

test("two conservatively intersecting source globs with no literal witness draw a finding naming the overlapping pattern", () => {
  const findings = earlierFindings(
    task("T1", ["src/wid*.ts", firstSuite], [], [firstSuite]),
    task("T2", ["src/widget?.ts"], ["T1"]),
  );
  expect(findings).toHaveLength(1);
  expect(renderOwnershipFinding(findings[0]!)).toContain("src/wid*.ts ∩ src/widget?.ts");

  const overflow = `src/${"{a,b}".repeat(9)}/*.ts`;
  expect(earlierFindings(
    task("T1", [overflow, firstSuite], [], [firstSuite]),
    task("T2", ["src/widget?.ts"], ["T1"]),
  )).toMatchObject([{ source: `${overflow} ∩ src/widget?.ts`, test: firstSuite }]);
});

test("a transitive dependent draws one finding per unique missing suite even when an earlier suite lands twice", () => {
  const findings = earlierFindings(
    task("T3", ["src/widget.ts"], ["T2"]),
    task("T1", ["src/widget.ts", firstSuite, secondSuite], [], [firstSuite, firstSuite, secondSuite]),
    task("T2", ["src/other.ts"], ["T1"]),
  );
  expect(findings.map(({ taskId, earlierTaskId, test }) => [taskId, earlierTaskId, test])).toEqual([
    ["T3", "T1", firstSuite],
    ["T3", "T1", secondSuite],
  ]);
});

test("tasks overlapping only under tests or joined by no dependency path draw no earlier suite finding", () => {
  expect(earlierFindings(
    task("T1", ["src/widget.ts", firstSuite], [], [firstSuite]),
    task("T2", ["**/first.test.ts"], ["T1"]),
    task("T3", ["src/widget.ts"]),
    task("T4", [], ["T1"]),
    task("T5", ["src/widget.ts"], ["T3"]),
    task("T6", ["tests/widget/*.test.ts"], [], [secondSuite]),
    task("T7", ["**/first.test.ts"], ["T6"]),
    task("T8", ["{tests/one,tests/two}/**"], [], [firstSuite]),
    task("T9", ["{tests/one,tests/two}/**"], ["T8"]),
  )).toEqual([]);
});

test("an earlier suite finding refuses a strict compile but only warns in a default compile", () => {
  const repo = mkdtempSync(join(tmpdir(), "tickmarkr-earlier-suite-"));
  const spec = join(repo, "milestone.spec.md");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(spec, [
      "<!-- tickmarkr:spec -->",
      "## T1: Initial behavior",
      `- files: src/widget.ts, ${firstSuite}`,
      "- acceptance:",
      `  - test: the initial behavior is available | suite: ${firstSuite}`,
      "## T2: Follow-up behavior",
      "- deps: T1",
      "- files: src/wid*.ts",
      "- acceptance:",
      "  - judge: the follow-up behavior is available",
    ].join("\n"));

    const diagnostic = /ownership-lint\[unowned-earlier-suite\].*T2.*T1.*src\/widget\.ts.*tests\/widget\/first\.test\.ts/;
    expect(compileSource(spec, "native", repo).tasks).toHaveLength(2);
    expect(warn.mock.calls.flat().join("\n")).toMatch(diagnostic);
    warn.mockClear();
    expect(() => compileSource(spec, "native", repo, (plan) => plan, { strict: true })).toThrow(diagnostic);
    expect(warn.mock.calls.flat().join("\n")).not.toMatch(diagnostic);
  } finally {
    warn.mockRestore();
    rmSync(repo, { recursive: true, force: true });
  }
});
