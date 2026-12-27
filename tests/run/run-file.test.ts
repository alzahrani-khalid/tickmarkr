import { readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { publishRunFile, readRunFile } from "../../src/run/run-file.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

test("a first publication is create-only and a replacement requires the previously read bytes", () => {
  const dir = makeTestTempDir("run-cut-");
  const target = join(dir, "baseline.json");
  publishRunFile(target, "first");
  const original = readRunFile(target);
  expect(() => publishRunFile(target, "different")).toThrow();
  expect(readRunFile(target)).toEqual(original);
  publishRunFile(target, "second", original);
  expect(() => publishRunFile(target, "third", original)).toThrow(/changed/);
  expect(readRunFile(target).toString()).toBe("second");
  expect(readdirSync(dir)).toEqual(["baseline.json"]);
});

test("a link to another file never supplies baseline, collateral or replacement authority", () => {
  const dir = makeTestTempDir("run-link-");
  const target = join(dir, "baseline.json");
  const source = join(dir, "keep");
  writeFileSync(source, "evidence");
  symlinkSync(source, target);
  expect(() => readRunFile(target)).toThrow();
  expect(() => publishRunFile(target, "bad")).toThrow();
  expect(() => publishRunFile(target, "bad", Buffer.from("evidence"))).toThrow();
  expect(readFileSync(source, "utf8")).toBe("evidence");
  expect(readdirSync(dir).sort()).toEqual(["baseline.json", "keep"]);
});
