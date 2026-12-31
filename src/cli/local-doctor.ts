import { formatDoctorAgeForInit, doctorAgeMs, readDoctor } from "../adapters/registry.js";
import { loadConfig } from "../config/config.js";
import { neverEnds, watches } from "../gates/watches.js";
import { gitSync } from "../run/git.js";
import { outdatedIn } from "../run/installation.js";
import { localFilesFinding } from "../run/local-files.js";
import { resolveTestIntent } from "../run/test-intent.js";
import { oldSetup } from "./old-setup.js";
import { defaultBase, repositoryGap } from "./repository-gap.js";
import { noTestRan } from "./verify-answer.js";

export interface LocalCheck { verdict: "pass" | "warn"; name: string; detail: string }

const NODE = [20, 3] as const;

/**
 * v3.0.0: what `tickmarkr verify --local` needs here, and what would make its answer INCOMPLETE or a refusal. It asks no model, starts no
 * agent CLI, runs no command of the project and writes nothing.
 */
export async function localChecks(cwd: string, globalDir?: string): Promise<LocalCheck[]> {
  const rows: LocalCheck[] = [], row = (verdict: LocalCheck["verdict"], name: string, detail: string) => { rows.push({ verdict, name, detail }); };
  const git = (...args: string[]) => { const { status, stdout } = gitSync(cwd, args); return status === 0 ? stdout.trim() : undefined; };
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number), old = major < NODE[0] || (major === NODE[0] && minor < NODE[1]);
  row(old ? "warn" : "pass", "versions", `Node ${process.versions.node}${old ? `, and tickmarkr needs ${NODE.join(".")} or later` : ""}, ${git("--version") ?? "Git unknown"}`);
  const gap = await repositoryGap(cwd);
  if (gap) return row("warn", "repository", gap), rows;

  // Without its optional locks: a plain status would write what it read into the index.
  const dirty = git("--no-optional-locks", "status", "--porcelain", "--untracked-files=all")?.split("\n").filter(Boolean) ?? [];
  row(dirty.length ? "warn" : "pass", "commit", dirty.length ? `${dirty.length} file${dirty.length > 1 ? "s are" : " is"} not committed (${dirty.slice(0, 3).map((line) => line.replace(/^.{1,2} +/, "")).join(", ")}${dirty.length > 3 ? ", …" : ""}). verify checks a commit, and refuses until everything is in one or ignored` : `everything is committed, at ${git("rev-parse", "--short", "HEAD")}`);
  const base = await defaultBase(cwd), at = git("rev-parse", "--verify", "--quiet", `${base}^{commit}`), related = at !== undefined && git("merge-base", base, "HEAD") !== undefined;
  row(related ? "pass" : "warn", "base", at === undefined ? `there is no branch ${base}. Name the one that the work goes into: --base <branch>`
    : !related ? `${base} and this commit have no commit in common here` : at === git("rev-parse", "HEAD") ? `${base} is this very commit. Work on a branch, or name an earlier commit with --base` : `compared with ${base}, unless --base names another`);
  if (git("rev-parse", "--is-shallow-repository") === "true") row("warn", "history", "this clone has only a part of the history, so the base may be missing. Get the rest: git fetch --unshallow");
  if (gitSync(cwd, ["reflog", "exists", "HEAD"]).status !== 0) row("warn", "history", "Git keeps no log of HEAD here, so a check cannot prove that nobody moved the branch meanwhile. git config core.logAllRefUpdates true");

  try {
    const { commands, intent } = resolveTestIntent(cwd, loadConfig(cwd, globalDir === undefined ? {} : { globalDir }));
    const waiting = commands.test === undefined ? undefined : watches(commands.test, cwd);
    if (waiting) row("warn", "tests", neverEnds(waiting));
    else if (intent === "configured") row("pass", "tests", `verify runs: ${commands.test}`);
    else if (intent) row("warn", "tests", "the settings say that this project has no tests (gates.noTests), so a GREEN here means that nothing ran the code");
    else row("warn", "tests", noTestRan(cwd).why);
  } catch (error) { row("warn", "settings", `they cannot be read: ${(error as Error).message.split("\n")[0]}`); }
  const packages = outdatedIn(cwd);
  if (packages) row("warn", "packages", `${packages.said}. Run: ${packages.command}`);
  const files = localFilesFinding(cwd, gitSync);
  if (files) row(files.verdict, "local-files", files.detail);
  const setup = oldSetup(cwd).filter(({ action }) => action !== "add" && action !== "keep");
  if (setup.length) row("warn", "old setup", `${setup.length} file${setup.length > 1 ? "s" : ""} of an earlier version. See what would change: tickmarkr clean --setup`);
  const health = readDoctor(cwd), age = doctorAgeMs(cwd), ready = Object.entries(health ?? {}).filter(([, one]) => one.installed && one.authed).map(([name]) => name);
  row("pass", "reviewer", `${ready.length && age !== null ? `${ready.join(", ")} answered ${formatDoctorAgeForInit(age)} ago; nothing was asked now` : "not probed"}. verify --local needs none; tickmarkr doctor --probe asks them`);
  return rows;
}
