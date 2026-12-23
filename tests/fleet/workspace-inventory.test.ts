import { describe, expect, test } from "vitest";
import { derive, initialScreen, press, type ScreenSource } from "../../src/fleet/screen.js";
import { indexInventory, type Snapshot } from "../../src/fleet/workspace-inventory.js";
import { inventoryView } from "../../src/fleet/succession.js";
import { keys, keysFrom, text } from "./drive.js";
import { NOW, POOL, source } from "./world.js";

type Model = Snapshot["adapters"][number]["models"][number];
const model = (model: string, extra: Partial<Model> = {}): Model => ({ model, auth: "unprobed", tier: null, lastListed: true,
  available: "listed", hints: [], score: null, probeAge: "unknown", blocked: false, routableFor: [], retirement: "unknown",
  newlyListed: false, qualification: "unknown", ...extra } as Model);
function workspace(models: Model[]) {
  const src: ScreenSource = { ...source({ repoText: POOL }), doctorTargets: ["codex:gpt-6-astra"] };
  const fleet = derive(src, initialScreen()).base!;
  const at = new Date(NOW).toISOString();
  const view = inventoryView({ asOf: at, probes: [], unsupported: [], listingRefresh: undefined, adapters: [
    { adapter: "codex", roles: ["worker", "judge"], cli: "found", source: "doctor", at, age: "fresh", status: "listed", models } as Snapshot["adapters"][number],
  ] }, fleet, { pins: [{ task: "T2", key: "codex:gpt-6.2-astra" }] });
  src.workspace = { inventory: view, policy: null };
  return { src, fleet, view };
}
const old = "gpt-6.2-astra", candidate = "gpt-6.3-astra";

