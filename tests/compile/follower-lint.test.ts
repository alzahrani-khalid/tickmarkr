import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { compileSource } from "../../src/compile/index.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const overlayPath = (repo: string) => join(repo, ".tickmarkr", "config.yaml");

function setup() {
  const repo = makeTestTempDir("tickmarkr-followers-");
  mkdirSync(join(repo, ".tickmarkr"));
  const spec = join(repo, "task.spec.md");
  writeFileSync(spec, [
    "<!-- tickmarkr:spec -->",
    "## T1: Update the generator",
    "- files: tools/generator.ts",
    "- acceptance:",
    "  - judge: the generator produces the expected output",
  ].join("\n"));
  return {
    repo,
    compile: (files: string[]) => compileSource(spec, "native", repo, (plan) => ({
      ...plan, tasks: plan.tasks.map((task) => ({ ...task, files })),
    })),
  };
}

test("a task whose files can touch a follower glob refuses the compile naming the task the glob and each sorted missing path until it owns them", () => {
  const { repo, compile } = setup();
  writeFileSync(overlayPath(repo), stringify({
    compile: { followers: [{
      when: "tools/**",
      own: ["checks/z.txt", "checks/a.txt", "checks/z.txt", "checks/owned.txt"],
    }] },
  }));
  const files = ["tools/generator.ts", "checks/owned.txt"];
  expect(() => compile(files)).toThrow(
    /ownership-lint\[unowned-follower\]: T1 can touch follower glob tools\/\*\* but does not own checks\/a.txt, checks\/z.txt$/,
  );
  expect(compile([...files, "checks/*.txt"]).tasks).toHaveLength(1);
});

test("an empty files list a root glob a partial segment glob and an escaped member reach a follower row while diverging prefixes and an outside literal do not", () => {
  const { repo, compile } = setup();
  writeFileSync(overlayPath(repo), stringify({
    compile: { followers: [
      { when: "{src/preferred,lib/generated}/**/*.ts", own: ["checks/glob.txt"] },
      { when: "src/preferred/item.ts", own: ["checks/literal.txt"] },
    ] },
  }));

  // W2 M1 and M2, including otherwise divergent members that cannot prove a miss.
  for (const files of [[], ["**/*.ts"], ["README.md"], ["!checks/**"],
    ["{outside/a,outside/\\b}/**"], ["outside/" + "{a,b}".repeat(9) + "/**"]]) {
    expect(() => compile(files), files.join(", ")).toThrow(/checks\/glob\.txt[\s\S]*checks\/literal\.txt/);
  }

  // W2 M3 evaluates each literal and uses the follower matcher or exact equality.
  expect(() => compile(["{outside/a.ts,lib/generated/item.ts}"])).toThrow(/checks\/glob\.txt$/);
  expect(() => compile(["src/preferred/item.ts", "checks/glob.txt"])).toThrow(/checks\/literal\.txt$/);
  expect(compile(["src/preferred/other.ts", "checks/glob.txt"]).tasks).toHaveLength(1);

  // W2 M4 compares whole directory segments and ignores suffix divergence.
  expect(() => compile(["src/pre*/**"])).toThrow(/unowned-follower/);
  expect(() => compile(["{outside,lib}/**/*.json"])).toThrow(/checks\/glob\.txt$/);
  expect(compile(["src/preferredness/**", "lib/other/**", "outside/item.ts"]).tasks).toHaveLength(1);
});

test("a repository overlay with no followers key compiles every fixture spec to the same graph as before", () => {
  const repo = makeTestTempDir("tickmarkr-no-followers-");
  mkdirSync(join(repo, ".tickmarkr"));
  const fixtures = readdirSync("fixtures", { recursive: true, encoding: "utf8" })
    .filter((name) => /(?:\.(?:native|prd|spec)\.md|\/spec\.md)$/.test(name))
    .map((name) => join("fixtures", name));
  fixtures.push("fixtures/speckit-sample", "fixtures/gsd-sample/07-live-check");
  const compileFixture = (fixture: string) => {
    try {
      return { graph: JSON.stringify(compileSource(fixture, undefined, repo)) };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { refusal: error.message };
    }
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const baseline = fixtures.map(compileFixture);
    expect(baseline.filter((result) => "graph" in result).length).toBeGreaterThan(4);
    writeFileSync(overlayPath(repo), "concurrency: 2\n");
    for (const [i, fixture] of fixtures.entries()) {
      expect(compileFixture(fixture), fixture).toEqual(baseline[i]);
    }
  } finally {
    warn.mockRestore();
  }
});
