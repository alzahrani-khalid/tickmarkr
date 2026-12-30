import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { shq } from "../../src/adapters/types.js";
import { verify } from "../../src/cli/commands/verify.js";
import { captureBaseline, compareToBaseline } from "../../src/gates/baseline.js";
import { evidenceGate } from "../../src/gates/evidence.js";
import { evaluateManifestedTest } from "../../src/gates/test-manifest.js";
import { runDaemon } from "../../src/run/daemon.js";
import { gitSync, worktreeLayoutContract } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { filesKeyOf, givenLocalFiles, giveLocalFiles, isGivenCopy, localFilesFinding, localFilesKey, localFilesOf, missingHere, modulesEnv, modulesExport, settingsFilesOf } from "../../src/run/local-files.js";
import { hidden, secretsInFile, secretsOf } from "../../src/run/local-secrets.js";
import { assertStoredFiles, checkoutChanges } from "../../src/run/scratch-owner.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

// v2.60.0, queue row 654. A test that reads an ignored `.env`, or the content of a submodule, failed in every worktree. At the base of
// `verify` it failed too, so what the change broke in it was called an old failure.
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const read = (...at: string[]): string => readFileSync(join(...at), "utf8");
const save = (repo: string): void => { git(repo, "add", "-A"); git(repo, "commit", "-qm", "more"); };
/** v3.0.0: a file goes to other checkouts when this names it. Here it names the settings, unless a test says otherwise. */
const NAMED = ".env\n.env.*\n.dev.vars\n.dev.vars.*\n", INCLUDE = { ".worktreeinclude": NAMED };
function project(files: Record<string, string>, ignored: Record<string, string>): string {
  const repo = realpathSync(makeRepo({ ...INCLUDE, ...files }));
  put(repo, ignored);
  return repo;
}
function checkout(repo: string): string {
  const dir = join(realpathSync(makeTestTempDir("files-")), "wt");
  git(repo, "worktree", "add", "-q", "--detach", dir);
  return dir;
}
const give = (repo: string, dir: string) => giveLocalFiles(repo, dir, gitSync);
const stored = (repo: string, dir: string): void => { const head = git(dir, "rev-parse", "HEAD"); assertStoredFiles(repo, dir, head, head); };
const library = (files: Record<string, string>): string => {
  const lib = makeTestTempDir("lib-");
  git(lib, "init", "-q", "-b", "main"); git(lib, "config", "user.email", "t@example.com"); git(lib, "config", "user.name", "t");
  put(lib, files); save(lib);
  return lib;
};

