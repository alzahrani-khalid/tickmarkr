import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { fleetAction } from "../../src/cli/commands/fleet-actions.js";
import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { exactAnswer } from "../../src/fleet/claude-access.js";
import { showDialog } from "../../src/fleet/action-view.js";
import { initialScreen, press } from "../../src/fleet/screen.js";
import { text } from "./drive.js";
import { fixture, key, now, opus, request, sonnet } from "./claude-world.js";

test("preview defaults to decline; confirmation is one restricted, tool-free request, not a role grant or doctor refresh", async () => {
  const f = fixture(), review = await f.preview();
  expect(review.approval?.request).toEqual(request);
  const screen = showDialog(initialScreen(), { kind: "review", review });
  expect(text(f.context().src, screen, 80, 20).join("\n")).toMatch(/Uses quota[\s\S]*▸ Not now/);
  expect(press(f.context().src, screen, "enter").action).toBeUndefined();
  expect(f.calls()).toEqual([]);
  const approve = () => fleetAction(f.context(), request, review.approval);
  expect((await approve()).title).toBe("Access confirmed");
  expect((await approve()).blocked).toBe(true);
  expect(f.calls()).toHaveLength(1);
  const [call] = f.calls();
  expect(call.args).toContain(opus);
  expect(call.args[call.args.indexOf("--tools") + 1]).toBe("");
  expect(call.args).toContain("dontAsk");
  expect(call.args).not.toContain("bypassPermissions");
  expect(call.cwd).not.toContain(f.repo);
  expect(existsSync(call.cwd)).toBe(false);
  expect(f.inspect().get(opus)).toMatchObject({ auth: "unprobed", tier: null, routableFor: [], picker: { access: "passed" } });
  const command = (argv: string[]) => fleetCommand(argv, f.repo, f.adapters, { now });
  expect(await command(["qualify", "--model", key, "--preview"])).toContain(key);
  expect(await command(["qualify", "--auto", "--preview"])).not.toContain(key);
  expect(readFileSync(f.config, "utf8")).toBe(f.overlay);
  expect(existsSync(f.doctor)).toBe(false);
  expect(f.never).not.toHaveBeenCalled();
});

test.each(["bad", "alias", "switch"])("%s result after launch cannot establish access, retry or unlock qualification", async mode => {
  const f = fixture(); vi.stubEnv("FAKE_CLAUDE", mode);
  const { approval } = await f.preview();
  expect(approval).toBeDefined();
  expect((await fleetAction(f.context(), request, approval)).blocked).toBe(true);
  expect(f.calls()).toHaveLength(1);
  expect(f.inspect().get(opus)?.picker?.access).not.toBe("passed");
  expect(existsSync(f.doctor)).toBe(false);
});

test("stale, disabled, denied, changed model or account, duplicate adapter and unexpected paid route do not launch", async () => {
  const f = fixture(), r = await f.preview();
  expect(r.approval).toBeDefined();
  expect((await fleetAction(f.context(now + 300_000), request, r.approval)).blocked).toBe(true);
  expect((await fleetAction(f.context(), {kind: "access", key: `claude-code:${sonnet}`})).blocked).toBe(true);
  expect((await fleetAction({ ...f.context(), adapters: [...f.adapters, ...f.adapters] }, request)).blocked).toBe(true);
  for (const model of ["opus", "claude-sonnet-4-6", "claude-opus-5-999", opus + ":other"]) {
    expect((await fleetAction(f.context(), {kind: "access", key: `claude-code:${model}`})).blocked).toBe(true);
  }
  f.data.fetchedAt++; f.put(f.file, f.data);
  expect((await fleetAction(f.context(), request, r.approval)).blocked).toBe(true);
  vi.stubEnv("ANTHROPIC_API_KEY", "simulated");
  expect((await f.preview()).blocked).toBe(true);
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  f.account(2); expect((await f.preview()).blocked).toBe(true);
  f.account(1); writeFileSync(f.config, f.overlay.replace("    models:", "    channel: api\n    models:"));
  expect((await f.preview()).blocked).toBe(true);
  expect(f.calls()).toEqual([]);
});

test("the CLI must attribute exactly one response to the requested version, not to an alias or a second model", () => {
  const usage = { outputTokens: 2 };
  const good = {type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, modelUsage: { [opus]: usage }};
  const valid = (raw: string) => exactAnswer(raw, opus, "ok");
  expect(valid(JSON.stringify(good))).toBe(true);
  for (const patch of [{modelUsage: {}}, {model: "opus"}, {modelUsage: { [opus]: usage, second: usage }}, {result: "other"}, {is_error: true}, {num_turns: 2}]) {
    expect(valid(JSON.stringify({ ...good, ...patch }))).toBe(false);
  }
  expect(valid(`{"model":"opus",${JSON.stringify({...good, model: opus}).slice(1)}`)).toBe(false);
});

test("empty and changed sync suggestions never expand into a full doctor call", async () => {
  const { fleetScreenLoop } = await import("../../src/cli/commands/fleet-screen.js");
  const { start } = await import("../../src/fleet/simple.js");
  const f = fixture();
  const { src } = f.inspect();
  const run = async (before: string[], after: string[]) => {
    const probe = vi.fn(async (_argv?: string[]) => {});
    let i = 0, n = 0;
    const load = () => ({ ...src, inventory: { ...src.inventory!, probes: i++ === 0 ? before : after } });
    await fleetScreenLoop(f.repo, { load, simple: true, probe, input: process.stdin, output: process.stdout,
      runScreen: async () => n++ === 0 ? { kind: "probe", simple: start() } : { kind: "quit", unsaved: 0 } });
    return probe.mock.calls;
  };
  expect(await run([], [])).toEqual([]);
  expect(await run(["claude-code:opus"], [])).toEqual([]);
  expect(await run(["claude-code:opus"], ["claude-code:opus"])).toEqual([[["--model", "claude-code:opus"]]]);
  src.inventory!.probes = [];
  const state = { ...initialScreen(), simple: start(), view: "probe" as const };
  expect(text(src, state).join("\n")).toContain("No suggested checks");
  expect(press(src, state, "enter").action).toBeUndefined();
});
