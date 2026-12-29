import { withoutVitestEchoBlocks } from "./baseline.js";

// As every Vitest from 1 on, nyc and Jest print a missed limit. Turbo and pnpm put the package before it. What is captured names the
// package and the limit, without what was measured.
const PACKAGE = /^(?:(\S+(?: \S+)?:) )?/.source;
const MISSED = [
  /ERROR: ((?:Coverage for|Uncovered) \w+) \([^()]*\) ((?:does not meet|exceed) (?:.+ )?threshold \([^()]*\).*)$/,
  /Jest: (".+" coverage threshold for \w+ \([^()]*\) not met): [\d.]+%$/,
  /Jest: (Uncovered count for \w+) \([^()]*\) (exceeds .+ threshold \([^()]*\))$/,
].map((shape) => new RegExp(PACKAGE + shape.source));

/** v2.51.0: the limit on coverage that this line says was missed. */
export function limitOf(line: string): string | undefined {
  for (const shape of MISSED) {
    const found = shape.exec(line);
    if (found) return found.slice(1).filter(Boolean).join(" ");
  }
  return undefined;
}

const plainLines = (output: string): string[] => withoutVitestEchoBlocks(output).map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());

/** The lines about missed limits in what a run printed. Vitest's own report does not know them: it says that all is well while the
 * process exits 1. */
export const missedLimits = (output: string): string[] => [...new Set(plainLines(output).filter((line) => limitOf(line) !== undefined))];

/** What Vitest's global teardown failed with. It comes after the report and after the limits, and only the output tells. */
export function failedTeardown(output: string): string | undefined {
  const lines = plainLines(output);
  const at = lines.findIndex((line) => /^⎯+ Startup Error ⎯+$|^error during close\b/.test(line));
  return at < 0 ? undefined : lines[at]!.startsWith("⎯") ? lines.slice(at + 1).find((line) => line.trim() !== "") ?? "no message" : lines[at]!.replace("error during close ", "");
}

/** The error that follows the missed limits. It can have an exit of its own. */
export function errorAfterLimits(output: string): string | undefined {
  const lines = plainLines(output), first = lines.findIndex((line) => limitOf(line) !== undefined);
  // Node prints whatever was thrown: "Error: x", "Error [CODE]: x", "[DOMException [AbortError]: x]", a bare "Error", or any other name before a
  // stack. A warning has a stack too.
  return first < 0 ? undefined : lines.slice(first + 1).find((line, i, rest) => /^\s*(?:Uncaught )?\[?\w*(?:Error|Exception)\b/.test(line)
    || (/^\s+at .+:\d+:\d+\)?$/.test(rest[i + 1] ?? "") && !/^\s+at |Warning\b/.test(line)))?.trim();
}

/** Whether missed limits are all that Vitest's exit is about. */
export const onlyMissedLimits = (reported: number | undefined, code: number | undefined, output: string): boolean =>
  reported === 0 && code === 1 && failedTeardown(output) === undefined && missedLimits(output).length > 0 && errorAfterLimits(output) === undefined;
