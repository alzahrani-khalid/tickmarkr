import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clean } from "../../src/cli/commands/clean.js";
import { currentBlock, init } from "../../src/cli/commands/init.js";
import { version } from "../../src/cli/commands/version.js";
import { SHIPPED_BLOCKS } from "../../src/cli/shipped-blocks.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo, makeTestTempDir } from "../helpers/tmprepo.js";

// v3.0.0. A project that 2.x set up has instructions for an agent that drives runs. The new version replaces them only when a person says
// so, keeps what someone wrote there, and moves the rest where it can be taken back from.

const ROOT = join(import.meta.dirname, "../.."), RUNS = ["tickmarkr-auto", "tickmarkr-loop", "tickmarkr-overseer"], BEGIN = "<!-- tickmarkr:agent-docs begin -->", END = "<!-- tickmarkr:agent-docs end -->";
/** The block of 2.9.0 to 2.60.0. */
const OLD = `${BEGIN}
## tickmarkr

tickmarkr compiles repository specs into isolated, independently verified agent work.

### Invariants

- Never run two tickmarkr runs in the same repository concurrently.
- Never let tickmarkr merge work to main; new runs consolidate on \`tickmarkr/<runId>\`.
- Do not edit compiled graphs to force outcomes; fix source specs and recompile.
- Gates verify commits, diffs, acceptance criteria, and reviews independently — never trust a worker's completion claim.
- Treat missing or unparseable machine results and verdicts as failures.
- Before \`tickmarkr compile\` or \`tickmarkr run\`, run \`tickmarkr version --check\` and stop on a non-zero exit.
- A run is green only when run-end is not fatal, every bucket but done is empty, tip verify did not fail and current \`tickmarkr status\` reads outstanding 0; the loop skill holds the full rule.
- Drive runs through the \`tickmarkr-loop\` skill (one spec) or the \`tickmarkr-auto\` skill (several specs); they carry the role check, the live-run check, verified handoffs and the green rule. Supervise a run with the \`tickmarkr-overseer\` skill.
${END}`;
const put = (root: string, files: Record<string, string>): void => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); } };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const DOC = `# Ours\n\nKeep this.\n\n${OLD}\n\nAnd this.\n`;
/** What `init --agent --docs` of 2.x left in a project that uses Claude Code. */
function project(): string {
  const repo = makeRepo({ "a.txt": "x\n", "CLAUDE.md": DOC, "AGENTS.md": `${OLD}\n` });
  for (const host of [".claude", ".agents"]) for (const skill of RUNS) cpSync(join(ROOT, "skills", skill), join(repo, host, "skills", skill), { recursive: true });
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "set up");
  return repo;
}
const all = (root: string): string[] => readdirSync(root, { recursive: true, encoding: "utf8" }).filter((path) => !path.startsWith(".git/") && path !== ".git").sort().map((path) => { const at = lstatSync(join(root, path)); return `${path} ${at.isFile() ? createHash("sha256").update(readFileSync(join(root, path))).digest("hex") : ""}`; });
const setup = async (repo: string, ...args: string[]) => clean(["--setup", ...args], repo);

