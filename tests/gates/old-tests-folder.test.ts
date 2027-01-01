import { execFileSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { oldTestLines } from "../../src/cli/verify-summary.js";
import { runOldTests } from "../../src/gates/old-tests.js";
import { sh } from "../../src/run/git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const nodeTest = (expected: number) => `const { test } = require('node:test');
const assert = require('node:assert/strict');
test('unit', () => assert.equal(require('../price.cjs'), ${expected}));
test('integration', () => assert.equal(require('../price.cjs'), ${expected}));
`;
const other = "test('another file', () => {});\n";
const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function fixture(script: string, options: { pretest?: string; vitest?: boolean } = {}) {
  const file = "admin/test/two.test.js";
  const baseTest = options.vitest
    ? "import { test, expect } from 'vitest';\nimport price from '../price.cjs';\ntest('unit', () => expect(price).toBe(1));\n"
    : nodeTest(1);
  const repo = makeRepo({
    ".gitignore": "node_modules\n.vitest-cache\nadmin/ready\n",
    "package.json": JSON.stringify({ name: "shop", private: true, workspaces: ["admin"] }),
    "admin/package.json": JSON.stringify({ name: "@shop/admin", scripts: { test: script, fast: script, pretest: options.pretest } }),
    "admin/price.cjs": options.pretest ? "require('node:fs').accessSync('ready'); module.exports = 1;\n" : "module.exports = 1;\n",
    ...(options.vitest ? { "admin/vitest.config.mjs": `export default { test: { projects: [
      { test: { name: 'unit', include: ['test/two.test.js'] } },
      { test: { name: 'integration', include: ['test/two.test.js'] } },
    ] } };
` } : {}),
    [file]: baseTest,
    "admin/test/unchanged.test.js": "throw new Error('the replay must select only changed tests');\n",
    "other/test/one.test.js": other,
  });
  const mergeBase = git(repo, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries({
    [file]: options.vitest ? baseTest.replace("toBe(1)", "toBe(2)") : nodeTest(2),
    "admin/price.cjs": options.pretest ? "require('node:fs').accessSync('ready'); module.exports = 2;\n" : "module.exports = 2;\n",
    "other/test/one.test.js": other + "// changed\n",
  })) writeFileSync(join(repo, path), text);
  git(repo, "add", ".");
  git(repo, "commit", "--no-gpg-sign", "-qm", "change");
  const head = git(repo, "rev-parse", "HEAD");
  const at = async <T>(commit: string, work: (dir: string) => Promise<T>): Promise<T> => {
    const dir = join(makeTestTempDir("old-folder-"), "checkout");
    git(repo, "worktree", "add", "-q", "--detach", dir, commit);
    try {
      if (options.vitest) symlinkSync(join(import.meta.dirname, "../../node_modules"), join(dir, "node_modules"));
      return await work(dir);
    } finally { git(repo, "worktree", "remove", "--force", dir); }
  };
  const calls: string[] = [];
  return { file, calls, run: (command: string, before?: string) => runOldTests({
    repo, mergeBase, head, command, before, at,
    run: (line, cwd) => { calls.push(line); return sh(line, cwd); },
  }) };
}

test("cd admin and npm test runs the old version of a changed node test there and names it from the repository root", async () => {
  const { file, run, calls } = fixture("node --test", { pretest: "node -e \"require('node:fs').writeFileSync('ready', '')\"" });
  expect(await run("cd admin && npm test")).toMatchObject({
    ran: 1, failed: [{ file, title: "unit", now: "edited" }, { file, title: "integration", now: "edited" }],
    unread: [], aside: ["other/test/one.test.js"],
  });
  expect(calls.some((line) => line.includes("writeFileSync('ready'"))).toBe(true);
  expect(calls.some((line) => line.includes("unchanged.test.js"))).toBe(false);
});

test("the folder options of npm, pnpm and yarn and a named npm workspace run the old tests like cd does", async () => {
  const { run, file } = fixture("node --test --test-name-pattern=unit");
  for (const command of [
    "npm --prefix admin test", "pnpm --dir admin test", "pnpm -C admin test", "yarn --cwd admin test",
    "npm test -w admin", "npm test --workspace admin", "npm test --workspace @shop/admin", "npm --prefix=admin run fast",
    "cd admin && pnpm test", "cd admin && yarn test", "cd admin && bun run test", "cd admin && npm run fast",
  ]) {
    expect(await run(command), command).toMatchObject({ ran: 1, failed: [{ file, title: "unit" }], unread: [] });
  }
}, 60_000);

test("options behind the script reach the runner of the old tests", async () => {
  const node = fixture("node --test");
  expect(await node.run("cd admin && npm test -- --test-name-pattern unit")).toMatchObject({
    ran: 1, failed: [{ file: node.file, title: "unit" }], unread: [],
  });
  expect(await node.run("npm --prefix admin test -- --test-name-pattern integration", "cd admin && npm test -- --test-name-pattern unit")).toMatchObject({
    ran: 1, failed: [{ file: node.file, title: "unit", now: "skipped" }], unread: [],
  });

  const vitest = fixture("npx vitest run", { vitest: true });
  expect(await vitest.run("cd admin && npm test -- --project unit")).toMatchObject({
    ran: 1, failed: [{ file: vitest.file, title: "unit" }], unread: [], aside: ["other/test/one.test.js"],
  });
}, 60_000);

test("a script of two commands and a choice of several packages leave the old tests unrun and say so", async () => {
  for (const [body, command] of [
    ["echo starting && node --test", "cd admin && npm test"],
    ["echo node --test", "cd admin && npm test"],
    ["node --test", "pnpm -r test"],
  ]) {
    const { run, calls } = fixture(body!);
    expect(await run(command!)).toMatchObject({ ran: 0, none: expect.stringContaining("this needs Vitest") });
    expect(calls).toEqual([]);
  }
});

test("where the old tests did not run and the folder's runner is known, the line names the command to write instead", async () => {
  for (const [script, direct] of [["vitest run && echo done", "npx vitest run"], ["echo ready && node --test", "node --test"]]) {
    const { run } = fixture(script!);
    const old = await run("cd admin && npm test");
    expect(oldTestLines(old, undefined, false)).toEqual([
      expect.stringMatching(new RegExp(`^Old tests: .*did not run.* --test 'cd admin && ${direct}'`)),
    ]);
  }
});