describe("the files that Git ignores", () => {
  const IGNORES = ".env\n.env.*\n!.env.example\n.dev.vars\nout/\nnode_modules\ncerts/\nlocal.json\n";
  test("nothing is copied that no person named, and it is masked and counted all the same", () => {
    const repo = realpathSync(makeRepo({ ".gitignore": IGNORES, "web/a.js": "x\n" }));
    put(repo, { ".env": `API_KEY=${"only-here-"}1234\n`, "web/.env.local": "WEB=1\n" });
    const dir = checkout(repo), key = localFilesKey(repo, gitSync);
    expect([localFilesOf(repo, gitSync), give(repo, dir), existsSync(join(dir, ".env"))]).toEqual([[], { files: [], modules: [] }, false]);
    expect(settingsFilesOf(repo, gitSync)).toEqual([".env", "web/.env.local"]);
    // A worker can open the one of the main checkout, and a check of `verify` runs in there.
    expect([repo, dir].map((at) => hidden({ stdout: "it is only-here-1234", stderr: "" }, at, gitSync).stdout)).toEqual(["it is [REDACTED-API_KEY]", "it is [REDACTED-API_KEY]"]);
    expect(localFilesFinding(repo, gitSync)).toEqual({ verdict: "pass", detail: ".env, web/.env.local stay in this checkout alone. If the tests need them, name them in `.worktreeinclude`" });
    put(repo, { ".env": "API_KEY=another-one-99\n" });
    expect(localFilesKey(repo, gitSync)).not.toBe(key);
    put(repo, { ".worktreeinclude": "/.env\n" });
    expect(give(repo, dir).files).toEqual([".env"]);
  });

  test("each checkout gets the settings of the main one, and gets them again when they change", () => {
    const repo = project({ ".gitignore": IGNORES, ".env.example": "KEY=\n", "web/a.js": "x\n" }, { ".env": "KEY=1\n", "web/.env.local": "WEB=1\n", ".dev.vars": "A=1\n", "out/.env": "OUT=1\n", "node_modules/a/.env": "N=1\n", ".tickmarkr/.env": "T=1\n", "local.json": "{}\n" });
    const dir = checkout(repo);
    expect(give(repo, dir)).toEqual({ files: [".dev.vars", ".env", "web/.env.local"], modules: [] });
    expect(read(dir, "web/.env.local")).toBe("WEB=1\n");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(checkoutChanges(repo, dir)).toEqual([]);
    stored(repo, dir);
    const key = filesKeyOf(dir, gitSync), main = localFilesKey(repo, gitSync);
    writeFileSync(join(repo, ".env"), "KEY=2\n");
    writeFileSync(join(dir, ".dev.vars"), "A=9\n");
    rmSync(join(repo, "web/.env.local"));
    // What a task or a test writes into a copy is not kept.
    expect(checkoutChanges(repo, dir)).toEqual([]);
    expect(give(repo, dir).files).toEqual([".dev.vars", ".env"]);
    expect([read(dir, ".env"), read(dir, ".dev.vars"), existsSync(join(dir, "web/.env.local"))]).toEqual(["KEY=2\n", "A=1\n", false]);
    expect(filesKeyOf(dir, gitSync)).not.toBe(key);
    expect(localFilesKey(repo, gitSync)).not.toBe(main);
    expect(read(repo, ".env")).toBe("KEY=2\n");
  });

  test("`.worktreeinclude` names more of them, and can take one out", () => {
    const repo = project({ ".gitignore": IGNORES, ".worktreeinclude": NAMED + "# what the tests need\ncerts/\nlocal.json\n!.dev.vars\nREADME.md\nnew.txt\n" }, { ".env": "KEY=1\n", ".dev.vars": "A=1\n", "certs/dev/a.pem": "x\n", "local.json": "{}\n", "out/b.js": "x\n", "new.txt": "not ignored\n" });
    const dir = checkout(repo);
    expect(give(repo, dir).files).toEqual([".env", "certs/dev/a.pem", "local.json"]);
    expect(checkoutChanges(repo, dir)).toEqual([]);
    stored(repo, dir);
    put(dir, { "certs/mine.pem": "x\n" });
    expect(checkoutChanges(repo, dir)).toEqual(["!! certs/"]);
  });

  test("settings in a folder that this commit has not got are for nobody", () => {
    const repo = project({ ".gitignore": IGNORES, ".worktreeinclude": NAMED + "certs/\n", "web/a.js": "x\n" }, { ".env": "KEY=1\n", "web/.env": "WEB=1\n", "certs/.env": "C=1\n", "out/.env": "OUT=1\n", "gone/.env": "G=1\n" }), dir = checkout(repo);
    expect(localFilesOf(repo, gitSync)).toEqual([".env", "certs/.env", "gone/.env", "out/.env", "web/.env"]);
    expect(give(repo, dir).files).toEqual([".env", "web/.env"]);
  });

  test("one that is taken out of the list goes, unless a task made it its own", () => {
    const repo = project({ ".gitignore": IGNORES }, { ".env": "KEY=1\n", ".dev.vars": "A=1\n", ".env.test": "T=1\n" }), dir = checkout(repo);
    expect(give(repo, dir).files).toEqual([".dev.vars", ".env", ".env.test"]);
    put(dir, { ".dev.vars": "A=2\n" });
    git(dir, "add", "-f", ".env.test"); git(dir, "commit", "-qm", "kept");
    put(repo, { ".worktreeinclude": "!.env\n!.dev.vars\n!.env.test\n" });
    give(repo, dir);
    expect([existsSync(join(dir, ".env")), read(dir, ".dev.vars"), read(dir, ".env.test")]).toEqual([false, "A=2\n", "T=1\n"]);
    expect([git(dir, "status", "--porcelain"), checkoutChanges(repo, dir)]).toEqual(["", []]);
  });

  test("a folder or a link in the place of a copy is the task's", () => {
    const repo = project({ ".gitignore": IGNORES }, { ".env": "KEY=1\n", ".dev.vars": "A=1\n" }), dir = checkout(repo);
    give(repo, dir);
    rmSync(join(dir, ".env")); put(dir, { ".env/mine.txt": "x\n" });
    rmSync(join(dir, ".dev.vars")); symlinkSync("elsewhere", join(dir, ".dev.vars"));
    expect([isGivenCopy(dir, ".env/"), isGivenCopy(dir, ".dev.vars")]).toEqual([false, false]);
    give(repo, dir);
    expect([read(dir, ".env/mine.txt"), read(dir, ".dev.vars")]).toEqual(["x\n", "A=1\n"]);
  });

  test("a worktree of the user's own is known by its own files", () => {
    const repo = project({ ".gitignore": IGNORES }, {}), dir = checkout(repo);
    expect(filesKeyOf(dir, gitSync)).toBeUndefined();
    put(dir, { ".env": "KEY=1\n" });
    expect(filesKeyOf(dir, gitSync)).toBe(localFilesKey(dir, gitSync));
    expect(filesKeyOf(dir, gitSync)).toMatch(/^[0-9a-f]{16}$/);
  });

  test("nothing where there is nothing to give", () => {
    const repo = project({ ".gitignore": IGNORES }, { "out/a.js": "x\n" }), dir = checkout(repo);
    expect(give(repo, dir)).toEqual({ files: [], modules: [] });
    expect([localFilesOf(repo, gitSync), localFilesKey(repo, gitSync), filesKeyOf(dir, gitSync), givenLocalFiles(dir)]).toEqual([[], undefined, undefined, { from: repo, files: [], modules: [] }]);
    expect(give(repo, repo)).toEqual({ files: [], modules: [] });
    expect(worktreeLayoutContract(dir)).not.toContain("Git ignores");
  });

  test("a file that the checkout does not ignore, or made itself, stays as it is", () => {
    const repo = project({ ".gitignore": IGNORES }, { ".env": "KEY=1\n", "web/.env": "WEB=1\n", ".env.test": "T=1\n" });
    const dir = checkout(repo);
    put(dir, { ".gitignore": ".env.test\n/.env\n", ".env.test": "MINE=1\n" });
    expect(give(repo, dir).files).toEqual([".env"]);
    expect([read(dir, ".env.test"), existsSync(join(dir, "web/.env"))]).toEqual(["MINE=1\n", false]);
  });

  test("nothing is written behind a link that a task made", () => {
    const repo = project({ ".gitignore": IGNORES }, { "web/.env": "WEB=1\n", ".env": "KEY=1\n" }), dir = checkout(repo), away = realpathSync(makeTestTempDir("away-"));
    put(away, { "victim": "x\n" });
    symlinkSync(away, join(dir, "web"));
    symlinkSync(join(away, "victim"), join(dir, ".env"));
    expect(give(repo, dir).files).toEqual([]);
    rmSync(join(dir, ".env"));
    expect(give(repo, dir).files).toEqual([".env"]);
    rmSync(join(dir, ".env"));
    symlinkSync(join(away, "victim"), join(dir, ".env"));
    expect(give(repo, dir).files).toEqual([".env"]);
    expect([read(away, "victim"), read(dir, ".env"), existsSync(join(away, ".env"))]).toEqual(["x\n", "KEY=1\n", false]);
  });

  describe("a commit with a secret of the main checkout is refused before a reviewer sees it", () => {
    const SECRET = "abcdefgh12345678", work = () => {
      const repo = project({ ".gitignore": IGNORES, "old.txt": "from the start: known-to-all-99\n" }, { ".env": `API_KEY=${SECRET}\nPORT=3000\nOLD_TOKEN=known-to-all-99\nSTORE=postgres://me:pw-only-here-1@localhost/app\n`, ".env.test": "" });
      const base = git(repo, "rev-parse", "HEAD"), dir = checkout(repo);
      give(repo, dir);
      const commit = (files: Record<string, string>, message = "work"): Promise<{ pass: boolean; details: string }> => { put(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-qm", message); return evidenceGate(dir, base); };
      return { repo, base, dir, commit };
    };
    test("the file itself, and it stays refused while it is in the history", async () => {
      const { repo, base, dir, commit } = work();
      git(dir, "add", "-f", ".env"); git(dir, "commit", "-qm", "with it");
      const refused = await evidenceGate(dir, base);
      expect(refused.pass).toBe(false);
      expect(refused.details).toMatch(/^\.env: the commits hold what is in a file of the main checkout that Git ignores \(.*\.env.*\)\. Take it out of every commit of this branch\./);
      expect(refused.details).not.toContain(SECRET);
      give(repo, dir);
      expect((await evidenceGate(dir, base)).pass).toBe(false);
      expect((await commit({ ".env": "API_KEY=for-tests-only\n" }))).toMatchObject({ pass: false, details: expect.stringContaining("because the history keeps it") });
      git(dir, "reset", "-q", "--soft", base); git(dir, "commit", "-qm", "again");
      expect((await evidenceGate(dir, base)).pass).toBe(true);
    });
    test.each([
      ["in a file that is no text", { "app.bin": `\0\x01\0${SECRET}\0` }, "work", "app.bin"],
      ["in another file", { "src/config.ts": `export const key = "${SECRET}";\n` }, "work", "src/config.ts"],
      ["a password out of an address", { "docker-compose.yml": "PASS: pw-only-here-1\n" }, "work", "docker-compose.yml"],
      ["in the message", { "a.txt": "x\n" }, `uses ${SECRET}`, "a commit message"],
    ])("%s", async (_name, files, message, where) => {
      const refused = await work().commit(files as Record<string, string>, message);
      expect(refused).toMatchObject({ pass: false, details: expect.stringContaining(`${where}: the commits hold`) });
      expect(refused.details).not.toMatch(/abcdefgh|pw-only/);
    });
    test("as JSON writes it, and where Git shows the numbers of lines", async () => {
      const repo = project({ ".gitignore": ".env\n" }, { ".env": `DB_PASSWORD='Q9!p"z5C7'\nAPI_KEY=${SECRET}\n` }), base = git(repo, "rev-parse", "HEAD"), dir = checkout(repo);
      git(repo, "config", "grep.lineNumber", "true"); give(repo, dir);
      put(dir, { "seed.json": JSON.stringify({ password: 'Q9!p"z5C7' }), "a.bin": `\0${SECRET}\0` }); git(dir, "add", "-A"); git(dir, "commit", "-qm", "work");
      const refused = await evidenceGate(dir, base);
      expect(refused).toMatchObject({ pass: false, details: expect.stringContaining("seed.json") });
      expect(refused.details).toContain("a.bin");
    });
    test("a file that is no text, and that the next commit takes out", async () => {
      const { dir, commit } = work();
      await commit({ "data.sqlite": `SQLite\0\x01${SECRET}\0`, "a.txt": "x\n" });
      rmSync(join(dir, "data.sqlite"));
      expect(await commit({ "b.txt": "x\n" })).toMatchObject({ pass: false, details: expect.stringContaining("data.sqlite: the commits hold") });
      expect(await work().commit({ "data.sqlite": "SQLite\0known-to-all-99\0" })).toMatchObject({ pass: true });
    });
    test("a key in PEM is one, but not the lines that each of them has", async () => {
      const key = "Ab1/".repeat(16), line = (word: string) => `-----${word} PRIVATE ${"KEY"}-----`, pem = (body: string) => `${line("BEGIN")}\n${body}\n${line("END")}\n`;
      const repo = project({ ".gitignore": "service-account.json\n", ".worktreeinclude": "service-account.json\n" }, { "service-account.json": JSON.stringify({ private_key: pem(key) }) }), base = git(repo, "rev-parse", "HEAD");
      const commit = async (files: Record<string, string>): Promise<{ pass: boolean; details: string }> => { const dir = checkout(repo); give(repo, dir); put(dir, files); git(dir, "add", "-A"); git(dir, "commit", "-qm", "work"); return evidenceGate(dir, base); };
      expect(await commit({ "test.pem": pem("Zz9/".repeat(16)), "a.bin": "x\0y\n\nz" })).toMatchObject({ pass: true });
      expect(secretsInFile(`KEY="${pem(key).trimEnd()}"\nPRIVATE_KEY="${pem(key).trimEnd()}"\n`)).toEqual([key]);
      expect(await commit({ "test.pem": pem(key) })).toMatchObject({ pass: false, details: expect.stringContaining("test.pem: the commits hold") });
      expect(await commit({ "a.bin": `x\0y${key}` })).toMatchObject({ pass: false, details: expect.stringContaining("a.bin: the commits hold") });
    });
    test("the copy that moved with its folder, where nothing ignores it", async () => {
      const repo = project({ ".gitignore": "/web/.env\n", "web/a.txt": "x\n" }, { "web/.env": `API_KEY=${SECRET}\n` }), base = git(repo, "rev-parse", "HEAD"), dir = checkout(repo);
      expect(give(repo, dir).files).toEqual(["web/.env"]);
      renameSync(join(dir, "web"), join(dir, "site")); git(dir, "add", "-A"); git(dir, "commit", "-qm", "moved");
      expect(give(repo, dir).files).toEqual([]);
      expect(await evidenceGate(dir, base)).toMatchObject({ pass: false, details: expect.stringContaining("site/.env: the commits hold") });
      expect(hidden({ stdout: `got ${SECRET}`, stderr: "" }, dir, gitSync).stdout).toBe("got [REDACTED-API_KEY]");
    });
    test("ordinary values, and one that the project had committed before, are none", async () => {
      expect(await work().commit({ "a.txt": "PORT=3000 on localhost, known-to-all-99\n" })).toMatchObject({ pass: true });
    });
  });
});

describe("which values are secrets", () => {
  test.each([
    ["by its name", "API_KEY=only-me-1234\nexport DB_PASSWORD='with space 12' # it\nauth.token: qwertz-1234", ["with space 12", "only-me-1234", "qwertz-1234"]],
    ["by its form", "HOOK=https://hooks.example.com/services/T0000/B0000/abcDEF123ghiJKL456mno789\nID=0123456789abcdef0123456789abcdef", ["0123456789abcdef0123456789abcdef", "abcDEF123ghiJKL456mno789"]],
    ["a password in an address, as it stands and as a program reads it", "DATABASE_URL=postgres://me:p%40ss-1234@db.example.com:5432/app", ["p%40ss-1234", "p@ss-1234"]],
    ["in JSON", '{\n  "client_secret": "only-me-1234",\n  "name": "demo"\n}', ["only-me-1234"]],
    ["one that looks like a host", "DB_PASSWORD=abc123.XyZ987\nADMIN_PASSWORD=20240131", ["abc123.XyZ987", "20240131"]],
    ["in one line of JSON", '{"client_email":"a@example.com","deep":[{"private_key":"only-me-1234"}],"port":"3000"}', ["only-me-1234"]],
    ["in .npmrc", "registry=https://registry.example.com/\n//registry.example.com/:_authToken=only-me-1234\n", ["only-me-1234"]],
    ["in .netrc", "machine example.com login me password only-me-1234\n", ["only-me-1234"]],
    ["a long one behind a short name", `TOKEN=${"0a1b2c3d".repeat(5)}\nSECRET=${"Ab1/".repeat(10)}Ab1=`, [`${"Ab1/".repeat(10)}Ab1=`, "0a1b2c3d".repeat(5)]],
    ["with a # in it, as each reader takes it", "DB_PASSWORD=alpha123-Beta#comment", ["alpha123-Beta#comment", "alpha123-Beta"]],
    ["of letters alone, in no order", "DB_PASSWORD=HkJmQpYwXz\nROOT_PASSWORD=HkJmQpZ", ["HkJmQpYwXz", "HkJmQpZ"]],
    ["a key in PEM", `-----BEGIN KEY-----\n${"Ab1/".repeat(16)}\n-----END KEY-----`, ["Ab1/".repeat(16)]],
  ])("%s", (_name, text, secrets) => { expect(secretsInFile(text)).toEqual(secrets); });
  test.each(["PORT=3000", "NODE_ENV=development", "AUTH_URL=http://localhost:3000/auth", "KEY_PATH=./certs/dev.pem", "SECRET_KEY=true", "AUTH_HOST=auth.example.com", "TOKEN_TTL=3600", "API_KEY=", "# API_KEY=only-me-1234", "SORT_KEY=createdAt", "AUTH_USER=me@example.com", "AUTH_HOST=localhost:3000", "API_KEY=${OTHER_KEY}", "DB_PASSWORD=postgres", "DB_PASSWORD=Changeme", "DB_PASSWORD=DEVELOPMENT", "TOKEN_FILE=/run/secrets/token"])("not: %s", (line) => { expect(secretsInFile(line)).toEqual([]); });
  test("Vitest's own configuration can print one, before any test runs", async () => {
    const repo = project({ ".gitignore": "node_modules\n.env\n", "package.json": '{ "type": "module" }\n', "a.test.js": "test('adds', () => {});\n", "vitest.config.js": "import { readFileSync } from 'node:fs';\nthrow new Error('no key: ' + readFileSync('.env', 'utf8'));\n" }, { ".env": "API_KEY=only-me-1234\n" });
    symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
    const red = await evaluateManifestedTest("vitest run --globals", repo, {});
    expect(red).toMatchObject({ pass: false, details: expect.stringContaining("no key: API_KEY=[REDACTED-API_KEY]") });
    expect(JSON.stringify(red)).not.toContain("only-me-1234");
  }, 60_000);
  test("they are taken out of what a check printed, also as JSON writes them", () => {
    const repo = project({ ".gitignore": ".env\n" }, { ".env": 'API_KEY=on"ly-me-1234\nPORT=3000\n' });
    expect(secretsOf(repo, gitSync)).toEqual([{ value: 'on"ly-me-1234', mask: "[REDACTED-API_KEY]" }]);
    expect(hidden({ stdout: 'key on"ly-me-1234 at 3000', stderr: '{"key":"on\\"ly-me-1234"}', code: 1 }, repo, gitSync)).toEqual({ stdout: "key [REDACTED-API_KEY] at 3000", stderr: '{"key":"[REDACTED-API_KEY]"}', code: 1 });
  });
  test("a very long one, and one that stands in the name of another", () => {
    const token = "Ab1-".repeat(12_000), repo = project({ ".gitignore": ".env\n" }, { ".env": `MY_long_1_KEY=${token}\nOTHER_KEY=long_1\n` });
    expect(hidden({ stdout: `a ${token} b long_1`, stderr: "" }, repo, gitSync).stdout).toBe("a [REDACTED-MY_long___KEY] b [REDACTED-OTHER_KEY]");
  });
  test("two of them stay two, so that a new failure is not taken for the old one", async () => {
    const said = (name: string) => `const text = require('node:fs').readFileSync('.env', 'utf8');\nconsole.error('Error: rejected ' + new RegExp('${name}=(.*)').exec(text)[1]);\nprocess.exit(1);\n`;
    const repo = project({ ".gitignore": ".env\n", "build.cjs": said("AUTH_CLIENT_ID") }, { ".env": "AUTH_CLIENT_ID=client-staging\nAUTH_ADMIN_ID=admin-staging\nS3_KEY1=first-key-1\nS3_KEY2=second-key-2\n" });
    expect(secretsOf(repo, gitSync).map(({ mask }) => mask).sort()).toEqual(["[REDACTED-AUTH_ADMIN_ID]", "[REDACTED-AUTH_CLIENT_ID]", "[REDACTED-S__KEY_-b]", "[REDACTED-S__KEY_]"]);
    const commands = { build: "node build.cjs" }, before = await captureBaseline(repo, commands), dir = checkout(repo);
    give(repo, dir);
    expect((await compareToBaseline(dir, commands, before, ["build"]))[0]).toMatchObject({ pass: true });
    put(dir, { "build.cjs": said("AUTH_ADMIN_ID") });
    const red = (await compareToBaseline(dir, commands, before, ["build"]))[0]!;
    expect(red.pass, red.details).toBe(false);
    expect(red.details).toContain("rejected [REDACTED-AUTH_ADMIN_ID]");
  }, 60_000);
  test("in a file that .worktreeinclude names, only a setting with the name of a secret holds one", () => {
    const repo = project({ ".gitignore": "conf.local.json\nids.json\n", ".worktreeinclude": "conf.local.json\nids.json\n" }, { "conf.local.json": '{ "db": { "DB_PASSWORD": "only-me-1234", "url": "postgres://me:also-me-1234@db.example.com/app" } }\n', "ids.json": `["0123456789abcdef0123456789abcdef"]\n` }), dir = checkout(repo);
    give(repo, dir);
    expect(secretsOf(dir, gitSync)).toEqual([{ value: "only-me-1234", mask: "[REDACTED-DB_PASSWORD]" }, { value: "also-me-1234", mask: "[REDACTED-url]" }]);
  });
});

describe("submodules", () => {
  function withModules(scripts: Record<string, string> = {}): string {
    const inner = library({ "deep.txt": "deep\n" }), lib = library({ "one.cjs": "exports.one = 1;\n", ".gitignore": "build/\n" });
    git(lib, "submodule", "--quiet", "add", inner, "inner"); save(lib);
    const repo = project({ "package.json": JSON.stringify({ name: "demo", scripts }) }, {});
    git(repo, "submodule", "--quiet", "add", lib, "libs/one"); git(repo, "submodule", "--quiet", "update", "--init", "--recursive"); save(repo);
    return repo;
  }

  test("each checkout gets their content as its commit names it, and Git sees no change", () => {
    const repo = withModules(), dir = checkout(repo);
    expect(give(repo, dir)).toEqual({ files: [], modules: ["libs/one", "libs/one/inner"] });
    expect([read(dir, "libs/one/one.cjs"), read(dir, "libs/one/inner/deep.txt")]).toEqual(["exports.one = 1;\n", "deep\n"]);
    expect(git(dir, "status", "--porcelain")).toBe("");
    git(dir, "add", "-A");
    expect(git(dir, "diff", "--cached", "--stat")).toBe("");
    expect([git(repo, "status", "--porcelain"), git(join(repo, "libs/one"), "status", "--porcelain")]).toEqual(["", ""]);
    stored(repo, dir);
    // What a build leaves there is no work of anybody. A change is, until it is given again.
    put(dir, { "libs/one/build/a.o": "x\n" });
    stored(repo, dir);
    put(dir, { "libs/one/one.cjs": "exports.one = 2;\n" });
    expect(() => stored(repo, dir)).toThrow("not completely preserved");
    give(repo, dir);
    expect(read(dir, "libs/one/one.cjs")).toBe("exports.one = 1;\n");
    stored(repo, dir);
    put(dir, { "libs/one/new.cjs": "x\n" });
    expect(() => stored(repo, dir)).toThrow("not completely preserved");
    expect(worktreeLayoutContract(dir)).toContain("libs/one, libs/one/inner: the content of Git submodules, made again before gates run. A change in there is not kept.");
  });

  test("another commit of the submodule gives its own content", () => {
    const repo = withModules(), before = checkout(repo), lib = join(repo, "libs/one");
    git(lib, "config", "user.email", "t@example.com"); git(lib, "config", "user.name", "t");
    put(lib, { "one.cjs": "exports.one = 2;\n", "two.cjs": "x\n" }); save(lib); save(repo);
    const after = checkout(repo);
    give(repo, before); give(repo, after);
    expect([read(before, "libs/one/one.cjs"), existsSync(join(before, "libs/one/two.cjs")), read(after, "libs/one/one.cjs")]).toEqual(["exports.one = 1;\n", false, "exports.one = 2;\n"]);
    git(before, "checkout", "-q", "--detach", git(repo, "rev-parse", "HEAD"));
    give(repo, before);
    expect([read(before, "libs/one/one.cjs"), existsSync(join(before, "libs/one/two.cjs"))]).toEqual(["exports.one = 2;\n", true]);
  });

  test("`doctor` says what a worktree gets, and which submodule is missing", () => {
    const repo = withModules();
    put(repo, { ".gitignore": ".env\n", ".env": "KEY=1\n" });
    expect(localFilesFinding(repo, gitSync)).toEqual({ verdict: "pass", detail: "each worktree of a run gets a copy of .env, which `.worktreeinclude` names; each worktree gets the content of libs/one" });
    git(repo, "submodule", "--quiet", "deinit", "-f", "--all"); rmSync(join(repo, ".env"));
    expect(localFilesFinding(repo, gitSync)).toEqual({ verdict: "warn", detail: "libs/one is a submodule that was not fetched here, so no worktree has it. Run `git submodule update --init --recursive`" });
    expect(localFilesFinding(project({ "a.txt": "x\n" }, {}), gitSync)).toBeUndefined();
  });

  test("a script of the project that fetches them finds them there", () => {
    const repo = withModules(), dir = checkout(repo);
    expect(modulesEnv(dir)).toEqual({});
    give(repo, dir);
    const env = { ...process.env, ...modulesEnv(dir, { GIT_CONFIG_COUNT: "1" }), GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "submodule.libs/one.update", GIT_CONFIG_VALUE_1: "none" });
    expect(modulesExport(dir)).toMatch(/^export GIT_CONFIG_COUNT='?\d+'?; export GIT_CONFIG_KEY_\d+='?submodule\.libs\/one\.update'?; export GIT_CONFIG_VALUE_\d+='?none'?$/);
    for (const words of [["--init"], ["--init", "--recursive"], ["--init", "--force"]]) expect(spawnSync("git", ["submodule", "update", ...words], { cwd: dir, env }).status).toBe(0);
    expect(read(dir, "libs/one/inner/deep.txt")).toBe("deep\n");
    stored(repo, dir);
  });

  test("one that was never fetched stays an empty folder", () => {
    const repo = withModules(), dir = checkout(repo);
    git(repo, "submodule", "--quiet", "deinit", "-f", "--all");
    expect(give(repo, dir).modules).toEqual([]);
    stored(repo, dir);
  });

  test("a link or a file that a task put in its place stays, and nothing is written behind it", () => {
    const repo = withModules(), away = realpathSync(makeTestTempDir("away-"));
    put(away, { "one.cjs": "mine\n", "other.txt": "mine\n" });
    const linked = checkout(repo), filed = checkout(repo), inner = checkout(repo);
    for (const dir of [linked, filed, inner]) give(repo, dir);
    rmSync(join(linked, "libs/one"), { recursive: true }); symlinkSync(away, join(linked, "libs/one"));
    rmSync(join(filed, "libs/one"), { recursive: true }); writeFileSync(join(filed, "libs/one"), "mine\n");
    rmSync(join(inner, "libs/one/inner"), { recursive: true }); symlinkSync(away, join(inner, "libs/one/inner"));
    expect([give(repo, linked).modules, give(repo, filed).modules, give(repo, inner).modules]).toEqual([[], [], ["libs/one", "libs/one/inner"]]);
    expect([read(away, "one.cjs"), read(away, "other.txt"), read(filed, "libs/one"), existsSync(join(away, "deep.txt"))]).toEqual(["mine\n", "mine\n", "mine\n", false]);
    for (const dir of [linked, filed]) expect(() => stored(repo, dir)).toThrow("not completely preserved");
    // Within a submodule it is a change like any other, and the content is made again.
    expect(read(inner, "libs/one/inner/deep.txt")).toBe("deep\n");
    stored(repo, inner);
  });

  test("what the user has staged in the submodule stays staged, also where Git gets no index of its own", () => {
    const repo = withModules(), dir = checkout(repo), lib = join(repo, "libs/one"), staged = () => git(lib, "diff", "--cached");
    put(lib, { "one.cjs": "exports.one = 5;\n" }); git(lib, "add", "one.cjs"); put(lib, { "one.cjs": "exports.one = 6;\n" });
    const before = staged();
    expect(before).toContain("exports.one = 5;");
    expect(giveLocalFiles(repo, dir, (cwd, args) => gitSync(cwd, args))).toEqual({ files: [], modules: [] });
    expect([staged(), readdirSync(join(dir, "libs/one"))]).toEqual([before, []]);
    expect(give(repo, dir).modules).toEqual(["libs/one", "libs/one/inner"]);
    expect([staged(), read(lib, "one.cjs"), read(dir, "libs/one/one.cjs")]).toEqual([before, "exports.one = 6;\n", "exports.one = 1;\n"]);
  });

  test("a file that a task put into one is not lost when its commit changes, nor content that it committed", () => {
    const repo = withModules(), dir = checkout(repo), lib = join(repo, "libs/one"), vendored = checkout(repo);
    give(repo, dir); give(repo, vendored);
    put(dir, { "libs/one/mine.txt": "mine\n" });
    git(lib, "config", "user.email", "t@example.com"); git(lib, "config", "user.name", "t");
    // What the next commit has as well is not written over.
    const other = checkout(repo), folder = checkout(repo), inFolder = checkout(repo);
    for (const [at, files] of [[other, { "libs/one/two.cjs": "mine\n" }], [folder, { "libs/one/z/mine.txt": "mine\n" }], [inFolder, { "libs/one/deep": "mine\n" }]] as const) { give(repo, at); put(at, files); }
    rmSync(join(lib, "one.cjs")); put(lib, { "two.cjs": "x\n", "z": "x\n", "deep/a.txt": "x\n" }); save(lib);
    const next = (at: string) => { git(at, "update-index", "--cacheinfo", `160000,${git(lib, "rev-parse", "HEAD")},libs/one`); git(at, "commit", "-qm", "next"); give(repo, at); };
    next(other); next(folder); next(inFolder);
    expect([read(folder, "libs/one/z/mine.txt"), read(inFolder, "libs/one/deep"), read(inFolder, "libs/one/one.cjs")]).toEqual(["mine\n", "mine\n", "exports.one = 1;\n"]);
    expect([read(other, "libs/one/two.cjs"), read(other, "libs/one/one.cjs")]).toEqual(["mine\n", "exports.one = 1;\n"]);
    expect(() => stored(repo, other)).toThrow("not completely preserved");
    next(dir);
    expect(readdirSync(join(dir, "libs/one")).sort()).toEqual([".gitignore", ".gitmodules", "deep", "inner", "mine.txt", "two.cjs", "z"]);
    expect(() => stored(repo, dir)).toThrow("not completely preserved");
    git(vendored, "update-index", "--force-remove", "libs/one"); git(vendored, "add", "-f", "libs/one/one.cjs"); git(vendored, "commit", "-qm", "ours now");
    give(repo, vendored);
    expect(read(vendored, "libs/one/one.cjs")).toBe("exports.one = 1;\n");
  });

  test("one that a task takes out, or moves to a commit that nobody has here, leaves nothing old behind", () => {
    const repo = withModules(), gone = checkout(repo), ahead = checkout(repo);
    give(repo, gone); give(repo, ahead);
    git(gone, "update-index", "--force-remove", "libs/one"); git(gone, "commit", "-qm", "without it");
    expect(give(repo, gone).modules).toEqual([]);
    expect(existsSync(join(gone, "libs/one/one.cjs"))).toBe(false);
    git(ahead, "update-index", "--cacheinfo", `160000,${"1".repeat(40)},libs/one`); git(ahead, "commit", "-qm", "ahead");
    expect(give(repo, ahead).modules).toEqual([]);
    expect(existsSync(join(ahead, "libs/one/one.cjs"))).toBe(false);
    stored(repo, ahead);
  });
});

describe("a failure over a file that is not there", () => {
  const repo = project({ ".gitignore": "gen/\n.env\n*.local\n", "src/a.js": "x\n" }, { "gen/api/client.ts": "x\n", "gen/a.json": "{}\n", ".env": "KEY=1\n", "conf.local": "x\n", "loose.txt": "x\n", "VERSION": "1\n", "gen/app settings.json": "{}\n" }), here = checkout(repo);
  test.each([
    ["Node, a file", `Error: ENOENT: no such file or directory, open '${here}/.env'`, ".env"],
    ["Node, a relative name", "Error: ENOENT: no such file or directory, open 'gen/a.json'", "gen/a.json"],
    ["CommonJS", `Error: Cannot find module '../gen/a.json'\nRequire stack:\n- ${here}/src/a.js`, "gen/a.json"],
    ["ES modules", `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${here}/gen/api/client.ts' imported from ${here}/src/a.js`, "gen/api/client.ts"],
    ["Python", "FileNotFoundError: [Errno 2] No such file or directory: 'conf.local'", "conf.local"],
    ["cat", "cat: loose.txt: No such file or directory", "loose.txt"],
    ["Go", "open gen/a.json: no such file or directory", "gen/a.json"],
    ["a name without an ending", "Error: ENOENT: no such file or directory, open 'VERSION'", "VERSION"],
    ["and without quotes", "cat: VERSION: No such file or directory", "VERSION"],
    ["as Go says it", "open gen/app settings.json: no such file or directory", "gen/app settings.json"],
    ["a name with a space", "Error: ENOENT: no such file or directory, open 'gen/app settings.json'", "gen/app settings.json"],
    ["and without quotes, behind a word with an apostrophe", "it can't go on: cat: gen/app settings.json: No such file or directory", "gen/app settings.json"],
    ["with colors", "\u001b[31mError: Cannot find module './gen/api/client'\u001b[39m", "gen/api/client.ts"],
  ])("%s", (_name, output, file) => { expect(missingHere(repo, here, output, gitSync)).toBe(file); });
  test.each([
    ["nothing is missing", "AssertionError: gen/a.json is not equal"],
    ["nobody has it", "Error: ENOENT: no such file or directory, open 'gen/none.json'"],
    ["Git has it", "Error: ENOENT: no such file or directory, open 'src/a.js'"],
    ["outside", "Error: ENOENT: no such file or directory, open '../loose.txt'"],
    ["a package", "Error: Cannot find module 'left-pad'"],
    ["a word that is a name too", "VERSION could not be resolved"],
  ])("none: %s", (_name, output) => { expect(missingHere(repo, here, output, gitSync)).toBeUndefined(); });
});

describe("verify", () => {
  const TEST = "const t = require('node:test'), a = require('node:assert');\nt('doubles', () => a.equal(require('./total.cjs').total(2), 4));\n";
  const total = (by: number, from: string): string => `exports.total = (n) => n * ${by} * JSON.parse(require('node:fs').readFileSync(${JSON.stringify(from)}, 'utf8')).one;\n`;
  const branch = (files: Record<string, string>, ignored: Record<string, string>, change: Record<string, string>): string => {
    const repo = project({ "package.json": JSON.stringify({ name: "demo", scripts: { test: "node --test check.cjs" } }), "check.cjs": TEST, ".gitignore": "*.local\n.env\ngen/\n", ...files }, ignored);
    git(repo, "checkout", "-qb", "feature"); put(repo, change); save(repo);
    return repo;
  };
  const run = async (repo: string): Promise<{ out: string; code: number }> => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try { const { out, code } = await verify(["--base", "main", "--no-review"], repo); return { out: `${said.mock.calls.join("\n")}\n${out}`, code }; } finally { said.mockRestore(); }
  };

  test("what the change breaks is not an old failure because the base had no .env", async () => {
    const files = { "total.cjs": total(2, ".env") }, env = { ".env": '{ "one": 1 }\n' };
    const broken = await run(branch(files, env, { "total.cjs": total(3, ".env") }));
    expect(broken.code, broken.out).toBe(2);
    const good = branch(files, env, { "note.txt": "x\n" }), first = await run(good);
    expect(first.code, first.out).toBe(0);
    expect((await run(good)).out).not.toContain("it will be recaptured");
    // With other values the base can fail where it did not, so it is measured again. The test is red on both sides then.
    writeFileSync(join(good, ".env"), '{ "one": 7 }\n');
    const again = await run(good);
    expect(again.out).toContain("was taken with other files that Git does not have, such as .env; it will be recaptured");
    expect(again.code, again.out).toBe(0);
  }, 120_000);

  test("a base that misses a file of the main checkout forgives nothing, and says how it gets it", async () => {
    const files = { "total.cjs": total(2, "gen/one.json") }, made = { "gen/one.json": '{ "one": 1 }\n' }, bad = { "total.cjs": total(3, "gen/one.json") }, repo = branch(files, made, bad);
    const broken = await run(repo);
    expect(broken.code, broken.out).toBe(2);
    expect(broken.out).toContain("The checkout of the base has no gen/one.json, which is in yours and not in Git.");
    expect(broken.out).toContain("name it in `.worktreeinclude`");
    // The base is kept as it is: it still misses the file, and forgives nothing.
    const again = await run(repo);
    expect(again.code, again.out).toBe(2);
    expect(again.out).not.toContain("it will be recaptured");
    // With it, a test that fails on both sides is an old failure again.
    const old = await run(branch({ ...bad, ".worktreeinclude": "gen/\n" }, made, { "note.txt": "x\n" }));
    expect(old.code, old.out).toBe(0);
    expect(old.out).toContain("pre-existing");
  }, 120_000);

  test("a build of the branch that writes such a file changes what the base is measured with", async () => {
    const scripts = { build: "node build.cjs", test: "node --test check.cjs" }, writes = "require('node:fs').writeFileSync('.env', '{ \"one\": 1 }');\n";
    const repo = branch({ "package.json": JSON.stringify({ name: "demo", scripts }), "build.cjs": "", "total.cjs": total(2, ".env") }, { ".env": '{ "one": 7 }\n' }, { "note.txt": "x\n" }), old = await run(repo);
    expect(old.code, old.out).toBe(0); // it fails on both sides
    put(repo, { "build.cjs": writes, "total.cjs": total(3, ".env") }); save(repo);
    const broken = await run(repo);
    expect(broken.code, broken.out).toBe(2);
  }, 120_000);

  test("a kept base that failed for want of a file is measured again once the file is there", async () => {
    const repo = branch({ "total.cjs": total(2, "gen/one.json") }, {}, { "total.cjs": total(3, "gen/one.json") }), before = await run(repo);
    expect(before.code, before.out).toBe(0); // it fails on both sides
    put(repo, { "gen/one.json": '{ "one": 1 }\n' });
    const after = await run(repo);
    expect(after.out).toContain("was taken when gen/one.json was not here; it will be recaptured");
    expect(after.code, after.out).toBe(2);
  }, 120_000);
});