let home = "";
beforeEach(() => { home = makeTestTempDir("old-setup-home-"); vi.stubEnv("HOME", home); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("clean --setup", () => {
  test("what lies in the home folder is named and left alone", async () => {
    put(home, { ".claude/skills/tickmarkr-loop/SKILL.md": "x\n", ".claude/skills/other/SKILL.md": "x\n" });
    const repo = project(), before = all(home), said = await setup(repo, "--apply", "--remove-runs");
    expect((await setup(repo)).out).toContain("This command leaves them alone: ~/.claude/skills/tickmarkr-loop");
    expect(said.code).toBe(0);
    expect(all(home)).toEqual(before);
  });

  test("shows what it would do, and changes nothing", async () => {
    const repo = project(), before = all(repo), said = await setup(repo);
    expect(said.code).toBe(0);
    for (const line of ["What tickmarkr 3 would change in this project. Nothing is changed yet.", "you say  .claude/skills/tickmarkr-loop — drives runs; it is as a release wrote it", "replace  CLAUDE.md — the text between the two tickmarkr lines, which a release wrote",
      "add      .agents/skills/tickmarkr-verify — the skill that checks commits", "Do you still use `tickmarkr run` here? Then add --keep-runs, else --remove-runs.", "tickmarkr clean --setup --apply --keep-runs (or --remove-runs)"]) expect(said.out).toContain(line);
    expect(all(repo)).toEqual(before);
    await expect(setup(repo, "--apply")).rejects.toThrow("Say --keep-runs if you still use `tickmarkr run` here, or --remove-runs");
    expect(all(repo)).toEqual(before);
  });

  test("--remove-runs moves the old skills away, and one command brings everything back", async () => {
    const repo = project(), before = all(repo), said = await setup(repo, "--apply", "--remove-runs");
    expect(["skills", "../.agents/skills"].map((at) => readdirSync(join(repo, ".claude", at)))).toEqual([["tickmarkr-verify"], ["tickmarkr-verify"]]);
    expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toBe(`# Ours\n\nKeep this.\n\n${currentBlock}\n\nAnd this.\n`);
    expect(said.out).toContain("Some of these files are in Git: look at the change with git status, and commit it.");
    expect(git(repo, "status", "--porcelain")).not.toContain("old-setup");
    expect(await version(["--check"], undefined, repo)).toContain("installed guidance matches");
    // Once more: there is nothing left to do.
    expect((await setup(repo)).out).toMatch(/^No old setup in this project\./);
    const back = /To put them back: (cp -R \S+ \.)/.exec(said.out)![1]!;
    expect(spawnSync("sh", ["-c", back], { cwd: repo }).status).toBe(0);
    expect(all(repo).filter((line) => !/^\.tickmarkr|tickmarkr-verify/.test(line))).toEqual(before);
  });

  test("--keep-runs replaces the texts and leaves the skills that drive runs", async () => {
    const repo = project();
    expect((await setup(repo, "--apply", "--keep-runs")).out).toContain("keep     .claude/skills/tickmarkr-loop");
    expect(readdirSync(join(repo, ".claude/skills"))).toEqual([...RUNS, "tickmarkr-verify"]);
    expect(readFileSync(join(repo, "AGENTS.md"), "utf8")).toBe(`${currentBlock}\n`);
    expect(await version(["--check"], undefined, repo)).toContain("installed guidance matches");
  });

  test("what someone edited, added or linked stays as it is, and is named", async () => {
    const repo = project(), loop = ".claude/skills/tickmarkr-loop", edited = DOC.replace("Never run two", "Never ever run two");
    put(repo, { [`${loop}/SKILL.md`]: "mine\n", ".claude/skills/tickmarkr-auto/notes.md": "mine\n", ".claude/skills/own/SKILL.md": "mine\n", "CLAUDE.md": edited });
    rmSync(join(repo, ".agents/skills/tickmarkr-auto"), { recursive: true }); symlinkSync(join(ROOT, "skills/tickmarkr-auto"), join(repo, ".agents/skills/tickmarkr-auto"));
    const said = await setup(repo, "--apply", "--remove-runs");
    for (const line of [`keep     ${loop} — it was edited here, or is not from a release (SKILL.md)`, "keep     .claude/skills/tickmarkr-auto — it was edited here, or is not from a release (notes.md)", "keep     .agents/skills/tickmarkr-auto — it is a link", "keep     CLAUDE.md — the text between the two tickmarkr lines was edited"]) expect(said.out).toContain(line);
    expect([`${loop}/SKILL.md`, ".claude/skills/tickmarkr-auto/notes.md", ".claude/skills/own/SKILL.md", "CLAUDE.md"].map((path) => readFileSync(join(repo, path), "utf8"))).toEqual(["mine\n", "mine\n", "mine\n", edited]);
    expect(lstatSync(join(repo, ".agents/skills/tickmarkr-auto")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(repo, ".claude/skills/tickmarkr-overseer"))).toBe(false);
  });

  test("it waits for a run that is active, and keeps the skills that an unfinished one needs", async () => {
    const repo = project(), before = all(repo);
    put(repo, { ".tickmarkr/graph.lock": "not to be read" });
    await expect(setup(repo, "--apply", "--keep-runs")).rejects.toThrow("a run is active here, or its owner cannot be checked");
    rmSync(join(repo, ".tickmarkr/graph.lock"));
    const journal = Journal.create(repo, "run-parked");
    journal.append("run-start", undefined, {});
    await expect(setup(repo, "--apply", "--remove-runs")).rejects.toThrow("run run-parked has not finished all its tasks");
    for (const bucket of ["human", "pending", "failed", "blocked"]) {
      journal.append("run-end", undefined, { done: ["T1"], human: [], pending: [], failed: [], blocked: [], [bucket]: ["T2"] });
      await expect(setup(repo, "--apply", "--remove-runs")).rejects.toThrow("run run-parked has not finished all its tasks");
    }
    journal.append("run-end", undefined, { done: ["T1"], human: [], pending: [], failed: [], blocked: [], fatal: true });
    await expect(setup(repo, "--apply", "--remove-runs")).rejects.toThrow("run run-parked has not finished all its tasks");
    expect(all(repo).filter((line) => !line.startsWith(".tickmarkr"))).toEqual(before);
    const linked = join(repo, ".tickmarkr/wt"); git(repo, "worktree", "add", "-q", "--detach", linked);
    await expect(setup(linked)).rejects.toThrow("this is a worktree of it");
    journal.append("run-resume", undefined, {}); journal.append("run-end", undefined, { done: ["T1", "T2"], parked: [] });
    expect((await setup(repo, "--apply", "--remove-runs")).code).toBe(0);
  });

  test("the originals never leave the project through a link, and nothing is stored where nothing is replaced", async () => {
    const repo = project(), before = all(repo), out = makeTestTempDir("elsewhere-");
    mkdirSync(join(repo, ".tickmarkr"), { recursive: true }); symlinkSync(out, join(repo, ".tickmarkr/old-setup"));
    await expect(setup(repo, "--apply", "--remove-runs")).rejects.toThrow(".tickmarkr/old-setup is no folder of its own");
    expect(all(out)).toEqual([]);
    expect(all(repo).filter((line) => !line.startsWith(".tickmarkr"))).toEqual(before);
    rmSync(join(repo, ".tickmarkr/old-setup"));
    await setup(repo, "--apply", "--keep-runs");
    expect((await setup(repo, "--apply", "--keep-runs")).out).not.toContain("The originals are in");
    expect(readdirSync(join(repo, ".tickmarkr/old-setup"))).toHaveLength(1);
  });

  test("a text without skills beside it, and texts that are links", async () => {
    // Set up with the text alone: the folder for skills has to be made.
    const alone = makeRepo({ "a.txt": "x\n", "AGENTS.md": `${OLD}\n` });
    expect((await setup(alone, "--apply")).out).toContain("replace  AGENTS.md");
    expect(readFileSync(join(alone, "AGENTS.md"), "utf8")).toBe(`${currentBlock}\n`);
    expect(existsSync(join(alone, ".agents/skills/tickmarkr-verify/SKILL.md"))).toBe(true);
    // CLAUDE.md leads to AGENTS.md, which is changed itself. One that leads elsewhere is named.
    const repo = project(), out = join(makeTestTempDir("shared-"), "ours.md");
    rmSync(join(repo, "CLAUDE.md")); symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
    expect((await setup(repo)).out).not.toContain("CLAUDE.md");
    writeFileSync(out, DOC); rmSync(join(repo, "CLAUDE.md")); symlinkSync(out, join(repo, "CLAUDE.md"));
    expect((await setup(repo, "--apply", "--keep-runs")).out).toContain("keep     CLAUDE.md — it is a link, and what it leads to has an earlier text of tickmarkr");
    expect(readFileSync(out, "utf8")).toBe(DOC);
  });

  test("a text in another encoding is left as it is", async () => {
    const repo = makeRepo({ "a.txt": "x\n" }), path = join(repo, "AGENTS.md"), bytes = Buffer.concat([Buffer.from("Gr\xfc\xdfe\n", "latin1"), Buffer.from(`${OLD}\n`)]);
    writeFileSync(path, bytes);
    expect((await setup(repo, "--apply")).out).toContain("keep     AGENTS.md — it is not in UTF-8");
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  test("--json says the same, and other options of clean are refused", async () => {
    const repo = project(), doc = JSON.parse((await setup(repo, "--json")).out);
    expect(doc).toMatchObject({ apply: false, items: expect.arrayContaining([{ action: "runs", path: ".claude/skills/tickmarkr-loop", why: expect.any(String) }]) });
    await expect(setup(repo, "--logs-older-than", "3")).rejects.toThrow("it takes no --logs-older-than");
    await expect(clean(["--remove-runs"], repo)).rejects.toThrow("go with --setup");
    await expect(setup(repo, "--keep-runs", "--remove-runs")).rejects.toThrow("exclude each other");
  });
});

describe("init --agent", () => {
  test("installs the checking skill alone, without settings, a spec or a model, and leaves an old setup as it is", async () => {
    const fresh = makeRepo({ "a.txt": "x\n", "CLAUDE.md": "# Ours\n" });
    const said = await init(["--agent", "--docs"], fresh);
    expect(said).toContain("next: commit a change on a branch, then run tickmarkr verify --local --base main");
    expect(said).toContain("look at: tests — ");
    expect(all(fresh).map((line) => line.split(" ")[0]).filter((path) => !/^\.(?:claude|agents)(?:\/skills)?$/.test(path!))).toEqual([".agents/skills/tickmarkr-verify", ".agents/skills/tickmarkr-verify/SKILL.md", ".claude/skills/tickmarkr-verify", ".claude/skills/tickmarkr-verify/SKILL.md", "AGENTS.md", "CLAUDE.md", "a.txt"]);
    expect(readFileSync(join(fresh, "CLAUDE.md"), "utf8")).toBe(`# Ours\n\n${currentBlock}\n`);
    const repo = project(), before = all(repo), again = await init(["--agent", "--docs", "--force"], repo);
    expect(again).toContain("Old setup found. See what 3.0.0 would replace: tickmarkr clean --setup");
    expect(all(repo).filter((line) => !line.includes("tickmarkr-verify"))).toEqual(before);
  });

  test("an old loop skill that asks `version --check` first is not sent to rewrite itself", async () => {
    const repo = project();
    expect(await version(["--check"], undefined, repo)).toContain("installed guidance matches");
    // The overseer skill of 2.41.0 had other files than that of today.
    const shown = spawnSync("git", ["ls-tree", "-r", "--name-only", "v2.41.0", "--", "skills/tickmarkr-overseer"], { cwd: ROOT, encoding: "utf8" });
    if (shown.status === 0 && shown.stdout) {
      rmSync(join(repo, ".claude/skills/tickmarkr-overseer"), { recursive: true });
      put(repo, Object.fromEntries(shown.stdout.trim().split("\n").map((path) => [`.claude/${path}`, execFileSync("git", ["show", `v2.41.0:${path}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 })])));
      expect(await version(["--check"], undefined, repo)).toContain("installed guidance matches");
    }
    put(repo, { ".claude/skills/tickmarkr-loop/SKILL.md": "mine\n" });
    await expect(version(["--check"], undefined, repo)).rejects.toThrow("refresh: tickmarkr init --agent --runs --force");
  });
});

test("the released blocks are those of the tags", ({ skip }) => {
  const tags = spawnSync("git", ["tag", "--list", "v*"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  expect(SHIPPED_BLOCKS).toContain(createHash("sha256").update(OLD).digest("hex"));
  if (tags.length < 50) skip("this checkout has no release tags");
  const found = new Set(tags.flatMap((tag) => {
    const text = spawnSync("git", ["show", `${tag}:src/cli/commands/init.ts`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 }).stdout, block = /const AGENT_DOCS = `([\s\S]*?[^\\])`;/.exec(text)?.[1];
    return block === undefined || Number(/^v(\d+)/.exec(tag)![1]) > 2 ? [] : [createHash("sha256").update(block.replaceAll("\\`", "`").replaceAll("${DOCS_BEGIN}", BEGIN).replaceAll("${DOCS_END}", END).trimEnd()).digest("hex")];
  }));
  expect([...found].filter((one) => !SHIPPED_BLOCKS.includes(one))).toEqual([]);
}, 120_000);
