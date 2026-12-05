import { parse } from "yaml";
import { expect, test } from "vitest";
import { DEFAULT_CONFIG, ROLE_DENY_ROLES } from "../../src/config/config.js";
import { renderFleetOverlayWrite } from "../../src/config/fleet-overlay.js";
import { applyLayer } from "../../src/fleet/edits.js";
import { freeSeat, type Routing } from "../../src/fleet/rules.js";
import { disallowedBy } from "../../src/route/preference.js";

function saveBoth(source: string, before: string[], after: string[]) {
  const initial = { denyAdapters: [], denyModels: before, map: {}, floors: {}, tiers: {} };
  return [
    renderFleetOverlayWrite(source, {
      initial,
      edited: { ...initial, denyModels: after },
      steering: { initial: { review: ["old"] }, edited: { review: ["new"] } },
    }),
    applyLayer(source, [
      { layer: "repo", path: ["routing", "deny", "models"], value: after, label: "flat deny" },
      { layer: "repo", path: ["review", "prefer"], value: ["new"], label: "review prefer" },
    ]),
  ];
}

test("a fleet save through either writer entry point keeps a noncanonical role deny flow list and its comment byte for byte beside a flat policy edit", () => {
  const roles = [
    "    review: { models: [ a,b ] } # keep this exact",
    "    # judge policy",
    "    judge: # keep the header",
    "      models: [c,d]   # keep the gap",
    "    consult: {models: [ e,  f ]} # keep the mixed spacing",
  ].join("\n");
  for (const block of [roles, roles.replace(/^ {4}( {2})?/gm, (indent) => indent.length === 4 ? "   " : "    ")]) {
    const indent = /^ +/.exec(block)![0];
    const source = `routing:\n  deny:\n${indent}models: [old]\n${block}\nreview:\n  prefer: [old]\n`;
    for (const saved of saveBoth(source, ["old"], ["new"])) {
      expect(saved).toContain(`\n${block}\n`);
      expect(parse(saved)).toEqual({
        routing: { deny: {
          models: ["new"],
          review: { models: ["a", "b"] },
          judge: { models: ["c", "d"] },
          consult: { models: ["e", "f"] },
        } },
        review: { prefer: ["new"] },
      });
    }
  }
});

test("a role deny alias of an edited flat anchor keeps its entries after either writer saves and the anchor edit lifts no role deny", () => {
  const source = "routing:\n  deny:\n    models: &flat [codex:old,other]\n    review: { models: *flat }\n    judge: {models: [ a,b ]} # independent\nreview:\n  prefer: [old]\n";
  for (const saved of saveBoth(source, ["codex:old", "other"], ["other"])) {
    const { routing } = parse(saved);
    expect(routing.deny.models).toEqual(["other"]);
    expect(routing.deny.review.models).toEqual(["codex:old", "other"]);
    expect(saved).toContain("    judge: {models: [ a,b ]} # independent\n");
    const seat = { adapter: "codex", model: "old" };
    expect(disallowedBy(seat, routing, "review")).toEqual({ by: "deny", entry: "codex:old" });
  }
});

test("freeing a role-denied seat leaves it denied keeps every other exclusion and shows the role deny path", () => {
  const seat = { adapter: "codex", model: "old" };
  for (const role of ROLE_DENY_ROLES) {
    const routing: Routing = {
      ...DEFAULT_CONFIG.routing,
      deny: {
        models: ["codex:old", "other"],
        workers: { models: ["third"] },
        [role]: role === "judge" ? { adapters: ["codex"] } : { models: ["codex:old"] },
      },
      allow: { models: ["fourth"] },
    };
    const before = structuredClone(routing);
    const result = freeSeat(routing, seat, "codex:old", role, []);
    expect(result.freed).toBe(false);
    expect(result.why.join(" ")).toContain(`routing.deny.${role}.${role === "judge" ? "adapters" : "models"}`);
    expect(routing).toEqual(before);
    expect(disallowedBy(seat, routing, role)?.by).toBe("deny");
  }
});
