import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { stringify } from "yaml";
import { ConfigError, loadConfig, loadConfigWithMode, ownRepoOverlayPath } from "../../src/config/config.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

test("a follower row with a blank or negated glob or a glob or unsafe own path fails config load", () => {
  const repo = makeTestTempDir("tickmarkr-invalid-followers-");
  const valid = { when: "src/**", own: ["checks/fixture.txt"] };
  const load = (followers: unknown) => loadConfigWithMode(repo, {
    globalDir: repo, repoOverlayText: stringify({ compile: { followers } }),
  }).cfg;
  expect(load([valid]).compile?.followers).toEqual([valid]);
  for (const when of ["", "  ", "!src/**", "/src/**", "../src/**", "C:/src/**",
    "src/\\*.ts", "src/{a,b", "src/@(a|b).ts"]) {
    expect(() => load([{ ...valid, when }]), JSON.stringify(when)).toThrow(ConfigError);
  }
  for (const own of [[], null, "checks/fixture.txt", ["checks/**"], ["checks/[ab].txt"],
    ["../fixture.txt"], ["./checks/fixture.txt"], ["checks//fixture.txt"], ["checks/../fixture.txt"],
    ["checks\\fixture.txt"], ["/fixture.txt"], ["C:/fixture.txt"], [""]]) {
    expect(() => load([{ ...valid, own }]), JSON.stringify(own)).toThrow(ConfigError);
  }
  for (const followers of [null, {}, [null], [{ when: "src/**" }], [{ ...valid, extra: true }]]) {
    expect(() => load(followers), JSON.stringify(followers)).toThrow(ConfigError);
  }
});

test("follower rows come from the repository overlay of the checkout or its linked worktree while an invalid global row with no repository overlay is ignored", () => {
  const globalDir = makeTestTempDir("tickmarkr-global-followers-");
  writeFileSync(join(globalDir, "config.yaml"), "concurrency: 2\ncompile:\n  followers: [{when: 5, own: null}]\n");
  const repo = makeRepo({ "keep.txt": "x" });
  const load = (root: string) => loadConfig(root, { globalDir });
  expect(load(repo).compile).toBeUndefined();
  expect(load(repo).concurrency).toBe(2);

  const shared = [{ when: "inputs/**", own: ["checks/shared.txt"] }];
  const local = [{ when: "manual/input.txt", own: ["checks/local.txt"] }];
  const writeOverlay = (root: string, followers: typeof shared) => {
    mkdirSync(join(root, ".tickmarkr"), { recursive: true });
    writeFileSync(ownRepoOverlayPath(root), stringify({ compile: { followers } }));
  };
  writeOverlay(repo, shared);
  const worktree = join(repo, "worktrees", "linked");
  execFileSync("git", ["worktree", "add", "--quiet", "--detach", worktree, "HEAD"], { cwd: repo });
  expect(load(repo).compile?.followers).toEqual(shared);
  expect(load(worktree).compile?.followers).toEqual(shared);

  writeOverlay(worktree, local);
  expect(load(worktree).compile?.followers).toEqual(local);
  expect(load(repo).compile?.followers).toEqual(shared);
});
