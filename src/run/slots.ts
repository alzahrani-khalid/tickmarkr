import { availableParallelism } from "node:os";
import type { ConcurrencyProfile } from "../graph/concurrency.js";
import { FORK_CAP_ENV, SPAWN_FANOUT } from "./git.js";
import { physicalLine, type JournalEvent } from "./journal.js";

/** How many tasks a run works on at once: a count, or `auto` for what the graph can use and the host can carry. */
export type SlotRequest = number | "auto";
/** Who asked: a flag, the configuration, or a change made while the run was live. */
export type SlotSource = "flag" | "config" | "set";
export type SlotRule = "explicit" | "auto-graph" | "auto-host" | "auto-unreadable-host";
export type SlotWarning = "idle-width" | "over-host" | "single-seat" | "host-unreadable";

export interface HostSlots {
  readonly cores: number | null;
  /** Processes one test fork may hold, by which the worker fork budget divides the cores. */
  readonly fanout: number;
  /** The most tasks whose workers still get a divided share of the host; null when the host cannot be read. */
  readonly slots: number | null;
  /** The operator's exported test-fork cap, when there is one. A worker takes it or its divided share, whichever is smaller. */
  readonly forkCapExport?: string;
}

export interface SlotDecision {
  readonly requested: SlotRequest;
  readonly source: SlotSource;
  readonly chosen: number;
  readonly rule: SlotRule;
  /** What `auto` picks here, whatever was requested. */
  readonly auto: number;
  readonly graph: { readonly pending: number; readonly criticalPath: number; readonly peakReady: number;
    readonly wavesAtChosen: number; readonly slotsForFloor: number };
  readonly host: HostSlots;
  readonly warnings: readonly SlotWarning[];
}

const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

/** Reads a request as written on a command line or in a change row. */
export function parseSlotRequest(value: unknown): SlotRequest | undefined {
  if (value === "auto") return "auto";
  if (typeof value === "number") return positive(value) ? value : undefined;
  return typeof value === "string" && /^[1-9]\d*$/.test(value) && positive(Number(value)) ? Number(value) : undefined;
}

/** A `--concurrency` value, or the error every command gives for a bad one. */
export function slotRequestOf(value: string): SlotRequest {
  const request = parseSlotRequest(value);
  if (request === undefined) throw new Error(`--concurrency must be a positive integer or auto (got ${value})`);
  return request;
}

export function hostSlots(cores: number = availableParallelism(), env: NodeJS.ProcessEnv = process.env): HostSlots {
  const exported = env[FORK_CAP_ENV];
  const known = positive(cores);
  return {
    cores: known ? cores : null, fanout: SPAWN_FANOUT, slots: known ? Math.max(1, Math.floor(cores / SPAWN_FANOUT)) : null,
    ...(exported === undefined ? {} : { forkCapExport: exported }),
  };
}

/**
 * The one decision of a run's slot count, shared by plan, doctor and the daemon. A count someone wrote is never changed, only
 * warned about. `auto` is what the graph can use, up to what the host can carry, and 1 when the host cannot be read.
 */
export function decideSlots({ requested, source, profile, host, workerChannels }: {
  readonly requested: SlotRequest;
  readonly source: SlotSource;
  readonly profile: ConcurrencyProfile;
  readonly host: HostSlots;
  readonly workerChannels: number;
}): SlotDecision {
  const auto = host.slots === null ? 1 : Math.min(profile.slotsForFloor, host.slots);
  const chosen = requested === "auto" ? auto : requested;
  const rule: SlotRule = requested !== "auto" ? "explicit" : host.slots === null ? "auto-unreadable-host"
    : profile.slotsForFloor <= host.slots ? "auto-graph" : "auto-host";
  const warnings: SlotWarning[] = [];
  if (host.slots === null) warnings.push("host-unreadable");
  else if (chosen > host.slots) warnings.push("over-host");
  if (host.slots !== null && profile.wavesAt(chosen) > profile.wavesAt(auto)) warnings.push("idle-width");
  if (chosen > 1 && profile.peakReady > 1 && workerChannels === 1) warnings.push("single-seat");
  return {
    requested, source, chosen, rule, auto, host, warnings,
    graph: { pending: profile.pending, criticalPath: profile.floorWaves, peakReady: profile.peakReady,
      wavesAtChosen: profile.wavesAt(chosen), slotsForFloor: profile.slotsForFloor },
  };
}

