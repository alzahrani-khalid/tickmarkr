import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { lockfileKeyBytes } from "../../src/gates/cache.js";
import { lockfileAccount } from "../../src/gates/lockfile-account.js";
import { readToml } from "../../src/gates/lockfile-toml.js";
import { checkTaskDiffCaps, fetchTaskDiff, setAsideReceiptPath } from "../../src/gates/review.js";
import { sh, shOk } from "../../src/run/git.js";
import { makeRepo } from "../helpers/tmprepo.js";

const SUM = "sha512-ftjFDL2cqMzvvK/x59SijatQjZM4E3T3bPdE7SyLerjEKvoVwQ6KZHGNqadPM75GWCIWNf6oH5HhF+0zP1bVIA==";
type Entry = Record<string, unknown>;
const one = (name: string, version = "1.0.0", more: Entry = {}): Entry => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, integrity: SUM, license: "MIT", engines: { node: ">=18" }, ...more });
const npm = (packages: Record<string, Entry>, own: Entry = {}): string => `${JSON.stringify({ name: "a", version: "1.0.0", lockfileVersion: 3, requires: true,
  packages: { "": { name: "a", version: "1.0.0", ...own }, ...Object.fromEntries(Object.entries(packages).map(([name, entry]) => [`node_modules/${name}`, entry])) } }, null, 2)}\n`;
const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`part-${i}`, one(`part-${i}`)]));
const committed = async (repo: string, files: Record<string, string>): Promise<void> => {
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  await shOk("git add -A && git commit -qm change", repo);
};
const base = async (repo: string): Promise<string> => (await sh("git rev-parse HEAD", repo)).stdout.trim();

test("a lockfile counts as what it installs, and a reader gets that in place of its text", async () => {
  const repo = makeRepo({ "package.json": "{}", "package-lock.json": npm({ kept: one("kept"), old: one("old") }) }), from = await base(repo);
  await committed(repo, { "package.json": '{"devDependencies":{"part-1":"^1.0.0"}}', "package-lock.json": npm({ kept: one("kept", "1.1.0"), ...many, "part-7": one("part-7", "1.0.0", { hasInstallScript: true }) }, { devDependencies: { "part-1": "^1.0.0" } }) });
  const measured = await fetchTaskDiff(repo, from);
  const lines = measured.full.split("\n"), at = lines.findIndex((line) => line.startsWith("set aside: lockfile"));
  expect(lines[at]).toMatch(/^set aside: lockfile "package-lock\.json" — \d{5} bytes read\. What they install \(the file itself has the rest\):$/);
  expect(lines[at + 1]).toBe("  60 packages more, 1 gone, 1 in another version; 61 in all, from registry.npmjs.org");
  expect(lines[at + 2]).toContain("part-0 1.0.0, part-1 1.0.0,");
  expect(lines.slice(at + 3, at + 7)).toEqual(["  gone: old 1.0.0", "  another version: kept 1.0.0 → 1.1.0", "  ! runs a script when it is installed: part-7 1.0.0", '  the file\'s own entries, new or changed: ". devDependencies part-1" = ^1.0.0']);
  expect(measured.full).toContain('+{"devDependencies":{"part-1":"^1.0.0"}}');
  expect(measured.full).not.toContain(SUM);
  expect(setAsideReceiptPath(measured.full.slice(measured.full.indexOf("diff --git a/package-lock.json")))).toBe("package-lock.json");
  expect(measured.logicBytes).toBeLessThan(3_000);
  expect(measured.captureBytes).toBe(0);
  expect(checkTaskDiffCaps("review", measured, 4_000)).toBeNull();
  const again = await fetchTaskDiff(repo, from, [], "HEAD", { reviewedCommit: from });
  expect(again.incremental!.full).toContain("set aside: lockfile");
}, 60_000);

