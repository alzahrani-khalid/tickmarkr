// Browse only on request, never on startup or cursor movement. List directory
// names first. Only a selected project's own settings and local evidence can
// be read, and that project can only FOLLOW, never supply a new global default.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ownRepoOverlayPath } from "../../config/config.js";
import { cleanHealth } from "../../fleet/load.js";
import type { ScreenSource } from "../../fleet/screen.js";
import type { ProjectChoice, Simple } from "../../fleet/simple.js";
import { assertGitTrust, trustedCommonDir } from "../../run/git-trust.js";

function folderOf(cwd: string) {
  assertGitTrust(cwd);
  const git = trustedCommonDir(cwd), parent = dirname(dirname(git));
  if (basename(git) !== ".git" || parent === dirname(parent)) throw new Error("Open Fleet in a project inside a workspace folder.");
  return parent;
}

const owned = (path: string, file = false) => {
  const s = lstatSync(path, { throwIfNoEntry: false });
  return s && s.uid === process.getuid?.() && !(s.mode & 0o022) && (file ? s.isFile() && s.nlink === 1 : s.isDirectory());
};
function candidate(folder: string, name: string, src: ScreenSource) {
  if (name.startsWith(".") || !name.trim() || name !== basename(name) || /[\p{Cc}\p{Cf}]/u.test(name)) return;
  const repo = join(folder, name), path = ownRepoOverlayPath(repo);
  const current = src.inherited ?? src.paths.repo;
  if (path === resolve(current) || (lstatSync(current, { throwIfNoEntry: false }) && path === realpathSync(current))) return;
  if (owned(repo) && owned(join(repo, ".git")) && owned(dirname(path)) && owned(path, true)) return repo;
}

export function nearbyProjects(cwd: string, src: ScreenSource): Extract<Simple, {page: "projects"}> {
  const folder = folderOf(cwd), names: string[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try { if (candidate(folder, entry.name, src)) names.push(entry.name); } catch { /* skip unreadable folders */ }
  }
  return { page: "projects", folder, names: names.sort(), at: 0 };
}

export function selectedProject(cwd: string, src: ScreenSource, choice: ProjectChoice) {
  const folder = folderOf(cwd);
  const repo = folder === choice.folder && candidate(folder, choice.name, src);
  if (!repo) throw new Error("Project moved or is not a safe destination. Reopen the list.");
  const path = ownRepoOverlayPath(repo), doctor = join(dirname(path), "doctor.json");
  const read = (file: string) => {
    if (!owned(file, true) || lstatSync(file).size > 8 * 1024 * 1024) throw new Error("Open Fleet in that project to review its settings.");
    return readFileSync(file, "utf8");
  };
  const health = lstatSync(doctor, { throwIfNoEntry: false }) ? cleanHealth(JSON.parse(read(doctor))) : null;
  return { repo, src: { paths: { repo: path, user: src.paths.user }, ctx: {}, inputs: { ...src.inputs, repoText: read(path), health } } satisfies ScreenSource };
}
