import { describe, expect, test } from "vitest";
import { frame, homeTargets, initialScreen, press, type ScreenSource, type ScreenState } from "../../src/fleet/screen.js";
import { width } from "../../src/fleet/draw.js";
import { SHAPES } from "../../src/graph/schema.js";
import { health, POOL, source } from "./world.js";
import { keys, keysFrom, moveTo, text } from "./drive.js";
import { setup, terminal } from "../cli/fleet-screen-world.js";

const view = (src: ScreenSource, st: ScreenState) => text(src, st, 80, 20).join("\n");
const move = (n: number) => Array<string>(n).fill("down");

describe("Fleet workspace", () => {
  test("Tab, arrows and digits reach the same sections; an obscured question cannot be answered", () => {
    const src = source({ health: health(["claude-code:fable"]) });
    let st = keys(src, "a");
    const before = st.sel;
    for (const [i, name] of ["Models", "Team", "Updates", "Settings"].entries()) {
      expect(keysFrom(src, st, "right")).toEqual(keysFrom(src, st, "tab"));
      st = keysFrom(src, st, "tab");
      expect(st.panel?.tab).toBe(name);
      expect(st.panel).toEqual(keys(src, String(i + 2)).panel);
      expect(view(src, st)).toContain(`[${i + 2} ${name}]`);
      expect(homeTargets(src, st)).toEqual([]);
      for (const key of ["n", "y", "x"]) expect(press(src, st, key)).toEqual({ state: st });
      expect(keysFrom(src, st, "?", "esc").panel).toEqual(st.panel);
      expect(keysFrom(src, st, "r", "esc").panel).toEqual(st.panel);
    }
    expect(keysFrom(src, st, "tab")).toMatchObject({ sel: before, panel: undefined });
    expect(keys(src, "left").panel?.tab).toBe("Settings");
    for (const key of ["a", "w", "b"]) expect(keysFrom(src, st, key)).toEqual(keys(src, key));
  });

  test("every role opens its actual shared editor without opening a grouped chooser", () => {
    const src = source({ repoText: POOL });
    for (const [i, id] of [...SHAPES, "judge", "review", "consult"].entries()) {
      const st = keys(src, "3", ...move(i)), opened = keysFrom(src, st, "enter", "e");
      expect(opened.line?.shape).toBe(id);
      expect(opened.choose).toBeNull();
      expect(keysFrom(src, opened, "esc").panel).toEqual(st.panel);
    }
    const changed = keys(src, "3", ...move(2), "e", "f", "esc");
    expect(view(src, changed)).toContain("1 not saved · s review · u undo");
    expect(view(src, changed).trim()).not.toContain("and…");
    const savedData = keysFrom(src, changed, "2");
    expect(view(src, savedData)).toContain("showing saved data");
    const save = keysFrom(src, savedData, "s");
    expect(view(src, save)).toContain("YOU ARE SAVING");
    expect(press(src, save, "enter").action).toMatchObject({ kind: "save", touched: ["repo"] });
    expect(keysFrom(src, save, "esc", "u").hand).toEqual([]);
    expect(press(src, savedData, "q").action).toEqual({ kind: "quit", unsaved: 1 });
  });

  test("a duplicate opens its precise occurrence; unsafe rewrites show refusal immediately and can be undone", () => {
    const src = source({ repoText: "routing:\n  deny:\n    models: [codex:gpt-6-astra, codex:gpt-6-astra]\n    workers:\n      adapters: [agy]\n" });
    expect(keys(src, "5", "enter").line?.shape).toBe("mode");
    const rule = keys(src, "5", ...move(6), "enter");
    expect(rule.rule).toEqual({ list: "routing.deny.models", rule: "codex:gpt-6-astra", at: 1 });
    const changed = keysFrom(src, rule, "x");
    expect(changed.hand).toEqual([{ line: "deny.models", chosen: ["codex:gpt-6-astra"] }]);
    expect(view(src, changed)).toContain("Cannot save · s shows why · u undo");
    expect(view(src, changed)).toMatch(/▸ Exclusion +codex:gpt-6-astra +All roles/);
    const refused = keysFrom(src, changed, "s");
    expect(view(src, refused)).toContain("two equal entries");
    expect(press(src, refused, "enter").action).toBeUndefined();
    expect(keysFrom(src, changed, "u", "enter").rule).toEqual(rule.rule);
    expect(keys(src, "5", ...move(10), "enter").models?.keep).toBe(true);
  });

  test("Settings distinguishes read-only role policy, allow lists and editable exclusions", () => {
    const src = source({ repoText: "routing:\n  allow: {}\n  deny:\n    judge: { models: [codex:gpt-6-astra] }\n    models: [claude-code:fable]\n    workers: { adapters: [agy] }\n" });
    const permissions = keys(src, "5", ...move(4), "enter");
    expect(view(src, permissions)).toContain("allows no models");
    expect(view(src, permissions)).toMatch(/judge deny +codex:gpt-6-astra/);
    expect(keysFrom(src, permissions, "x").hand).toEqual([]);
    const changed = keysFrom(src, permissions, "esc", "down", "enter", "x");
    expect(view(src, changed)).toMatch(/▸ Exclusion +agy +Workers only/);
    const save = press(src, keysFrom(src, changed, "s"), "enter").action;
    expect(save?.kind).toBe("save");
    if (save?.kind === "save") expect(save.texts.repoText).toMatch(/judge:[^\n]*codex:gpt-6-astra/);
  });

  test("policy and billing are saved evidence, not implicit authorization or a project edit", () => {
    for (const [policy, note] of [[null, "No confirmed policy limit"], ["unreadable", "Unreadable"],
      [{ preference: "balanced", updates: "assisted", paid: false }, "Subscriptions only"],
      [{ preference: "quality", updates: "manual", paid: true }, "Allowed within the approved roster"]] as const) {
      const src = { ...source(), workspace: { policy } };
      const detail = keys(src, "5", "down", "enter");
      expect(view(src, detail)).toContain(note);
      expect(press(src, detail, "enter").action).toBeUndefined();
      expect(keysFrom(src, detail, "s").view).toBe("home");
    }
  });

  test("an unchecked acceptance judge is not called a failed check or reduced to a vendor warning", () => {
    const h = health();
    delete h["claude-code"].modelAuth!.fable;
    const src = source({ repoText: `${POOL}judge:\n  adapter: claude-code\n  model: fable\n`, health: h });
    expect(view(src, initialScreen())).toContain("Acceptance judge not checked: claude-code:fable.");
    expect(view(src, keysFrom(src, moveTo(src, id => id === "item:judge"), "enter"))).toContain("Acceptance judge not checked: claude-code:fable.");
    expect(view(src, keys(src, "3"))).toMatch(/Acceptance +claude-code:fable +Not checked/);
  });

  test("on a small window every section keeps the right dimensions, refuses hidden inputs, and keeps q", () => {
    const src = source({ health: null });
    for (const st of [initialScreen(), keys(src, "2"), keys(src, "3"), keys(src, "4"), keys(src, "5"), keys(src, "/", "q"), keys(src, "5", ...move(3), "enter")]) {
      for (const [cols, rows] of [[80, 20], [104, 30], [80, 24], [48, 10]]) {
        const lines = frame(src, st, cols, rows);
        expect(lines).toHaveLength(rows);
        for (const row of lines) expect(width(row.map(s => s.text).join(""))).toBe(cols);
        if (cols >= 80) expect(lines.at(-1)?.map(s => s.text).join("")).not.toContain("…");
      }
      const tiny = { cols: 48, rows: 10 };
      for (const key of ["tab", "4", "r", "enter", "s"]) expect(press(src, st, key, tiny)).toEqual({ state: st });
      expect(press(src, st, "q", tiny).action?.kind).toBe("quit");
    }
  });

  test("the real CLI mounts inventory, consumes search text and cannot approve a pasted refresh or save", async () => {
    const w = setup({ repo: POOL }), t = terminal();
    const before = w.overlay(), done = w.run(["--advanced"], { input: t.input as never, output: t.output as never });
    const send = (chunk: string, label: string) => { const seen = t.frame(label); t.burst(chunk); return seen; };
    try {
      await t.frame("[1 Overview]");
      await send("/astra", "gpt-6-astra");
      await send("q5rs", "Find: astraq5rs_");
      await send("\x1b", "Saved inventory");
      await send("r\r", "Uses model quota");
      await send("\x1b", "[2 Models]");
      await send("3\x1b[B\x1b[B\r", "Choose a model · implement");
      await send("e", "bar for implement");
      await send("f\x1b", "1 not saved");
      await send("s\r", "Press Enter to save.");
      await send("\x1b", "[3 Team]");
      await send("q", "q again quits without saving");
      await send("s", "YOU ARE SAVING");
      await send("\x1b", "NOT SAVED");
      await send("u", "undone");
      expect(w.overlay()).toBe(before);
      t.burst("q");
      expect(await done).toBe("fleet: nothing changed");
    } finally { t.burst("\x03"); await new Promise(r => setTimeout(r, 80)); t.burst("\x03"); await done; }
  });
});