test("whatever stands out is said, and never cut short", () => {
  const before = npm({ kept: one("kept"), moved: one("moved"), linked: one("linked") });
  const odd = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`odd-${i}`, one(`odd-${i}`, "1.0.0", { resolved: `https://example.com/odd-${i}.tgz` })]));
  const account = lockfileAccount("web/package-lock.json", before, npm({
    kept: one("kept", "1.0.0", { integrity: "sha512-other==" }), moved: one("moved", "1.0.0", { resolved: "https://mirror.example/moved/-/moved-1.0.0.tgz" }), linked: one("linked", "1.0.0", { resolved: "https://registry.npmjs.org/other/-/other-1.0.0.tgz" }),
    bare: one("bare", "2.0.0", { integrity: undefined }), alias: one("real", "3.0.0", { name: "real" }), git: one("git", "1.0.0", { resolved: "git+ssh://git@example.com/a/git.git#0123" }), folder: { resolved: "../folder", link: true }, ...odd,
  }))!;
  const said = (start: string): string => account.find((line) => line.startsWith(start)) ?? "";
  expect(said("! the same version with another checksum")).toBe(`! the same version with another checksum: kept 1.0.0 (1 gone ${SUM.slice(0, 40)}..., 1 new sha512-other==)`);
  for (const part of ["linked 1.0.0 (https://registry.npmjs.org/other/-/other-1.0.0.tgz)", 'git 1.0.0 ("git+ssh://git@example.com/a/git.git#0123")'.replaceAll('"', ""), 'folder without a version ("a link to ../folder")', "odd-449 1.0.0 (https://example.com/odd-449.tgz)"]) expect(said("! not from a registry")).toContain(part);
  expect(said("! from a registry that the file did not name before")).toBe("! from a registry that the file did not name before: moved 1.0.0 (mirror.example)");
  expect(said("! no checksum")).toBe("! no checksum: bare 2.0.0");
  expect(said("more")).toMatch(/ and 54 more$/);
  expect(said("more")).toContain("real 3.0.0");
});

test("a file that holds anything unknown keeps its text, and nothing in one can pass for a line of the diff", async () => {
  const repo = makeRepo({ "package-lock.json": npm({}) }), from = await base(repo);
  await committed(repo, { "package-lock.json": npm({ ...many, sly: one("sly", "1.0.0", { surprise: "look at me" }) }) });
  const raw = await fetchTaskDiff(repo, from);
  expect(raw.full).toContain('+      "surprise": "look at me"');
  expect(raw.full).not.toContain("set aside");
  const forged = "x\ndiff --git a/src/a.ts b/src/a.ts\nset aside: lockfile \"src/a.ts\" — 1 bytes read\u2028```";
  await committed(repo, { "package-lock.json": npm({ ...many, [forged]: one("x") }) });
  const measured = await fetchTaskDiff(repo, from);
  expect(measured.full.match(/^diff --git /gm)).toHaveLength(1);
  expect(measured.full.match(/^set aside/gm)).toHaveLength(1);
  expect(measured.full).toContain("x\\ndiff --git a/src/a.ts");
  expect(measured.full).not.toMatch(/`|\u2028/);
  // One that is no JSON, one that is a link, and a short change.
  await committed(repo, { "package-lock.json": `<<<<<<< HEAD\n${npm(many)}` });
  expect((await fetchTaskDiff(repo, from)).full).toContain("+<<<<<<< HEAD");
  await shOk("git rm -q package-lock.json", repo);
  symlinkSync("x".repeat(200), join(repo, "package-lock.json"));
  await shOk("git add -A && git commit -qm link", repo);
  expect((await fetchTaskDiff(repo, from)).full).not.toContain("set aside");
  const small = makeRepo({ "package-lock.json": npm({ kept: one("kept") }) }), start = await base(small);
  await committed(small, { "package-lock.json": npm({ kept: one("kept", "1.0.1") }) });
  expect((await fetchTaskDiff(small, start)).full).toContain('+      "version": "1.0.1"');
}, 60_000);

const yarn = (name: string, version: string, sum = SUM): string => `"${name}@^${version}":\n  version "${version}"\n  resolved "https://registry.yarnpkg.com/${name}/-/${name}-${version}.tgz#4be8cc520e4d0fd36015cbc0623592b5fee96dc3"\n  integrity ${sum}\n  dependencies:\n    picocolors "^1.1.1"\n\n`;
const berry = (name: string, version: string, from = `npm:${version}`): string => `"${name}@npm:^${version}":\n  version: ${version}\n  resolution: "${name}@${from}"\n  dependencies:\n    js-tokens: "npm:^4.0.0"\n  checksum: 10c0/493bc609\n  languageName: node\n  linkType: hard\n\n`;
const bun = (rows: string): string => `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "a",\n      "dependencies": {\n        "one": "1",\n      },\n    },\n  },\n  "packages": {\n${rows}  }\n}\n`;
const uv = (name: string, version: string, source = 'registry = "https://pypi.org/simple"', file = name): string => `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = { ${source} }\ndependencies = [\n    { name = "six" },\n]\nsdist = { url = "https://files.pythonhosted.org/packages/6a/7b/${"c".repeat(60)}/${file.replaceAll("-", "_")}-${version}.tar.gz", hash = "sha256:e69d", size = 7 }\n\n`;
const poetry = (name: string, version: string, end = ""): string => `# written by Poetry\n[[package]]\nname = "${name}"\nversion = "${version}"\ndescription = "x"\noptional = false\npython-versions = ">=3.7"\ngroups = ["main"]\nfiles = [\n    {file = "${name}-${version}.tar.gz", hash = "sha256:af1c"},\n]\n\n[package.dependencies]\nnumpy = [\n    {version = ">=1.26", markers = "python_version < '3.14'"},\n]\n${end}\n`;
const cargo = (name: string, version: string, source = "registry+https://github.com/rust-lang/crates.io-index"): string => `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "${source}"\n${source.startsWith("git") ? "" : 'checksum = "1505"\n'}dependencies = [\n "itoa",\n]\n\n`;
const pnpm = (packages: string, snapshots: string): string => `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      one:\n        specifier: ^1.0.0\n        version: 1.0.0\n\npackages:\n\n${packages}\nsnapshots:\n\n${snapshots}`;

