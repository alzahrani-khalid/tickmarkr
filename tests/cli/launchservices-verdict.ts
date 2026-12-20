import { expect } from "vitest";

// These fixtures have only a test script. A port/identity probe must not change
// the gate set, the verdict, or whether this checkout executes or reuses its test.
export function expectLaunchServicesVerdict(
  result: { out: string; code: number }, testSource: "ran" | "reused", scenario?: string,
): void {
  expect(result.code, result.out).toBe(0);
  const lines = result.out.split("\n");
  expect(lines[0], scenario).toMatch(/^verify GREEN — [0-9a-f]{12}\.\.[0-9a-f]{12} \(no merge\)$/);
  expect(lines.slice(1, -1), scenario).toEqual([
    "SKIP build — no build command detected — skipped",
    `PASS test (${testSource})`,
    "SKIP lint — no lint command detected — skipped",
    "PASS evidence (ran)",
    "Omitted: scope (no allowlist), acceptance (no criteria), review (disabled)",
  ]);
  expect(lines.at(-1), scenario).toMatch(/^Details: .+\/verify-results\.json \(rerun with --verbose for diagnostics\)$/);
}
