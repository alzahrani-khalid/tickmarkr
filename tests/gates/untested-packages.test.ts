import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { untestedPackages } from "../../src/gates/untested-packages.js";
import { makeRepo } from "../helpers/tmprepo.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const pkg = (script?: string) => JSON.stringify({ scripts: script === undefined ? {} : { test: script } });
const command = "node --test root.test.cjs";

function project(initial: Record<string, string> = {}) {
  const cwd = makeRepo({
    "package.json": pkg(command), "root.test.cjs": "", "root.js": "",
    "admin/package.json": pkg("node --test"), "admin/admin.test.cjs": "", "admin/index.js": "",
    ...initial,
  });
  const mergeBase = git(cwd, "rev-parse", "HEAD");
  return async (changes: Record<string, string | null>, options: { command?: string; explicit?: boolean; manifest?: string[] } = {}) => {
    for (const [path, value] of Object.entries(changes)) {
      const file = join(cwd, path);
      if (value === null) rmSync(file);
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, value);
      }
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "change", "--no-gpg-sign");
    return untestedPackages({
      cwd, mergeBase, head: git(cwd, "rev-parse", "HEAD"), command: options.command ?? command, explicit: options.explicit ?? false,
      rows: [{ gate: "test", pass: true, details: "", meta: { manifest: options.manifest } }],
    });
  };
}

test("one changed file outside such packages, or one of their test files in the root command, leaves the answer as it was", async () => {
  expect(await project()({ "admin/index.js": "new", "root.js": "new" })).toBeUndefined();
  const changes = { "admin/index.js": "new" };
  for (const command of [
    "node --test root.test.cjs admin/admin.test.cjs",
    "node --test root.test.cjs && cd admin && node --test",
    "node --test",
    "jest admin",
    "node --test root.test.cjs && mocha 'admin/*.test.cjs'",
  ]) expect(await project()(changes, { command })).toBeUndefined();
  expect(await project()(changes, { command: "vitest run", manifest: ["root.test.cjs", "admin/admin.test.cjs"] })).toBeUndefined();
  expect(await project({ "admin/custom.cjs": "" })(changes, {
    command: "vitest run", manifest: ["root.test.cjs", "admin/custom.cjs"],
  })).toBeUndefined();
  expect(await project()(changes, { command: "vitest run root.test.cjs", manifest: ["root.test.cjs"] })).toContain("cd admin && npm test");
  expect(await project()(changes, { command: "mocha" })).toContain("cd admin && npm test");
  expect(await project()(changes, { command: "jest --ci root.test.cjs" })).toContain("cd admin && npm test");
  expect(await project()(changes, { command: "tsc && npm exec -- node --test root.test.cjs" })).toContain("cd admin && npm test");
});

test("a command that tickmarkr cannot read and a command named with the test option leave the answer as it was", async () => {
  const changes = { "admin/index.js": "new" };
  const initial = { "package.json": JSON.stringify({ scripts: { test: command, check: command } }) };
  for (const command of ["make test", "turbo run test", "nx run-many -t test", "pnpm -r test", "npm run check", "npm run check && node --test root.test.cjs", "node wrapper.cjs --test root.test.cjs"]) {
    expect(await project(initial)(changes, { command })).toBeUndefined();
  }
  expect(await project()(changes, { explicit: true })).toBeUndefined();
});

test("documents and deleted files do not count, and a package without a test script or without a test file is left alone", async () => {
  expect(await project({ "obsolete.js": "old" })({
    "admin/index.js": "new", "notes.md": "new", "notes.mdx": "new", "notes.txt": "new", "obsolete.js": null,
  })).toContain("cd admin && npm test");
  expect(await project({ "obsolete.js": "old" })({ "notes.md": "new", "obsolete.js": null })).toBeUndefined();
  expect(await project({ "admin/package.json": pkg() })({ "admin/index.js": "new" })).toBeUndefined();
  expect(await project({ "admin/package.json": pkg("echo node --test") })({ "admin/index.js": "new" })).toBeUndefined();
  expect(await project()({ "admin/index.js": "new", "admin/admin.test.cjs": null })).toBeUndefined();
  expect(await project({ "admin/tests/prices.cjs": 'require("node:test").test("price", () => {});' })({
    "admin/index.js": "new", "admin/admin.test.cjs": null,
  })).toContain("cd admin && npm test");
  expect(await project({ "admin/inner/package.json": pkg(), "admin/inner/index.js": "" })({ "admin/inner/index.js": "new" })).toBeUndefined();
});

test("the named command uses the package manager that the nearest lockfile belongs to", async () => {
  const changes = { "admin/index.js": "new" };
  expect(await project({ "pnpm-lock.yaml": "", "admin/package-lock.json": "{}" })(changes)).toContain("cd admin && npm test");
  expect(await project({ "pnpm-lock.yaml": "" })(changes)).toContain("cd admin && pnpm test");
  expect(await project({ "yarn.lock": "", "admin/pnpm-lock.yaml": "" })(changes)).toContain("cd admin && pnpm test");
  expect(await project({
    "yarn.lock": "", "admin/pnpm-lock.yaml": "", "sales/package.json": pkg("node --test"), "sales/sales.test.cjs": "",
  })({ ...changes, "sales/index.js": "new" })).toContain("tickmarkr verify --test '(cd admin && pnpm test) && (cd sales && yarn test)'");
});