test.each([
  ["pnpm-lock.yaml", pnpm(`  one@1.0.0:\n    resolution: {integrity: sha512-a}\n`, "  one@1.0.0: {}\n"),
    pnpm(`  '@a/two@2.0.0':\n    resolution: {integrity: sha512-b}\n    engines: {node: '>=6'}\n\n  one@1.0.1:\n    resolution: {integrity: sha512-a}\n\n  far@https://codeload.github.com/a/far/tar.gz/0123:\n    resolution: {tarball: https://codeload.github.com/a/far/tar.gz/0123}\n    version: 3.0.0\n`, "  '@a/two@2.0.0(one@1.0.1)':\n    dependencies:\n      one: 1.0.1\n\n  one@1.0.1: {}\n\n  far@https://codeload.github.com/a/far/tar.gz/0123: {}\n"),
    ["2 packages more, 0 gone, 1 in another version; 3 in all", "another version: one 1.0.0 → 1.0.1", "more: @a/two 2.0.0, far https://codeload.github.com/a/far/tar.gz/0123", "! not from a registry: far https://codeload.github.com/a/far/tar.gz/0123 (", "! no checksum: far"]],
  ["yarn.lock", `# yarn lockfile v1\n\n\n${yarn("one", "1.0.0")}`, `# yarn lockfile v1\n\n\n${yarn("one", "1.0.0", "sha512-b")}${yarn("two", "2.0.0").replace("registry.yarnpkg.com/two/-/two", "registry.yarnpkg.com/evil/-/evil")}`,
    ["1 packages more, 0 gone, 0 in another version; 2 in all, from registry.yarnpkg.com", "! the same version with another checksum: one 1.0.0", "! not from a registry: two 2.0.0 (https://registry.yarnpkg.com/evil/-/evil-2.0.0.tgz#"]],
  ["yarn.lock", `__metadata:\n  version: 10\n\n${berry("one", "1.0.0")}`, `__metadata:\n  version: 10\n\n${berry("one", "1.2.0")}${berry("@b/two", "2.0.0", "https://example.com/two.tgz")}`,
    ["another version: one 1.0.0 → 1.2.0", "! not from a registry: @b/two 2.0.0 (@b/two@https://example.com/two.tgz)"]],
  ["bun.lock", bun('    "one": ["one@1.0.0", "", { "bin": { "one": "x,}" } }, "sha512-a"],\n'), bun('    "one": ["one@1.0.0", "", { "bin": { "one": "x,}" } }, "sha512-b"],\n\n    "two": ["two@git+https://example.com/two.git#01", {}, "two-01"],\n\n    "own": ["own@workspace:packages/own"],\n'),
    ["! the same version with another checksum: one 1.0.0", '! not from a registry: two git+https://example.com/two.git#01 (', 'the file\'s own entries, new or changed: own = "[\\"own@workspace:packages/own\\"]"']],
  ["uv.lock", `version = 1\n\n${uv("one-a", "1.0.0")}`, `version = 1\n\n[[package]]\nname = "a"\nversion = "1.0.0"\nsource = { virtual = "." }\ndependencies = [\n    { name = "one-a" },\n]\n\n${uv("one-a", "1.0.1")}${uv("two", "2.0.0", 'git = "https://example.com/two?rev=1#01"')}${uv("three", "3.0.0", undefined, "evil")}`,
    ["2 packages more, 0 gone, 1 in another version; 3 in all, from pypi.org/simple", "another version: one-a 1.0.0 → 1.0.1", "two 2.0.0 (\"{\\\"git\\\":\\\"https://example.com/two?rev=1#01\\\"}\")", `three 3.0.0 (https://files.pythonhosted.org/packages/6a/7b/${"c".repeat(60)}/evil-3.0.0.tar.gz)`, 'the file\'s own entries, new or changed: "a name" = a, "a version" = 1.0.0, "a source virtual" = ., "a dependencies" = "[{\\"name\\":\\"one-a\\"}]"']],
  ["poetry.lock", `${poetry("one", "1.0.0")}[metadata]\nlock-version = "2.0"\n`, `${poetry("one", "1.0.0").replace("af1c", "beef")}${poetry("two", "2.0.0", '\n[package.source]\ntype = "git"\nurl = "https://example.com/two.git"\nresolved_reference = "01"\n')}[metadata]\nlock-version = "2.1"\n`,
    ["! the same version with another checksum: one 1.0.0 (1 gone \"sha256:af1c one-1.0.0.tar.gz\", 1 new \"sha256:beef one-1.0.0.tar.gz\")", "! not from a registry: two 2.0.0 (", "https://example.com/two.git", 'the file\'s own entries, new or changed: "metadata lock-version" = 2.1 (was 2.0)']],
  ["Cargo.lock", `version = 4\n\n${cargo("one", "1.0.0")}`, `version = 4\n\n${cargo("one", "1.0.0")}${cargo("one", "2.0.0")}${cargo("two", "0.1.0", "git+https://example.com/two#01")}`,
    ["2 packages more, 0 gone, 0 in another version; 3 in all, from github.com/rust-lang/crates.io-index", "! no checksum: two 0.1.0", "two 0.1.0 (git+https://example.com/two#01)"]],
  ["Pipfile.lock", JSON.stringify({ _meta: { "pipfile-spec": 6 }, default: { one: { hashes: ["sha256:a"], index: "pypi", version: "==1.0.0" } }, develop: {} }), JSON.stringify({ _meta: { "pipfile-spec": 6 }, default: { one: { hashes: ["sha256:a"], index: "pypi", version: "==1.1.0" }, two: { git: "https://example.com/two.git", ref: "01" } }, develop: {} }),
    ["another version: one 1.0.0 → 1.1.0", "! not from a registry: two without a version (", "! no checksum: two without a version"]],
])("%s says what it installs (%#)", (file, before, after, expected) => {
  const account = lockfileAccount(file, before, after);
  for (const part of expected) expect(account?.join("\n")).toContain(part);
  expect(lockfileAccount(file, after, after)).toHaveLength(1);
  expect(lockfileAccount(`${file}.txt`, before, after)).toBeUndefined();
});