/** A warning in words, as plan, doctor and a starting run print it. */
export function slotWarningText(warning: SlotWarning, { chosen, auto, graph, host }: Pick<SlotDecision, "chosen" | "auto" | "graph" | "host">): string {
  switch (warning) {
    case "idle-width":
      return `concurrency ${chosen} ${chosen < auto ? "leaves tasks waiting" : "is slower than a lower count"}: ${graph.wavesAtChosen} waves, and ${graph.criticalPath} is the fewest possible (with ${graph.slotsForFloor} slots). auto would pick ${auto}`;
    case "over-host":
      return `concurrency ${chosen} is more than this machine carries: ${host.slots} (${host.cores} cores, ${host.fanout} processes for each test fork). Workers' own test runs may slow each other down`;
    case "single-seat":
      return "every worker uses one model on one account, so a usage limit there stops all of them";
    case "host-unreadable":
      return "the number of cores could not be read, so auto uses 1 slot";
  }
}

/** One doctor row: what is configured and what this machine carries. A row about the graph belongs to plan. */
export function slotRow(requested: SlotRequest, host: HostSlots = hostSlots()): { verdict: "pass" | "warn"; key: string; detail: string } {
  const asked = requested === "auto" ? "auto" : `${requested} at once`;
  if (host.slots === null) return { verdict: "warn", key: "concurrency", detail: `${asked} — ${slotWarningText("host-unreadable", { chosen: 1, auto: 1, graph: NO_GRAPH, host })}` };
  const carries = `this machine carries ${host.slots} (${host.cores} cores)`;
  return typeof requested === "number" && requested > host.slots
    ? { verdict: "warn", key: "concurrency", detail: `${asked}, but ${carries}. Set concurrency: auto to let tickmarkr choose` }
    : { verdict: "pass", key: "concurrency", detail: `${asked}; ${carries}` };
}
const NO_GRAPH: SlotDecision["graph"] = { pending: 0, criticalPath: 0, peakReady: 0, wavesAtChosen: 0, slotsForFloor: 1 };

const SAID_BY: Record<SlotSource, string> = { config: "config", flag: "--concurrency", set: "run --set" };

/**
 * Plan's lines about the count: what it is, what the graph and the machine allow, and each warning. `keptFrom` names the run
 * whose own count this is, because a resume keeps it.
 */
