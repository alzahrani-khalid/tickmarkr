import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import { replacedPackages } from "../../src/gates/base-dependencies.js";
import { captureBaseline, compareToBaseline, OUTDATED, ranWithReplacedPackages, withReplacedPackages } from "../../src/gates/baseline.js";
import type { GateResult } from "../../src/gates/types.js";
import { COMMIT, makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v2.51.0: `verify` measures the merge-base with the packages that are installed for the branch. An update that broke the build or a test
// broke it there as well, and passed as an old failure.
beforeEach(() => {
  vi.stubEnv("TMPDIR", realpathSync(makeTestTempDir("replaced-packages-")));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** Commits these files on a branch; null takes one away. */
function commit(repo: string, files: Record<string, string | null>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    if (text === null) rmSync(join(repo, path)); else writeFileSync(join(repo, path), text);
  }
  execFileSync("sh", ["-c", `${COMMIT} change`], { cwd: repo });
}

const pkg = (more: object) => JSON.stringify({ name: "p", version: "1.0.0", dependencies: { a: "^1", b: "^2" }, ...more });
const lock = (packages: Record<string, string>, version = "1.0.0") => JSON.stringify({ version, lockfileVersion: 3,
  packages: { "": { version }, ...Object.fromEntries(Object.entries(packages).map(([name, v]) => [`node_modules/${name}`, { version: v }])) } });

test("a branch replaces packages when one that the base uses has another version or is gone, not when it adds one", () => {
  const pnpm = (importer: string, ...more: string[]) => ["lockfileVersion: '9.0'", "importers:", "  .:" + importer, "packages:", "  a@1.0.0:", "    resolution: {integrity: sha512-a}", ...more, "snapshots:", "  a@1.0.0: {}", ""].join("\n");
  const yarn = (head: string, version = "1.0.0") => `# yarn lockfile v1\n\n\n${head}:\n  version "${version}"\n  resolved "https://r/a-${version}.tgz"\n  dependencies:\n    c "^1"\n`;
  const bun = (...more: string[]) => `{\n  "lockfileVersion": 1,\n  "packages": {\n    "a": ["a@1.0.0", "", { "dependencies": { "c": "^1" } }, "sha"],\n    "c": ["c@1.0.0", "", {}, "sha"],\n${more.map((l) => `    ${l},\n`).join("")}  }\n}\n`;
  const poetry = (...packages: string[]) => `${packages.map((p) => `[[package]]\nname = "${p.split("@")[0]}"\nversion = "${p.split("@")[1]}"\n\n`).join("")}[metadata]\ncontent-hash = "${packages.length}"\n`;
  const project = (own: string, dependencies: string, more = "") => `[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "p"\nversion = "${own}"\ndependencies = ${dependencies}\n\n[project.optional-dependencies]\ndev = ["ruff"]\n${more}`;
  const base = { "package.json": pkg({}), "package-lock.json": lock({ a: "1.0.0", b: "2.0.0", c: "1.0.0" }), "requirements.txt": "-r requirements/base.txt\nx==1\n", "requirements/base.txt": "--requirement=more/extra.txt # both\ny==1\n", "requirements/more/extra.txt": "w==1\n", "notes/extra.txt": "x\n", "build/pyproject.toml": project("1.0.0", "[]").replace('["ruff"]', "[]").replaceAll("\n", "\r\n"), "both/pyproject.toml": project("1.0.0", '["hatchling"]').replace("[project]", " [project]"), "tools/dev.in": "-c pins.txt\nidna\n", "tools/pins.txt": "idna==3.5\n", "poet/pyproject.toml": '[tool.poetry.dependencies]\nlib = { path = "../my lib" }\nnear = { path = "my lib" }\nrequests = ">=2.28, <3"\n', "abs/requirements.txt": "-r ${DEPS}/pins.pip\n", "deps/pins.pip": "--constraint more.pip\nv==1\n", "deps/more.pip": "u==1\n", "notes/cli.txt": "Usage:\n  -c config.yaml\n", "notes/config.yaml": "port: 80\n", "py/pyproject.toml": project("1.0.0", '["idna>=3"]'),
    "web/package.json": pkg({}), "web/yarn.lock": yarn("a@^1"), "api/package.json": pkg({}), "api/pnpm-lock.yaml": pnpm(" {}"), "bun/package.json": pkg({}), "bun/bun.lock": bun(),
    "tests/fixtures/app/package-lock.json": lock({ a: "1.0.0" }), "docs/package.json": pkg({}), "bare/package.json": pkg({ dependencies: {} }), "template/package.json": pkg({}),
    "ml/poetry.lock": poetry("n@1", "o@1"), "ml/uv.lock": `version = 1\n\n[[package]]\nname = "p"\nversion = "1.0.0"\nsource = { editable = "." }\n\n${poetry("n@1")}`,
    "ml/pyproject.toml": project("1.0.0", '["pydantic==1.10.15", "uvicorn[standard]"]'), "old/Pipfile": '[packages]\nn = "*"\n', "old/Pipfile.lock": JSON.stringify({ _meta: { hash: 1 }, default: { n: { version: "==1" } }, develop: {} }) };
  for (const [what, files, file] of [
    ["a release", { "package.json": pkg({ version: "1.1.0", scripts: { x: "y" } }), "package-lock.json": lock({ a: "1.0.0", b: "2.0.0", c: "1.0.0" }, "1.1.0"), "ml/pyproject.toml": project("1.1.0", '["pydantic==1.10.15", "uvicorn[standard]"]', "[tool.ruff]\nline-length = 100\n"),
      "ml/uv.lock": `version = 1\n\n[[package]]\nname = "p"\nversion = "1.1.0"\nsource = { editable = "." }\n\n${poetry("n@1")}` }, undefined],
    ["another order", { "package.json": pkg({ dependencies: { b: "^2", a: "^1" }, devDependencies: {} }) }, undefined],
    ["a move to another kind", { "package.json": pkg({ dependencies: { a: "^1" }, devDependencies: { b: "^2" } }) }, undefined],
    ["leave to run a script", { "package.json": pkg({ pnpm: { onlyBuiltDependencies: ["c"] } }) }, undefined],
    ["a new package", { "package.json": pkg({ dependencies: { a: "^1", b: "^2", n: "^3" } }), "package-lock.json": lock({ a: "1.0.0", b: "2.0.0", c: "1.0.0", n: "3.0.0", "n/node_modules/c": "2.0.0" }),
      "web/yarn.lock": yarn("a@1.0.0, a@^1") + "\nn@^3:\n  version \"3.0.0\"\n", "api/pnpm-lock.yaml": pnpm("\n    dependencies:\n      n:\n        specifier: ^3\n        version: 3.0.0", "  n@3.0.0:", "    resolution: {integrity: sha512-n}"),
      "bun/bun.lock": bun('"n": ["n@3.0.0", "", {}, "sha"]', '"n/c": ["c@2.0.0", "", {}, "sha"]'), "requirements.txt": "-r requirements/base.txt\nx==1  # pinned\nz==2\n", "ml/poetry.lock": poetry("m@3", "n@1", "o@1"),
      "ml/pyproject.toml": project("1.0.0", '[\n  "pydantic==1.10.15", # old\n  "uvicorn[standard]",\n  "httpx",\n]'), "old/Pipfile": '[packages]\nm = "*"\nn = "*"\n', "old/Pipfile.lock": JSON.stringify({ _meta: { hash: 2 }, default: { m: { version: "==3" }, n: { version: "==1" } }, develop: {} }) }, undefined],
    ["a new part with packages of its own", { "new/package.json": pkg({}), "new/package-lock.json": lock({ a: "9.0.0" }) }, undefined],
    ["a first lockfile where nothing was asked for", { "bare/package-lock.json": lock({ c: "1.0.0" }) }, undefined],
    ["a sample project of the tests", { "tests/fixtures/app/package-lock.json": lock({ a: "2.0.0" }) }, undefined],
    ["other spaces and quotes", { "requirements.txt": "-r requirements/base.txt\nx == 1\n", "ml/pyproject.toml": project("1.0.0", "['pydantic == 1.10.15', 'uvicorn[standard]']"), "old/Pipfile": "[packages]\nn='*'\n" }, undefined],
    ["another registry for the same packages", { "ml/uv.lock": `version = 2\n\n${poetry("n@1")}`.replace('version = "1"\n', 'version = "1"\nsource = { registry = "https://mirror.example.org/simple" }\n') }, undefined],
    ["a setting of pnpm", { "api/pnpm-lock.yaml": pnpm(" {}").replace("importers:", "settings:\n  autoInstallPeers: false\nimporters:") }, undefined],
    ["a first lockfile at the root of a project apart", { "alone/package.json": pkg({ dependencies: {} }) }, undefined],
    ["a first Python lockfile where only the build asks for something", { "build/uv.lock": poetry("m@1") }, undefined],
    ["other notes, with the name of an included file or named in a text", { "notes/extra.txt": "y\n", "notes/config.yaml": "port: 81\n" }, undefined],
    ["other spaces in a range of Poetry", { "poet/pyproject.toml": '[tool.poetry.dependencies]\nlib = {path = "../my lib"}\nnear = { path="my lib" }\nrequests = ">=2.28,<3"\n' }, undefined],
    ["a template that nobody installed", { "template/package.json": pkg({ dependencies: { a: "^5" } }) }, undefined],
    ["a part without packages that is gone", { "bare/package.json": null }, undefined],
    ["another range", { "package.json": pkg({ dependencies: { a: "^2", b: "^2" } }) }, "package.json"],
    ["a package less", { "package.json": pkg({ dependencies: { a: "^1" } }) }, "package.json"],
    ["an override", { "package.json": pkg({ overrides: { z: "1" } }) }, "package.json"],
    ["another installed version", { "package-lock.json": lock({ a: "1.0.1", b: "2.0.0", c: "1.0.0" }) }, "package-lock.json"],
    ["a closer copy for a package that stays", { "package-lock.json": lock({ a: "1.0.0", "a/node_modules/c": "1.1.0", b: "2.0.0", c: "1.0.0" }) }, "package-lock.json"],
    ["a closer copy with Bun", { "bun/bun.lock": bun('"a/c": ["c@1.1.0", "", {}, "sha"]') }, "bun/bun.lock"],
    ["a lockfile that nobody can read", { "package-lock.json": "{" }, "package-lock.json"],
    ["a lockfile that is gone", { "package-lock.json": null }, "package-lock.json"],
    ["a first lockfile", { "docs/pnpm-lock.yaml": "lockfileVersion: '9.0'\n" }, "docs/pnpm-lock.yaml"],
    ["another version in yarn.lock", { "web/yarn.lock": yarn("a@^1", "1.0.1") }, "web/yarn.lock"],
    ["another version in pnpm-lock.yaml", { "api/pnpm-lock.yaml": pnpm(" {}").replaceAll("a@1.0.0", "a@1.0.1") }, "api/pnpm-lock.yaml"],
    ["another version for pip", { "requirements.txt": "-r requirements/base.txt\nx==2\n" }, "requirements.txt"],
    ["another version in a file that pip includes", { "requirements/base.txt": "y==2\n" }, "requirements/base.txt"],
    ["another version in a file of any name that pip includes", { "requirements/more/extra.txt": "w==2\n" }, "requirements/more/extra.txt"],
    ["another commit of a package from Git", { "ml/uv.lock": `version = 1\n\n${poetry("n@1")}`.replace('version = "1"\n', 'version = "1"\nsource = { git = "https://example.org/n.git#bbbb" }\n') }, "ml/uv.lock"],
    ["a first lockfile for Python", { "py/uv.lock": poetry("idna@3.10") }, "py/uv.lock"],
    ["another folder with a space in its name", { "poet/pyproject.toml": '[tool.poetry.dependencies]\nlib = { path = "../mylib" }\nnear = { path = "my lib" }\nrequests = ">=2.28, <3"\n' }, "poet/pyproject.toml"],
    ["another folder beside it with a space in its name", { "poet/pyproject.toml": '[tool.poetry.dependencies]\nlib = { path = "../my lib" }\nnear = { path = "mylib" }\nrequests = ">=2.28, <3"\n' }, "poet/pyproject.toml"],
    ["a package less that the build asks for too", { "both/pyproject.toml": project("1.0.0", "[]") }, "both/pyproject.toml"],
    ["a first lockfile for a section with a space before it", { "both/uv.lock": poetry("hatchling@1") }, "both/uv.lock"],
    ["another version in the constraints of dev.in", { "tools/pins.txt": "idna==3.6\n" }, "tools/pins.txt"],
    ["another version behind a path with a variable", { "deps/pins.pip": "--constraint more.pip\nv==2\n" }, "deps/pins.pip"],
    ["another version two files behind", { "deps/more.pip": "u==2\n" }, "deps/more.pip"],
    ["another version for the build", { "build/pyproject.toml": project("1.0.0", "[]").replace('["ruff"]', "[]").replace("hatchling", "hatchling==2").replaceAll("\n", "\r\n") }, "build/pyproject.toml"],
    ["another version in poetry.lock", { "ml/poetry.lock": poetry("n@2", "o@1") }, "ml/poetry.lock"],
    ["another version in pyproject.toml", { "ml/pyproject.toml": project("1.0.0", '["pydantic==2.7.4", "uvicorn[standard]"]') }, "ml/pyproject.toml"],
    ["another version in Pipfile.lock", { "old/Pipfile.lock": JSON.stringify({ default: { n: { version: "==2" } } }) }, "old/Pipfile.lock"],
  ] as Array<[string, Record<string, string | null>, string | undefined]>) {
    const repo = makeRepo(base);
    for (const part of ["web", "api", "bun", "docs", "bare", "new"]) mkdirSync(join(repo, part, "node_modules"), { recursive: true });
    execFileSync("git", ["checkout", "-qb", "feature"], { cwd: repo });
    commit(repo, files);
    expect({ what, file: replacedPackages(repo, "main")?.file }).toEqual({ what, file });
  }
  // npm 6 wrote the packages as a tree.
  const tree = (deep: string, more: object = {}) => JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", dependencies: { c: { version: deep } } }, b: { version: "1.0.0", ...more }, d: { version: "1.0.0" } } });
  const old = makeRepo({ "package-lock.json": tree("3.0.0") });
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: old });
  commit(old, { "package-lock.json": tree("3.0.1") });
  const first = replacedPackages(old, "main")!;
  expect(first.file).toBe("package-lock.json");
  commit(old, { "package-lock.json": tree("3.0.2") });
  const second = replacedPackages(old, "main")!;
  expect([second.file, second.key === first.key]).toEqual(["package-lock.json", false]);
  commit(old, { "package-lock.json": tree("3.0.0", { dependencies: { d: { version: "2.0.0" } } }) });
  expect(replacedPackages(old, "main")?.file).toBe("package-lock.json");
  commit(old, { "package-lock.json": tree("3.0.0") });
  expect(replacedPackages(old, "main")).toBeUndefined();
  expect(replacedPackages(old, "no-such-commit")?.file).toBe("");
  expect(ranWithReplacedPackages("")).toBe("The packages of this branch and of the base could not be compared, and the base can only run with the packages of the branch here");

  // The parts of a workspace count, installed at the root or not. A project beside them does not.
  const root = { npm: { "package.json": JSON.stringify({ workspaces: ["./packages/*/", "!packages/old"] }) }, yarn: { "package.json": JSON.stringify({ workspaces: { packages: ["packages/*", "!packages/old"] } }) },
    pnpm: { "package.json": "{}", "pnpm-workspace.yaml": "packages: # apps\n  # ours\n  - 'packages/*' # all\n  - \"!packages/old\"\ncatalog:\n  x: ^1\n" }, inline: { "pnpm-workspace.yaml": "packages: ['packages/*', '!packages/old']\n" } };
  for (const [tool, files] of Object.entries(root)) {
    const parts = makeRepo({ ...files, "packages/app/package.json": pkg({}), "packages/old/package.json": pkg({}), "examples/demo/package.json": pkg({}) });
    const at = (branch: string, change: Record<string, string>) => {
      execFileSync("git", ["checkout", "-qb", branch, "main"], { cwd: parts });
      commit(parts, change);
      return replacedPackages(parts, "main")?.file;
    };
    expect([tool, at("part", { "packages/app/package.json": pkg({ dependencies: { a: "^2", b: "^2" } }) }), at("beside", { "examples/demo/package.json": pkg({ dependencies: {} }), "packages/old/package.json": pkg({ dependencies: {} }) }),
      at("lock", { "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" })]).toEqual([tool, "packages/app/package.json", undefined, "pnpm-lock.yaml"]);
  }
  const nested = makeRepo({ "ui/package.json": JSON.stringify({ workspaces: ["packages/*"] }), "ui/packages/web/package.json": pkg({}) });
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: nested });
  commit(nested, { "ui/packages/web/package.json": pkg({ dependencies: { a: "^2", b: "^2" } }) });
  expect(replacedPackages(nested, "main")?.file).toBe("ui/packages/web/package.json");
  execFileSync("git", ["checkout", "-qb", "lock", "main"], { cwd: nested });
  commit(nested, { "package-lock.json": lock({}) });
  expect(replacedPackages(nested, "main")).toBeUndefined();
  mkdirSync(join(nested, "ui/node_modules"));
  commit(nested, { "ui/package-lock.json": lock({ a: "1.0.0" }) });
  expect(replacedPackages(nested, "main")?.file).toBe("ui/package-lock.json");
  const apart = makeRepo({ "package.json": "{}", "examples/demo/package.json": pkg({}) });
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: apart });
  commit(apart, { "package-lock.json": lock({}) });
  expect(replacedPackages(apart, "main")).toBeUndefined();
}, 120_000);

