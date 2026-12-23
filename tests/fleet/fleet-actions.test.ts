import { describe, expect, test, vi } from "vitest";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { showDialog, type Review } from "../../src/fleet/action-view.js";
import { width } from "../../src/fleet/draw.js";
import { derive, initialScreen, press, type ScreenSource } from "../../src/fleet/screen.js";
import { keys, keysFrom, text } from "./drive.js";
import { adapters, setup, terminal } from "../cli/fleet-screen-world.js";
import { health, source } from "./world.js";

const small = { cols: 80, rows: 20 };
const worker = "codex:gpt-6-astra";
const roleSource = (repoText = "", userText = ""): ScreenSource => ({ ...source({ repoText, userText }),
  workspace: { policy: null, quick: { worker: [worker], review: [], judge: [], consult: [] } } });
const role = ["3", "down", "down", "enter"];

describe("Fleet terminal actions", () => {
  test("an empty installation gives a next step rather than an empty roster or a live call", () => {
    const src = source({ health: null }), guide = keys(src, "g");
    expect(text(src, guide).join("\n")).toMatch(/Install and sign in[\s\S]*preview live checks[\s\S]*second vendor/);
    expect(press(src, guide, "enter").action).toBeUndefined();
    const probe = press(src, guide, "r");
    expect(probe.state.view).toBe("probe");
    expect(probe.action).toBeUndefined();
    expect(keysFrom(src, probe.state, "esc").view).toBe("home");
    const ready = roleSource();
    for (const [i, preference] of ["balanced", "quality", "economy", "throughput"].entries()) {
      const s = keys(ready, "g", ...Array<string>(i).fill("down"));
      expect(press(ready, s, "enter").action).toMatchObject({ kind: "preview", request: { kind: "setup", preference } });
    }
  });

  test("only the visible end of a review can authorize it; resizing, cancellation and blocked results cannot", () => {
    const src = roleSource();
    const review: Review = { title: "Changes", body: Array.from({ length: 44 }, (_, i) => `role ${i}`),
      approval: { request: { kind: "setup", preference: "quality" }, expires: 9, stamp: "test" } };
    const initial = showDialog(initialScreen(), { kind: "review", review });
    expect(press(src, initial, "enter", small).action).toBeUndefined();
    const last = keysFrom(src, initial, "pgdown", "pgdown", "pgdown");
    const shown = text(src, last, 80, 24);
    expect(shown).toHaveLength(24);
    expect(shown.every(l => width(l) === 80)).toBe(true);
    expect(shown.join("\n")).toMatch(/role 43[\s\S]*Enter approve policy/);
    expect(press(src, last, "enter").action).toMatchObject({ kind: "approve", approval: review.approval });
    expect(press(src, last, "enter", small).action).toBeUndefined();
    expect(press(src, last, "enter", { cols: 52, rows: 9 }).action).toBeUndefined();
    expect(keysFrom(src, last, "esc").dialog).toBeUndefined();
    const blocked = showDialog(initialScreen(), { kind: "review", review: { title: "Cannot proceed", blocked: true, body: ["No independent review"] } });
    expect(press(src, blocked, "enter").action).toBeUndefined();
  });

  test("role selection stages only a fresh worker above the floor and blocks setup and the advanced browser until undo", () => {
    const src = roleSource(), choose = keys(src, ...role);
    expect(text(src, choose).join("\n")).toContain(worker);
    const staged = keysFrom(src, choose, "enter");
    expect(staged.hand).toEqual([{ line: "implement", chosen: [worker], mode: "ordered" }]);
    expect(derive(src, staged).refused).toBeUndefined();
    for (const key of ["g", "e"]) expect(press(src, keysFrom(src, staged, "5"), key).action).toBeUndefined();
    const save = press(src, keysFrom(src, staged, "s"), "enter").action;
    expect(save).toMatchObject({ kind: "save", touched: ["repo"] });
    expect(keysFrom(src, staged, "u").hand).toHaveLength(0);
    for (const overlay of ["prefer: [cursor-agent, codex]", "pin: { via: codex, model: gpt-6-astra }", "pool: { mode: ordered, channels: [codex:gpt-6-astra] }"]) {
      const cfg = `routing:\n  map:\n    implement: { ${overlay} }\n`;
      for (const custom of [roleSource(cfg), roleSource("", cfg)]) {
        expect(text(custom, keys(custom, ...role)).join("\n")).toContain("Custom routing is protected");
        expect(keys(custom, ...role, "enter").hand).toHaveLength(0);
        expect(keys(custom, ...role, "e").line?.shape).toBe("implement");
      }
    }
    const denied = roleSource(`routing:\n  deny: {workers: {models: [${worker}]}}\n`);
    expect(keys(denied, ...role, "enter").hand).toHaveLength(0);
    const low = roleSource("tiers:\n  codex: { models: { gpt-6-astra: cheap } }\n");
    expect(keys(low, ...role, "enter").hand).toHaveLength(0);
  });

  test("the saved worker is highlighted ahead of its family base only while eligible", () => {
    const base = "codex:gpt-6.2-astra", next = "codex:gpt-6.3-astra";
    const src: ScreenSource = { ...source({ health: health([], { codex: ["gpt-6.2-astra", "gpt-6.3-astra"] }),
      repoText: "tiers:\n  codex: {models: {gpt-6.2-astra: frontier, gpt-6.3-astra: frontier}}\n" }),
      workspace: { policy: { paid: false, updates: "assisted", preference: "balanced" }, savedWorkers: new Map([[base, next]]),
        quick: { worker: [base, next], review: [], judge: [], consult: [] } } };
    const dialog = keys(src, ...role);
    expect(text(src, dialog, 80, 20).join("\n")).toMatch(/▸ codex:gpt-6\.3-astra .*saved/);
    expect(keysFrom(src, dialog, "enter").hand[0].chosen).toEqual([next]);
    expect(src.workspace!.quick!.worker).toEqual([base, next]);
    src.workspace!.quick!.worker = [base];
    expect(keys(src, ...role, "enter").hand[0].chosen).toEqual([base]);
  });

  test("advanced editing returns to the same terminal, reacquires input, and never refreshes catalogs or probes", async () => {
    const w = setup({ repo: "routing: {mode: risk-based}\n" }), t = terminal();
    const ref = vi.spyOn(t.input, "ref"), before = w.overlay();
    const never = vi.fn(() => { throw new Error("unexpected call"); });
    const runEditor = vi.fn(async () => { ref.mockClear(); return { kind: "refresh" as const }; });
    const done = w.run(["--advanced"], { input: t.input as never, output: t.output as never, runEditor, doctor: never, catalogFetcher: never });
    const send = (chunk: string, label: string) => { const seen = t.frame(label); t.burst(chunk); return seen; };
    try {
      await t.frame("[1 Overview]");
      await send("5e", "[5 Settings]");
      expect(runEditor).not.toHaveBeenCalled();
      await send("e", "Press r to preview checks before refreshing");
      expect(ref).toHaveBeenCalled();
      expect(runEditor).toHaveBeenCalledOnce();
      await send("3", "[3 Team]");
      expect(never).not.toHaveBeenCalled();
      expect(w.overlay()).toBe(before);
    } finally { t.burst("q"); await done; }
  });

  test("a custom settings directory never falls back to a personal policy", async () => {
    const w = setup({ repo: "routing: {mode: risk-based}\n" }), t = terminal();
    const done = fleetCommand(["--global-dir", w.globalDir], w.cwd, adapters, { input: t.input as never, output: t.output as never,
      runScreen: async ({ resume }) => {
        if (resume?.dialog?.kind === "review") {
          expect(resume.dialog.review).toMatchObject({ blocked: true, title: "Action unavailable" });
          expect(resume.dialog.review.body[0]).toContain("--global-dir");
          return { kind: "quit", unsaved: 0 };
        }
        return { kind: "preview", request: { kind: "setup", preference: "balanced" } };
      },
    });
    await expect(done).resolves.toBe("fleet: nothing changed");
  });
});
