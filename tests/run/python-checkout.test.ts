import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { verify } from "../../src/cli/commands/verify.js";
import type { GateResult } from "../../src/gates/types.js";
import { pythonWorktreeExport, sh } from "../../src/run/git.js";
import { PYTHON_START } from "../../src/run/python-checkout.js";
import { COMMIT, makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// Queue row 646: "pip install -e ." writes the path of the main checkout into the environment. In a task's worktree Python then imported the
// main checkout's code, so a worker's change was never tested, and at the merge-base `verify` ran the branch's code.
const python = ["python3", "python"].find((name) => spawnSync(name, ["-c", "import venv, sys; sys.exit(sys.version_info < (3, 7))"]).status === 0);

const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
function put(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
}

/** A project, an environment of its own in .venv, and a worktree of it. `installed` writes what an installer leaves in site-packages. */
function project(files: Record<string, string>, installed: (repo: string) => Record<string, string>, inside = false) {
  const repo = realpathSync(makeRepo({ ".gitignore": ".venv/\n*_version.py\n__pycache__/\n.tickmarkr/\n", ...files }));
  execFileSync(python!, ["-m", "venv", "--without-pip", ".venv"], { cwd: repo });
  const lib = join(repo, ".venv/lib"), site = join(lib, readdirSync(lib)[0]!, "site-packages");
  put(site, installed(repo));
  const worktree = inside ? join(repo, ".tickmarkr/worktrees.noindex/task") : join(realpathSync(makeTestTempDir("python-worktree-")), "task");
  git(repo, "worktree", "add", "-q", "-b", "task", worktree);
  const run = async (code: string, cwd = worktree, env: NodeJS.ProcessEnv = process.env) => {
    const r = await sh(`'${join(repo, ".venv/bin/python")}' -c "${code}"`, cwd, 60_000, { env });
    return `${r.stdout}${r.stderr}`.trim();
  };
  return { repo, worktree, site, run };
}
const pth = (...dirs: string[]) => (repo: string) => ({ "__editable__.pkg.pth": dirs.map((dir) => join(repo, dir)).join("\n") + "\n" });

beforeEach(() => { vi.stubEnv("PYTHONDONTWRITEBYTECODE", "1"); vi.stubEnv("PYTHONPATH", undefined); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe.skipIf(!python)("Python takes the code of the worktree it runs in", () => {
  test("where the installer wrote a path, for a src folder and for the project's own folder", async () => {
    // The worktree of a run stands inside the main checkout.
    for (const [dir, inside] of [["src", false], [".", false], ["src", true], [".", true]] as const) {
      const p = project({ [join(dir, "pkg/__init__.py")]: "where = 'main'\n" }, pth(dir), inside);
      put(p.worktree, { [join(dir, "pkg/__init__.py")]: "where = 'worktree'\n" });
      const code = "import sys; sys.path.remove(''); import pkg; print(pkg.where)"; // as pytest starts, without the current folder
      expect(await p.run(code), dir).toBe("worktree");
      expect(await p.run(code, p.repo), dir).toBe("main");
      // What a worker deletes is gone.
      rmSync(join(p.worktree, dir, "pkg"), { recursive: true });
      expect(await p.run(code), dir).toContain("No module named 'pkg'");
    }
  }, 120_000);

  test("where setuptools or the editables package wrote a finder", async () => {
    const setuptools = (repo: string) => ({ "__editable___pkg_finder.py": `import sys
from importlib.util import spec_from_file_location
from pathlib import Path
MAPPING = {'pkg': ${JSON.stringify(join(repo, "lib/code"))}}
NAMESPACES = {'space': [${JSON.stringify(join(repo, "lib/space"))}]}
class _EditableFinder:
    @classmethod
    def find_spec(cls, fullname, path=None, target=None):
        for name, place in MAPPING.items():
            if fullname == name:
                return spec_from_file_location(fullname, Path(place, '__init__.py'))
def install():
    sys.meta_path.append(_EditableFinder)
`, "__editable__.pkg.pth": "import __editable___pkg_finder; __editable___pkg_finder.install()\n" });
    const a = project({ "lib/code/__init__.py": "where = 'main'\n" }, setuptools);
    put(a.worktree, { "lib/code/__init__.py": "where = 'worktree'\n" });
    expect(await a.run("import pkg, __editable___pkg_finder as f; print(pkg.where, f.NAMESPACES['space'][0])")).toBe(`worktree ${join(realpathSync(a.worktree), "lib/space")}`);

    const editables = (repo: string) => ({ "_editable_impl_pkg.py": `import sys
from importlib.util import spec_from_file_location
class RedirectingFinder(object):
    _redirections = {'pkg': ${JSON.stringify(join(repo, "lib/code/__init__.py"))}}
    @classmethod
    def find_spec(cls, fullname, path=None, target=None):
        if path is None and fullname in cls._redirections:
            return spec_from_file_location(fullname, cls._redirections[fullname])
sys.meta_path.append(RedirectingFinder)
`, "pkg.pth": "import _editable_impl_pkg\n" });
    const b = project({ "lib/code/__init__.py": "where = 'main'\n" }, editables);
    put(b.worktree, { "lib/code/__init__.py": "where = 'worktree'\n" });
    expect(await b.run("import pkg; print(pkg.where)")).toBe("worktree");
  }, 120_000);

  test("what a build left in the main checkout is found, and a file that Git knows never comes from there", async () => {
    const p = project({ "src/pkg/__init__.py": "from pkg._version import version\nwhere = 'main'\n", "src/pkg/old.py": "x = 1\n" }, pth("src"));
    put(p.repo, { "src/pkg/_version.py": "version = '1.2.3'\n" });
    put(p.worktree, { "src/pkg/__init__.py": "from pkg._version import version\nwhere = 'worktree'\n" });
    rmSync(join(p.worktree, "src/pkg/old.py"));
    expect(await p.run("import pkg; print(pkg.where, pkg.version)")).toBe("worktree 1.2.3");
    expect(await p.run("import pkg.old")).toContain("No module named 'pkg.old'");
    put(p.worktree, { "src/pkg/_version.py": "version = '2.0.0'\n" });
    expect(await p.run("import pkg; print(pkg.version)")).toBe("2.0.0");
  }, 120_000);

  test("everything else of the environment stays as it is", async () => {
    const p = project({ "src/pkg/__init__.py": "" }, (repo) => ({ ...pth("src")(repo), "third.py": "where = 'environment'\n" }));
    const more = realpathSync(makeTestTempDir("python-more-"));
    // Its own start file adds the main checkout once more, and something that no path can be. (Python 3.9 itself fails on bytes there.)
    put(more, { "extra.py": "where = 'PYTHONPATH'\n", "sitecustomize.py": `import builtins, sys; builtins.own = 'kept'; sys.path[0:0] = [${JSON.stringify(join(p.repo, "src"))}, None]\n` });
    const env = { ...process.env, PYTHONPATH: [more, join(p.repo, "src")].join(delimiter) };
    expect(await p.run("import sys, extra, third; print(own, extra.where, third.where, sys.path.count(" + JSON.stringify(join(realpathSync(p.worktree), "src")).replaceAll('"', "'") + "), any('fixtures' in str(x) for x in sys.path))", p.worktree, env))
      .toBe("kept PYTHONPATH environment 1 False");
    // The main checkout, a project without Python and a folder outside of Git get no variable at all.
    const seen = "echo \"[$TICKMARKR_PYTHON_CHECKOUT$PYTHONPATH]\"";
    expect((await sh(seen, p.repo)).stdout.trim()).toBe("[]");
    const plain = makeRepo({ "a.txt": "a\n" }), linked = join(makeTestTempDir("plain-worktree-"), "task");
    git(plain, "worktree", "add", "-q", "-b", "task", linked);
    expect((await sh(seen, linked)).stdout.trim()).toBe("[]");
    expect(pythonWorktreeExport(linked)).toBe("");
    // Its first Python file changes that. An empty entry is the current folder, and stays.
    put(linked, { "a.py": "" });
    git(linked, "add", "a.py");
    expect((await sh("echo \"$PYTHONPATH\"", linked, 60_000, { env: { ...process.env, PYTHONPATH: ":/opt/lib:" } })).stdout.trim()).toBe(`${PYTHON_START}::/opt/lib:`);
    expect(pythonWorktreeExport(makeTestTempDir("no-repo-"))).toBe("");
  }, 120_000);

  test("a worker's own shell gets the same, before a PYTHONPATH that its start files set", async () => {
    const p = project({ "src/pkg/__init__.py": "where = 'main'\n" }, pth("src"));
    put(p.worktree, { "src/pkg/__init__.py": "where = 'worktree'\n" });
    const shell = (before: string) => execFileSync("bash", ["-c", `${before}${pythonWorktreeExport(p.worktree)}; echo "$PYTHONPATH"; '${join(p.repo, ".venv/bin/python")}' -c 'import pkg; print(pkg.where)'`], { cwd: p.worktree, encoding: "utf8" });
    expect(shell("")).toBe(`${PYTHON_START}\nworktree\n`);
    expect(shell("export PYTHONPATH=/own; ")).toBe(`${PYTHON_START}:/own\nworktree\n`);
  }, 60_000);

  test("verify runs the merge-base with the code of the merge-base", async () => {
    vi.stubEnv("TMPDIR", realpathSync(makeTestTempDir("python-verify-")));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const p = project({ "src/pkg/__init__.py": "def add(a, b): return a + b\n",
      "tests/check.py": "from pkg import add\nif add(1, 2) != 3:\n    print('FAIL adds')\n    raise SystemExit(1)\n",
      ".tickmarkr/config.yaml": "" }, pth("src"));
    put(p.repo, { ".tickmarkr/config.yaml": `gates:\n  test: "'${join(p.repo, ".venv/bin/python")}' tests/check.py"\n` });
    git(p.repo, "checkout", "-qb", "feature");
    put(p.repo, { "src/pkg/__init__.py": "def add(a, b): return a - b\n" });
    execFileSync("sh", ["-c", `${COMMIT} break`], { cwd: p.repo });
    const result = await verify(["--no-review", "--json"], p.repo);
    const row = (JSON.parse(result.out) as { results: GateResult[] }).results.find((r) => r.gate === "test")!;
    expect({ code: result.code, pass: row.pass, named: row.details.includes("FAIL adds") }).toEqual({ code: 2, pass: false, named: true });
    expect(existsSync(join(p.repo, ".venv"))).toBe(true);
  }, 120_000);
});
