import type { SpawnSyncReturns } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shq } from "../adapters/types.js";

/** The folder with the sitecustomize.py that every Python reads from PYTHONPATH when it starts. */
export const PYTHON_START = fileURLToPath(new URL("../../fixtures/python", import.meta.url));

/** Git's own folder of a linked worktree; undefined for any other checkout. */
function linkedGitDir(cwd: string): string | undefined {
  const link = lstatSync(join(cwd, ".git")).isFile() && /^gitdir: (.+)$/m.exec(readFileSync(join(cwd, ".git"), "utf8"))?.[1];
  return link ? resolve(cwd, link) : undefined;
}

/** The other checkouts of the project that `here` is a linked worktree of. */
function otherCheckouts(here: string, gitdir: string): string[] {
  const common = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim());
  const linked = readdirSync(join(common, "worktrees")).flatMap((name) => {
    try { return [dirname(resolve(common, "worktrees", name, readFileSync(join(common, "worktrees", name, "gitdir"), "utf8").trim()))]; } catch { return []; }
  });
  const all = [...(basename(common) === ".git" ? [dirname(common)] : []), ...linked].flatMap((dir) => { try { return [realpathSync(dir)]; } catch { return []; } });
  return [...new Set(all)].filter((dir) => dir !== here);
}

type Git = (dir: string, args: string[]) => Pick<SpawnSyncReturns<string>, "status" | "stdout">;
const known = new Map<string, { python: boolean; index: string }>();
/** Whether Git knows a Python file in this checkout. Asked again when its index changed. */
export function hasPython(cwd: string, git: Git): boolean {
  const here = realpathSync(cwd);
  let index = "";
  try {
    const { ino, mtimeMs, size } = statSync(join(linkedGitDir(here) ?? join(here, ".git"), "index"));
    index = [ino, mtimeMs, size].join(" ");
  } catch { /* no index: asked each time */ }
  const last = known.get(here);
  if (last && index && last.index === index) return last.python;
  const files = git(cwd, ["ls-files", "-z", "--", "*.py"]);
  if (files.status !== 0) return false;
  known.set(here, { python: files.stdout !== "", index });
  return files.stdout !== "";
}

/**
 * Queue row 646: "pip install -e ." writes the path of the checkout it ran in into the environment, so in a worktree Python imported that
 * checkout's code. A worker's change was never tested, and at the merge-base the branch's code ran. With these variables Python takes the
 * code of the worktree it runs in (fixtures/python/sitecustomize.py). Nothing for the main checkout, and for a project without Python files.
 */
export function pythonCheckoutEnv(cwd: string, git: Git, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  try {
    const gitdir = linkedGitDir(cwd);
    if (gitdir === undefined || !hasPython(cwd, git)) return {};
    const here = realpathSync(cwd), others = otherCheckouts(here, gitdir);
    if (!others.length) return {};
    // An empty entry stands for the current folder.
    const own = env.PYTHONPATH ? env.PYTHONPATH.split(delimiter).filter((dir) => dir !== PYTHON_START) : [];
    return { PYTHONPATH: [PYTHON_START, ...own].join(delimiter), TICKMARKR_PYTHON_CHECKOUT: here, TICKMARKR_PYTHON_OTHERS: others.join(delimiter) };
  } catch { return {}; }
}

/** The same for a shell that builds an environment of its own. A PYTHONPATH that its start files set stays behind it. */
export const pythonCheckoutExport = (vars: Record<string, string>): string => Object.entries(vars).map(([name, value]) => name === "PYTHONPATH"
  ? `export PYTHONPATH=${shq(PYTHON_START)}"\${PYTHONPATH:+:$PYTHONPATH}"` : `export ${name}=${shq(value)}`).join("; ");
