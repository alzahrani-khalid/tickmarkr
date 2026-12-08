import { expect, test } from "vitest";
import { configTemplate, loadConfigWithMode } from "../../src/config/config.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

test("stack config defaults to one and refuses unsupported or invalid sizes naming the key", () => {
  const repo = makeRepo();
  const globalDir = makeTestTempDir("stack-config-");
  const load = (repoOverlayText?: string) => loadConfigWithMode(repo, { globalDir, repoOverlayText }).cfg;

  const implicit = load().gates;
  expect(implicit.stack?.max).toBe(1);
  expect(Object.keys(implicit)).toContain("stack");
  expect(load(configTemplate()).gates.stack?.max).toBe(1);
  expect(load("gates: { stack: {} }").gates.stack?.max).toBe(1);
  const explicit = load("gates: { stack: { max: 1 } }").gates;
  expect({ ...explicit }.stack?.max).toBe(1);
  expect(() => load("gates: { stack: { max: 2 } }")).toThrow(/unsupported stack size 2[\s\S]*gates\.stack\.max/);
  for (const size of ["0", "-1", "1.5", "'1'", "null", "true"]) {
    expect(() => load(`gates: { stack: { max: ${size} } }`)).toThrow(/gates\.stack\.max/);
  }
});
