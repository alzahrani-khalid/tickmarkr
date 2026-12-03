import cp from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { gitSync } from "../../src/run/git.js";
import { assertGitTrust } from "../../src/run/git-trust.js";
import { fixtureGit, resolveRealGit } from "../helpers/real-git.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

const exec = cp.execFileSync;
const probe = "refs/tickmarkr/ref-pin-probe";
const honoured = "refs/tickmarkr/ref-pin-honoured\n";
const storage = "extensions.refStorage", worktreeConfig = "extensions.worktreeConfig";

afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });

test("a fake launcher that runs from its own path and dies when copied makes the fixture resolver return the exec-path sibling whose private copy runs", () => {
  const root = realpathSync(makeTestTempDir("git-launcher-"));
  const launcher = join(root, "git"), bin = join(root, "install", "bin");
  const sibling = join(bin, "git"), execPath = join(root, "install", "lib", "git-core");
  mkdirSync(execPath, { recursive: true });
  mkdirSync(bin);
  symlinkSync(fixtureGit, sibling);
  writeFileSync(launcher, `#!/bin/sh
dir=$(cd -P "\${0%/*}" && pwd -P) || exit 137
[ "$dir/\${0##*/}" = ${shq(launcher)} ] || exit 137
if [ "$1" = --exec-path ]; then
  printf '%s\\n' ${shq(execPath)}
  exit 0
fi
exec ${shq(fixtureGit)} "$@"
`, { mode: 0o755 });

  const version = exec(launcher, ["--version"], { encoding: "utf8" });
  expect(version).toMatch(/^git version/);
  const launcherCopy = join(root, "launcher-copy");
  copyFileSync(launcher, launcherCopy);
  expect(cp.spawnSync(launcherCopy, ["--version"]).status).toBe(137);

  const resolved = resolveRealGit({ ...process.env, PATH: root });
  expect(resolved).toBe(sibling);
  const binaryCopy = join(root, "binary-copy");
  copyFileSync(resolved, binaryCopy);
  expect(exec(binaryCopy, ["--version"], { encoding: "utf8" })).toBe(version);
});

