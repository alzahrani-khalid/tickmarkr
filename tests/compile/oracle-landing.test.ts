import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CompileError } from "../../src/compile/common.js";
import { compileNative } from "../../src/compile/native.js";
import { graphPath, loadGraph, saveGraph } from "../../src/graph/graph.js";

const TITLE = "the parser keeps the leaf | suite: is not part of me";

function compileSpec(landing: string) {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-landing-"));
  const file = join(dir, "spec.md");
  writeFileSync(
    file,
    `<!-- tickmarkr:spec -->\n## T1: Landing task\n- goal: land a test\n- files: src/x.ts, tests/x.test.ts\n- acceptance:\n  - test: ${TITLE} | suite: ${landing}\n`,
  );
  return { dir, graph: compileNative(file) };
}

describe("test criterion landing suite (OBS-1064, T8)", () => {
  test("a native test criterion declaring its landing suite compiles into a graph item that keeps the landing after a save then a reload whose title equals the authored leaf byte for byte, so landing syntax absorbed into the title fails", () => {
    const { dir, graph } = compileSpec("tests/x.test.ts");
    const item = graph.tasks[0].acceptance[0];
    expect(item).toEqual({ oracle: "test", test: TITLE, landing: "tests/x.test.ts" });
    saveGraph(dir, graph);
    const reloaded = loadGraph(dir).tasks[0].acceptance[0];
    expect(reloaded).toEqual({ oracle: "test", test: TITLE, landing: "tests/x.test.ts" });
    expect(graphPath(dir)).toContain(dir);
  });

  test("a landing that no runner could collect refuses the compile naming the task plus the item, so a landing in another language or a pattern compiled as valid fails", () => {
    expect(() => compileSpec("src/x.spec.py")).toThrow(CompileError);
    expect(() => compileSpec("src/x.spec.py")).toThrow(/T1.*item 1.*src\/x\.spec\.py.*no JavaScript or TypeScript file/s);
    for (const pattern of ["tests/**/*.test.ts", "tests/price?.test.ts"]) expect(() => compileSpec(pattern)).toThrow(/T1.*item 1.*which is a pattern/s);
    // v2.50.0: the project's own layout counts, not tickmarkr's.
    expect(compileSpec("src/x.spec.ts").graph.tasks[0].acceptance[0]).toMatchObject({ landing: "src/x.spec.ts" });
  });
});
