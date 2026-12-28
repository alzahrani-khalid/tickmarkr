import { shq } from "../adapters/types.js";
import { shGit } from "../run/git.js";

/**
 * Why a folder cannot carry verified work yet, in the user's words: tickmarkr compares commits, so it needs a repository with one.
 * Undefined when nothing is missing, and for every other fault of Git, which the command that meets it reports itself.
 */
export async function repositoryGap(cwd: string): Promise<string | undefined> {
  const inside = await shGit("git rev-parse --is-inside-work-tree", cwd);
  if (inside.code === 128 && inside.stderr.includes("not a git repository (or any")) return "this folder is not in a Git repository. Run git init, then commit your project";
  if (inside.code !== 0) return;
  return (await shGit("git rev-parse --verify --quiet HEAD", cwd)).code === 1 ? "this repository has no commit yet. Commit your project first" : undefined;
}

/** The branch that work is compared with when the user names none: main, else master, else what the remote calls its default. */
export async function defaultBase(cwd: string): Promise<string> {
  for (const name of ["main", "master"]) if ((await shGit(`git rev-parse --verify --quiet ${shq(name)}`, cwd)).code === 0) return name;
  const remote = await shGit("git symbolic-ref --quiet --short refs/remotes/origin/HEAD", cwd);
  return remote.code === 0 && remote.stdout.trim() ? remote.stdout.trim() : "main";
}