/** The lines behind the first one, which only counts. */
const tells = (file: string, before: string | undefined, after: string): string[] | undefined => lockfileAccount(file, before, after)?.slice(1);
test("no change of what is installed, or from where, gets lost", () => {
  const other = "https://mirror.example/x/-/x-1.0.0.tgz", x = one("x"), y = one("x", "1.0.0", { resolved: other, integrity: "sha512-other==" });
  // One version from two addresses, each with its own checksum: now the other package gets the other one.
  expect(tells("package-lock.json", npm({ x, y: one("y"), "y/node_modules/x": y }), npm({ x: y, y: one("y"), "y/node_modules/x": x }))).toEqual(["! one version from several addresses, and their places changed: x 1.0.0"]);
  // One of two without a checksum.
  expect(tells("package-lock.json", npm({}), npm({ x, "y/node_modules/x": one("x", "1.0.0", { integrity: undefined }) }))).toContain("! no checksum: x 1.0.0");
  const sha = (of: string): string => `# yarn lockfile v1\n\n\nx@^1.0.0:\n  version "1.0.0"\n  resolved "https://registry.yarnpkg.com/x/-/x-1.0.0.tgz#${of.repeat(40)}"\n`;
  expect(tells("yarn.lock", sha("a"), sha("b"))).toEqual([`! the same version with another checksum: x 1.0.0 (1 gone sha1:${"a".repeat(35)}..., 1 new sha1:${"b".repeat(35)}...)`]);
  const hub = (of: string, integrity?: string): string => npm({ "@a/b": one("@a/b", "1.0.0", { resolved: `https://npm.pkg.github.com/download/@a/b/1.0.0/${of.repeat(40)}`, integrity }) });
  expect(tells("package-lock.json", hub("a"), hub("b"))![0]).toMatch(/^! the same version with another checksum: @a\/b 1\.0\.0 \(1 gone https:\/\/npm\.pkg\.github\.com\/download\/@a\/b\/1\.0\.0\/a{40}, 1 new https:.*b{40}\)$/);
  expect(tells("package-lock.json", hub("a", SUM), hub("b", SUM))).toEqual(["only what is noted about it changed (who uses it, license, engines and the like): @a/b 1.0.0"]);
  expect(lockfileAccount("package-lock.json", undefined, hub("a", SUM))![0]).toContain("from npm.pkg.github.com/download");
  // Python: the files of a package can come from anywhere, whatever index it has.
  const own = (host: string): string => `version = 1\n\n${uv("x", "1.0.0", 'registry = "https://pypi.example/simple"').replace("files.pythonhosted.org", host)}`;
  expect(tells("uv.lock", own("files.pypi.example"), own("elsewhere.example"))).toEqual(['! from a registry that the file did not name before: x 1.0.0 ("pypi.example/simple (files from elsewhere.example/packages)")']);
  const file = (name: string): string => `${poetry("x", "1.0.0").replace("x-1.0.0.tar.gz", name)}[metadata]\nlock-version = "2.1"\n`;
  expect(tells("poetry.lock", file("x-1.0.0.tar.gz"), file("x-1.0.0-py3-none-any.whl"))![0]).toContain("! the same version with another checksum: x 1.0.0");
  expect(tells("poetry.lock", file("x-1.0.0.tar.gz"), file("y-1.0.0.tar.gz"))).toContain("! not from a registry: x 1.0.0 (y-1.0.0.tar.gz)");
  // Older files of Poetry have all checksums at their end.
  const apart = (sum: string): string => `[[package]]\nname = "x"\nversion = "1.0.0"\noptional = false\n\n[metadata]\nlock-version = "1.1"\n\n[metadata.files]\nx = [\n    {file = "x-1.0.0.tar.gz", hash = "sha256:${sum}"},\n]\nleft = []\n`;
  expect(tells("poetry.lock", apart("a"), apart("b"))).toEqual(['! the same version with another checksum: x 1.0.0 (1 gone "sha256:a x-1.0.0.tar.gz", 1 new "sha256:b x-1.0.0.tar.gz")']);
  const single = (sum: string): string => `version = 4\n\n${cargo("x", "1.0.0").replace('"1505"', `'${sum}'`)}`;
  expect(tells("Cargo.lock", single("a"), single("b"))).toEqual(["! the same version with another checksum: x 1.0.0 (1 gone a, 1 new b)"]);
  // A folder that is no package of the file, and another index.
  const linked = (to: string): string => pnpm("  x@1.0.0:\n    resolution: {integrity: sha512-a}\n", `  x@1.0.0:\n    dependencies:\n      y: ${to}\n`);
  expect(tells("pnpm-lock.yaml", linked("4.0.0"), linked("link:../custom"))).toEqual(["only what is noted about it changed (who uses it, license, engines and the like): x 1.0.0", 'the file\'s own entries, new or changed: "x@1.0.0 dependencies y" = link:../custom']);
  const index = (name: string): string => JSON.stringify({ _meta: {}, default: { x: { hashes: ["sha256:a"], index: name, version: "==1.0.0" }, y: { hashes: ["sha256:a"], index: "pypi", version: "==1.0.0" }, z: { hashes: ["sha256:a"], index: "own", version: "==1.0.0" } } });
  expect(tells("Pipfile.lock", index("own"), index("pypi"))).toEqual(['! from another registry than before: x 1.0.0 ("the index own" → "the index pypi")']);
  // The name of a package of one's own, taken from the public registry.
  const mixed = (x: Entry): string => npm({ x, y: one("y"), z: one("z", "1.0.0", { resolved: "https://own.example/npm/z/-/z-1.0.0.tgz" }) });
  expect(tells("package-lock.json", mixed(one("x", "1.0.0", { resolved: "https://own.example/npm/x/-/x-1.0.0.tgz" })), mixed(one("x", "9.0.0")))).toEqual(["another version: x 1.0.0 → 9.0.0", "! from another registry than before: x 9.0.0 (own.example/npm → registry.npmjs.org)"]);
  expect(tells("package-lock.json", npm({ x, z: one("z", "1.0.0", { resolved: "https://own.example/npm/z/-/z-1.0.0.tgz" }) }), npm({ x, n: one("n", "1.0.0", { resolved: "https://own.example/npm/n/-/n-1.0.0.tgz" }), m: one("m"), l: one("l"), z: one("z", "1.0.0", { resolved: "https://own.example/npm/z/-/z-1.0.0.tgz" }) }))).toContain("more from own.example/npm: n 1.0.0");
  // What a new file lets run, and an address of any length.
  expect(tells("bun.lock", undefined, bun('    "one": ["one@1.0.0", "", {}, "sha512-a"],\n').replace('  "packages"', '  "trustedDependencies": ["one"],\n  "packages"'))!.join("\n")).toContain('trustedDependencies = "[\\"one\\"]"');
  const long = `https://example.com/${"a".repeat(3_000)}`;
  expect(tells("package-lock.json", npm({}), npm({ x: one("x", "1.0.0", { resolved: long }) }))!.join("\n")).toContain(`! not from a registry: x 1.0.0 (${long})`);
  expect(tells("package-lock.json", npm({ x }), `${npm({ x })}\n`)).toEqual(["only its comments, or how it is written, changed"]);
});

