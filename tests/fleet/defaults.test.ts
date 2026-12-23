import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";
import { nearbyProjects } from "../../src/cli/commands/fleet-projects.js";
import { fleetAction } from "../../src/cli/commands/fleet-actions.js";
import { globalConfigDir, loadConfigWithMode, ownRepoOverlayPath } from "../../src/config/config.js";
import { type Approval, showDialog } from "../../src/fleet/action-view.js";
import { planDefaults, type Transfer } from "../../src/fleet/defaults.js";
import { loadFleetSource } from "../../src/fleet/load.js";
import { initialScreen, press } from "../../src/fleet/screen.js";
import { start } from "../../src/fleet/simple.js";
import { SHAPES } from "../../src/graph/schema.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";
import { keysFrom, open, text } from "./drive.js";
import { NOW, source } from "./world.js";

const a = "codex:gpt-6-astra", b = "codex:gpt-6-sol", c = "claude-code:opus", next = "codex:gpt-6.3-astra";
const ordered = (...channels: string[]) => ({ pool: { mode: "ordered", channels } });
const jobs = (...keys: string[]) => ({ map: { migration: ordered(...keys) } });
const overlay = (...keys: string[]) => stringify({ routing: jobs(...keys) });
const read = (path: string) => readFileSync(path, "utf8");
const config = (dir: string) => loadConfigWithMode(dir).cfg;
function world(userText: string, repoText: string) {
  const root = makeTestTempDir("fleet-defaults-");
  vi.stubEnv("XDG_CONFIG_HOME", join(root, "settings"));
  vi.stubEnv("HOME", root);
  const repo = join(root, "project"), other = join(root, "other");
  const path = ownRepoOverlayPath(repo), user = join(globalConfigDir(), "config.yaml");
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(other);
  writeFileSync(path, repoText);
  if (userText) {
    mkdirSync(dirname(user), { recursive: true });
    writeFileSync(user, userText, { mode: 0o600 });
  }
  const reload = () => loadFleetSource(repo, { adapters: [], now: NOW });
  const run = (direction: Transfer, approval?: Approval, now = NOW) =>
    fleetAction({ repo, adapters: [], src: reload(), now, guided: true }, { kind: "defaults", direction }, approval);
  return { repo, other, path, user, run, reload };
}
afterEach(() => vi.unstubAllEnvs());

