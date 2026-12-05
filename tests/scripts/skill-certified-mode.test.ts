import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { childEnv } from "../fixtures/ci/recorded-run.js";

test("the require certified mode writes nothing and names every absent recorded version even beside a mismatched present tag", () => {
  const root = mkdtempSync(join(tmpdir(), "tickmarkr-skill-certification-"));
  const repo = join(import.meta.dirname, "../..");
  const index = join(root, "src/cli/shipped-skill-files.ts");
  const skill = join(root, "skills/probe/SKILL.md");
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "tag.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: root, stdio: "pipe" });
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const run = (...args: string[]) => spawnSync(process.execPath, [
    "--import", tsx, join(repo, "scripts/ci/shipped-skill-files.ts"), ...args,
  ], { cwd: root, env: childEnv({ TSX_DISABLE_CACHE: "1" }), encoding: "utf8" });

  try {
    git("init", "-q");
    mkdirSync(join(root, "skills/probe"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"files":["skills"]}\n');
    for (const version of ["v1", "v2", "v3"]) {
      writeFileSync(skill, `# Skill as shipped in ${version}\n`);
      git("add", "package.json", "skills");
      git("commit", "-qm", version);
      git("tag", version);
    }
    const generated = run();
    expect(generated.status, generated.stdout + generated.stderr).toBe(0);
    const before = readFileSync(index);
    const { ino, mtimeMs } = statSync(index);
    const certified = run("--require-certified");
    expect(certified.status, certified.stdout + certified.stderr).toBe(0);
    expect(statSync(index)).toMatchObject({ ino, mtimeMs });
    git("tag", "-f", "v1", "v3");
    git("tag", "-d", "v2", "v3");

    const refused = run("--require-certified");
    expect(refused.status).toBe(3);
    const lines = refused.stdout.trim().split("\n");
    expect(lines).toEqual([
      "absent recorded version: v2",
      "absent recorded version: v3",
      "shipped-skill-files: v1: skills differ from the recorded release snapshot",
    ]);
    expect(readFileSync(index)).toEqual(before);
    expect(statSync(index)).toMatchObject({ ino, mtimeMs });
    expect(existsSync(`${index}.tmp`)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
