import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { stateDirName, tickmarkrDir } from "../graph/graph.js";
import { gitSync } from "../run/git.js";
import { Journal, runHasEnded, type JournalEvent } from "../run/journal.js";
import { isRunLockLive } from "../run/lock.js";
import { agentSkillEvidence, BLOCK, CHECK_SKILL, currentBlock, entryStat, guidanceLink, hostTargets, isLinkedWorktree, packagedSkillDir, releasedBlock } from "./commands/init.js";

/**
 * v3.0.0: a project that an earlier version set up has skills and a guidance block that say how to drive runs. This shows what would
 * replace them, and does it with `--apply`. Only what is byte for byte what a release wrote is touched, and it is moved, never deleted.
 */
export interface SetupItem { action: "add" | "replace" | "move" | "runs" | "keep"; path: string; why: string }

/** What there is, and what would happen to it. `runs`: a skill that drives runs, which only a person can decide about. */
export function oldSetup(cwd: string): SetupItem[] {
  const evidence = agentSkillEvidence(cwd), items: SetupItem[] = evidence.links.map((path) => ({ action: "keep", path, why: "it is a link, and may lead out of this project" }));
  for (const { skill, dir, removable, current, leftovers, unproven } of evidence.skills) {
    if (skill === CHECK_SKILL) { if (unproven.length) items.push({ action: "keep", path: dir, why: "it was edited here" }); continue; }
    if (removable) items.push(current ? { action: "runs", path: dir, why: "drives runs; it is as a release wrote it" } : { action: "move", path: dir, why: "no release has it any more" });
    else items.push({ action: "keep", path: dir, why: `it was edited here, or is not from a release (${relative(dir, unproven[0] ?? dir) || "the folder"})` });
    if (!removable) items.push(...leftovers.map((path): SetupItem => ({ action: "move", path, why: "no release has it any more" })));
  }
  const hosts = hostTargets(cwd), own = (path: string): boolean => !guidanceLink(cwd, path) && entryStat(path)?.isFile() === true;
  for (const { skillsDir, docPath } of hosts) {
    const linked = own(docPath) ? undefined : behind(docPath), bytes = own(docPath) ? readFileSync(docPath) : undefined, block = BLOCK.exec(linked?.text ?? bytes?.toString("utf8") ?? "")?.[0];
    if (linked && block !== undefined && block !== currentBlock) {
      // CLAUDE.md often leads to AGENTS.md, which is changed in its own right.
      if (!hosts.some((host) => own(host.docPath) && realpathSync(host.docPath) === linked.path)) items.push({ action: "keep", path: docPath, why: "it is a link, and what it leads to has an earlier text of tickmarkr" });
    } else if (block !== undefined && block !== currentBlock && bytes && !Buffer.from(bytes.toString("utf8")).equals(bytes)) {
      items.push({ action: "keep", path: docPath, why: "it is not in UTF-8, so it could not be written back as it is" });
    } else if (block !== undefined && block !== currentBlock) {
      items.push(releasedBlock(block) ? { action: "replace", path: docPath, why: "the text between the two tickmarkr lines, which a release wrote" } : { action: "keep", path: docPath, why: "the text between the two tickmarkr lines was edited. For the new one take it out, with both lines, and run tickmarkr init --agent --docs" });
    }
    const dest = join(skillsDir, CHECK_SKILL);
    if (!guidanceLink(cwd, dest) && !entryStat(dest) && (block !== undefined || entryStat(skillsDir)?.isDirectory())) items.push({ action: "add", path: dest, why: "the skill that checks commits" });
  }
  return items;
}

/** What a linked file leads to. */
function behind(path: string): { path: string; text: string } | undefined {
  try { const to = realpathSync(path); return { path: to, text: readFileSync(to, "utf8") }; } catch { return undefined; }
}

/** An agent reads those of the home folder in each project. They may be a person's own, so they are only named. */
function inHome(cwd: string): string[] {
  return [".claude/skills", ".agents/skills", ".codex/skills"].flatMap((at) => {
    const dir = join(homedir(), at);
    if (dir === join(cwd, at)) return [];
    try { return readdirSync(dir).filter((name) => name.startsWith("tickmarkr-") && name !== CHECK_SKILL).map((name) => `~/${at}/${name}`); } catch { return []; }
  });
}

/** The newest run, where its work may still go on. */
function unfinishedRun(cwd: string): string | undefined {
  const id = Journal.latestRunId(cwd, { withJournal: true });
  if (!id) return undefined;
  let events: JournalEvent[];
  try { events = Journal.open(cwd, id).read(); } catch { return id; }
  const end = events.filter(({ event }) => event === "run-end").at(-1)?.data as Record<string, unknown> | undefined;
  const open = !runHasEnded(events) || (!events.some(({ event }) => event === "superseded") && (end?.fatal === true || ["pending", "running", "parked", "blocked", "failed", "human"].some((bucket) => Array.isArray(end?.[bucket]) && (end[bucket] as unknown[]).length > 0)));
  return open ? id : undefined;
}

/** `.tickmarkr` can lie on another disk. */
function move(from: string, to: string): void {
  try { renameSync(from, to); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true });
  }
}

