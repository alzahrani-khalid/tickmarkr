import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { childEnv } from "../fixtures/ci/recorded-run.js";
import { disposeBuiltCli, privateBuiltCli, ROOT } from "../helpers/built-cli.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterAll(disposeBuiltCli);

/**
 * v3.0.1. What npm would publish, unpacked by itself, answers small projects as it should. Only the packages that package.json names lie
 * beside it, so a file that is missing in `files`, or a package that only development has, shows here. No network.
 */
test("the packed file gives the known answers", () => {
  const work = makeTestTempDir("packed-answers-"), env = childEnv({ npm_config_cache: join(work, "cache") }), stage = join(work, "stage");
  // A build of its own beside the rest that is published, so the folder's own dist is neither read nor written.
  mkdirSync(stage);
  const { files: published } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
  for (const name of ["package.json", "README.md", "LICENSE", ...published.filter((one) => one !== "dist")]) if (existsSync(join(ROOT, name))) cpSync(join(ROOT, name), join(stage, name), { recursive: true, dereference: true });
  cpSync(dirname(dirname(privateBuiltCli())), join(stage, "dist"), { recursive: true });
  const [{ filename, files }] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: stage, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as [{ filename: string; files: { path: string }[] }];
  expect(files.map(({ path }) => path)).toEqual(expect.arrayContaining(["dist/cli/index.js", "skills/tickmarkr-verify/SKILL.md", "schema/rungraph.schema.json", "fixtures/verify-first/setup.sh"]));
  const at = join(work, "node_modules/tickmarkr");
  mkdirSync(at, { recursive: true });
  execFileSync("tar", ["-xzf", join(work, filename), "-C", at, "--strip-components", "1"]);
  for (const name of Object.keys((JSON.parse(readFileSync(join(at, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies)) {
    mkdirSync(dirname(join(work, "node_modules", name)), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", name), join(work, "node_modules", name));
  }
  const said = execFileSync(process.execPath, [join(ROOT, "scripts/known-answers.mjs"), join(at, "dist/cli/index.js")], { env, encoding: "utf8" });
  expect(said).toContain("every answer is as known");
  expect(said.match(/^ok /gm)!.length).toBeGreaterThanOrEqual(12);
}, 600_000);
