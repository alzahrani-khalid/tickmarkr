import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { globalConfigDir, ownRepoOverlayPath, repoOverlayPath } from "../../config/config.js";
import type { Approval, Request, Review } from "../../fleet/action-view.js";
import { planDefaults } from "../../fleet/defaults.js";
import { hash } from "../../fleet/policy-store.js";
import type { ScreenSource } from "../../fleet/screen.js";
import { selectedProject } from "./fleet-projects.js";
import { writeFleetOverlay } from "./fleet.js";

// Inherited input is read-only. Only a checkout's own file or the user's
// config can be a destination. Recheck both sources just before the rename.
function unchanged(repo: string, src: ScreenSource) {
  const local = repoOverlayPath(repo);
  if (resolve(ownRepoOverlayPath(repo)) !== resolve(src.paths.repo) || resolve(local) !== resolve(src.inherited ?? src.paths.repo)
    || resolve(src.paths.user) !== resolve(globalConfigDir(), "config.yaml")) throw new Error("Settings location changed. Reopen Fleet.");
  return [src.paths.user, local].map((path, i) => {
    const parent = lstatSync(dirname(path), { throwIfNoEntry: false });
    const info = lstatSync(path, { throwIfNoEntry: false });
    if ((parent && !parent.isDirectory()) || (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())))
      throw new Error(`Cannot share settings through a link or another user's file: ${path}`);
    const text = i === 0 ? src.inputs.userText : src.inputs.repoText;
    if (info ? !readFileSync(path).equals(Buffer.from(text)) : !!text) throw new Error("Settings changed. Open a new preview.");
    return info && { mode: info.mode & 0o777, dev: info.dev, ino: info.ino };
  });
}

export function defaultsReview(cwd: string, source: ScreenSource, request: Extract<Request, {kind: "defaults"}>, now: number, approval?: Approval): Review {
  const share = request.direction !== "follow", choice = request.project;
  if (choice && share) throw new Error("Only the open project can supply defaults.");
  const { repo, src }: { repo: string; src: ScreenSource } = choice ? selectedProject(cwd, source, choice) : { repo: cwd, src: source };
  const target = choice ? [`Project: ${repo}`, "This may also affect worktrees sharing that file."] : [];

  const before = unchanged(repo, src);
  const { direction, changes, exceptions, texts, layer } = planDefaults(src, request.direction);
  const access = direction === "access";
  const reviewed = { ...request, direction };
  const path = src.paths[layer], data = texts[`${layer}Text`];
  const body = [...target, access ? "First, review the missing model settings. This changes your user settings for all projects."
    : share ? "Default on this computer. Separate project choices still win."
    : "Remove the listed local choices. Future default changes will apply here.",
    access ? "! These subscriptions may be used for any permitted role, not just this team. No jobs are saved in this step."
      : "Only manual assignments. No sign-ins, permissions or automatic policies are copied.",
    ...(changes.length ? [`Write: ${path}`, "", ...changes] : [exceptions.length ? "No compatible changes to save. See the exceptions below." : "Nothing needs to be written."]),
    ...(exceptions.length ? ["", "Kept unchanged", ...exceptions] : [])];
  const stamp = hash([reviewed, before, src.paths, src.inherited, src.inputs.repoText, src.inputs.userText, body, data]);
  if (!approval) return { title: access ? "Enable models before sharing?" : share ? "Make this my default team?" : choice ? "Apply my defaults to this project?" : "Use my defaults here?", body,
    ...(changes.length ? { approval: { request: reviewed, stamp, expires: now + 300_000 } } : {}) };
  if (direction !== request.direction || approval.request.kind !== "defaults" || approval.request.direction !== direction || !changes.length || approval.stamp !== stamp || !Number.isFinite(approval.expires) || approval.expires <= now || approval.expires > now + 300_000)
    throw new Error("Settings or review changed. Preview again.");
  const info = before[share ? 0 : 1];
  let backup: string | undefined;
  if (info) {
    const dir = join(globalConfigDir(), "backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o022)) throw new Error("Fleet needs a private backup folder.");
    backup = join(dir, `fleet-${layer}-${now}-${randomUUID()}.yaml`);
    writeFileSync(backup, src.inputs[`${layer}Text`], { flag: "wx", mode: 0o600 });
  }
  writeFleetOverlay(path, () => data, { privateMode: info?.mode ?? 0o600, beforeRename: () => {
    if (choice && selectedProject(cwd, source, choice).repo !== repo) throw new Error("Project changed. Preview again.");
    if (hash(unchanged(repo, src)) !== hash(before)) throw new Error("Settings changed. Preview again.");
  } });
  return { title: access ? "Model settings saved" : share ? "Default team saved" : exceptions.length ? "Updated compatible jobs" : "Following your defaults", body: [
    ...target, `Saved: ${path}`, ...(backup ? [`Backup: ${backup}`] : []),
    access ? "No jobs were changed. Choose Make this my default team to review the assignments next." : share ? "Projects without their own choices now follow these defaults. To keep this project in sync too, choose Use my defaults here." : "Only this project's settings changed.",
    "Running assignments stay the same.", ...(exceptions.length ? ["Kept unchanged", ...exceptions] : []),
  ] };
}