export function slotLines(decision: SlotDecision, keptFrom?: string): string[] {
  const { requested, source, chosen, graph, host, warnings, rule } = decision;
  const why = `${SAID_BY[source]}${requested !== "auto" ? "" : rule === "auto-host" ? " auto: what this machine carries"
    : rule === "auto-graph" ? " auto: what this graph can use" : " auto"}${keptFrom ? `, which a resume of ${keptFrom} keeps` : ""}`;
  const waves = (count: number, slots: number) => `${count} wave${count === 1 ? "" : "s"} at ${slots} slot${slots === 1 ? "" : "s"}`;
  return [
    `concurrency: ${chosen} (${why})${host.slots === null ? "" : ` · this machine carries ${host.slots} (${host.cores} cores)`}`,
    ...(graph.pending === 0 ? [] : [`  ${graph.pending} to do: ${waves(graph.wavesAtChosen, chosen)}${
      graph.wavesAtChosen > graph.criticalPath ? `, ${waves(graph.criticalPath, graph.slotsForFloor)}` : ""} · full test runs go one at a time`]),
    ...warnings.map((warning) => `  ! ${slotWarningText(warning, decision)}`),
  ];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The decision a run's session recorded when it started; undefined for a run of an older tickmarkr. */
export const recordedSlots = (event: { data: Record<string, unknown> }): Record<string, unknown> | undefined => {
  const policy = event.data.effectivePolicy;
  const decision = isRecord(policy) ? policy.concurrencyDecision : undefined;
  return isRecord(decision) ? decision : undefined;
};

/**
 * What a run was last told by a person: the flag it was started or resumed with, or a change made while it ran. A resume keeps
 * it, whether or not the daemon lived to act on it, and records it as `kept`: that says nothing new, so a request that landed
 * while the resume started is still the newer word. Undefined when nobody said, and the configuration decides. An older
 * tickmarkr recorded no source: a count other than its configuration's can only have been a flag.
 */
export function toldSlots(events: readonly { event: string; data: Record<string, unknown> }[]): { requested: SlotRequest; source: "flag" | "set" } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const policy = e.event === "run-start" || e.event === "run-resume" ? e.data.effectivePolicy : undefined;
    if (isRecord(policy) && !recordedSlots(e)) {
      const ran = parseSlotRequest(policy.concurrency);
      const configured = isRecord(policy.config) ? parseSlotRequest(policy.config.concurrency) : undefined;
      if (ran !== undefined && configured !== undefined) return ran === configured ? undefined : { requested: ran, source: "flag" };
    }
    const said = e.event === "concurrency-set" ? { ...e.data, source: "set" }
      : e.event === "run-start" || e.event === "run-resume" ? recordedSlots(e) : undefined;
    const requested = said?.kept === true ? undefined : parseSlotRequest(said?.requested);
    if (requested !== undefined && (said?.source === "flag" || said?.source === "set")) return { requested, source: said.source };
  }
  return undefined;
}

/**
 * The requests that nobody has answered yet, from row `from` on: also one whose session ended first, because the next session
 * answers it. `flagSince` is the `--concurrency` a person has resumed the run with since, which is the newer word.
 */
export function owedSlotRequests(events: readonly JournalEvent[], from = 0): { request: number; requested?: SlotRequest; flagSince?: SlotRequest }[] {
  const answered = new Set(events.slice(from).filter(({ event }) => event === "concurrency-changed" || event === "concurrency-set-refused").map(({ data }) => data.request));
  return events.flatMap((row, i) => {
    if (i < from || row.event !== "concurrency-set") return [];
    const request = physicalLine(events, i);
    if (answered.has(request)) return [];
    const flag = events.slice(i).filter((e) => e.event === "run-start" || e.event === "run-resume").map(recordedSlots)
      .filter((decision) => decision?.source === "flag" && decision.kept !== true).at(-1);
    return [{ request, requested: parseSlotRequest(row.data.requested), flagSince: parseSlotRequest(flag?.requested) }];
  });
}

/** Status's words about the count of the session that is on: what was asked and is not in force yet, else the last change, else a count that was not simply the configuration's. */
export function slotNews(events: readonly JournalEvent[], clock: (ts: string) => string): string | undefined {
  let start = events.length - 1;
  while (start >= 0 && !["run-start", "run-resume", "run-end"].includes(events[start]!.event)) start--;
  if (start < 0 || events[start]!.event === "run-end") return undefined;
  const answered = new Set<unknown>();
  let asked: string | undefined;
  let changed: string | undefined;
  for (let i = events.length - 1; i > start; i--) {
    const { event, ts, data } = events[i]!;
    if (event === "concurrency-changed" || event === "concurrency-set-refused") answered.add(data.request);
    if (event === "concurrency-changed" && data.from !== data.to) changed ??= `concurrency ${data.to} (was ${data.from}${ts ? `, changed ${clock(ts)}` : ""})`;
    if (event === "concurrency-set" && parseSlotRequest(data.requested) !== undefined && !answered.has(physicalLine(events, i))) {
      asked ??= `concurrency ${data.requested} asked, not yet in force`;
    }
  }
  if (asked || changed) return asked ?? changed;
  const { requested, source, chosen } = recordedSlots(events[start]!) ?? {};
  const by = source === "flag" || source === "set" ? SAID_BY[source] : requested === "auto" ? SAID_BY.config : undefined;
  return by && chosen !== undefined ? `concurrency ${chosen} (${by}${requested === "auto" ? " auto" : ""})` : undefined;
}
