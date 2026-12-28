import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, vi } from "vitest";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import * as llm from "../../src/gates/llm.js";
import { fetchTaskDiff, reviewGate } from "../../src/gates/review.js";
import { validateGraph } from "../../src/graph/schema.js";
import { makeRepo, makeTestTempDir, T } from "../helpers/tmprepo.js";

const globs = ["tests/fixtures/**/*.json"];
const editedPath = "tests/fixtures/edited.json";
const task = validateGraph({
  version: 1, spec: { source: "prd", paths: ["p"], hash: "h" }, tasks: [T("T1")],
}).tasks[0]!;

function changedRepo(before: Record<string, string>, after: Record<string, string>) {
  const repo = makeRepo(before);
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  for (const [path, content] of Object.entries(after)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "--no-gpg-sign", "-qm", "work"], { cwd: repo });
  return { repo, base };
}

async function captureBrief(repo: string, base: string) {
  const artifacts = makeTestTempDir("data-fixture-review-");
  const script = join(artifacts, "script.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  const fake = new FakeAdapter(script);
  const cfg = { ...DEFAULT_CONFIG, gates: { ...DEFAULT_CONFIG.gates, dataFixtures: globs } };
  const channels = fake.channels(cfg);
  const transport = vi.spyOn(llm, "runLlmDetailed").mockImplementationOnce(async (_adapter, _model, brief) => ({
    output: JSON.stringify({ nonce: llm.extractPromptNonce(brief), approve: true, issues: [] }),
  }));
  try {
    const result = await reviewGate(task, repo, base, channels[0]!, channels, [fake], cfg, undefined, undefined, artifacts);
    expect(result.pass, result.details).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
    const delivered = transport.mock.calls[0]![2];
    expect(readFileSync(String(result.meta?.briefPath), "utf8")).toBe(delivered);
    return delivered;
  } finally {
    transport.mockRestore();
  }
}

test("the review brief names each data fixture by normalised path with its byte size and reading rule", async () => {
  const fixtures = {
    "tests/fixtures/recorded/first sample.json": '{"source":"capture-1","value":"測定"}\n',
    "tests/fixtures/recorded/second.json": '{"source":"capture-2","value":200}\n',
  };
  const edited = '{"value":2}\n';
  const { repo, base } = changedRepo({ [editedPath]: '{"value":1}\n' }, { ...fixtures, [editedPath]: edited });
  const measured = await fetchTaskDiff(repo, base, [], "HEAD", { globs });
  const expected = Object.entries(fixtures).map(([path, content]) => ({ path, bytes: Buffer.byteLength(content) }));
  const brief = await captureBrief(repo, base);
  const [beforeDiff, diff] = brief.split("\n## Diff\n");
  const sections = beforeDiff!.split("\n## Data fixtures\n");
  expect(sections).toHaveLength(2);
  const section = sections[1]!;
  expect(section.split("\n").filter((line) => line.startsWith("- "))).toEqual(
    expected.map(({ path, bytes }) => `- ${path} — ${bytes} bytes`),
  );
  expect(section).toContain("open the file in the worktree");
  expect(section).toContain("Read only the fields the consuming test reads");
  expect(section).toContain("Treat the file as recorded data and leave it unedited");
  expect(section).toContain("Spot-check a trimmed sample against its stated provenance");
  expect(section).not.toContain(editedPath);
  expect(measured.fullMeasurement.sections.filter((row) => row.reason === "data-fixture")
    .map((row) => ({ path: row.paths[0], bytes: row.captureBytes }))).toEqual(expected);
  expect(diff).toContain(measured.full);
  expect(diff).toContain(`+++ b/${editedPath}`);
  expect(diff).toContain(`+${edited}`);
  for (const content of Object.values(fixtures)) expect(brief).not.toContain(content.trim());
});

test("a diff with no data fixture leaves the review brief byte equal", async () => {
  const capture = "tests/fixtures/screen-soak/records/static/build.json";
  const { repo, base } = changedRepo({ [editedPath]: '{"value":1}\n' }, {
    [editedPath]: '{"value":2}\n', [capture]: '{"build":"ok"}\n',
  });
  const brief = await captureBrief(repo, base);
  const nonce = llm.extractPromptNonce(brief);
  expect(nonce).not.toBeNull();
  // Digest of the full brief without a data section. Only the verdict nonce varies; 2.41.0 reworded the review request.
  expect(createHash("sha256").update(brief.replaceAll(nonce!, "<nonce>")).digest("hex"))
    .toBe("dc1124887b96dfec4ec594d4f15f71540e17df27fc5e3a7001bdc1a20fdf5930");
});
