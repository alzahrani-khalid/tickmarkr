import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { withoutExecutionBudget } from "../run/execution-budget.js";
import { addDetachedWorktree, gitSync, PRESERVE_PRODUCER_TRAILER, rawGitBytes, removeWorktree } from "../run/git.js";
import type { Replacement } from "./do-model.js";

// No user path or ref is ever interpolated into a command. Never let a
// preview fetch objects, refresh the index or interpret a user pathspec.
export function git(repo: string, ...args: string[]): string {
  const r = gitSync(repo, ["--no-replace-objects", "--literal-pathspecs", ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
  if (r.status !== 0) throw new Error(`Cannot ${args[0]} in this checkout. ${r.stderr?.trim().split("\n")[0] ?? ""}`);
  return r.stdout.replace(/\n$/, "");
}

export function cleanHead(repo: string): string {
  if (["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX"].some(k => process.env[k])) {
    throw new Error("Run from the repository root without Git path overrides.");
  }
  if (realpathSync(git(repo, "rev-parse", "--show-toplevel")) !== repo) throw new Error("Run tkr do from the repository root.");
  const state = lstatSync(join(repo, ".tickmarkr"), { throwIfNoEntry: false });
  if (state && !state.isDirectory()) throw new Error("Expected a real .tickmarkr directory.");
  if (git(repo, "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")) {
    throw new Error("Commit or set aside local changes first. Use tkr route for advice only.");
  }
  return git(repo, "rev-parse", "--verify", "HEAD^{commit}");
}

function changedPaths(repo: string, from: string, to: string) {
  return git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", from, to).split("\0").filter(Boolean);
}

// This confirmation authorizes exact paths, even if the wider repository
// policy sometimes allows scope deviations. Check both sides of a rename.
export function committedRange(repo: string, base: string, head: string, files: string[], author: string) {
  const mergeBase = git(repo, "merge-base", base, head);
  if (mergeBase === head) throw new Error("Nothing to verify against this base.");
  const changed = changedPaths(repo, mergeBase, head);
  if (!changed.length) throw new Error("No file changes to verify.");
  const outside = changed.filter(f => !files.includes(f));
  if (outside.length) throw new Error(`Committed changes outside --files: ${JSON.stringify(outside)}. Inspect the diff before approving more paths.`);
  // A trailer can contradict an attribution; its absence can never establish one.
  const producers = git(repo, "log", "--no-show-signature", `--format=%(trailers:key=${PRESERVE_PRODUCER_TRAILER},valueonly)`, `${mergeBase}..${head}`)
    .split("\n").map(t => t.trim().replace(/ attempt \d+$/, "")).filter(Boolean);
  if (producers.some(p => p !== author)) throw new Error("Declared --author conflicts with a recorded producer. Check the range and its actual authors before verifying.");
  return mergeBase;
}

export function checkPaths(files: string[]) {
  if (new Set(files).size !== files.length || files.some(name => !name || name.split("/").some(p => !/^[a-zA-Z0-9_@-][a-zA-Z0-9_.@ -]*$/.test(p)
    || /^(?:node_modules|vendor)$/i.test(p) || p.trim() !== p))) {
    throw new Error("Use unique literal repository-relative --files paths, not globs, hidden files or traversal.");
  }
}

// Require ordinary, tracked text with exactly the bytes that were approved.
// This also refuses symlinked parents, gitlinks, filters and case aliases.
export function source(repo: string, head: string, name: string) {
  const path = join(repo, name);
  const row = git(repo, "ls-tree", "-z", head, "--", name);
  const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(row)?.[1];
  if (!oid || row.split("\t")[1] !== name + "\0" || realpathSync(path) !== path) throw new Error(`Expected a tracked regular file: ${name}`);
  const s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || s.size > 1024 * 1024) throw new Error(`Expected a small unlinked file: ${name}`);
  const bytes = readFileSync(path);
  if (bytes.includes(0) || !bytes.equals(rawGitBytes(repo, ["cat-file", "blob", oid]))) throw new Error(`Binary or changed source: ${name}`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function replacements(originals: Map<string, string>, changes: Replacement[]) {
  const edits = new Map<string, { at: number; end: number; after: string }[]>();
  for (const { file, before, after } of changes) {
    const text = originals.get(file);
    if (text === undefined) throw new Error(`Proposal exceeded agreed scope: ${file}`);
    const at = text.indexOf(before), end = at + before.length;
    const rows = edits.get(file) ?? [];
    if (!before || at < 0 || text.lastIndexOf(before) !== at || before === after || rows.some(r => r.end > at && r.at < end)) {
      throw new Error(`Ambiguous, overlapping or empty replacement: ${file}`);
    }
    rows.push({ at, end, after }); edits.set(file, rows);
  }
  const result = new Map<string, string>();
  for (const [file, rows] of edits) {
    let text = originals.get(file)!;
    for (const { at, end, after } of rows.sort((a, b) => b.at - a.at)) text = text.slice(0, at) + after + text.slice(end);
    if (!text.trim() || text === originals.get(file)) throw new Error(`Empty result or no change: ${file}`);
    result.set(file, text);
  }
  return result;
}

export async function isolated<T>(repo: string, head: string, run: (cwd: string) => Promise<T>) {
  const root = realpathSync(tmpdir());
  if (root === repo || root.startsWith(repo + sep)) throw new Error("Select a temporary directory outside the repository.");
  const parent = mkdtempSync(join(root, "tickmarkr-do-")), cwd = join(parent, "candidate");
  try {
    const added = await addDetachedWorktree(repo, cwd, head, undefined, { logHead: true });
    if (added.code !== 0) throw new Error("Cannot create an isolated checkout.");
    try {
      if (cleanHead(cwd) !== head) throw new Error("Wrong isolated checkout.");
      return await run(cwd);
    } finally { await withoutExecutionBudget(() => removeWorktree(repo, cwd)); }
  } finally { rmSync(parent, { recursive: true, force: true }); }
}

export function commitProposal(repo: string, cwd: string, head: string, allowed: string[], changes: Replacement[], author: string) {
  if (cleanHead(cwd) !== head || git(cwd, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD") throw new Error("Candidate moved before editing.");
  const result = replacements(new Map(allowed.map(name => [name, source(cwd, head, name)])), changes);
  for (const [file, text] of result) writeFileSync(join(cwd, file), text);
  git(cwd, "add", "--", ...result.keys());
  git(cwd, "commit", "--no-gpg-sign", "-m", `tickmarkr: proposed edit by ${author}`, "-m", `${PRESERVE_PRODUCER_TRAILER}: ${author}`);
  const commit = cleanHead(cwd);
  const changed = changedPaths(cwd, head, commit);
  if (git(cwd, "rev-parse", `${commit}^`) !== head || changed.length !== result.size || changed.some(f => !result.has(f) || source(cwd, commit, f) !== result.get(f))) {
    throw new Error("Committed change does not match the exact proposal.");
  }
  // Create-only. Even a collision cannot reset another branch or move main.
  const branch = `tickmarkr/do-${randomBytes(8).toString("hex")}`;
  git(repo, "update-ref", "--no-deref", `refs/heads/${branch}`, commit, "");
  return { branch, commit, changed };
}
