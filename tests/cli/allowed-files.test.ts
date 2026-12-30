import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { allowedFiles } from "../../src/cli/allowed-files.js";
import { verify } from "../../src/cli/commands/verify.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
beforeEach(() => {
  const home = makeTestTempDir("allowed-files-home-");
  for (const name of ["HOME", "XDG_CONFIG_HOME"]) vi.stubEnv(name, home);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("a folder stands for the files in it, commas part paths, and a path that holds one stays whole", () => {
  const repo = makeRepo({ "src/a.js": "", "app/(shop)/b.js": "", "a,b.txt": "", "c.txt": "" });
  const read = (...given: string[]) => allowedFiles(given, repo, ["HEAD"]);
  expect(read("src")).toEqual(["src/**"]);
  expect(read("./src/", "c.txt")).toEqual(["src/**", "c.txt"]);
  expect(read("src,c.txt,new.txt")).toEqual(["src/**", "c.txt", "new.txt"]);
  expect(read("src/**, docs/**")).toEqual(["src/**", "docs/**"]);
  expect(read("a,b.txt")).toEqual(["a,b.txt"]);
  expect(read("src/*.{js,ts}", "docs/**")).toEqual(["src/*.{js,ts}", "docs/**"]);
  expect(read("app/(shop)")).toEqual(["app/(shop)/**"]);
  expect(read(".")).toEqual(["**"]);
  expect(read("nothing-here")).toEqual(["nothing-here"]);
});

test("verify takes a folder and a list, and a change outside them is still red", async () => {
  const repo = makeRepo({ "package.json": JSON.stringify({ name: "shop", scripts: { test: "node --test" } }), "src/a.js": "exports.a = 1;\n", "tests/a.test.js": 'require("node:test").test("a", () => {});\n' });
  git(repo, "checkout", "-qb", "work");
  for (const [path, text] of [["src/a.js", "exports.a = 2;\n"], ["tests/new/b.test.js", 'require("node:test").test("b", () => {});\n']] as const) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); }
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "change", "--no-gpg-sign");
  const code = async (files: string) => (await verify(["--local", "--base", "main", "--files", files], repo)).code;
  expect([await code("src,tests"), await code("src"), await code("src/*"), await code("srcs")]).toEqual([0, 2, 2, 2]);
}, 120_000);