describe("One manual team across projects", () => {
  test("sharing replaces built-in choices, not unrelated settings; ignores the project's commands, policy and credentials", async () => {
    const map = Object.fromEntries(SHAPES.map(id => [id, ordered(a, c, b)]));
    const repoText = stringify({ routing: { map, mode: "partner-led" }, judge: { adapter: "claude-code", model: "opus" },
      review: { prefer: [c, a], required: false }, consult: { prefer: [b] }, commands: { build: "must-not-run" } });
    const { path, repo, other, user, run } = world("", repoText);
    const preview = await run("share");
    expect(preview.approval?.request).toEqual({ kind: "defaults", direction: "share" });
    expect(preview.body.join("\n")).toContain(user);
    expect(() => read(user)).toThrow();
    expect((await run("share", preview.approval)).title).toBe("Default team saved");
    expect(read(path)).toBe(repoText);
    expect(statSync(user).mode & 0o777).toBe(0o600);
    expect(parse(read(user))).toEqual({ routing: { map }, judge: { adapter: "claude-code", model: "opus" }, review: { prefer: [c, a] }, consult: { prefer: [b] } });
    for (const id of SHAPES) expect(config(other).routing.map[id].pool).toEqual(config(repo).routing.map[id].pool);
    expect(config(other).review.required).toBe(true);
    expect((await run("share")).approval).toBeUndefined();
  });

  test("adding a missing level and exact allowed model is a distinct review, not assignment consent", async () => {
    const userText = stringify({ routing: { ...jobs(a), allow: { models: [a] } } });
    const project = stringify({ routing: { ...jobs(next, a), allow: { models: [a, next, c] } },
      tiers: { codex: { models: { "gpt-6.3-astra": "frontier", unused: "mid" } } } });
    const { run, user, other, path } = world(userText, project);
    const access = await run("share");
    expect(access.approval?.request).toEqual({ kind: "defaults", direction: "access" });
    expect(access.body.join(" ")).toMatch(/gpt-6.3-astra.*frontier.*allowed list/);
    expect((await run("share", access.approval)).blocked).toBe(true);
    expect(read(user)).toBe(userText);
    expect((await run("access", access.approval)).title).toBe("Model settings saved");
    expect(config(other).routing.allow?.models).toEqual([a, next]);
    expect(config(other).tiers.codex.models.unused).toBeUndefined();
    expect(config(other).routing.map.migration.pool?.channels).toEqual([a]);
    expect((await run("share", access.approval)).blocked).toBe(true);
    const again = await run("share");
    expect(again.approval?.request).toMatchObject({ direction: "share" });
    expect((await run("share", again.approval)).blocked).toBeFalsy();
    expect(config(other).routing.map.migration.pool?.channels).toEqual([next, a]);
    expect(read(path)).toBe(project);
  });

  test("follow removes only the local assignment, preserves comments and checking rules, and follows later user changes", async () => {
    const userText = stringify({ routing: jobs(a, c), judge: { adapter: "codex", model: "gpt-6-astra" }, review: { prefer: [a] }, consult: { prefer: [b] } });
    const repoText = "# project policy\n" + stringify({ routing: { ...jobs(b), deny: { models: ["codex:blocked"] } },
      judge: { adapter: "claude-code", model: "opus" }, review: { required: true, prefer: [c] }, consult: { prefer: [a] } });
    const { run, path, repo, user, reload } = world(userText, repoText);
    const review = await run("follow");
    expect(review.body.join("\n")).toContain(path);
    expect((await run("follow", review.approval)).title).toBe("Following your defaults");
    expect(read(user)).toBe(userText);
    expect(read(path)).toContain("# project policy");
    expect(config(repo).routing.deny?.models).toEqual(["codex:blocked"]);
    expect(config(repo).routing.map.migration.pool?.channels).toEqual([a, c]);
    expect(config(repo).judge.model).toBe("gpt-6-astra");
    expect(config(repo).review).toMatchObject({ required: true, prefer: [a] });
    expect(config(repo).consult.prefer).toEqual([b]);
    expect(text(reload(), { ...initialScreen(), simple: start("defaults") }).join(" ")).toContain("Using your defaults");
    expect((await run("follow")).approval).toBeUndefined();
    const folder = join(globalConfigDir(), "backups"), names = readdirSync(folder);
    expect(names).toHaveLength(1);
    const file = join(folder, names[0]);
    expect(read(file)).toBe(repoText);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(user, overlay(c));
    expect(config(repo).routing.map.migration.pool?.channels).toEqual([c]);
  });

  test("explicit pins, denies, narrower allowed lists, lower levels, API seats and custom preferences stay in place", () => {
    for (const [rule, why] of [
      [{ routing: { map: { migration: { pin: { via: "codex", model: "gpt-6-sol" } } } } }, /fixed/],
      [{ routing: { map: { migration: { prefer: [b] } } } }, /custom/],
      [{ routing: { ...jobs(b), deny: { workers: { models: [a] } } } }, /excluded/],
      [{ routing: { ...jobs(b), allow: { models: [b] } } }, /allowed list/],
      [{ routing: jobs(b), tiers: { codex: { models: { "gpt-6-astra": "cheap" } } } }, /below/],
      [{ routing: jobs(b), tiers: { codex: { channel: "api" } } }, /subscription/],
    ] as const) {
      const repoText = stringify(rule), result = planDefaults(source({ userText: overlay(a, c), repoText }), "follow");
      expect(result.exceptions.join(" ")).toMatch(why);
      expect(result.texts.repoText).toBe(repoText);
      expect(result.changes).toEqual([]);
    }
    const denied = planDefaults(source({ repoText: overlay(a), userText: stringify({ routing: { deny: { models: [a] } } }) }), "share");
    expect(denied.changes).toEqual([]);
    expect(denied.exceptions.join(" ")).toMatch(/excluded/);
    const src = source({ repoText: overlay(a) });
    src.inputs.health!.codex.modelBilling = { "gpt-6-astra": "api" };
    expect(planDefaults(src, "share").changes).toHaveLength(0);
  });

  test("no permission or level proposal for a project-denied, paid or explicitly masked worker", () => {
    for (const project of [{ routing: { ...jobs(next), deny: { models: [next] } } }, { routing: jobs(next), tiers: { codex: { channel: "api" } } }, { routing: jobs(next) }]) {
      const repoText = stringify({ ...project, tiers: { codex: { ...project.tiers?.codex, models: { "gpt-6.3-astra": "frontier" } } } });
      const userText = stringify({ routing: { allow: { models: [a] } }, ...(!project.tiers && !("deny" in project.routing) ? { tiers: { codex: { models: { "gpt-6.3-astra": null } } } } : {}) });
      const result = planDefaults(source({ repoText, userText }), "share");
      expect(result.direction).toBe("share");
      expect(result.changes).toHaveLength(0);
      expect(result.texts.userText).toBe(userText);
    }
  });

  test("stale sources, replay, expired approvals and linked files cannot overwrite settings", async () => {
    const { user, path, other, run } = world(overlay(b), overlay(a));
    const preview = await run("share");
    expect(preview.approval).toBeDefined();
    expect((await run("share", preview.approval, NOW + 300_000)).blocked).toBe(true);
    writeFileSync(path, overlay(a, c));
    expect((await run("share", preview.approval)).blocked).toBe(true);
    const second = await run("share");
    writeFileSync(user, overlay(c));
    expect((await run("share", second.approval)).blocked).toBe(true);
    expect(read(user)).toBe(overlay(c));
    const alt = join(other, "redirect");
    mkdirSync(alt);
    const target = join(alt, "config.yaml");
    writeFileSync(target, overlay(a));
    const { renameSync } = await import("node:fs");
    renameSync(path, `${path}.old`);
    symlinkSync(target, path);
    expect((await run("share")).blocked).toBe(true);
    expect((await run("follow")).blocked).toBe(true);
    expect(read(target)).toBe(overlay(a));
  });

  test("an inherited checkout never writes through to the main checkout", () => {
    const src = { ...source({ userText: overlay(a), repoText: overlay(b) }), inherited: "/main/config.yaml" };
    const follow = planDefaults(src, "follow");
    expect(follow.changes).toEqual([]);
    expect(follow.exceptions.join(" ")).toContain("main checkout");
    expect(follow.texts.repoText).toBe(overlay(b));
  });

  test("the guided menu separates share and follow; repeated Enter cannot approve", async () => {
    const { reload, run } = world(overlay(b), overlay(a));
    const src = reload(), home = { ...initialScreen(), simple: start("defaults") };
    expect(text(src, home).join(" ")).toContain("Make this my default team");
    expect(press(src, home, "enter").action).toMatchObject({ kind: "preview", request: { kind: "defaults", direction: "share" } });
    expect(press(src, keysFrom(src, home, "down"), "enter").action).toMatchObject({ kind: "preview", request: { direction: "follow" } });
    const review = await run("share");
    const confirm = showDialog(home, { kind: "review", review: { ...review, guided: true } });
    expect(text(src, confirm).join(" ")).toContain("▸ Not now");
    expect(press(src, confirm, "enter").action).toBeUndefined();
    expect(press(src, keysFrom(src, confirm, "down"), "enter").action).toMatchObject({ kind: "approve", approval: review.approval });
  });

  test("the saved list shows which file wins without sign-in, even when matching choices are independent", async () => {
    const { repo, path, user, reload } = world(stringify({ routing: jobs(a, b), review: { prefer: [c] } }), stringify({ routing: jobs(a, b), review: { prefer: [b] } }));
    const src = reload(), home = { ...initialScreen(), simple: start("defaults") };
    expect(press(src, keysFrom(src, home, "down", "down"), "enter").action).toMatchObject({ kind: "preview", request: { kind: "saved-assignments" } });
    const out = await fleetAction({ repo, adapters: [], src, guided: true }, { kind: "saved-assignments" });
    expect(out.approval).toBeUndefined();
    expect(out.body.join("\n")).toContain(path);
    expect(out.body.join("\n")).toContain(user);
    expect(out.body.join("\n")).toContain(`Migrations · Project\nin order: ${a} → ${b}\nSame as your default, but saved separately.`);
    expect(out.body.join("\n")).toContain(`Reviewing code · Project\n${b}\nYour default: ${c}`);
  });

  test("nearby project reviews bind the named destination, not the launching checkout or another project", async () => {
    const { repo, other, user, path, reload } = world(overlay(a), overlay(b));
    const second = join(dirname(repo), "other copy");
    for (const dir of [repo, other, second]) {
      execFileSync("git", ["init", "-q", dir]);
      mkdirSync(dirname(ownRepoOverlayPath(dir)), { recursive: true });
      writeFileSync(ownRepoOverlayPath(dir), overlay(b));
    }
    symlinkSync(other, join(dirname(repo), "link"));
    const src = reload(), list = nearbyProjects(repo, src);
    expect(list.names).toEqual(["other", "other copy"]);
    const home = { ...initialScreen(), simple: start("defaults") };
    expect(press(src, keysFrom(src, home, "down", "down", "down"), "enter").action).toMatchObject({ kind: "projects" });
    expect(press(src, { ...home, simple: list }, "enter").action).toMatchObject({ kind: "preview", request: { direction: "follow", project: { name: "other" } } });
    const run = (name: string, approval?: Approval, direction: Transfer = "follow") => fleetAction({ repo, src, adapters: [], now: NOW },
      { kind: "defaults", direction, project: { folder: list.folder, name } }, approval);
    for (const name of ["link", "../other", "project", "other/../other"]) expect((await run(name)).blocked).toBe(true);
    expect((await run("other", undefined, "share")).blocked).toBe(true);
    const preview = await run("other");
    expect(preview.approval).toBeDefined();
    expect(preview.body.join(" ")).toContain(join(list.folder, "other"));
    expect((await run("other copy", preview.approval)).blocked).toBe(true);
    expect(read(ownRepoOverlayPath(other))).toBe(overlay(b));
    writeFileSync(ownRepoOverlayPath(other), overlay(c));
    expect((await run("other", preview.approval)).blocked).toBe(true);
    const secondReview = await run("other");
    expect((await run("other", secondReview.approval)).title).toBe("Following your defaults");
    expect(config(other).routing.map.migration.pool?.channels).toEqual([a]);
    expect(read(ownRepoOverlayPath(second))).toBe(overlay(b));
    expect(read(path)).toBe(overlay(b));
    expect(read(user)).toBe(overlay(a));
  });

  test("nearby adoption reads the target's own billing and refuses a linked settings file", async () => {
    const { repo, other, path, reload } = world(overlay(a), overlay(b));
    for (const dir of [repo, other]) execFileSync("git", ["init", "-q", dir]);
    const src = reload(), file = ownRepoOverlayPath(other);
    mkdirSync(dirname(file));
    writeFileSync(file, overlay(c));
    const list = nearbyProjects(repo, src), request = { kind: "defaults", direction: "follow", project: { folder: list.folder, name: "other" } } as const;
    const run = (approval?: Approval) => fleetAction({ repo, src, adapters: [], now: NOW }, request, approval);
    const preview = await run();
    expect(preview.approval).toBeDefined();
    writeFileSync(join(dirname(file), "doctor.json"), JSON.stringify({ codex: { installed: true, modelBilling: { "gpt-6-astra": "api" } } }));
    expect((await run(preview.approval)).blocked).toBe(true);
    expect((await run()).body.join(" ")).toContain("not a subscription");
    const { renameSync } = await import("node:fs");
    renameSync(file, `${file}.saved`);
    symlinkSync(path, file);
    expect(nearbyProjects(repo, src).names).toEqual([]);
    expect((await run()).blocked).toBe(true);
    expect(read(path)).toBe(overlay(b));
  });

  test("s in the migration editor opens the same review as Esc then s, without writing", () => {
    const src = source({ repoText: overlay(a, c) });
    const st = open(src, "migration");
    expect(text(src, st, 100, 32).join(" ")).toContain("s Save changes");
    const changed = { ...st, line: { ...st.line!, chosen: [b, c] } };
    const save = press(src, changed, "s");
    expect(save.action).toBeUndefined();
    expect(save.state.view).toBe("save");
    expect(save.state.hand).toEqual(keysFrom(src, changed, "esc", "s").hand);
    expect(save.state.hand[0]).toMatchObject({ line: "migration", chosen: [b, c] });
  });
});
