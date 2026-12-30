import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitSync, shGitOk } from "../run/git.js";
import { givenLocalFiles, settingsFilesOf } from "../run/local-files.js";
import { formsOf, secretsAt } from "../run/local-secrets.js";
import type { GateResult } from "./types.js";

const read = (worktree: string, args: readonly string[]): string => {
  const { status, stdout } = gitSync(worktree, args);
  if (status !== 0 && !(status === 1 && args[0] === "grep")) throw new Error(`git ${args[0]} could not read the commits of this task`);
  return stdout;
};
/**
 * v2.60.0: a `.env` that this worktree got from the main checkout holds the values of one computer. In which files of these commits they are:
 * in any commit, because a later one that takes a secret out leaves it in the history.
 */
function heldIn(worktree: string, baseRef: string, from: string, files: readonly string[]): string[] {
  const all = [...new Set([...files, ...settingsFilesOf(from, gitSync)])], held = new Set<string>(), secrets = secretsAt(from, all).flatMap(formsOf);
  const committed = new Set(read(worktree, ["ls-tree", "-rz", "--name-only", "HEAD"]).split("\0"));
  for (const path of all.filter((one) => committed.has(one))) {
    const kept = gitSync(worktree, ["show", `HEAD:${path}`]);
    try { if (kept.status === 0 && kept.stdout.trim() && kept.stdout.trim() === readFileSync(join(from, path), "utf8").trim()) held.add(path); } catch { /* it is gone there */ }
  }
  if (!secrets.length) return [...held];
  const found = new Map<string, Set<string>>();
  const keep = (secret: string, path: string): void => { found.set(secret, (found.get(secret) ?? new Set()).add(path)); };
  const words = read(worktree, ["log", "--format=%B", `${baseRef}..HEAD`, "--"]);
  for (const secret of secrets) if (words.includes(secret)) keep(secret, "a commit message");
  let path = "";
  for (const line of read(worktree, ["log", "-p", "-U0", "-c", "--format=", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", `${baseRef}..HEAD`, "--"]).split("\n")) {
    if (line.startsWith("+++ ")) { path = line.slice(4).replace(/^b\//, ""); continue; }
    if (!/^[+ ]*\+/.test(line)) continue;
    for (const secret of secrets) if (line.includes(secret)) keep(secret, path);
  }
  // Git shows nothing of what is in a file that is no text.
  const others = new Map<string, string[]>();
  let commit = "";
  for (const row of read(worktree, ["log", "-z", "-m", "--format=tree:%H", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", `${baseRef}..HEAD`, "--"]).split("\0")) {
    const [, next] = /^\n?tree:([0-9a-f]+)/.exec(row) ?? [], [, other] = /^\n?-\t-\t(.+)$/s.exec(row) ?? [];
    if (next) commit = next;
    else if (other) others.set(commit, [...others.get(commit) ?? [], other]);
  }
  if (!found.size && !others.size) return [...held];
  const scratch = mkdtempSync(join(tmpdir(), "tickmarkr-held-"));
  try {
    writeFileSync(join(scratch, "patterns"), secrets.join("\n"), { mode: 0o600 });
    for (const [at, paths] of others) for (let i = 0; i < paths.length; i += 500) {
      for (const row of read(worktree, ["grep", "-oaFz", "--no-color", "--no-line-number", "--no-column", "-f", join(scratch, "patterns"), at, "--", ...paths.slice(i, i + 500).map((one) => `:(literal)${one}`)]).split("\n")) {
        const [where, inside = ""] = row.split("\0");
        for (const secret of secrets) if (inside.includes(secret)) keep(secret, where!.slice(at.length + 1));
      }
    }
    if (!found.size) return [...held];
    // What the project had committed before is no secret of this computer.
    writeFileSync(join(scratch, "patterns"), [...found.keys()].join("\n"), { mode: 0o600 });
    const before = read(worktree, ["grep", "-ohaF", "-f", join(scratch, "patterns"), baseRef, "--"]);
    for (const [secret, paths] of found) if (!before.includes(secret)) for (const one of paths) held.add(one);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return [...held];
}

export async function evidenceGate(
  worktree: string,
  baseRef: string,
): Promise<GateResult & { commits: string[] }> {
  const commits = (await shGitOk(`git rev-list '${baseRef}..HEAD'`, worktree)).trim().split("\n").filter(Boolean);
  if (!commits.length) {
    return { gate: "evidence", pass: false, details: "no commits — worker claimed work but committed nothing", commits: [] };
  }
  const stat = (await shGitOk(`git diff --stat '${baseRef}..HEAD'`, worktree)).trim();
  if (!stat) {
    return { gate: "evidence", pass: false, details: "commits exist but the cumulative diff is empty", commits };
  }
  const { from, files } = givenLocalFiles(worktree), held = from === undefined ? [] : heldIn(worktree, baseRef, from, files);
  if (held.length) {
    return { gate: "evidence", pass: false, details: `${held.join(", ")}: the commits hold what is in a file of the main checkout that Git ignores${files.length ? ` (${files.slice(0, 5).join(", ")})` : ""}. Take it out of every commit of this branch. One more commit that removes it is not enough, because the history keeps it.`, commits };
  }
  return { gate: "evidence", pass: true, details: `${commits.length} commit(s):\n${stat}`, commits };
}