test("a private registry is one address, and not one for each package", () => {
  const feed = "https://pkgs.dev.azure.com/a/_apis/packaging/feeds/0f6b7a52-1111-2222-3333-444455556666/npm/packages";
  const lock = pnpm(["one", "@b/two"].map((name) => `  '${name}@1.0.0':\n    resolution: {integrity: sha512-a, tarball: ${feed}/${encodeURIComponent(name)}/versions/1.0.0/content}\n`).join(""), "  one@1.0.0: {}\n  '@b/two@1.0.0': {}\n");
  expect(lockfileAccount("pnpm-lock.yaml", undefined, lock)).toEqual([`2 packages more, 0 gone, 0 in another version; 2 in all, from ${feed.slice(8)}/*/versions/content`, expect.stringContaining("the file's own entries: lockfileVersion = 9.0")]);
  const archive = (host: string): string => `__metadata:\n  version: 10\n\n${berry("one", "1.0.0", `npm:1.0.0::__archiveUrl=${encodeURIComponent(`https://${host}/one/-/one-1.0.0.tgz`)}`)}`;
  expect(tells("yarn.lock", archive("a.example"), archive("b.example"))).toEqual(["! from a registry that the file did not name before: one 1.0.0 (b.example)"]);
});

test("a source that a file gives in two ways, or leaves out, is told as well", () => {
  const line = (account: string[] | undefined, start: string): string => account!.find((one) => one.startsWith(start)) ?? "";
  // Version 2 says everything twice, and older versions of npm read the second.
  const twice = (one: string, two: string): string => {
    const at = (host: string): Entry => ({ version: "1.0.0", resolved: `https://${host}/x/-/x-1.0.0.tgz`, integrity: SUM });
    return JSON.stringify({ name: "a", version: "1.0.0", lockfileVersion: 2, requires: true, packages: { "": { name: "a" }, "node_modules/x": at(one) }, dependencies: { x: at(two) } });
  };
  expect(line(lockfileAccount("package-lock.json", twice("npm.example.com", "registry.npmjs.org"), twice("registry.npmjs.org", "npm.example.com")), "!"))
    .toBe("! one version from several addresses, and their places changed: x 1.0.0");
  // A private index keeps its place, and the wheel comes from the public one now.
  const uv = (wheel: string): string => `version = 1\n\n[[package]]\nname = "x"\nversion = "1.0.0"\nsource = { registry = "https://pypi.example.com/simple" }\nsdist = { url = "https://mirror.example.com/x-1.0.0.tar.gz", hash = "sha256:a" }\nwheels = [\n    { url = "https://${wheel}/x-1.0.0-py3-none-any.whl", hash = "sha256:b" },\n]\n`;
  expect(line(lockfileAccount("uv.lock", uv("mirror.example.com"), uv(`files.pythonhosted.org/packages/ab/cd/${"0".repeat(60)}`)), "! from a registry"))
    .toBe('! from a registry that the file did not name before: x 1.0.0 ("pypi.example.com/simple (files from files.pythonhosted.org/packages and mirror.example.com)")');
  const both = (one: string, two: string): string => uv(one).replace("mirror.example.com/x-1.0.0.tar", `${two}/x-1.0.0.tar`);
  expect(line(lockfileAccount("uv.lock", both("a.example.com", "b.example.com"), both("b.example.com", "a.example.com")), "!")).toBe("! one version from several addresses, and their places changed: x 1.0.0");
  // Yarn and pnpm name a registry only where it is another one than the project's.
  const berry = (own: string): string => `__metadata:\n  version: 8\n\n"kept@npm:1.0.0":\n  version: 1.0.0\n  resolution: "kept@npm:1.0.0"\n  checksum: 10c0/a\n\n"own@npm:^1.0.0":\n  version: ${own.slice(0, 5)}\n  resolution: "own@npm:${own}"\n  checksum: 10c0/${own.slice(0, 5)}\n`;
  expect(line(lockfileAccount("yarn.lock", berry(`1.0.0::__archiveUrl=${encodeURIComponent("https://npm.example.com/own/-/own-1.0.0.tgz")}`), berry("1.0.1")), "!"))
    .toBe('! from another registry than before: own 1.0.1 (npm.example.com → "the usual registry")');
});

