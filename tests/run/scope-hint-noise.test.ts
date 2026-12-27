import { expect, test } from "vitest";
import type { GateResult } from "../../src/gates/types.js";
import { classifyRepairDisposition } from "../../src/run/repair-disposition.js";

const files = ["src/run/widget.ts"];
const inventory = ["src/run/widget.ts", "src/run/other.ts", "docker/app/Makefile", "config/0/1", ".github/workflows/ci.yml", "LICENSE"];
const red = (gate: string, details: string, meta?: GateResult["meta"]): GateResult => ({ gate, pass: false, details, meta });
const hints = (details: string, gate = "lint") => {
  const { paths, diagnostics } = classifyRepairDisposition({ results: [red(gate, details)], files, inventory });
  return { paths, candidates: diagnostics.map((d) => d.candidate) };
};

test("durations, ratios, counts, versions and identifiers from failure text yield no scope hint", () => {
  // The unresolved candidates run 6194 journaled for one repair, plus its neighbours.
  for (const token of ["0.5s", "0/1", "0/0", "6.45", "v2.35.0", "11.21.3", "npm@12.2.3", "routing.allow", "Object.is",
    "advice.addEmbeddedRepo", "process.execPath", "[deferred/minor]", "resume/merged", "tickmarkr/run-declared-recheck--T1"]) {
    for (const gate of ["test", "lint"]) expect(hints(`failed after ${token} here`, gate), token).toEqual({ paths: [], candidates: [] });
  }
});

test("a quantity never binds to a tracked path by suffix while its exact path still does", () => {
  expect(hints("0/1 passed")).toEqual({ paths: [], candidates: [] });
  expect(hints("config/0/1 is stale")).toEqual({ paths: ["config/0/1"], candidates: [] });
});

test("longer units and prerelease versions never bind by suffix", () => {
  for (const [token, path] of [["0.5sec", "config/0.5sec"], ["0.5seconds", "config/0.5seconds"], ["v1.2.3-rc.1", "config/v1.2.3-rc.1"],
    ["v1.2.3-preview.1", "config/v1.2.3-preview.1"], ["10/20", "data/10/20"],
    ["v1.2.3-alpha.beta", "config/v1.2.3-alpha.beta"], ["1.2.3-alpha.beta.1", "config/1.2.3-alpha.beta.1"],
    ["1/2s", "config/1/2s"], ["v1.2.3-alpha--beta.1", "config/v1.2.3-alpha--beta.1"]] as const) {
    const at = (details: string) => classifyRepairDisposition({ results: [red("lint", details)], files, inventory: [...inventory, path] }).paths;
    expect(at(`failed after ${token} here`), token).toEqual([]);
    expect(at(`failed in ${path} here`), path).toEqual([path]);
  }
});

test("a name that only starts like a quantity still resolves, and still counts as owned evidence", () => {
  const tracked = [...inventory, "src/v1/2fa", "src/options.ts", "src/1.2-migration.sql", "src/v1.2-helper.ts", "docs/1.2.3-notes.md"];
  const review = (owned: string[], details: string) => classifyRepairDisposition({ results: [red("review", details)], files: owned, inventory: tracked }).paths;
  expect(review(files, "v1/2fa:12 is wrong")).toEqual(["src/v1/2fa"]);
  for (const path of ["src/1.2-migration.sql", "src/v1.2-helper.ts", "docs/1.2.3-notes.md"]) expect(review(files, `${path.split("/")[1]}:12 is wrong`)).toEqual([path]);
  expect(review(["src/v1/2fa"], "v1/2fa:12 breaks when calling src/options.ts")).toEqual([]);
});

test("a quantity in a failed oracle's output never binds, and one never hides a real unowned path", () => {
  const oracle = red("acceptance", "", { oracles: [{ output: "0/1 passed after 0.5s" }] });
  expect(classifyRepairDisposition({ results: [oracle], files, inventory })).toMatchObject({ kind: "none", paths: [], diagnostics: [] });
  const owned = classifyRepairDisposition({ results: [red("lint", "failed src/run/other.ts after 0/1")], files: ["config/0/1"], inventory });
  expect(owned).toMatchObject({ kind: "authoring", paths: ["src/run/other.ts"] });
});

test("tracked paths still resolve, exactly or by a unique suffix, extension or not", () => {
  expect(hints("src/run/other.ts:3 broke").paths).toEqual(["src/run/other.ts"]);
  expect(hints("app/Makefile broke").paths).toEqual(["docker/app/Makefile"]);
  expect(hints(".github/workflows/ci.yml broke").paths).toEqual([".github/workflows/ci.yml"]);
});

test("an untracked path that looks like a path is still reported as unresolved", () => {
  for (const path of ["src/run/ghost.ts", "ghost/missing.txt", "ghost.ts", "src/ghost"]) {
    expect(hints(`error in ${path}`), path).toEqual({ paths: [], candidates: [path] });
  }
});

test("a path the worker names in the lawful infeasible form is reported whatever its shape", () => {
  const d = classifyRepairDisposition({ results: [], files, inventory, refusalSummary: "infeasible inside files[]: Dockerfile, 3/4" });
  expect(d.diagnostics.map((x) => x.candidate)).toEqual(["Dockerfile", "3/4"]);
});

test("bare tracked file names and dotfiles bind without turning ordinary prose into a grant", () => {
  const tracked = [...inventory, "tools/.eslintrc", "tools/.env.example", "src/time", "src/ERROR", "src/README"];
  const paths = (details: string) => classifyRepairDisposition({ results: [red("review", details)], files, inventory: tracked }).paths;
  expect(paths("LICENSE:6, Makefile and .eslintrc are broken.")).toEqual(["LICENSE", "docker/app/Makefile", "tools/.eslintrc"]);
  expect(paths("check `.env.example` and README.")).toEqual(["src/README", "tools/.env.example"]);
  expect(paths("ERROR after some time")).toEqual([]);
  expect(paths("could not open `time`")).toEqual(["src/time"]);
  expect(paths("not ../LICENSE or ../.eslintrc")).toEqual([]);
});

test("a log prefix never names a tracked file of the same name, while its quoted or positioned form does", () => {
  const tracked = [...inventory, "NOTICE", "docs/SECURITY"];
  const paths = (details: string) => classifyRepairDisposition({ results: [red("lint", details)], files, inventory: tracked }).paths;
  expect(paths("NOTICE: relation exists\nSECURITY warning")).toEqual([]);
  expect(paths("`NOTICE` is stale and SECURITY:3 is wrong")).toEqual(["NOTICE", "docs/SECURITY"]);
});

test("a versioned document or config still binds by its bare name, with or without the v", () => {
  for (const path of ["specs/v2.35.1-board-truth.spec.md", "config/1.2.3-config.toml", "docs/v1.2.3-notes.md"]) {
    expect(classifyRepairDisposition({ results: [red("review", `${path.split("/")[1]}:12 is wrong`)], files, inventory: [...inventory, path] }).paths).toEqual([path]);
  }
});
