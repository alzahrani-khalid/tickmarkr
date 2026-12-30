import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { plainly, RUN_SETTINGS, usesRuns } from "../../src/cli/plain.js";
import { TickmarkrConfigSchema } from "../../src/config/config.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v3.0.1. Someone who types `init` or `doctor` for the first time wants to check a commit. Whoever has runs keeps what they had.
const put = (root: string, files: Record<string, string>): string => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } return root; };

describe("init and doctor alone", () => {
  test("are about checking commits in a project without runs", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    expect(plainly("doctor", [], repo)).toEqual(["--local"]);
    expect(plainly("init", [], repo)).toEqual(["--agent"]);
    expect(plainly("init", ["--docs"], repo)).toEqual(["--agent", "--docs"]);
    // Looking leaves nothing behind that would answer otherwise the next time.
    expect(existsSync(join(repo, ".tickmarkr"))).toBe(false);
    // Settings and state of checks are no runs.
    put(repo, { ".tickmarkr/config.yaml": "gates:\n  tests: node --test\nreview:\n  prefer: [codex]\n", ".tickmarkr/doctor.json": "{}", ".claude/skills/tickmarkr-verify/SKILL.md": "x\n" });
    expect(usesRuns(repo)).toBe(false);
    expect(plainly("doctor", [], makeTestTempDir("no-repository-"))).toEqual(["--local"]);
  });

  test("each setting is known as one of runs or of checks", () => {
    const { gates, ...others } = TickmarkrConfigSchema.shape;
    const all = [...Object.keys(others), ...Object.keys(gates.shape).map((key) => `gates.${key}`)];
    expect(all.filter((key) => !RUN_SETTINGS.has(key)).sort()).toEqual(["gates.build", "gates.diffCap", "gates.lint", "gates.noTests", "gates.test", "review", "scope"]);
    expect([...RUN_SETTINGS].filter((key) => !all.includes(key))).toEqual(["compile"]); // read by a schema of its own
  });

  test("whatever was typed holds", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    for (const argv of [["--probe"], ["--models"], ["--fix"], ["--cached"], ["--adapter", "codex"]]) expect(plainly("doctor", argv, repo)).toEqual(argv);
    for (const argv of [["--runs"], ["--agent"], ["--yes"], ["--fresh"], ["--remove"], ["--global-dir=/x"], ["--agent", "--runs", "--force"]]) expect(plainly("init", argv, repo)).toEqual(argv);
    for (const command of ["run", "verify", "fleet"]) expect(plainly(command, [], repo)).toEqual([]);
  });

  test.for<[string, Record<string, string>]>([
    ["a compiled spec", { ".tickmarkr/graph.json": "{}" }],
    ["a run", { ".tickmarkr/runs/run-1/journal.jsonl": "" }],
    ["the settings of an earlier init", { ".tickmarkr/config.yaml": "# tickmarkr config overlay — merges over built-in defaults\n# concurrency: 3\n" }],
    ["settings of runs", { ".tickmarkr/config.yaml": "gates:\n  test: x\nconcurrency: 2\n" }],
    ["a gate that only runs have", { ".tickmarkr/config.yaml": "gates:\n  stack: { candidateProof: true }\n" }],
    ["a check that only the shape of a task switches off", { ".tickmarkr/config.yaml": "gates:\n  byShape: { docs: { review: false } }\n" }],
    ["the skills that drive runs", { ".claude/skills/tickmarkr-loop/SKILL.md": "x\n" }],
  ])("a project that has %s keeps what it had", ([, files]) => {
    const repo = put(makeRepo({ "a.txt": "x\n" }), files);
    expect(plainly("doctor", [], repo)).toEqual([]);
    expect(plainly("init", ["--docs"], repo)).toEqual(["--docs"]);
    // Also from a linked worktree, which has no state of its own.
    const linked = join(makeTestTempDir("linked-"), "wt");
    execFileSync("git", ["worktree", "add", "-q", "--detach", linked], { cwd: repo, stdio: "pipe" });
    expect(usesRuns(linked)).toBe(true);
  });
});