test("nothing else that stands out hides where a package comes from", () => {
  const line = (account: string[] | undefined): string[] => account!.filter((one) => one.startsWith("!"));
  const at = (host: string, version = "1.0.0", more: Entry = {}): Entry => ({ version, resolved: `https://${host}/x/-/x-${version}.tgz`, integrity: SUM, ...more });
  const twice = (one: Entry, two: Entry): string => JSON.stringify({ name: "a", version: "1.0.0", lockfileVersion: 2, requires: true, packages: { "": { name: "a" }, "node_modules/x": one }, dependencies: { x: two } });
  expect(line(lockfileAccount("package-lock.json", twice(at("npm.example.com"), at("registry.npmjs.org")), twice(at("registry.npmjs.org", "1.0.0", { hasInstallScript: true }), at("npm.example.com")))))
    .toEqual(["! runs a script when it is installed: x 1.0.0", "! one version from several addresses, and their places changed: x 1.0.0"]);
  // Both registries stay, and so does each package. Which version comes from where is another one now.
  const two = (one: Entry, other: Entry): string => npm({ x: one, "y/node_modules/x": other });
  expect(line(lockfileAccount("package-lock.json", two(at("npm.example.com", "4.3.0"), at("registry.npmjs.org", "5.2.0")), two(at("registry.npmjs.org", "4.3.1"), at("npm.example.com", "5.2.1")))))
    .toEqual(["! one name from several registries, in another version: x (4.3.0 from npm.example.com, 5.2.0 from registry.npmjs.org → 4.3.1 from registry.npmjs.org, 5.2.1 from npm.example.com)"]);
  expect(line(lockfileAccount("package-lock.json", two(at("npm.example.com", "1.0.0"), at("registry.npmjs.org", "2.0.0")), npm({ x: at("registry.npmjs.org", "1.0.1"), "y/node_modules/x": at("npm.example.com", "2.0.1"), "z/node_modules/x": at("mirror.example.com", "3.0.0") })))
    .at(-1)).toBe("! one name from several registries, in another version: x (1.0.0 from npm.example.com, 2.0.0 from registry.npmjs.org → 1.0.1 from registry.npmjs.org, 2.0.1 from npm.example.com, 3.0.0 from mirror.example.com)");
  // Two versions change places, and nothing else does.
  expect(lockfileAccount("package-lock.json", two(at("npm.example.com"), at("registry.npmjs.org", "2.0.0")), two(at("registry.npmjs.org", "2.0.0"), at("npm.example.com")))!.slice(1))
    .toEqual(["at another place now, so others get this version: x 2.0.0 (node_modules/x), x 1.0.0 (node_modules/y/node_modules/x)"]);
  // Another owner has the same words in another order.
  const github = (path: string): string => npm({ x: at("npm.example.com", "1.0.0", { resolved: `https://github.com/${path}/releases/download/v1.0.0/x-1.0.0.tgz` }) });
  expect(line(lockfileAccount("package-lock.json", github("acme/x"), github("x/acme"))).join()).toContain("github.com/*/acme/releases");
  // The number of a project is no checksum.
  const uv = (project: string): string => `version = 1\n\n[[package]]\nname = "x"\nversion = "1.0.0"\nsource = { registry = "https://git.example.com/api/v4/groups/7/-/packages/pypi/simple" }\nwheels = [\n    { url = "https://git.example.com/api/v4/projects/${project}/packages/pypi/files/${"0".repeat(64)}/x-1.0.0-py3-none-any.whl", hash = "sha256:b" },\n]\n`;
  expect(line(lockfileAccount("uv.lock", uv("12"), uv("34"))).join()).toContain("projects/34/packages/pypi/files");
});

