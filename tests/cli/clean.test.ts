import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { clean } from "../../src/cli/commands/clean.js";
import { cachedDoctorDiagnostics } from "../../src/cli/commands/doctor.js";
import { status } from "../../src/cli/commands/status.js";
import { runDaemon } from "../../src/run/daemon.js";
import { verifyStateDir } from "../../src/cli/commands/verify.js";
import { tickmarkrDir } from "../../src/graph/graph.js";
import { addDetachedWorktree, createWorktree, WORKTREES_DIR } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { acquireRunLock, releaseRunLock } from "../../src/run/lock.js";
import { markScratch, type ScratchKind } from "../../src/run/scratch-owner.js";
import { LOCAL_RUN, seedEngagement } from "../helpers/local-run.js";
import { makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const dead = () => spawnSync("true").pid;
const read = async (repo: string, ...args: string[]) => JSON.parse((await clean(["--json", ...args], repo)).out);
const task = async (repo: string, run = "run-stopped", pid = dead(), identity: object = LOCAL_RUN) => {
  const journal = Journal.create(repo, run);
  const branch = "tickmarkr/" + run;
  git(repo, "branch", branch);
  seedEngagement(journal, "run-start", { pid, branch, ...identity });
  journal.append("task-dispatch", "T1", { attempt: 1 });
  const dir = await createWorktree(repo, branch + "--T1", "HEAD");
  return { journal, dir, branch };
};
const refs = (repo: string) => git(repo, "for-each-ref", "--format=%(refname) %(objectname)").split("\n");

test("clean previews without writing, recognises a dead local dispatch and preserves the work before removal", async () => {
  const repo = makeRepo({ "tracked.txt": "base\n" });
  expect((await read(repo)).items).toEqual([]);
  expect(existsSync(join(repo, ".tickmarkr"))).toBe(false);
  const { dir, journal } = await task(repo);
  writeFileSync(join(dir, "tracked.txt"), "new\n");
  writeFileSync(join(dir, "untracked"), "untracked\n");
  const branchRefs = refs(repo);
  const rows = journal.read();
  const index = git(dir, "rev-parse", "--absolute-git-dir");
  const bytes = readFileSync(join(index, "index"));
  const preview = await read(repo);
  expect(preview).toMatchObject({ apply: false, items: [expect.objectContaining({ kind: "task", action: "preserve", task: "T1" })] });
  expect(preview.reclaimableBytes).toBeGreaterThan(0);
  expect((await read(repo))).toEqual(preview);
  expect(cachedDoctorDiagnostics(repo, [])).toContain("tickmarkr clean --apply");
  expect(readFileSync(join(index, "index"))).toEqual(bytes);
  expect(refs(repo)).toEqual(branchRefs);
  expect(journal.read()).toEqual(rows);
  const cleaned = await read(repo, "--apply");
  expect(cleaned.items[0], JSON.stringify(cleaned)).toMatchObject({ removed: true });
  expect(existsSync(dir)).toBe(false);
  expect(refs(repo)).toEqual(expect.arrayContaining(branchRefs));
  const recovery = journal.read().find(r => r.event === "worktree-preserved")!.data.ref;
  expect(git(repo, "show", recovery + ":tracked.txt")).toBe("new");
  expect(git(repo, "show", recovery + ":untracked")).toBe("untracked");
  expect((await read(repo, "--apply")).items).toEqual([]);
});

test("HALT-WT requires an explicit archive and preserves three distinct versions of a file and staged deletions", async () => {
  const repo = makeRepo({ f: "committed", g: "retained" });
  const { dir, journal, branch } = await task(repo);
  writeFileSync(join(dir, "f"), "staged only");
  git(dir, "add", "f");
  git(dir, "rm", "--cached", "g");
  writeFileSync(join(dir, "f"), "working only");
  const before = refs(repo);
  const protectedRun = await read(repo, "--apply");
  expect(protectedRun.items[0].reason).toMatch(/--archive-staged/);
  expect(refs(repo)).toEqual(before);
  expect(git(dir, "show", ":f")).toBe("staged only");
  expect(cachedDoctorDiagnostics(repo, [])).toContain("tickmarkr clean --run run-stopped --archive-staged");
  expect((await read(repo, "--archive-staged")).items[0].action).toBe("archive");
  expect(refs(repo)).toEqual(before);
  const result = await read(repo, "--apply", "--archive-staged", "--run", "run-stopped");
  expect(result.items[0].removed).toBe(true);
  expect(existsSync(dir)).toBe(false);
  const staged = journal.read().find(e => e.event === "worktree-index-archived")!.data.ref;
  const working = journal.read().find(e => e.event === "worktree-preserved")!.data.ref;
  expect(git(repo, "show", staged + ":f")).toBe("staged only");
  expect(git(repo, "ls-tree", "--name-only", String(staged))).toBe("f");
  expect(git(repo, "show", working + ":f")).toBe("working only");
  expect(git(repo, "show", working + ":g")).toBe("retained");
  expect(git(repo, "show", branch + "--T1:f")).toBe("committed");
  expect(refs(repo)).toEqual(expect.arrayContaining(before));
});

test("foreign, live, removed, torn, unidentifiable, ignored and replaced checkouts stay, with no ref updates", async () => {
  const repo = makeRepo({ ".gitignore": "*.keep\n" });
  const live = await task(repo, "run-live", process.pid);
  const foreign = await task(repo, "run-foreign", dead(), { ...LOCAL_RUN, host: { id: "99999999-aaaa-4999-bbbb-cccccccccccc" } });
  const legacy = await task(repo, "run-old", dead(), {});
  const torn = await task(repo, "run-torn");
  appendFileSync(join(torn.journal.dir, "journal.jsonl"), "{");
  const removed = await task(repo, "run-removed");
  removed.journal.append("task-removed", "T1", {});
  const ignored = await task(repo, "run-ignored");
  writeFileSync(join(ignored.dir, "private.keep"), "keep");
  const replaced = await task(repo, "run-replaced");
  git(replaced.dir, "switch", "-q", "-c", "user-branch");
  const before = refs(repo);
  await read(repo, "--apply", "--archive-staged");
  expect([live, foreign, legacy, torn, removed, ignored, replaced].filter(t => !existsSync(t.dir))).toEqual([]);
  expect(refs(repo)).toEqual(before);
});

test("the repo claim blocks applies and unsafe run names, dates and abbreviated flags fail closed", async () => {
  const repo = makeRepo();
  const { dir } = await task(repo);
  acquireRunLock(repo, "run-busy", LOCAL_RUN);
  try {
    const report = await read(repo);
    expect(report.reclaimableBytes).toBe(0);
    await expect(clean(["--apply"], repo)).rejects.toThrow(/lock|live|running|held|busy/i);
  } finally { releaseRunLock(repo); }
  for (const args of [["--run", "../bad"], ["--app"], ["--logs-older-than", "0"], ["--apply", "all"], ["--apply", "--apply"]]) {
    await expect(clean(args, repo)).rejects.toThrow();
  }
  expect(existsSync(dir)).toBe(true);
});

test("scratch removals require matching private ownership, registration, HEAD, clean bytes and a dead local PID", async () => {
  const repo = makeRepo();
  const head = git(repo, "rev-parse", "HEAD");
  const id = "run-scratch";
  const journal = Journal.create(repo, id);
  const pid = dead();
  seedEngagement(journal, "run-start", { ...LOCAL_RUN, pid, branch: "tickmarkr/" + id });
  const state = join(tickmarkrDir(repo), WORKTREES_DIR);
  const add = async (kind: ScratchKind, path: string, owner = pid) => {
    mkdirSync(join(path, ".."), { recursive: true });
    await addDetachedWorktree(repo, path, head);
    markScratch(repo, path, kind, head, { pid: owner, host: LOCAL_RUN.host.id });
    return path;
  };
  const base = await add("baseline-recapture", join(state, `baseline-recapture-${pid}-abcdef`));
  const candidate = await add("candidate-verify", join(state, `candidate-verify-${pid}-abcdef`));
  const verify = await add("verify-base", join(verifyStateDir(repo), `base-${head.slice(0, 12)}-${pid}-abcdef`));
  const focused = await add("focused-checkout", join(journal.dir, "focused-checkout-abcdef", "checkout"));
  const report = join(focused, "..", "report.json");
  writeFileSync(report, "keep");
  const live = await add("tip-verify", join(state, `tip-verify-${process.pid}-abcdef`), process.pid);
  const dirty = await add("tip-verify", join(state, `tip-verify-${pid}-abcdef`));
  writeFileSync(join(dirty, "local"), "keep");
  const bare = join(state, `tip-verify-${pid}-ghijkl`);
  await addDetachedWorktree(repo, bare, head);
  const alias = join(state, `tip-verify-${pid}-xxxxxx`);
  symlinkSync(dirty, alias);
  const before = refs(repo);
  const onlyRun = await read(repo, "--run", id, "--apply");
  expect(onlyRun.items.filter((x: {removed: boolean}) => x.removed)).toHaveLength(1);
  expect(readFileSync(report, "utf8")).toBe("keep");
  expect(existsSync(focused)).toBe(false);
  const applied = await read(repo, "--apply");
  expect(applied.items.filter((x: {removed: boolean}) => x.removed)).toHaveLength(3);
  for (const dir of [base, candidate, verify]) expect(existsSync(dir)).toBe(false);
  for (const dir of [live, dirty, bare, alias]) expect(existsSync(dir)).toBe(true);
  expect(refs(repo)).toEqual(before);
});

test("a dead verification checkout holding only ignored build output is reclaimed, and one with any other change is kept", async () => {
  const repo = makeRepo({ ".gitignore": "dist/\n*.log\n", "a.txt": "a" });
  const head = git(repo, "rev-parse", "HEAD");
  const pid = dead();
  const state = join(tickmarkrDir(repo), WORKTREES_DIR);
  const add = async (suffix: string) => {
    const path = join(state, `tip-verify-${pid}-${suffix}`);
    await addDetachedWorktree(repo, path, head);
    markScratch(repo, path, "tip-verify", head, { pid, host: LOCAL_RUN.host.id });
    mkdirSync(join(path, "dist/deep"), { recursive: true });
    writeFileSync(join(path, "dist/deep/out.js"), "built");
    writeFileSync(join(path, "gate.log"), "log");
    return path;
  };
  const built = await add("aaaaaa");
  const edited = await add("bbbbbb");
  writeFileSync(join(edited, "a.txt"), "changed");
  await read(repo, "--apply");
  expect([existsSync(built), existsSync(edited)]).toEqual([false, true]);
});

test("optional retention compresses only expired, recorded and unchanged successful output, preserving all evidence", async () => {
  const repo = makeRepo();
  const { journal } = await task(repo);
  const prompts = join(journal.dir, "prompts");
  mkdirSync(prompts, { recursive: true });
  const text = "completed\n".repeat(200);
  const path = join(prompts, "T1-a0.out");
  writeFileSync(path, text);
  writeFileSync(join(prompts, "extra.out"), text);
  const digest = createHash("sha256").update(text).digest("hex");
  journal.append("worker-result", "T1", { ok: true, finished: true, stream: "prompts/T1-a0.out", streamSha256: digest });
  journal.append("task-done", "T1", {});
  journal.append("run-end", undefined, {});
  const args = ["--apply", "--logs-older-than", "14"];
  await read(repo, ...args);
  expect(existsSync(path)).toBe(true);
  writeFileSync(path, "changed");
  utimesSync(path, 1, 1);
  await read(repo, ...args);
  expect(existsSync(path)).toBe(true);
  writeFileSync(path, text);
  utimesSync(path, 1, 1);
  expect((await read(repo, "--apply")).items).toEqual([]);
  await read(repo, ...args);
  expect(readdirSync(prompts).sort()).toEqual(["T1-a0.out.gz", "extra.out"]);
  expect(gunzipSync(readFileSync(path + ".gz")).toString()).toBe(text);
  expect(journal.read().some(e => e.event === "worker-log-compressed")).toBe(true);
});

test("hidden edits, nested repositories and foreign state links can never cause unarchived removals", async () => {
  const repo = makeRepo({ a: "base" });
  const { dir } = await task(repo);
  git(dir, "update-index", "--assume-unchanged", "a");
  writeFileSync(join(dir, "a"), "hidden");
  const check = async () => {
    const report = await read(repo, "--apply", "--archive-staged");
    expect(report.items[0].removed).not.toBe(true);
    expect(readFileSync(join(dir, "a"), "utf8")).toBe("hidden");
  };
  await check();
  git(dir, "update-index", "--no-assume-unchanged", "a");
  const nested = makeRepo({ b: "nested" });
  symlinkSync(nested, join(dir, "outside"));
  mkdirSync(join(dir, "child"));
  git(join(dir, "child"), "init", "-q");
  await check();
  expect(readFileSync(join(nested, "b"), "utf8")).toBe("nested");
  const other = makeRepo({ c: "safe" });
  symlinkSync(tickmarkrDir(repo), join(other, ".tickmarkr"));
  await expect(read(other, "--apply")).rejects.toThrow(/unsafe/);
});

test("a pre-existing mismatched recovery ref is never rewritten", async () => {
  const repo = makeRepo({ a: "base" });
  const { dir } = await task(repo);
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a"), "task");
  git(dir, "commit", "-qam", "unmerged");
  const head = git(dir, "rev-parse", "HEAD");
  const ref = "refs/tickmarkr/preserved/" + head;
  git(repo, "update-ref", ref, base);
  const before = refs(repo);
  const report = await read(repo, "--apply");
  expect(report.items[0].error).toContain("recovery ref");
  expect(existsSync(dir)).toBe(true);
  expect(refs(repo)).toEqual(before);
  // A partly failed cleanup exits 1 and still prints its report where a script reads it.
  const root = join(import.meta.dirname, "../..");
  const cli = spawnSync(process.execPath, ["--import", pathToFileURL(join(root, "node_modules/tsx/dist/loader.mjs")).href, join(root, "src/cli/index.ts"), "clean", "--apply", "--json"], { cwd: repo, encoding: "utf8" });
  expect(cli.status, cli.stderr).toBe(1);
  expect(JSON.parse(cli.stdout).items[0].error).toContain("recovery ref");
});

test("the next start keeps halted staged, ignored and replaced worktrees, and status names the exact archive preview", async () => {
  const { repo, fake } = setupRepo([T("T1", { humanGate: true })], { tasks: {} });
  const halted = await task(repo, "run-halted");
  writeFileSync(join(halted.dir, "local"), "index only");
  git(halted.dir, "add", "local");
  writeFileSync(join(halted.dir, "local"), "different");
  const ignored = await task(repo, "run-ignored");
  writeFileSync(join(ignored.dir, ".gitignore"), "private\n");
  writeFileSync(join(ignored.dir, "private"), "untouched");
  const replaced = await task(repo, "run-replaced");
  git(replaced.dir, "switch", "-q", "-c", "different");
  const active = await task(repo, "run-still-writing");
  active.journal.append("worker-launch", "T1", { attempt: 1, slot: { name: "open", cwd: active.dir } });
  const next = await runDaemon(repo, { runId: "run-after-halt", approvalWindowMs: 0, adapters: [fake] });
  expect(next.human).toEqual(["T1"]);
  expect(existsSync(active.dir)).toBe(true);
  expect(git(halted.dir, "show", ":local")).toBe("index only");
  expect(readFileSync(join(ignored.dir, "private"), "utf8")).toBe("untouched");
  expect(git(replaced.dir, "branch", "--show-current")).toBe("different");
  expect(await status(["run-halted"], repo)).toContain("tickmarkr clean --run run-halted --archive-staged");
  expect((await read(repo, "--apply", "--archive-staged", "--run", "run-halted")).items[0].removed).toBe(true);
});

test("a dead daemon leaves a launched worker's checkout alone until the matching process group is accounted for", async () => {
  const repo = makeRepo({ "keep.txt": "edit me" });
  const { dir, journal } = await task(repo, "run-owner-gap");
  writeFileSync(join(dir, "keep.txt"), "active work");
  journal.append("worker-launch", "T1", { attempt: 1, slot: { name: "open", cwd: dir } });
  const before = refs(repo);
  for (const receipt of [undefined,
    { attempt: 1, slot: "other", survivors: [] },
    { attempt: 2, slot: "open", survivors: [] },
    { attempt: 1, slot: "open", survivors: null },
    { attempt: 1, slot: "open", survivors: [process.pid] },
  ]) {
    if (receipt) journal.append("worker-process-reaped", "T1", receipt);
    expect((await read(repo, "--apply")).items[0]).toMatchObject({ action: "keep", reason: expect.stringMatching(/worker/) });
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("active work");
    expect(refs(repo)).toEqual(before);
  }
  journal.append("worker-process-reaped", "T1", { attempt: 1, slot: "open", survivors: [] });
  expect((await read(repo, "--apply")).items[0]).toMatchObject({ removed: true });
  expect(existsSync(dir)).toBe(false);
});

// Queue row 609. The home of these tests is a folder of their own: nothing here reads or removes a real session.
afterEach(() => vi.unstubAllEnvs());

test("session files of a removed task checkout are deleted once they are old, and only when all of the folder is that checkout's", async () => {
  const home = makeTestTempDir("tickmarkr-sessions-home-");
  vi.stubEnv("HOME", home);
  const repo = makeRepo({ a: "base" });
  const projects = join(home, ".claude", "projects");
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  /** A task's sessions as Claude Code lays them out: a transcript and, for some, a folder of what it left out of it. */
  const session = async (run: string, { ended = true, gone = true, cwd }: { ended?: boolean; gone?: boolean; cwd?: string } = {}) => {
    const { journal, dir } = await task(repo, run);
    const checkout = realpathSync(dir);
    if (ended) journal.append("run-end", undefined, {});
    const folder = join(projects, checkout.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(join(folder, id(1), "subagents"), { recursive: true });
    const files = [join(folder, id(1) + ".jsonl"), join(folder, id(1), "subagents", "agent-0a1b2c3d4e5f6a7b8.jsonl")];
    writeFileSync(files[0]!, JSON.stringify({ type: "summary" }) + "\n" + JSON.stringify({ cwd: cwd ?? checkout }) + "\n");
    writeFileSync(files[1]!, "{}\n");
    for (const path of [...files, join(folder, id(1), "subagents"), join(folder, id(1)), folder]) utimesSync(path, 1, 1);
    if (gone) git(repo, "worktree", "remove", "--force", dir);
    return { folder, files, checkout };
  };
  const old = await session("run-old");
  const fresh = await session("run-fresh");
  utimesSync(fresh.files[1]!, new Date(), new Date());
  const open = await session("run-open", { ended: false });
  const present = await session("run-present", { gone: false });
  const foreign = await session("run-foreign", { cwd: "/somewhere/else" });
  const memory = await session("run-memory");
  mkdirSync(join(memory.folder, "memory"));
  const linked = await session("run-linked");
  symlinkSync(repo, join(linked.folder, id(1), "subagents", "link"));
  const notes = await session("run-notes");
  writeFileSync(join(notes.folder, id(1), "notes.txt"), "mine\n");
  // The user's own file can lie at any depth, or carry a name of Claude Code's in the wrong place.
  const deep = await session("run-odd-1");
  mkdirSync(join(deep.folder, id(1), "tool-results"));
  writeFileSync(join(deep.folder, id(1), "tool-results", "notes.txt"), "mine\n");
  const transcript = await session("run-odd-2");
  writeFileSync(join(transcript.folder, id(1), "subagents", "other.jsonl"), "{}\n");
  const titled = await session("run-odd-3");
  mkdirSync(join(titled.folder, id(1), "custom-title.json"));
  const plain = await session("run-odd-4");
  writeFileSync(join(plain.folder, id(2)), "mine\n");
  const moved = await session("run-moved"); // an old file came into it today
  utimesSync(join(moved.folder, id(1), "subagents"), new Date(), new Date());
  const own = join(projects, realpathSync(repo).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(own);
  writeFileSync(join(own, id(2) + ".jsonl"), JSON.stringify({ cwd: realpathSync(repo) }) + "\n");
  const everything = [old, fresh, open, present, foreign, memory, linked, notes, deep, transcript, titled, plain, moved].map((entry) => entry.folder).concat(own);
  const kept = () => everything.filter((folder) => !existsSync(folder));

  const sessions = (report: { items: { kind: string; run: string }[] }) => report.items.filter((item) => item.kind === "agent-sessions");
  expect(sessions(await read(repo))).toEqual([]);
  expect(sessions(await read(repo, "--sessions-older-than", "7", "--run", "run-fresh"))).toEqual([]);
  const preview = sessions(await read(repo, "--sessions-older-than", "7"));
  expect(preview).toEqual([
    { kind: "agent-sessions", run: "run-foreign", task: "T1", path: foreign.folder, action: "keep", bytes: 0, reason: `holds a session of another folder: ${id(1)}` },
    { kind: "agent-sessions", run: "run-linked", task: "T1", path: linked.folder, action: "keep", bytes: 0, reason: "holds a link" },
    { kind: "agent-sessions", run: "run-memory", task: "T1", path: memory.folder, action: "keep", bytes: 0, reason: "holds more than sessions: memory" },
    { kind: "agent-sessions", run: "run-notes", task: "T1", path: notes.folder, action: "keep", bytes: 0, reason: `holds more than sessions: ${id(1)}/notes.txt` },
    ...[[deep, "tool-results/notes.txt"], [transcript, "subagents/other.jsonl"], [titled, "custom-title.json"], [plain, ""]].map(([entry, part], i) => ({
      kind: "agent-sessions", run: `run-odd-${i + 1}`, task: "T1", path: (entry as typeof deep).folder, action: "keep", bytes: 0,
      reason: `holds more than sessions: ${part ? `${id(1)}/${part as string}` : id(2)}` })),
    { kind: "agent-sessions", run: "run-old", task: "T1", path: old.folder, action: "remove", bytes: expect.any(Number) },
  ]);
  expect(kept()).toEqual([]);
  expect(sessions(await read(repo, "--sessions-older-than", "7", "--apply", "--run", "run-old"))).toMatchObject([{ run: "run-old", removed: true }]);
  expect(kept()).toEqual([old.folder]);
  await read(repo, "--sessions-older-than", "7", "--apply");
  expect(kept()).toEqual([old.folder]);
  await expect(clean(["--sessions-older-than", "0"], repo)).rejects.toThrow("--sessions-older-than requires a positive whole number of days");
});
