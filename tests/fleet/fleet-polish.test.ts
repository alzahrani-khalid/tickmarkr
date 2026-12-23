import { describe, expect, test } from "vitest";
import { showDialog } from "../../src/fleet/action-view.js";
import { width } from "../../src/fleet/draw.js";
import { derive, frame, homeTargets, initialScreen, press, type ScreenSource, type ScreenState } from "../../src/fleet/screen.js";
import { inventoryView } from "../../src/fleet/succession.js";
import type { Snapshot } from "../../src/fleet/workspace-inventory.js";
import { keys, keysFrom, text } from "./drive.js";
import { NOW, source } from "./world.js";

const current = "gpt-6.2-astra", candidate = "gpt-6.3-astra";
const longName = `example-${"long-name-".repeat(9)}end`;
const artist = "👩🏽‍💻";
const sizes = [[80, 20], [103, 24], [104, 20], [119, 30], [120, 20], [160, 42]];
function fixture(): ScreenSource {
  const src: ScreenSource = source({ repoText: `tiers:\n  codex: {models: {${current}: frontier}}\n` });
  const now = new Date(NOW).toISOString(), M = derive(src, initialScreen()).base!;
  const models = [current, candidate, longName].map(model => ({ model, available: "listed", lastListed: true,
    auth: "unprobed", tier: model === current ? "frontier" : null, blocked: false, hints: [], score: null,
    probeAge: "unknown", routableFor: [], retirement: "unknown", newlyListed: false, qualification: "unknown" }));
  const row = { adapter: "codex", roles: ["worker"], cli: "found", source: "doctor", at: now,
    age: "fresh", status: "listed", models } as Snapshot["adapters"][number];
  const inventory = inventoryView({ asOf: now, probes: [], unsupported: [], listingRefresh: undefined, adapters: [row] }, M);
  src.workspace = { policy: null, inventory };
  return src;
}
const read = (src: ScreenSource, st: ScreenState, cols = 104, rows = 24) => text(src, st, cols, rows).join("\n");

describe("responsive Fleet", () => {
  test("the selection inspector, filtered cursor and Enter refer to the same model at every size", () => {
    const src = fixture(), selected = keys(src, "/", ..."astra", "down");
    for (const [cols, rows] of sizes) {
      const screen = read(src, selected, cols, rows);
      expect(screen).toMatch(/▸ codex +gpt-6\.3-astra +Unclassified/);
      expect(screen.includes("│  Selected")).toBe(cols >= 104);
      if (cols >= 104) expect(screen).toContain(`│  codex:${candidate}`);
      const detail = press(src, selected, "enter", { cols, rows }).state;
      expect(read(src, detail, cols, rows)).toMatch(/Model +codex:gpt-6\.3-astra/);
      expect(press(src, detail, "v", { cols, rows }).action).toMatchObject({kind: "preview", request: { kind: "challenge", key: `codex:${candidate}` }});
      expect(keysFrom(src, detail, "esc").panel?.at).toBe(selected.panel?.at);
    }
  });

  test("a candidate and an approved worker do not look identical; no launch keys on the list", () => {
    for (const saved of [false, true]) {
      const src = fixture();
      if (saved) src.workspace!.savedWorkers = new Map([[`codex:${current}`, `codex:${candidate}`]]);
      const updates = keys(src, "4");
      expect(read(src, updates)).toContain(`${current} → ${candidate}`);
      expect(read(src, updates)).toContain(saved ? "Saved worker" : "Upgrade · listed");
      expect(read(src, updates)).toContain(saved ? "│  Family base" : "│  Current");
      expect(read(src, updates)).not.toContain("p upgrade");
      for (const key of ["p", "v", "l"]) expect(press(src, updates, key).action).toBeUndefined();
      expect(read(src, initialScreen(), 128)).toMatch(saved ? /Newer models listed +0/ : /Newer models listed +1/);
    }
  });

  test("the home rail is read-only and follows actual focus across the width boundary", () => {
    const src = fixture();
    for (const [cols, rows] of sizes) {
      const size = { cols, rows }, targets = homeTargets(src, initialScreen(), size);
      for (const [sel, target] of targets.entries()) {
        const st = { ...initialScreen(), sel };
        const drawn = read(src, st, cols, rows);
        expect(drawn.includes("AT A GLANCE")).toBe(cols >= 120);
        expect(drawn.includes("▸")).toBe(!!target);
        if (["review", "consult", "judge", "mode"].includes(target)) {
          expect(press(src, st, "enter", size).state.line?.shape).toBe(target);
        }
      }
    }
    expect(read(source({ health: null }), initialScreen(), 80, 20)).toContain("g Start guided setup");
  });

  test("long, wide queries keep the caret visible; zero matches clear the previous selection", () => {
    const src = fixture(), typed = keys(src, "/", ...("試".repeat(52) + artist + "last"));
    const screen = read(src, typed, 104, 20);
    expect(screen).toContain("Find: …");
    expect(screen).toContain(`${artist}last_`);
    expect(screen).toContain("No matches");
    expect(screen).not.toMatch(/Selected|Enter inspect|▸/);
    expect(press(src, typed, "enter").state.panel?.detail).toBeUndefined();
    expect(read(src, keysFrom(src, typed, "esc"))).toContain("│  Selected");
  });

  test("cell widths, readable labels and approval types survive compact, wide and monochrome views", () => {
    const src = fixture();
    const review = showDialog(initialScreen(), { kind: "review", review: { title: "Challenge", body: ["model"], approval: {
      expires: 0, stamp: "offline", request: { kind: "challenge", key: `codex:${candidate}` } } } });
    const blocked = showDialog(initialScreen(), { kind: "review", review: { title: "No eligible role", blocked: true, body: ["No role"] } });
    expect(read(src, review)).toContain("Uses quota");
    expect(read(src, blocked)).toContain("Blocked");
    expect(read(src, blocked)).not.toContain("Enter approve");
    const states = [initialScreen(), review, blocked, keys(src, "g"), keys(src, "/", ..."long"), keys(src, "/", ..."long", "enter"),
      keys(src, "2", "down", "enter"), keys(src, "3"), keys(src, "4"), keys(src, "5", "down")];
    for (const [cols, rows] of sizes) for (const st of states) {
      const lines = frame(src, st, cols, rows).map(l => l.map(s => s.text).join(""));
      expect(lines).toHaveLength(rows);
      expect(lines.filter(l => width(l) !== cols)).toEqual([]);
      expect(lines.at(-1)).not.toContain("…");
      expect(lines.join("")).not.toContain("\u001b");
    }
  });
});