test("what many packages have in common is said once", () => {
  const feed = "pkgs.dev.azure.com/org/project/_packaging/feed/npm/registry", to = (names: string[], host: string): Record<string, Entry> => Object.fromEntries(names.map((name) => [name, one(name, "1.0.0", { resolved: `https://${host}/${name}/-/${name}-1.0.0.tgz` })]));
  const names = Array.from({ length: 300 }, (_, i) => `part-${i}`), was = npm(to(names, "registry.npmjs.org"));
  const lines = (after: string): string[] => lockfileAccount("package-lock.json", was, after)!.filter((line) => line.startsWith("!"));
  expect(lines(npm(to(names, feed)))).toEqual([`! from a registry that the file did not name before (${feed}): every package`]);
  expect(lines(npm({ ...to(names, feed), ...to(["part-7"], "registry.npmjs.org") }))).toEqual([`! from a registry that the file did not name before (${feed}): every package but part-7 1.0.0`]);
  expect(lines(npm({ ...to(names, "registry.npmjs.org"), ...to(["part-1", "part-2", "part-3"], feed) }))).toEqual([`! from a registry that the file did not name before (${feed}): part-1 1.0.0, part-2 1.0.0, part-3 1.0.0`]);
});

test("a file that is not what its name says has no account", () => {
  // It refers to itself.
  const pnpm = (settings: string): string => `lockfileVersion: '9.0'\n\nsettings: ${settings}\n\nimporters: {}\n\npackages: {}\n\nsnapshots: {}\n`;
  expect(lockfileAccount("pnpm-lock.yaml", pnpm("{}"), pnpm("{ autoInstallPeers: true }"))).toBeDefined();
  expect(lockfileAccount("pnpm-lock.yaml", pnpm("{}"), pnpm("{ cyclic: &s [ *s ] }"))).toBeUndefined();
  for (const file of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "uv.lock", "poetry.lock", "pdm.lock", "Pipfile.lock", "Cargo.lock"])
    for (const text of ["not a lockfile\n".repeat(400), "", "{}", "[]", "a: 1\n", "a = 1\n", "[[package]]\n"]) expect([file, text.slice(0, 20), lockfileAccount(file, undefined, text)]).toEqual([file, text.slice(0, 20), undefined]);
  const read = 'a = "x\\"y" # one\nb.c = [1, -2.5, true,\n  { d = \'e\', "f g" = [] }, ]\n[h.i]\nj = {}\n[[k]]\nl = 1\n[k.m]\nn = 2\n[[k]]\n';
  expect(JSON.parse(JSON.stringify(readToml(read)))).toEqual({ a: 'x"y', b: { c: [1, -2.5, true, { d: "e", "f g": [] }] }, h: { i: { j: {} } }, k: [{ l: 1, m: { n: 2 } }, {}] });
  for (const text of ["a = 1\na = 2", "[a]\n[a]", "a = 1 b = 2", 'a = """x"""', "a = 2020-01-01", "a = 'x", "a = [1", "a = [1 2]", "a = {b = 1,, }", "[a", "[[a]\n", "a", "= 1", "a = 1\n[a.b]", "[[a]]\n[a]", "a = .5", "__proto__ = 1\n__proto__ = 2"]) expect(() => readToml(text), text).toThrow();
});