test("a program that is missing because the installed packages are old is no missing program for a task that has it", async () => {
  const repo = makeRepo({ "note.txt": "x" }), commands = { build: "./tool" }, { commands: { build: entry }, ...rest } = await captureBaseline(repo, commands);
  expect(entry).toMatchObject({ exitCode: 127, missingCommand: true });
  writeFileSync(join(repo, "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const gate = async (file: string): Promise<GateResult> => (await compareToBaseline(repo, commands, { ...rest, commands: { build: withReplacedPackages(entry!, file) } }, ["build"]))[0]!;
  expect(await gate(`${OUTDATED}package-lock.json`)).toMatchObject({ gate: "build", pass: true });
  writeFileSync(join(repo, "tool"), "#!/bin/sh\nexit 1\n");
  expect(await gate(`${OUTDATED}package-lock.json`)).toMatchObject({ gate: "build", pass: false });
});

test("an update that breaks the build and a test is no old failure, and an old failure stays one beside a new package", async () => {
  // A stand-in for a runner that is judged by its printed output, and a build. Both use the installed package. What the base names cannot be installed, so it has no other.
  const repo = makeRepo({ ".gitignore": "node_modules/\n.tickmarkr/\n",
    "package.json": JSON.stringify({ scripts: { build: "node build.js", test: "node test.js" }, dependencies: { "a-package-that-is-nowhere": "file:nowhere.tgz", dep: "1" } }),
    "build.js": "if (require('dep').v !== 1) { console.error('src/a.ts(1,1): error TS2322: dep is another one'); process.exit(1); }\n",
    "test.js": "const v = require('dep').v; const old = require('fs').existsSync('old.txt');\n"
      + "if (old) console.log('FAIL is old'); if (v !== 1) console.log('FAIL works with dep'); process.exit(old || v !== 1 ? 1 : 0);\n", "old.txt": "x\n" });
  const install = (v: number) => {
    mkdirSync(join(repo, "node_modules/dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules/dep/index.js"), `exports.v = ${v};\n`);
  };
  install(1);
  execFileSync("git", ["checkout", "-qb", "feature"], { cwd: repo });
  const verified = async () => {
    const result = await verify(["--no-review", "--json"], repo);
    const rows = (JSON.parse(result.out) as { results: GateResult[] }).results;
    return { code: result.code, build: rows.find((r) => r.gate === "build")!, test: rows.find((r) => r.gate === "test") };
  };
  const manifest = (dependencies: object) => ({ "package.json": JSON.stringify({ scripts: { build: "node build.js", test: "node test.js" }, dependencies: { "a-package-that-is-nowhere": "file:nowhere.tgz", ...dependencies } }) });

  commit(repo, manifest({ dep: "1", more: "1" }));
  expect(await verified()).toMatchObject({ code: 0, build: { pass: true }, test: { pass: true } });

  // An earlier version kept what a base did without a look at its packages. It is measured again.
  const cache = join(process.env.TMPDIR!, "tickmarkr-verify/cache");
  for (const file of readdirSync(cache)) {
    const { packagesCompared, ...rest } = JSON.parse(readFileSync(join(cache, file), "utf8")) as Record<string, unknown>;
    expect(packagesCompared).toBe(3);
    writeFileSync(join(cache, file), JSON.stringify(rest));
  }
  vi.mocked(console.error).mockClear();
  expect(await verified()).toMatchObject({ code: 0 });
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("cached baseline for build was taken before tickmarkr compared the packages of the branch and the base; it will be recaptured");

  install(2);
  commit(repo, manifest({ dep: "2" }));
  const broken = await verified();
  expect(broken).toMatchObject({ code: 2, build: { pass: false } });
  expect(broken.build.details).toContain("dep is another one");
  expect(broken.build.details).toContain("This branch replaces packages (package.json), and the base can only run with the new ones here, so every failure counts as new.");

  commit(repo, { "build.js": "// repaired\n" });
  const second = await verified();
  expect(second).toMatchObject({ code: 2, build: { pass: true }, test: { pass: false } });
  expect(second.test!.details).toContain("FAIL works with dep");
  expect(second.test!.details).toContain("so every failure counts as new.");

  commit(repo, { "test.js": "// repaired\n" });
  expect(await verified()).toMatchObject({ code: 0, build: { pass: true }, test: { pass: true } });
  expect(existsSync(join(repo, "node_modules/dep"))).toBe(true);

  // Another branch from the same base keeps the old packages. What the base did with the new ones is nothing to it.
  execFileSync("git", ["checkout", "-qb", "other", "main"], { cwd: repo });
  install(1);
  commit(repo, { "build.js": "console.error('src/a.ts(1,1): error TS2322: dep is another one'); process.exit(1);\n" });
  const other = await verified();
  expect(other).toMatchObject({ code: 2, build: { pass: false } });
  expect(other.build.details).not.toContain("replaces packages");
}, 180_000);
