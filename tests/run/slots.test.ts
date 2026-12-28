import { afterEach, describe, expect, test } from "vitest";
import { herdrSealShellPrefix, sealHerdrEnv } from "../../src/drivers/subprocess.js";
import { concurrencyProfile } from "../../src/graph/concurrency.js";
import { validateGraph } from "../../src/graph/schema.js";
import { deriveForkCap, FORK_CAP_ENV, resolvedCapacity, runWithForkBudget, SPAWN_FANOUT, workerForkCap } from "../../src/run/git.js";
import type { JournalEvent } from "../../src/run/journal.js";
import { decideSlots, hostSlots, owedSlotRequests, parseSlotRequest, slotLines, slotNews, slotRequestOf, slotRow, slotWarningText, toldSlots, type SlotRequest } from "../../src/run/slots.js";
import { T } from "../helpers/tmprepo.js";

const profileOf = (tasks: unknown[]) =>
  concurrencyProfile(validateGraph({ version: 1, spec: { source: "native", paths: ["s.md"], hash: "h" }, tasks }));
const flat = (count: number) => profileOf(Array.from({ length: count }, (_, i) => T(`T${i + 1}`)));
const line = (count: number) => profileOf(Array.from({ length: count }, (_, i) => T(`T${i + 1}`, i ? { deps: [`T${i}`] } : {})));
const decide = (requested: SlotRequest, profile = flat(4), cores = 12, workerChannels = 3) =>
  decideSlots({ requested, source: "config", profile, host: hostSlots(cores, {}), workerChannels });