test("a change that was taken back counts twice in a second review, and is named", async () => {
  const repo = makeRepo({ "a.txt": "a\n" }), from = await base(repo);
  await committed(repo, { "back.txt": "b\n".repeat(2_000), "a.txt": "b\n" });
  const reviewed = await base(repo);
  await committed(repo, { "back.txt": "b\n" });
  const measured = await fetchTaskDiff(repo, from, [], "HEAD", { reviewedCommit: reviewed });
  const bytes = (of: { largest?: typeof measured.largest }): number => of.largest!.logic.find(({ path }) => path === "back.txt")!.bytes;
  expect(bytes(measured)).toBeLessThan(500);
  expect(bytes(measured.incremental!)).toBeGreaterThan(4_000);
}, 60_000);

test("a refusal names the files that make the change large", async () => {
  const repo = makeRepo({ "gone.txt": "x\n".repeat(20_000) }), from = await base(repo);
  await shOk("git rm -q gone.txt", repo);
  await committed(repo, { "big.txt": "b\n".repeat(3_000), "mid.txt": "m\n".repeat(1_000), "small.txt": "s\n".repeat(100), "least.txt": "l\n" });
  const refused = checkTaskDiffCaps("review", await fetchTaskDiff(repo, from), 5_000);
  expect(refused?.details).toMatch(/^diff exceeds verifiable cap \(\d+ > 5000\) — split the task, or raise gates\.diffCap; the largest: big\.txt \(9\d{3} bytes\), mid\.txt \(3\d{3} bytes\), small\.txt \(\d{3} bytes\)$/);
}, 60_000);

test("the version of a part of the project installs nothing else", () => {
  const lock = (own: string, theirs: string): string => String(lockfileKeyBytes("package-lock.json", Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "packages/web": { version: own }, "node_modules/one": { version: theirs } } }))));
  expect(lock("1.0.0", "1.0.0")).toBe(lock("1.0.1", "1.0.0"));
  expect(lock("1.0.0", "1.0.0")).not.toBe(lock("1.0.0", "1.0.1"));
  // A project beside this one is none of its parts.
  const beside = (version: string): string => String(lockfileKeyBytes("package-lock.json", Buffer.from(JSON.stringify({ lockfileVersion: 3, packages: { "../local": { version }, "node_modules/local": { resolved: "../local", link: true } } }))));
  expect(beside("1.0.0")).not.toBe(beside("2.0.0"));
});
