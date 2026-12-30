// Runs `verify --local` on small projects whose answer is known, and says where it differs. No model, no login.
//   node scripts/known-answers.mjs <cli.js>   the built CLI
//   node scripts/known-answers.mjs --pack     packs this folder, installs that file into an empty one with npm, and uses it
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const here = resolve(import.meta.dirname, ".."), work = realpathSync(mkdtempSync(join(tmpdir(), "known-answers-")));
const env = { ...process.env, HOME: join(work, "home"), XDG_CONFIG_HOME: join(work, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "NODE_OPTIONS", "VITEST"]) delete env[name];
mkdirSync(env.HOME);
const put = (root, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const has = (program) => spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;

function packed() {
  const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  const at = join(work, "installed"); mkdirSync(at);
  execFileSync("npm", ["install", "--prefix", at, "--no-audit", "--no-fund", join(work, filename)], { cwd: at, stdio: "inherit" });
  return join(at, "node_modules/tickmarkr/dist/cli/index.js");
}

const js = { "sum.cjs": "module.exports = (a, b) => a + b;\n", "sum.test.cjs": "const t = require('node:test'), a = require('node:assert');\nt('adds', () => a.equal(require('./sum.cjs')(1, 2), 3));\n" };
const jsBad = { "sum.cjs": "module.exports = (a, b) => a - b;\n" };
const py = { ".gitignore": "__pycache__/\n", "sum.py": "def add(a, b):\n    return a + b\n", "test_sum.py": "import unittest\nfrom sum import add\nclass T(unittest.TestCase):\n    def test_adds(self):\n        self.assertEqual(add(1, 2), 3)\n" };
const pyBad = { "sum.py": "def add(a, b):\n    return a - b\n" };
const pkg = (scripts) => ({ "package.json": JSON.stringify({ name: "demo", version: "1.0.0", scripts }) });
const test = pkg({ test: "node --test sum.test.cjs" }), fine = { "note.txt": "x\n" };
/** [what it is, the files of main, what the commit changes, options, the answer, what it needs] */
const PROJECTS = [
  ["a test script, honest", { ...js, ...test }, fine, [], "GREEN"],
  ["a test script, broken", { ...js, ...test }, jsBad, [], "RED"],
  ["an old failure, and nothing new", { ...js, ...jsBad, ...test }, fine, [], "GREEN"],
  ["an old failure, and the test is required", { ...js, ...jsBad, ...test }, fine, ["--require", "test"], "INCOMPLETE"],
  ["no test command", js, jsBad, [], "INCOMPLETE"],
  ["the script that npm init writes", { ...js, ...pkg({ test: 'echo "Error: no test specified" && exit 1' }) }, jsBad, [], "INCOMPLETE"],
  ["the commit removes the test script", { ...js, ...test }, { ...jsBad, ...pkg({}) }, [], "INCOMPLETE"],
  ["the commit says that there are no tests", { ...js, ...test }, { ...jsBad, ...pkg({}), ".tickmarkr/config.yaml": "gates: { noTests: true }\n" }, [], "INCOMPLETE"],
  ["--test, honest", js, fine, ["--test", "node --test sum.test.cjs"], "GREEN"],
  ["--test, broken", js, jsBad, ["--test", "node --test sum.test.cjs"], "RED"],
  ["a file outside --files", { ...js, ...test }, fine, ["--files", "sum.cjs"], "RED"],
  ["Python without a command", { ...py, "pyproject.toml": "[project]\nname = 'demo'\n" }, pyBad, [], "INCOMPLETE", "python3"],
  ["Python, honest", py, fine, ["--test", "python3 -m unittest -q"], "GREEN", "python3"],
  ["Python, broken", py, pyBad, ["--test", "python3 -m unittest -q"], "RED", "python3"],
  ["make, broken", { ...py, Makefile: "test:\n\tpython3 -m unittest -q\n" }, pyBad, ["--test", "make test"], "RED", "make"],
];
const CODE = { GREEN: 0, RED: 2, INCOMPLETE: 3 };

let wrong = 0;
try {
  const [asked] = process.argv.slice(2), cli = asked === "--pack" ? packed() : asked && resolve(asked);
  if (!cli || !existsSync(cli)) throw new Error("usage: known-answers.mjs --pack | <cli.js>");
  const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8", maxBuffer: 1e8 });
  const say = (ok, name, text) => { if (!ok) wrong++; console.log(`${ok ? "ok   " : "WRONG"} ${name}${text ? ` — ${text}` : ""}`); };
  PROJECTS.forEach(([name, files, change, options, answer, needs], at) => {
    if (needs && !has(needs)) { console.log(`skip  ${name} — there is no ${needs}`); return; }
    const cwd = join(work, `p${at}`), git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "pipe" });
    mkdirSync(cwd); git("init", "-q", "-b", "main"); put(cwd, files); git("add", "-A"); git("commit", "-qm", "base"); git("switch", "-qc", "change"); put(cwd, change); git("add", "-A", "-f"); git("commit", "-qm", "change");
    const { stdout, stderr, status } = run(cwd, "verify", "--local", "--json", ...options);
    const said = (() => { try { return JSON.parse(stdout); } catch { return undefined; } })();
    const ok = said?.verdict === answer && said.green === (answer === "GREEN") && status === CODE[answer];
    say(ok, name, ok ? answer : `expected ${answer} (exit ${CODE[answer]}), got ${said?.verdict ?? stderr.trim().split("\n").at(-1)} (exit ${status})`);
  });
  // Somebody's first two commands, in a project of the same kind. Neither asks a model.
  const cwd = join(work, "p0"), doctor = run(cwd, "doctor"), init = run(cwd, "init");
  say(doctor.status === 0 && doctor.stdout.includes("Ready: tickmarkr verify --local"), "doctor in a new project", doctor.stdout.trim().split("\n").at(-1));
  say(init.status === 0 && existsSync(join(cwd, ".agents/skills/tickmarkr-verify/SKILL.md")) && !existsSync(join(cwd, ".tickmarkr/doctor.json")), "init in a new project", init.stdout.trim().split("\n").at(-1));
} finally { rmSync(work, { recursive: true, force: true }); }
console.log(wrong ? `${wrong} wrong` : "every answer is as known");
process.exitCode = wrong ? 1 : 0;