export interface SetupOptions { apply?: boolean; keepRuns?: boolean; removeRuns?: boolean; json?: boolean }
export function cleanSetup(cwd: string, { apply = false, keepRuns = false, removeRuns = false, json = false }: SetupOptions): { out: string; code: number } {
  if (keepRuns && removeRuns) throw new Error("--keep-runs and --remove-runs exclude each other");
  if (isLinkedWorktree(cwd)) throw new Error("clean --setup changes the main checkout of a project, and this is a worktree of it");
  const items = oldSetup(cwd), change = items.filter(({ action }) => action === "move" || action === "replace" || action === "add"), runs = items.filter(({ action }) => action === "runs");
  const old = items.some(({ action }) => action !== "add" && action !== "keep");
  const said = (item: SetupItem): string => ({ add: "add     ", replace: "replace ", move: "move    ", runs: removeRuns ? "move    " : keepRuns ? "keep    " : "you say ", keep: "keep    " })[item.action] + ` ${relative(cwd, item.path) || "."} — ${item.why}`;
  const answer = (out: string[], code: number, saved?: string): { out: string; code: number } => ({ out: json ? JSON.stringify({ apply, items: items.map((item) => ({ ...item, path: relative(cwd, item.path) })), saved: saved && relative(cwd, saved), said: out }, null, 2) : out.join("\n"), code });
  const home = inHome(cwd), elsewhere = home.length ? [`Also in your home folder, where an agent reads them in every project. This command leaves them alone: ${home.join(", ")}`] : [];
  if (!old) return answer([items.length ? "Nothing here to replace." : "No old setup in this project.", ...items.filter(({ action }) => action === "keep").map(said), ...elsewhere, "tickmarkr init --agent installs the skill that checks commits."], 0);
  if (!apply) {
    return answer(["What tickmarkr 3 would change in this project. Nothing is changed yet.", ...items.map(said),
      ...(runs.length && !keepRuns && !removeRuns ? ["Do you still use `tickmarkr run` here? Then add --keep-runs, else --remove-runs."] : []),
      ...elsewhere, "Not touched: your settings, runs, branches and worktrees, and what lies outside this project.",
      `To do it: tickmarkr clean --setup --apply${runs.length ? removeRuns ? " --remove-runs" : keepRuns ? " --keep-runs" : " --keep-runs (or --remove-runs)" : ""}. What it replaces or moves goes to ${stateDirName(cwd)}/old-setup.`], 0);
  }
  if (runs.length && !keepRuns && !removeRuns) throw new Error("this project has the skills that drive runs. Say --keep-runs if you still use `tickmarkr run` here, or --remove-runs");
  if (isRunLockLive(cwd)) throw new Error("a run is active here, or its owner cannot be checked. Its agent may be reading these skills. Try again when it has ended");
  const open = removeRuns && runs.length ? unfinishedRun(cwd) : undefined;
  if (open) throw new Error(`run ${open} has not finished all its tasks, and continuing it needs these skills. Finish it, or use --keep-runs`);

  const kept = join(tickmarkrDir(cwd), "old-setup");
  if (entryStat(kept) && !entryStat(kept)?.isDirectory()) throw new Error(`${relative(cwd, kept)} is no folder of its own, so the originals would lie somewhere else. Move it away first`);
  const saved = join(kept, new Date().toISOString().replace(/[:.]/g, "-")), keep = (path: string): string => { const to = join(saved, relative(cwd, path)); mkdirSync(dirname(to), { recursive: true }); return to; };
  const replaced = change.filter(({ action }) => action === "replace"), moved = [...change.filter(({ action }) => action === "move"), ...(removeRuns ? runs : [])], stored = replaced.length + moved.length > 0;
  // The new skill first, and in one step, so that the project is never without one.
  for (const { path } of change.filter(({ action }) => action === "add")) {
    const made = keep(`${path}.new`);
    cpSync(packagedSkillDir(CHECK_SKILL), made, { recursive: true });
    mkdirSync(dirname(path), { recursive: true });
    move(made, path);
  }
  try {
    for (const { path } of replaced) {
      const text = readFileSync(path, "utf8");
      writeFileSync(keep(path), text);
      writeFileSync(path, text.replace(BLOCK, () => currentBlock));
    }
    for (const { path } of moved) move(path, keep(path));
  } catch (error) { throw new Error(`stopped halfway: ${error instanceof Error ? error.message : String(error)}. What was moved so far is in ${relative(cwd, saved)}; run the same command again to go on`); }
  if (!stored) rmSync(saved, { recursive: true, force: true });
  const tracked = gitSync(cwd, ["status", "--porcelain", "--untracked-files=all", "--", ...items.map(({ path }) => relative(cwd, path))]).stdout.trim() !== "";
  return answer(["Done.", ...items.map(said), ...(stored ? [`The originals are in ${relative(cwd, saved)}. To put them back: cp -R ${relative(cwd, saved)}/. .${change.some(({ action }) => action === "add") ? " (the new skill then stays beside them)" : ""}`] : []),
    ...(tracked ? ["Some of these files are in Git: look at the change with git status, and commit it. Until then `tickmarkr verify` refuses, because the folder has uncommitted changes."] : [])], 0, stored ? saved : undefined);
}