describe("Models and Updates are evidence, not routing grants", () => {
  test("an unclassified successor without a score is searchable but does not become eligible", () => {
    const { src, fleet, view } = workspace([model("gpt-6-astra", { tier: "frontier" }), model(old), model(candidate, { newlyListed: true })]);
    const before = JSON.stringify(fleet.pools);
    const find = keys(src, "/", ..."CODEX:gpt-6.3-astra");
    const row = text(src, find, 80, 20).join("\n");
    expect(row).toMatch(/1 \/ 1[\s\S]*▸ codex +gpt-6.3-astra +Unclassified/);
    const selected = keysFrom(src, find, "enter");
    expect(text(src, selected).join("\n")).toMatch(/Last check +Not checked[\s\S]*Not included[\s\S]*Level +Unclassified[\s\S]*Cached pools +None/);
    expect(keysFrom(src, selected, "r", "esc")).toEqual(selected);
    expect(keysFrom(src, selected, "esc").panel?.query).toBe(find.panel?.query);
    expect(keysFrom(src, selected, "esc", "esc").panel?.query).toBe("");
    expect(view.succession[0].to).toBe(`codex:${candidate}`);
    const detail = keys(src, "4", "/", ..."astra", "enter");
    const info = text(src, detail, 80, 30).join("\n");
    expect(info).toMatch(/Current +codex:gpt-6.2-astra[\s\S]*Candidate +codex:gpt-6.3-astra/);
    expect(info).toContain("task T2");
    expect(info).toContain("tkr fleet qualify --auto --preview");
    expect(press(src, detail, "enter").action).toBeUndefined();
    expect(detail.hand).toEqual([]);
    expect(JSON.stringify(fleet.pools)).toBe(before);
  });

  test("Updates distinguishes a saved successor from a live assignment and does not offer duplicate approval", () => {
    const { src } = workspace([model(old), model(candidate)]);
    src.workspace!.savedWorkers = new Map([[`codex:${old}`, `codex:${candidate}`]]);
    const detail = keys(src, "4", "/", ..."astra", "enter");
    const info = text(src, detail, 100, 30).join("\n");
    expect(info).toContain("Saved worker     codex:gpt-6.3-astra");
    expect(info).toContain("Current evidence, pins and availability");
    expect(info).not.toContain("p upgrade");
    expect(press(src, detail, "p").action).toBeUndefined();
  });

  test("a fresh Claude probe without a listing can open a challenge preview, never a hidden or stale model", () => {
    const key = "claude-code:claude-opus-5-5";
    for (const [available, probeAge, expected] of [["unknown", "fresh", true], ["hidden", "fresh", false], ["unknown", "stale", false]] as const) {
      const { src, view } = workspace([model("claude-opus-5-5", { available, probeAge, tier: "frontier", auth: "passed" })]);
      view.adapters[0].adapter = "claude-code";
      const details = keys(src, "2", "enter");
      const outcome = press(src, details, "v");
      expect(outcome.action).toEqual(expected ? { kind: "preview", request: { kind: "challenge", key }, panel: details.panel } : undefined);
    }
  });

  test("an absent CLI takes precedence over an earlier working assignment, even when the cached team is reused", () => {
    const { src, view } = workspace([model("gpt-6-astra")]);
    const team = keys(src, "3");
    const reviewer = () => text(src, team, 120, 24).find(row => row.trim().startsWith("Review "));
    expect(reviewer()).toMatch(/codex:gpt-6-astra.*Cached/);
    src.workspace = { policy: null, inventory: { ...view, adapters: view.adapters.map(a => ({ ...a, cli: "absent" })) } };
    expect(reviewer()).toMatch(/codex:gpt-6-astra.*CLI not found/);
  });

  test("provider retirement, missing and hidden listings, drift and context changes are different notices", () => {
    const { fleet, view } = workspace([
      model("retired", { retirement: "provider-retired", available: "missing" }),
      model("missing", { available: "missing", blocked: true }), model("hidden", { available: "hidden" }),
      model("context", { auth: "context-changed", blocked: true }), model("alias", { drift: { from: "v1", to: "v2" } }),
      model("stale", { tier: "frontier", auth: "passed", probeAge: "stale" }),
      model("metadata", { lastListed: false, available: "unknown", hints: ["example"] }),
    ]);
    const rows = indexInventory(fleet, view);
    const byName = Object.fromEntries(rows.Models.map(e => [e.name, e.status]));
    expect(byName).toEqual({ retired: "Provider retired", missing: "Missing from list", hidden: "Hidden", context: "Context changed",
      alias: "Identity changed", stale: "Stale · Passed", metadata: "Hint only" });
    expect(rows.Updates.find(e => e.name === "missing")?.detail?.().flat().join(" ")).toContain("Absence alone is not retirement");
    expect(rows.Updates.find(e => e.name === "alias")?.detail?.()).toContainEqual(["Identity change", "v1 → v2"]);
    expect(rows.Updates).toHaveLength(5);
  });

  test("search swallows every printable shortcut, accepts backspace, and never operates on an empty result", () => {
    const { src } = workspace([model("gpt-6-astra")]);
    let s = keys(src, "2", "/");
    const query = "qywbrsu12345/n?ajk";
    for (const c of query) {
      const next = press(src, s, c);
      expect(next.action).toBeUndefined();
      s = next.state;
    }
    expect(s.panel?.query).toBe(query);
    expect(text(src, s).join("\n")).toContain("No matches");
    expect(press(src, s, "enter")).toEqual({ state: s });
    expect(keysFrom(src, s, "backspace").panel?.query).toBe(query.slice(0, -1));
    expect(press(src, s, "ctrl-c").action?.kind).toBe("quit");
    expect(keysFrom(src, s, "esc", "esc").panel).toBeUndefined();
    const first = keysFrom(src, s, "esc", "enter");
    expect(text(src, first).join("\n")).toContain("Included · r previews the whole list");
  });

  test("page through a long list, resize, and inspect exactly the highlighted model, escaping control characters", () => {
    const { src } = workspace(Array.from({ length: 120 }, (_, i) => model(`entry-${i}`, { identity: "abc\x1b[31mred\x1b[0m" })));
    const state = keys(src, "2", "pgdown", "pgdown", "pgdown");
    for (const [cols, rows] of [[80, 20], [104, 30], [80, 24]]) {
      const shown = text(src, state, cols, rows).join("\n");
      expect(shown).toContain(`entry-${state.panel!.at}`);
      const opened = press(src, state, "enter", { cols, rows }).state;
      const details = text(src, opened, cols, rows).join("\n");
      expect(details).toContain(`codex:entry-${state.panel!.at}`);
      expect(details).not.toContain("\x1b");
      expect(details).toContain("abcred");
    }
  });
});
