import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const REPO = join(import.meta.dirname, "../..");
const NARRATIVE =
  readFileSync(join(REPO, "README.md"), "utf8") +
  "\n" +
  readFileSync(join(REPO, "CONTRIBUTING.md"), "utf8");

const readmeFleetSection = (): string => {
  const readme = readFileSync(join(REPO, "docs/runs.md"), "utf8"); // v3.0.1: a page of its own
  const start = readme.indexOf("## Choosing your fleet");
  const end = readme.indexOf("\n## ", start + 1);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return readme.slice(start, end);
};

const fleetAdvancedPath = join(REPO, "FLEET.md");

const fleetAdvancedReadmeLinkPattern = (): RegExp => {
  const repo = (
    JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { repository: { url: string } }
  ).repository.url
    .replace(/^git\+/, "")
    .replace(/\.git$/, "");
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\[FLEET\\.md\\]\\(${escaped}/blob/main/FLEET\\.md\\)`);
};

describe("T6 readme and contributing narrative boundaries", () => {
  test("the readme or contributing file states that minor versions may break before the next major version with every break documented in the changelog", () => {
    expect(NARRATIVE).toMatch(/minor versions may break/i);
    expect(NARRATIVE).toMatch(/major version|pre-2\.0|before the next major/i);
    expect(NARRATIVE).toMatch(/CHANGELOG\.md/i);
    expect(NARRATIVE).toMatch(/documented in|noted in|every.*break/i);
  });

  test("the readme or contributing file explains the public repository is a squashed export of private development", () => {
    expect(NARRATIVE).toMatch(/squashed export/i);
    expect(NARRATIVE).toMatch(/private development/i);
  });

  test("the readme or contributing file states accepted contributions are credited through co-authored-by", () => {
    expect(NARRATIVE).toMatch(/Co-authored-by:/i);
    expect(NARRATIVE).toMatch(/accepted.*contribut|contribution credit|your pull request is accepted/i);
  });

  test("the readme or contributing file states support is best effort for the latest version only", () => {
    expect(NARRATIVE).toMatch(/best effort/i);
    expect(NARRATIVE).toMatch(/latest version only/i);
  });
});

describe("T5 fleet documentation split", () => {
  test("the README's fleet section fits within a short workflow summary and links to the advanced reference document for routing-mode and steering detail", () => {
    const section = readmeFleetSection();
    expect(section.length).toBeLessThan(2200);
    expect(section).toMatch(fleetAdvancedReadmeLinkPattern());
    expect(section).toMatch(/routing-mode/i);
    expect(section).toMatch(/steering/i);
    expect(section).toMatch(/tickmarkr doctor/);
    expect(section).toMatch(/tickmarkr fleet/);
    expect(section).toMatch(/tickmarkr plan/);
    expect(section).toMatch(/tickmarkr run/);
  });

  test("the advanced reference document exists and every source file or command it cites exists in the tree", () => {
    expect(existsSync(fleetAdvancedPath)).toBe(true);
    const doc = readFileSync(fleetAdvancedPath, "utf8");
    const srcPaths = [...doc.matchAll(/`(src\/[^`]+)`/g)].map((m) => m[1]);
    for (const rel of srcPaths) {
      expect(existsSync(join(REPO, rel)), rel).toBe(true);
    }
    const commands = [...doc.matchAll(/`tickmarkr ([a-z-]+)/g)].map((m) => m[1]);
    for (const cmd of new Set(commands)) {
      expect(existsSync(join(REPO, "src/cli/commands", `${cmd}.ts`)), cmd).toBe(true);
    }
    expect(readFileSync(join(REPO, "README.md"), "utf8")).toMatch(fleetAdvancedReadmeLinkPattern());
  });

  test("the advanced reference document states the quality flag is a routing-mode alias with no independent floor-raising effect", () => {
    const doc = readFileSync(fleetAdvancedPath, "utf8");
    expect(doc).toMatch(/routing-mode alias/i);
    expect(doc).toMatch(/no independent floor-raising effect/i);
    expect(doc).toMatch(/--quality/);
  });
});

describe("v2.6.6 L fleet save destinations", () => {
  test("the fleet docs name where a save lands, the separate-session refusal, and the two-press worker deny without claiming universal byte preservation", () => {
    const doc = readFileSync(fleetAdvancedPath, "utf8");
    expect(doc).toMatch(/## Where a fleet save lands/);
    expect(doc).toMatch(/repo overlay[\s\S]*declares any of those leaves/);
    expect(doc).toMatch(/each `routing\.deny\.workers\.\*` leaf follows its own holder/);
    expect(doc).toMatch(/separate sessions/);
    expect(doc).toMatch(/Press out · all seats on the rail, then out · workers/);
    expect(doc).toMatch(/never reaches the review or the file/);
    expect(doc).toMatch(/comma spacing/);
    const section = readmeFleetSection();
    expect(section).toMatch(/out · all seats, then out · workers/);
    expect(section).toMatch(/membership edit goes to the layer that holds it/);
  });
});

describe("T7 routing precedence documentation", () => {
  test("the routing precedence documentation states floors filter channel eligibility before preference ordering applies", () => {
    const doc = readFileSync(fleetAdvancedPath, "utf8");
    expect(doc).toMatch(/floors filter channel eligibility before preference ordering applies/i);
    expect(doc).toMatch(/pin > floors > prefer > marginal-cost auto/i);
  });
});

test("route examples distinguish workflow advice, probe cost and verification by the actual writer", () => {
  const doc = readFileSync(join(REPO, "docs/runs.md"), "utf8");
  const section = doc.slice(doc.indexOf("## Choose a workflow"), doc.indexOf("## Run one feature"));
  expect(section.match(/^tkr route /gm)).toHaveLength(4);
  for (const term of ["--files", "--committed", "actual writer", "not dispatch", "tkr fleet sync", "spend tokens"]) expect(section).toContain(term);
});