test("the fixture resolver falls back to the first git when the exec-path sibling is missing invalid or exits nonzero", () => {
  const root = realpathSync(makeTestTempDir("git-fallback-"));
  const first = join(root, "first-git"), bin = join(root, "install", "bin");
  const sibling = join(bin, "git"), execPath = join(root, "install", "lib", "git-core");
  mkdirSync(execPath, { recursive: true });
  mkdirSync(bin);
  symlinkSync(first, join(root, "git"));
  writeFileSync(first, `#!/bin/sh\nprintf '%s\\n' ${shq(execPath)}\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: root };

  expect(resolveRealGit(env)).toBe(first);
  writeFileSync(sibling, "#!/bin/sh\nprintf 'git version fake\\n'\n", { mode: 0o644 });
  expect(resolveRealGit(env)).toBe(first);
  chmodSync(sibling, 0o755);
  writeFileSync(sibling, "#!/bin/sh\nprintf 'invalid\\n'\n");
  expect(resolveRealGit(env)).toBe(first);
  writeFileSync(sibling, "#!/bin/sh\nprintf 'git version fake\\n'\nexit 1\n");
  expect(resolveRealGit(env)).toBe(first);
});

test("every binary read or copy in the git trust cache tests takes its source from the one fixture resolver", () => {
  const sourceFile = new URL(import.meta.url);
  const source = readFileSync(sourceFile, "utf8");
  // Only the launcher witness and the non-binary reads have their own sources.
  const copies = [...source.matchAll(/\bcopyFileSync\(\s*([^,]+),/g)].map(([, from]) => from);
  expect(copies.filter(from => from !== "launcher")).toEqual([
    "resolved", "fixtureGit", "fixtureGit", "fixtureGit", "fixtureGit",
  ]);
  const reads = [...source.matchAll(/\breadFileSync\(\s*([^,)]+)/g)].map(([, from]) => from);
  expect(reads.filter(from => !["sourceFile", "f.config", "witness"].includes(from))).toEqual(["fixtureGit"]);
});

function fixture() {
  const repo = makeRepo({ "a.txt": "a\n" });
  const linked = join(makeTestTempDir("trust-cache-"), "task");
  exec(fixtureGit, ["worktree", "add", "-q", "--detach", linked], { cwd: repo });
  const common = realpathSync(join(repo, ".git"));
  const gitdir = join(common, "worktrees", "task");
  const bin = makeTestTempDir("git-bin-"), binary = join(bin, "git");
  copyFileSync(fixtureGit, binary);
  vi.stubEnv("PATH", `${dirname(fixtureGit)}:/usr/bin:/bin`);
  const reads = vi.spyOn(cp, "execFileSync");
  syncBuiltinESMExports(); // suite setup already imports git-trust's named binding
  const count = (key: string) => reads.mock.calls.filter(([, args]) => args?.at(-1) === key).length;
  const run = (path = bin, args = ["--version"]) => {
    const child = gitSync(linked, args, { env: { ...process.env, PATH: path } });
    expect(child.status, child.stderr || String(child.error)).toBe(0);
  };
  return { linked, gitdir, config: join(common, "config"), bin, binary, reads, count, run };
}

test("an unchanged git binary is probed once across many own-git spawns while one replaced at its path, rewritten in place or shadowed earlier on PATH is probed again", () => {
  const f = fixture();
  const earlier = makeTestTempDir("earlier-"), shadow = join(earlier, "git");
  writeFileSync(shadow, "not executable", { mode: 0o644 });
  const path = `${earlier}:${f.bin}`;
  for (let n = 0; n < 8; n++) f.run(path);
  expect(f.count(probe)).toBe(1);

  copyFileSync(fixtureGit, f.binary + ".new");
  chmodSync(f.binary + ".new", 0o755); // installed git can be read-only
  utimesSync(f.binary + ".new", 100, 100);
  renameSync(f.binary + ".new", f.binary);
  f.run(path);
  expect(f.count(probe)).toBe(2);

  writeFileSync(f.binary, readFileSync(fixtureGit)); // same inode, size and restored mtime
  utimesSync(f.binary, 100, 100);
  f.run(path);
  expect(f.count(probe)).toBe(3);

  rmSync(shadow);
  copyFileSync(fixtureGit, shadow);
  f.run(path);
  f.run(path);
  expect(f.count(probe)).toBe(4);
  expect(f.count(storage)).toBe(1); // the ambient git that read config never changed
});

test("a trusted config reached through a symbolic link or a git that is a script wrapper is read and probed afresh on every own-git spawn", () => {
  const f = fixture();
  writeFileSync(join(f.gitdir, "config.worktree"), "");
  renameSync(f.config, f.config + ".real");
  symlinkSync(f.config + ".real", f.config);
  f.run();
  f.run();
  for (const key of [storage, worktreeConfig, probe]) expect(f.count(key), key).toBe(2);

  renameSync(f.config + ".real", f.config);
  rmSync(f.binary);
  writeFileSync(f.binary, `#!/bin/sh\nexec ${shq(fixtureGit)} "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", f.bin);
  f.run();
  f.run();
  for (const key of [storage, worktreeConfig, probe]) expect(f.count(key), key).toBe(4);
});

test("a ref-store pin probe that answers unknown twice still refuses and leaves nothing cached for the next call", () => {
  const f = fixture();
  let failures = 2;
  f.reads.mockImplementation((...call) => {
    if (call[1]?.at(-1) === probe) {
      if (failures-- > 0) throw Object.assign(new Error("probe unavailable"), { code: "EAGAIN" });
      return ""; // completed and ignored the pin (D-1484)
    }
    return exec(...call);
  });
  expect(() => f.run()).toThrow(/did not complete twice \(failed with EAGAIN\)/);
  expect(f.count(probe)).toBe(2);
  f.run();
  f.run();
  expect(f.count(probe)).toBe(3);
});

test("a trusted config rewritten between two own-git calls is read again while an unchanged config is read once", () => {
  const f = fixture();
  const config = readFileSync(f.config, "utf8") + "\n[extensions]\n\tworktreeConfig = no\n";
  writeFileSync(f.config, config);
  utimesSync(f.config, 100, 100);
  writeFileSync(join(f.gitdir, "config.worktree"), "");
  f.run();
  f.run();
  expect(f.count(storage)).toBe(1); // absent is a value
  expect(f.count(worktreeConfig)).toBe(1);
  assertGitTrust(f.linked);
  assertGitTrust(f.linked);
  expect(f.count(worktreeConfig)).toBe(3); // generic reads stay uncached even with a warm own-git entry

  writeFileSync(f.config, config.replace("worktreeConfig = no", "worktreeConfig = on"));
  utimesSync(f.config, 100, 100);
  expect(() => f.run()).toThrow(/config\.worktree: extensions\.worktreeConfig is enabled/);
  expect(f.count(worktreeConfig)).toBe(4);
  rmSync(join(f.gitdir, "config.worktree"));
  writeFileSync(f.config, config + "\trefStorage = reftable\n");
  expect(() => f.run()).toThrow(/extensions\.refStorage is reftable/);
  expect(f.count(storage)).toBe(2);
});

test("with a warm cache every own-git spawn still carries its own ref-store view and a commondir rewritten after the check still refuses the result", () => {
  const f = fixture();
  // Exercise the honoured path on older host gits too. The child recording the view and rewriting commondir is real.
  f.reads.mockImplementation((...call) => call[1]?.at(-1) === probe ? honoured : exec(...call));
  const witness = join(f.linked, "views");
  const alias = 'alias.view=!test -f "${GIT_REFERENCE_BACKEND#files://}/HEAD.lock" && printf "%s\\n" "$GIT_REFERENCE_BACKEND" >> "$GIT_WORK_TREE/views"';
  f.run(f.bin, ["-c", alias, "view"]);
  f.run(f.bin, ["-c", alias, "view"]);
  const rewrite = alias + ' && printf "missing\\n" > "$GIT_DIR/commondir"';
  expect(() => f.run(f.bin, ["-c", rewrite, "view"])).toThrow(/commondir: changed while tickmarkr's own git ran/);
  expect(() => f.run()).toThrow(/commondir: names no readable directory/);
  const views = readFileSync(witness, "utf8").trim().split("\n");
  expect(views).toHaveLength(3);
  expect(new Set(views).size).toBe(3);
  for (const uri of views) expect(existsSync(uri.slice("files://".length))).toBe(false);
  expect(f.count(probe)).toBe(1);
  expect(f.count(storage)).toBe(1);
});

test.each(["", "."])("a PATH containing %j bypasses the caches even after an executable entry", (entry) => {
  const f = fixture();
  f.run();
  const path = `${f.bin}:${entry}`;
  f.run(path);
  f.run(path);
  expect(f.count(probe)).toBe(3);
  expect(f.count(storage)).toBe(3);
});

test("a changed reader or probe binary during measurement publishes no answer under either identity", () => {
  const f = fixture();
  const alias = makeTestTempDir("probe-path-"), link = join(alias, "git");
  const replacement = join(f.bin, "other-git");
  copyFileSync(fixtureGit, replacement);
  symlinkSync(f.binary, link);
  const initialPath = process.env.PATH;
  f.reads.mockImplementation((...call) => {
    try { return exec(...call); } finally {
      if (call[1]?.at(-1) === storage && f.count(storage) === 1) vi.stubEnv("PATH", f.bin);
      if (call[1]?.at(-1) === probe && f.count(probe) === 1) {
        rmSync(link);
        symlinkSync(replacement, link);
      }
    }
  });
  f.run(alias);
  f.run(alias);
  vi.stubEnv("PATH", initialPath);
  rmSync(link);
  symlinkSync(f.binary, link);
  f.run(alias);
  f.run(alias);
  expect(f.count(probe)).toBe(3);
  expect(f.count(storage)).toBe(3);
});

test("a config rewrite during a read cannot publish the earlier value under the later stamp", () => {
  const f = fixture();
  const config = readFileSync(f.config, "utf8") + "\n[extensions]\n\trefStorage = files\n";
  writeFileSync(f.config, config);
  f.reads.mockImplementation((...call) => {
    const value = exec(...call);
    if (call[1]?.at(-1) === storage) writeFileSync(f.config, config.replace("refStorage = files", "refStorage = reftable"));
    return value;
  });
  f.run();
  expect(() => f.run()).toThrow(/extensions\.refStorage is reftable/);
  expect(f.count(storage)).toBe(2);
});

test("a failed config read is retried against the same file and git", () => {
  const f = fixture();
  f.reads.mockImplementationOnce(() => { throw Object.assign(new Error("read unavailable"), { code: "EAGAIN" }); });
  expect(() => f.run()).toThrow(/cannot read extensions\.refStorage/);
  f.run();
  f.run();
  expect(f.count(storage)).toBe(2);
});