describe("the slot count", () => {
  test("a count someone wrote is never changed, however small or large", () => {
    for (const asked of [1, 3, 64]) expect(decide(asked)).toMatchObject({ requested: asked, chosen: asked, rule: "explicit" });
  });

  test("auto takes what the graph can use, up to what the machine carries", () => {
    expect(decide("auto", flat(3))).toMatchObject({ chosen: 3, rule: "auto-graph", warnings: [] });
    expect(decide("auto", flat(9))).toMatchObject({ chosen: 4, rule: "auto-host" });
    expect(decide("auto", line(9))).toMatchObject({ chosen: 1, rule: "auto-graph", warnings: [] });
    expect(decide("auto", profileOf([T("T1", { status: "done" })]))).toMatchObject({ chosen: 1, warnings: [] });
  });

  test("auto takes one slot when the cores cannot be read, and says so", () => {
    for (const cores of [0, -1, 1.5, Number.NaN]) {
      expect(decide("auto", flat(9), cores), String(cores)).toMatchObject({ chosen: 1, rule: "auto-unreadable-host", warnings: ["host-unreadable"] });
    }
    expect(decide(3, flat(9), 0)).toMatchObject({ chosen: 3, rule: "explicit", warnings: ["host-unreadable"] });
  });

  test("a machine carries its cores divided by the processes of one test fork, and at least one task", () => {
    expect([1, 2, 3, 6, 10, 18].map((cores) => hostSlots(cores, {}).slots)).toEqual([1, 1, 1, 2, 3, 6]);
    expect(hostSlots(10, {}).fanout).toBe(SPAWN_FANOUT);
    // An export divides no longer: workers never get more than their share (below).
    expect(hostSlots(12, { [FORK_CAP_ENV]: "6" })).toMatchObject({ slots: 4, forkCapExport: "6" });
  });

  test("a count that leaves tasks waiting is named with what auto would pick; one that costs no wave is not", () => {
    const small = decide(1, flat(4));
    expect(small).toMatchObject({ chosen: 1, auto: 4, warnings: ["idle-width"] });
    expect(slotWarningText("idle-width", small)).toBe(
      "concurrency 1 leaves tasks waiting: 4 waves, and 1 is the fewest possible (with 4 slots). auto would pick 4");
    expect(decide(1, line(4)).warnings).toEqual([]);
    // The machine carries one: a larger count is no advice.
    expect(decide(1, flat(4), 3).warnings).toEqual([]);
  });

  test("a higher count that needs one more wave is named too", () => {
    const n = (name: string, count: number) => Array.from({ length: count }, (_, i) => `${name}${i + 1}`);
    const on = (ids: string[], deps: string[]) => ids.map((id) => T(id, { deps }));
    const odd = profileOf([T("A"), ...on(["B"], ["A"]), ...on(["C"], ["B"]), ...on(n("R", 6), []), ...on(n("X", 3), ["R6"]),
      ...on(n("U", 3), n("R", 5)), ...on(["P"], ["R1"]), ...on(n("L", 7), ["P"]), ...on(["D"], ["C", ...n("X", 3), ...n("U", 3)])]);
    expect([6, 7, 8].map((count) => [odd.wavesAt(count), decide(count, odd, 24).warnings])).toEqual([[4, []], [5, ["idle-width"]], [4, []]]);
    expect(slotWarningText("idle-width", decide(7, odd, 24))).toBe(
      "concurrency 7 is slower than a lower count: 5 waves, and 4 is the fewest possible (with 6 slots). auto would pick 6");
  });

  test("a count above what the machine carries is named", () => {
    const large = decide(3, flat(4), 4);
    expect(large.warnings).toEqual(["over-host"]);
    expect(slotWarningText("over-host", large)).toMatch(/^concurrency 3 is more than this machine carries: 1 \(4 cores, 3 processes/);
  });

  test("one model for every worker is named only when several could run", () => {
    expect(decide(3, flat(4), 12, 1).warnings).toEqual(["idle-width", "single-seat"]);
    expect(decide(1, line(4), 12, 1).warnings).toEqual([]);
    expect(decide(3, line(4), 12, 1).warnings).toEqual([]);
  });

  test("a request is a positive integer or auto, as a number or as written", () => {
    for (const [value, read] of [["auto", "auto"], ["3", 3], [3, 3]] as const) expect(parseSlotRequest(value)).toBe(read);
    for (const bad of ["0", "-1", "1.5", "03", " 3", "3 ", "", "Auto", "1e3", "99999999999999999999", 0, -1, 1.5, null, undefined, {}]) {
      expect(parseSlotRequest(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(() => slotRequestOf("many")).toThrow("--concurrency must be a positive integer or auto (got many)");
  });
});

describe("what plan and doctor say", () => {
  test("plan's lines name the count, its source, the waves and each warning", () => {
    expect(slotLines(decide(1, flat(4)))).toEqual([
      "concurrency: 1 (config) · this machine carries 4 (12 cores)",
      "  4 to do: 4 waves at 1 slot, 1 wave at 4 slots · full test runs go one at a time",
      "  ! concurrency 1 leaves tasks waiting: 4 waves, and 1 is the fewest possible (with 4 slots). auto would pick 4",
    ]);
    expect(slotLines(decide("auto", flat(3)))).toEqual([
      "concurrency: 3 (config auto: what this graph can use) · this machine carries 4 (12 cores)",
      "  3 to do: 1 wave at 3 slots · full test runs go one at a time",
    ]);
    expect(slotLines({ ...decide(2, line(2)), source: "flag" })[0]).toBe("concurrency: 2 (--concurrency) · this machine carries 4 (12 cores)");
    expect(slotLines(decide(3, profileOf([T("T1", { status: "done" })])))).toHaveLength(1);
  });

  test("doctor warns only for a count above the machine, or cores it cannot read", () => {
    expect(slotRow(3, hostSlots(10, {}))).toEqual({ verdict: "pass", key: "concurrency", detail: "3 at once; this machine carries 3 (10 cores)" });
    expect(slotRow("auto", hostSlots(4, {})).verdict).toBe("pass");
    expect(slotRow(3, hostSlots(4, {}))).toMatchObject({ verdict: "warn", detail: expect.stringContaining("3 at once, but this machine carries 1") });
    expect(slotRow("auto", hostSlots(0, {}))).toMatchObject({ verdict: "warn", detail: expect.stringContaining("could not be read") });
  });
});

describe("what a run was told", () => {
  const started = (source: string, requested: unknown, event = "run-start") =>
    ({ event, data: { effectivePolicy: { concurrency: 1, concurrencyDecision: { requested, source } } } });
  const set = (requested: unknown) => ({ event: "concurrency-set", data: { requested } });

  test("the newest flag or change counts; a count from the configuration was told by nobody", () => {
    expect(toldSlots([started("config", 3)])).toBeUndefined();
    expect(toldSlots([started("flag", 2)])).toEqual({ requested: 2, source: "flag" });
    expect(toldSlots([started("flag", 2), set("auto")])).toEqual({ requested: "auto", source: "set" });
    expect(toldSlots([started("config", 3), set(4), started("flag", 1, "run-resume")])).toEqual({ requested: 1, source: "flag" });
    expect(toldSlots([set(4), started("set", 4, "run-resume")])).toEqual({ requested: 4, source: "set" });
  });

  test("a count that a resume only kept says nothing new: a request that landed while it started is the newer word", () => {
    const kept = started("flag", 2, "run-resume");
    Object.assign(kept.data.effectivePolicy.concurrencyDecision, { kept: true });
    expect(toldSlots([started("flag", 2), set(4), kept])).toEqual({ requested: 4, source: "set" });
    expect(toldSlots([started("flag", 2), kept])).toEqual({ requested: 2, source: "flag" });
  });

  test("a change nobody can read is skipped, and so is a run of an older tickmarkr", () => {
    expect(toldSlots([started("flag", 2), set(0), set("many"), set(undefined)])).toEqual({ requested: 2, source: "flag" });
    expect(toldSlots([{ event: "run-start", data: { effectivePolicy: { concurrency: 5 } } }, { event: "run-start", data: {} }])).toBeUndefined();
  });

  test("an older tickmarkr recorded no source: a count other than its configuration's was a flag, the same count says nothing", () => {
    const older = (concurrency: number, configured: number, event = "run-start") => ({ event, data: { effectivePolicy: { concurrency, config: { concurrency: configured } } } });
    expect(toldSlots([older(1, 3)])).toEqual({ requested: 1, source: "flag" });
    expect(toldSlots([older(3, 3)])).toBeUndefined();
    expect(toldSlots([older(1, 3), older(3, 3, "run-resume")])).toBeUndefined(); // that resume went back to the configuration
    expect(toldSlots([older(1, 3), set(2)])).toEqual({ requested: 2, source: "set" });
  });

  test("a request is owed until a session answers it, and a flag given since is what refuses it", () => {
    const owed = (events: unknown[], from?: number) => owedSlotRequests(events as JournalEvent[], from);
    const answer = (event: string, request: number) => ({ event, data: { request } });
    expect(owed([started("config", 3), set(4), set("lots")])).toEqual([{ request: 2, requested: 4 }, { request: 3 }]);
    expect(owed([started("config", 3), set(4), answer("concurrency-changed", 2), set(5), answer("concurrency-set-refused", 4)])).toEqual([]);
    expect(owed([started("config", 3), set(4), started("flag", 1, "run-resume"), set(5)])).toEqual([{ request: 2, requested: 4, flagSince: 1 }, { request: 4, requested: 5 }]);
    const kept = started("flag", 2, "run-resume");
    Object.assign(kept.data.effectivePolicy.concurrencyDecision, { kept: true });
    expect(owed([started("flag", 2), set(4), kept])).toEqual([{ request: 2, requested: 4 }]);
    expect(owed([set(4), set(5)], 1)).toEqual([{ request: 2, requested: 5 }]);
  });

  test("status speaks of a change in this session only, and of one that is asked and not yet in force", () => {
    const clock = (ts: string) => ts.slice(11, 16);
    const row = (event: string, data: Record<string, unknown> = {}) => ({ event, ts: "2026-12-28T09:12:00.000Z", data }) as JournalEvent;
    const session = (requested: unknown, source: string, chosen: number, event = "run-start") => row(event, { effectivePolicy: { concurrencyDecision: { requested, source, chosen } } });
    const ask = (requested: unknown) => row("concurrency-set", { requested });
    const answer = (from: number, to: number, request: number) => row("concurrency-changed", { from, to, request });
    const news = (...rows: JournalEvent[]) => slotNews(rows, clock);
    const start = session(1, "config", 1);
    expect(news(start)).toBeUndefined();
    expect(news(start, ask(3))).toBe("concurrency 3 asked, not yet in force");
    expect(news(start, ask(3), answer(1, 3, 2))).toBe("concurrency 3 (was 1, changed 09:12)");
    expect(news(start, ask(3), row("run-end"))).toBeUndefined();
    // A second request that landed before the first one's answer is still open; answered, the newest count is the one in force.
    expect(news(start, ask(2), ask(4), answer(1, 2, 2))).toBe("concurrency 4 asked, not yet in force");
    expect(news(start, ask(2), ask(4), answer(1, 2, 2), answer(2, 4, 3))).toBe("concurrency 4 (was 2, changed 09:12)");
    expect(news(session(3, "set", 3, "run-resume"), answer(3, 3, 1))).toBe("concurrency 3 (run --set)"); // an answer that changed nothing
    expect(news(start, ask("many"), row("concurrency-set-refused", { request: 2 }))).toBeUndefined();
    // A count nobody changed is shown when it is not simply the configuration's.
    expect(news(start, ask(3), answer(1, 3, 2), session(3, "set", 3, "run-resume"))).toBe("concurrency 3 (run --set)");
    expect(news(session(2, "flag", 2))).toBe("concurrency 2 (--concurrency)");
    expect(news(session("auto", "config", 4))).toBe("concurrency 4 (config auto)");
  });
});

describe("a worker's share of the machine", () => {
  const saved = process.env[FORK_CAP_ENV];
  afterEach(() => { if (saved === undefined) delete process.env[FORK_CAP_ENV]; else process.env[FORK_CAP_ENV] = saved; });
  const share = String(deriveForkCap(1000)); // 1 on every machine: the smallest share there is

  test("inside a run an exported cap can lower a worker's share and never raise it; gates keep the export", async () => {
    await runWithForkBudget(1000, async () => {
      expect(workerForkCap({})).toBe(share);
      for (const above of ["6", "0", "1.5", "many", ""]) expect(workerForkCap({ [FORK_CAP_ENV]: above }), above).toBe(share);
      process.env[FORK_CAP_ENV] = "6";
      expect(sealHerdrEnv()[FORK_CAP_ENV]).toBe(share);
      expect(herdrSealShellPrefix()).toMatch(new RegExp(`^export ${FORK_CAP_ENV}='?${share}'?;`));
      expect(resolvedCapacity().forkCap).toBe(6);
    });
    await runWithForkBudget(() => 1, async () => {
      if (deriveForkCap(1) > 1) expect(workerForkCap({ [FORK_CAP_ENV]: "1" })).toBe("1");
    });
  });

  test("outside a run the export stands", () => {
    expect(workerForkCap({ [FORK_CAP_ENV]: "6" })).toBe("6");
  });

  test("a budget given as a function follows the count; one given as a number does not", async () => {
    let slots = 1;
    await runWithForkBudget(() => slots, async () => {
      expect(workerForkCap({})).toBe(String(deriveForkCap(1)));
      slots = 1000;
      expect(workerForkCap({})).toBe(share);
      await runWithForkBudget(1, async () => expect(workerForkCap({})).toBe(String(deriveForkCap(1))));
    });
  });
});
