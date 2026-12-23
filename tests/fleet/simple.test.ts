import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { derive, initialScreen, press, type ScreenSource, type ScreenState } from "../../src/fleet/screen.js";
import { showDialog, type Review } from "../../src/fleet/action-view.js";
import { modelName, start } from "../../src/fleet/simple.js";
import { inventoryView } from "../../src/fleet/succession.js";
import type { Snapshot } from "../../src/fleet/workspace-inventory.js";
import { width } from "../../src/fleet/draw.js";
import { keysFrom, text } from "./drive.js";
import { NOW, source } from "./world.js";
import { setup, terminal } from "../cli/fleet-screen-world.js";

const small = { cols: 80, rows: 20 };
const home = (): ScreenState => ({ ...initialScreen(), simple: start() });
const display = (src: ScreenSource, state: ScreenState) => text(src, state, 80, 20).join("\n");
const worker = "codex:gpt-6-astra";
const world = (): ScreenSource => ({ ...source({ repoText: "routing: { map: { plan: null } }\n" }), doctorTargets: [worker],
  workspace: { policy: null, quick: { worker: [worker], review: [], judge: [], consult: [] } } });
const next = "codex:gpt-6.3-astra";

describe("Fleet guided home", () => {
  test("the first step is to connect or check access; no claims based on a missing check", () => {
    const src: ScreenSource = { ...source({ health: null }), doctorTargets: [worker] };
    const first = display(src, home());
    expect(first).toContain("Check model access");
    expect(first).not.toMatch(/Recommend a team|WORKERS|No match|CANNOT START/);
    const result = press(src, home(), "enter", small);
    expect(result.action).toBeUndefined();
    expect(display(src, result.state)).toMatch(/quota[\s\S]+codex:gpt-6-astra[\s\S]+▸ Not now/);
    expect(press(src, result.state, "enter", small).state.view).toBe("home");
    expect(press(src, keysFrom(src, result.state, "down"), "enter", small).action?.kind).toBe("probe");
    src.workspace = { policy: null, inventory: inventoryView({ asOf: new Date(NOW).toISOString(), adapters: [], probes: [], unsupported: [], listingRefresh: undefined }, derive(src, home()).base!) };
    expect(display(src, home())).toContain("Show me how to start");
    expect(display(src, keysFrom(src, home(), "enter"))).toContain("Install Codex or Claude Code");
  });

  test("jobs use ordinary names, stale checks are not live readiness, expert controls have a way back", () => {
    const src = world();
    expect(modelName(next)).toBe("Astra 6.3 · Codex");
    expect(display(src, home())).toMatch(/Planning[\s\S]*Coding[\s\S]*Writing tests[\s\S]*Checking requirements[\s\S]*Reviewing code/);
    expect(display(src, home())).toContain("Recheck");
    expect(display(src, keysFrom(src, home(), "down", "enter"))).toContain("What matters most?");
    const advanced = keysFrom(src, home(), "down", "down", "down", "down", "enter");
    expect(display(src, advanced)).toContain("[1 Overview]");
    expect(display(src, keysFrom(src, advanced, "esc"))).toContain("Your AI team");
    for (const cols of [80, 105, 146]) for (const page of ["home", "jobs", "updates", "setup", "install"] as const) {
      const rows = text(src, { ...home(), simple: start(page) }, cols, 20);
      expect(rows).toHaveLength(20);
      expect(rows.every(row => width(row) <= cols)).toBe(true);
    }
  });

  test("job choice is one reversible draft with the affected file, no backup, and explicit save", () => {
    const src = world();
    const draft = keysFrom(src, { ...home(), simple: start("jobs") }, "enter", "enter");
    expect(display(src, draft)).toMatch(/Unsaved changes[\s\S]*Review my changes[\s\S]*Undo the last change/);
    expect(press(src, draft, "r").action).toBeUndefined();
    const review = keysFrom(src, draft, "enter");
    const first = display(src, review);
    expect(first).toMatch(/planning\?[\s\S]*codex:gpt-6-astra[\s\S]*no backup[\s\S]*Not now/);
    expect(first).not.toContain("routing.map.");
    const diff = keysFrom(src, review, "d");
    expect(display(src, diff)).toContain("TO BE SAVED IN");
    expect(press(src, diff, "enter").action).toBeUndefined();
    expect(press(src, review, "enter", small).action).toBeUndefined();
    const yes = press(src, review, "down", small).state;
    expect(press(src, yes, "enter", small).action?.kind).toBe("save");
    expect(keysFrom(src, draft, "down", "enter").hand).toHaveLength(0);
  });

  test("an excluded-only draft names the lost job and does not offer to try a model", () => {
    const src = source({ repoText: "routing:\n  map: { plan: { pool: { mode: complexity, channels: [codex:gpt-6-astra, claude-code:fable] } } }\n  deny: { models: [claude-code:fable] }\n" });
    const draft: ScreenState = { ...home(), hand: [{ line: "plan", chosen: ["claude-code:fable"], mode: "ordered" }], log: ["h:plan"] };
    expect(display(src, draft)).toContain("work uncovered: Planning");
    const already = source({ repoText: "routing: { deny: { models: [claude-code:fable] } }\n" });
    expect(display(already, draft)).toContain("Still without a model: Planning");
    expect(display(src, draft)).not.toMatch(/Preview the test|Recommend a team/);
    expect(press(src, draft, "r").state.view).toBe("home");
    expect(display(src, keysFrom(src, draft, "down", "enter"))).toContain("Your AI team");
  });

  test("a comparison is not evidence of use, and a test is not permission to switch", () => {
    const src = world(), old = "codex:gpt-6.2-astra", at = new Date(NOW).toISOString();
    const models = [old, next].map(key => ({ model: key.split(":")[1], auth: "passed", tier: "frontier", lastListed: true, available: "listed", hints: [], score: null, probeAge: "fresh", blocked: false, routableFor: [], retirement: "unknown", newlyListed: false, qualification: "unknown" }));
    const inventory = inventoryView({ asOf: at, probes: [], unsupported: [], listingRefresh: undefined, adapters: [
      { adapter: "codex", roles: ["worker"], cli: "found", source: "doctor", at, age: "fresh", status: "listed", models } as Snapshot["adapters"][number],
    ] }, derive(src, home()).base!);
    src.workspace = { policy: null, inventory, sample: { lines: [], issues: [] } };
    const follow: ScreenSource = { ...src, workspace: { ...src.workspace!, sample: { lines: [{ id: "plan", order: [old], reviewer: undefined, judge: undefined }], issues: [] },
      savedWorkers: new Map([[old, old]]), testable: new Set([next]) } };
    expect(display(follow, home())).not.toContain("Try Astra"); // access still needs checking
    const active: ScreenSource = { ...follow, workspace: { ...follow.workspace!, quick: { worker: [old], judge: [], review: [], consult: [] } } };
    expect(display(active, home())).toContain("▸ Try Astra 6.3");
    expect(press(active, home(), "enter").state.simple).toMatchObject({ page: "model", from: old, to: next });
    expect(display({ ...active, workspace: { ...active.workspace!, testable: new Set() } }, home())).not.toContain("Try Astra");
    const compare = keysFrom(src, { ...home(), simple: start("updates") }, "enter");
    expect(display(src, compare)).toContain("does not mean the older model is being used");
    const preview = press(src, compare, "enter").action;
    expect(preview).toMatchObject({ kind: "preview", request: { kind: "challenge", key: next } });
    const candidate = inventory.adapters[0].models.find(m => m.model === next.split(":")[1])!;
    const refreshed = { ...src, workspace: { ...src.workspace, inventory: { ...inventory, adapters: [{ ...inventory.adapters[0], models: [{ ...candidate, qualification: "worker-passed" as const }] }] } } };
    expect(press(refreshed, compare, "enter").action).toMatchObject({ kind: "preview", request: { kind: "upgrade", from: old, to: next } });
    expect(display({ ...refreshed, workspace: { ...refreshed.workspace, savedWorkers: new Map([[old, next]]) } }, compare)).toContain("already approved");
  });

  test("a long review defaults to no after the final page and requires a separate affirmative choice", () => {
    const src = world(), approval = { request: { kind: "setup" as const, preference: "balanced" as const }, expires: NOW + 10, stamp: "review" };
    const review: Review = { guided: true, title: "Suggested team", body: Array.from({ length: 26 }, (_, i) => `task ${i}`), approval };
    const first = showDialog(home(), { kind: "review", review });
    const last = press(src, first, "enter", small).state;
    expect(display(src, last)).toMatch(/task 25[\s\S]*▸ Not now/);
    expect(press(src, last, "enter", small).action).toBeUndefined();
    const select = press(src, last, "down", small).state;
    expect(press(src, select, "enter", small).action).toMatchObject({ kind: "approve", approval });
  });

  test.each([true, false])("real default terminal refuses pasted check approvals or an empty probe scope without editing the project (CLI present: %s)", async installed => {
    const { cwd, globalDir, run } = setup({ probe: false }), t = terminal(), probe = vi.fn(async () => "unexpected");
    // Fleet discovers tools on PATH even with an empty doctor cache. Never borrow the host's CLIs.
    vi.stubEnv("HOME", globalDir);
    vi.stubEnv("PATH", globalDir);
    if (installed) writeFileSync(join(globalDir, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    t.output.rows = 90; // show every target and both choices in the same frame
    const done = run([], { input: t.input as never, output: t.output as never, doctor: probe });
    try {
      await t.frame(installed ? "Check model access" : "No supported coding tools found.");
      const shown = t.frame(installed ? "Check model access?" : "No suggested checks right now.");
      t.burst(installed ? "r\x1b[B\r" : "r");
      await shown;
      if (installed) {
        expect(t.text()).toContain("codex:");
        t.burst("\x1b");
      } else {
        // An empty list must not turn into an unrestricted doctor call on Enter.
        const back = t.frame("No supported coding tools found.");
        t.burst("\r");
        await back;
      }
    } finally { t.burst("q"); await done; }
    expect(probe).not.toHaveBeenCalled();
    for (const file of ["config.yaml", "doctor.json"]) expect(existsSync(join(cwd, ".tickmarkr", file))).toBe(false);
  });
});