describe("a run", () => {
  /** What tickmarkr kept of its runs and holds this. */
  const filesWith = (repo: string, pattern: string, ...options: string[]): string => { const runs = join(repo, ".tickmarkr", "runs"), args = ["-rlE", ...options, pattern, runs]; return spawnSync("grep", args, { encoding: "utf8" }).stdout; };
  const task = (code: string) => `node -e ${shq(code)} && ${COMMIT} work`;
  function running(files: Record<string, string>, after: (repo: string) => void, command = "node --test check.cjs") {
    const fixture = setupRepo([T("T1")], { tasks: { T1: [{ shell: task("require('node:fs').writeFileSync('new.txt', 'x')"), result: { ok: true, summary: "done", deviations: [] } }] } }, `gates: { test: "${command}" }\n`, { declareNoTests: false });
    put(fixture.repo, { ...INCLUDE, ...files }); save(fixture.repo);
    after(fixture.repo);
    return fixture;
  }
  const green = async ({ repo, fake }: ReturnType<typeof running>, id: string): Promise<string> => {
    const summary = await runDaemon(repo, { adapters: [fake], runId: id });
    const events = Journal.open(repo, id).read();
    expect(summary, JSON.stringify(events.filter((e) => e.event === "gate-result" || e.event === "task-human"))).toMatchObject({ done: ["T1"], human: [] });
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "show", "--stat", "--format=", `tickmarkr/${id}`)).not.toMatch(/\.env|lib/);
    return read(repo, ".tickmarkr", "runs", id, "journal.jsonl");
  };

  test("a test that reads .env passes in it, and the journal never holds its values", async () => {
    const said = await green(running({ ".gitignore": ".env\n", "check.cjs": "const t = require('node:test'), a = require('node:assert');\nt('has a key', () => a.match(require('node:fs').readFileSync('.env', 'utf8'), /KEY=only-here/));\n" }, (repo) => put(repo, { ".env": "KEY=only-here-123\n" })), "run-env");
    expect(said).not.toContain("only-here-123");
  }, 120_000);

  test("nothing that a run keeps shows a secret that a test printed", async () => {
    const { repo, fake } = running({ ".gitignore": ".env\n", "check.cjs": "const t = require('node:test'), a = require('node:assert'), { existsSync, readFileSync } = require('node:fs');\nconst text = readFileSync('.env', 'utf8');\nconsole.log(text);\nconst said = `${/API_KEY=(.*)/.exec(text)[1]} ${/mine:(.*)@/.exec(text)[1]}`;\nif (existsSync('new.txt')) t('with ' + said, () => a.equal(said, ''));\n" },
      (at) => put(at, { ".env": "# for me\nexport API_KEY=only&here-1234\nSTORE = \"db://mine:also-here-5678@host/a\" # it\nPORT=3000\n" }));
    await runDaemon(repo, { adapters: [fake], runId: "run-secret" });
    expect(filesWith(repo, "here-1234|here-5678")).toBe("");
    const red = Journal.open(repo, "run-secret").read().find((e) => e.event === "gate-result" && e.data?.gate === "test");
    expect(red?.data).toMatchObject({ pass: false, details: expect.stringContaining("[REDACTED-API_KEY]") });
  }, 120_000);

  test("nor one that the worker printed", async () => {
    const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: task("const t = require('node:fs').readFileSync('.env', 'utf8'); console.log('it says ' + t.slice(8)); require('node:fs').writeFileSync('new.txt', 'x')"), result: { ok: true, summary: "it works with only-here-1234", deviations: ["used only-here-1234"] } }] } }, 'gates: { test: "true" }\n', { declareNoTests: true });
    put(repo, { ...INCLUDE, ".gitignore": ".env\n" }); save(repo); put(repo, { ".env": "API_KEY=only-here-1234\n" });
    await runDaemon(repo, { adapters: [fake], runId: "run-told" });
    const told = Journal.open(repo, "run-told").read().find((e) => e.event === "worker-result");
    expect(told?.data).toMatchObject({ ok: true, summary: "it works with [REDACTED-API_KEY]" });
    expect(filesWith(repo, "it says")).toMatch(/\.out$/m);
    // The script that starts the worker is this test's own, and has the words that the worker says.
    expect(filesWith(repo, "here-1234", "--exclude=T1-a0.sh")).toBe("");
  }, 120_000);

  test("a judge's answer of no form shows none either", async () => {
    const { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: task("require('node:fs').writeFileSync('new.txt', 'x')"), result: { ok: true, summary: "done", deviations: [] } }] }, judge: { said: "look at only-here-1234" }, consult: { action: "human", notes: "stop" } });
    put(repo, { ...INCLUDE, ".gitignore": ".env\n" }); save(repo); put(repo, { ".env": "API_KEY=only-here-1234\n" });
    await runDaemon(repo, { adapters: [fake], runId: "run-formless" });
    expect(JSON.stringify(Journal.open(repo, "run-formless").read())).toContain("look at [REDACTED-API_KEY]");
    expect(filesWith(repo, "here-1234")).toBe("");
  }, 120_000);

  test.each([["", true], [", also one that was never fetched", false]])("a worktree stays while a task has files in the folder of a submodule%s", async (_name, fetched) => {
    const lib = library({ "one.cjs": "exports.one = 1;\n" }), { repo, fake } = setupRepo([T("T1")], { tasks: { T1: [{ shell: task("require('node:fs').writeFileSync('new.txt', 'x'); require('node:fs').writeFileSync('lib/mine.txt', 'mine')"), result: { ok: true, summary: "done", deviations: [] } }] } }, 'gates: { test: "true" }\n', { declareNoTests: true });
    git(repo, "submodule", "--quiet", "add", lib, "lib"); save(repo);
    if (!fetched) git(repo, "submodule", "--quiet", "deinit", "-f", "lib");
    const summary = await runDaemon(repo, { adapters: [fake], runId: "run-kept" });
    expect(summary).toMatchObject({ done: ["T1"], human: [] });
    const [left] = Journal.open(repo, "run-kept").read().filter((e) => e.event === "worktree-removal-failed");
    expect(left?.data).toMatchObject({ error: "the folder of the submodule lib has files of this task, which Git cannot keep" });
    expect(read(String(left?.data?.dir), "lib/mine.txt")).toBe("mine");
  }, 120_000);

  test.each(["review", "acceptance"])("nor one that a seat quotes: %s", async (seat) => {
    const said = "look at only-here-1234", judge = seat === "acceptance" ? { pass: false, criteria: [{ criterion: "done", met: false, reason: said }] } : { pass: true, criteria: [] };
    const review = seat === "review" ? { approve: false, findings: [{ note: said, severity: "material" }] } : { approve: true, issues: [] };
    const { repo, fake } = setupRepo([T("T1", { gates: ["build", "test", "lint", "evidence", "scope", seat] })], { tasks: { T1: [{ shell: task("require('node:fs').appendFileSync('new.txt', 'x')"), result: { ok: true, summary: "done", deviations: [] } }] }, judge, review, consult: { action: "human", notes: said } }, "review: { adapter: fake, model: fake-1, requireDifferentVendor: false }\n");
    put(repo, { ...INCLUDE, ".gitignore": ".env\n" }); save(repo); put(repo, { ".env": "API_KEY=only-here-1234\n" });
    await runDaemon(repo, { adapters: [fake], runId: "run-seats" });
    const events = Journal.open(repo, "run-seats").read(), kept = JSON.stringify(events);
    expect(events.find((e) => e.event === "gate-result" && e.data?.gate === seat)?.data, kept).toMatchObject({ pass: false });
    expect(JSON.stringify(events.filter((e) => e.event === "gate-result"))).toContain("look at [REDACTED-API_KEY]");
    expect(JSON.stringify(events.filter((e) => e.event === "consult-verdict" || e.event === "task-human"))).toContain("look at [REDACTED-API_KEY]");
    expect(filesWith(repo, "here-1234")).toBe("");
  }, 120_000);

  // What Node prints of a failed test is not the same in each version of it.
  test.each(["spec", "tap"])("a red gate says that the file it misses is only in the main checkout: %s", async (reporter) => {
    const { repo, fake } = running({ ".gitignore": "gen/\n", "check.cjs": "const t = require('node:test'), a = require('node:assert');\nt('has one', () => a.equal(JSON.parse(require('node:fs').readFileSync('gen/one.json', 'utf8')).one, 1));\n" }, (at) => put(at, { "gen/one.json": '{ "one": 1 }\n' }), `node --test --test-reporter=${reporter} check.cjs`);
    await runDaemon(repo, { adapters: [fake], runId: "run-gen" });
    const red = Journal.open(repo, "run-gen").read().find((e) => e.event === "gate-result" && e.data?.gate === "test");
    expect(red?.data).toMatchObject({ pass: false, details: expect.stringContaining("gen/one.json is in the main checkout, but not in Git, so this worktree has not got it.") });
    expect(String(red?.data?.details)).toContain("name it in `.worktreeinclude`");
    expect(String(red?.data?.details).split("is in the main checkout").length).toBe(2);
  }, 120_000);

  test("a test that needs a submodule passes in it", async () => {
    const lib = library({ "one.cjs": "exports.one = 1;\n" });
    await green(running({ "check.cjs": "const t = require('node:test'), a = require('node:assert');\nt('has one', () => a.equal(require('./lib/one.cjs').one, 1));\n" }, (repo) => { git(repo, "submodule", "--quiet", "add", lib, "lib"); git(repo, "commit", "-qm", "lib"); }), "run-sub");
  }, 120_000);
});
