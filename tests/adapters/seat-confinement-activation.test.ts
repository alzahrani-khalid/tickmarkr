import { afterEach, expect, test, vi } from "vitest";
import { allAdapters } from "../../src/adapters/registry.js";
import { shq } from "../../src/adapters/types.js";
import {
  activeSeatConfinement, withSeatPermission, renderSeatPermission, resolveProbedSeatPermission, resolveSeatPermission, SEAT_CONFINEMENT_ENV,
  seatPermissionLine, seatProbeEvidence, seatProbeRows, seatRoles, type SeatLaunchMode, type SeatRole,
} from "../../src/adapters/seat-permissions.js";

// Queue row SEAT-PROFILES-ACTIVATE: 2.34.0 ships the probed profiles inactive. The first real review under the
// review profile was auto-denied a command and returned no verdict, and no probe has run a role's real workload.
afterEach(() => { vi.unstubAllEnvs(); });

const rows = seatProbeRows(seatProbeEvidence).rows as Array<{ adapter: string; role: SeatRole; launchMode: SeatLaunchMode; cliRelease: string }>;
const requests = rows.map(({ adapter, role, launchMode, cliRelease }) => ({ adapter, role, launchMode, installedRelease: cliRelease }));

test("activation reads the opt-in at call time and an unknown token activates nothing", () => {
  expect([...activeSeatConfinement({})]).toEqual([]);
  expect([...activeSeatConfinement({ [SEAT_CONFINEMENT_ENV]: "" })]).toEqual([]);
  expect([...activeSeatConfinement({ [SEAT_CONFINEMENT_ENV]: "bogus,REVIEW" })]).toEqual([]);
  expect([...activeSeatConfinement({ [SEAT_CONFINEMENT_ENV]: " review , worker" })]).toEqual(["worker", "review"]);
  expect([...activeSeatConfinement({ [SEAT_CONFINEMENT_ENV]: "all" })]).toEqual([...seatRoles]);
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "judge");
  expect([...activeSeatConfinement()]).toEqual(["judge"]);
});

test("by default every probed seat launches unconfined, names what its probe found and keeps release drift", () => {
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "");
  expect(requests.length).toBeGreaterThan(0);
  const probedStates = new Set<string>();
  for (const request of requests) {
    const probed = resolveProbedSeatPermission(request);
    probedStates.add(probed.state);
    const launched = resolveSeatPermission(request);
    expect(launched.state).toBe("legacy");
    if (probed.state !== "legacy") {
      expect(launched).toMatchObject({ state: "legacy", requirement: probed.requirement });
      expect((launched as { reason: string }).reason).toContain(`${SEAT_CONFINEMENT_ENV}=<roles|all>`);
      expect((launched as { reason: string }).reason).toContain(probed.state === "unavailable"
        ? `(probed unavailable: ${probed.reason})` : `(probed ${probed.state})`);
    }
    // An inactive seat, an unavailable probe included, renders its released command and never faults.
    expect(renderSeatPermission(launched, () => "released")).toBe("released");
  }
  expect(probedStates.has("confined")).toBe(true);
  // Each refusal keeps its own reason: a prompting, a failed-start and an ambiguous-release probe stay distinguishable.
  const base = requests.find((r) => resolveProbedSeatPermission(r).state === "confined")!;
  const row = (rows as unknown[]).find((raw) => (raw as typeof base & { cliRelease: string }).cliRelease === base.installedRelease
    && (raw as typeof base).adapter === base.adapter && (raw as typeof base).role === base.role
    && (raw as typeof base).launchMode === base.launchMode) as { observations: Record<string, unknown> };
  const variant = (observations: Record<string, unknown>, cliRelease = base.installedRelease) =>
    ({ ...row, cliRelease, observations: { ...row.observations, ...observations } });
  const reasons = [
    resolveSeatPermission(base, [variant({ promptSeen: true })]),
    resolveSeatPermission(base, [variant({ promptSeen: false, allowedReadUnprompted: null })]),
    resolveSeatPermission({ ...base, installedRelease: undefined },
      [variant({ promptSeen: true }, "1.0.0"), variant({ promptSeen: true }, "2.0.0")]),
  ].map((launched) => (launched as { reason: string }).reason);
  expect(reasons[0]).toContain("(probed unavailable: permission probe prompted");
  expect(reasons[1]).toContain("(probed unavailable: permission probe failed to start");
  expect(reasons[2]).toContain("(probed unavailable: ambiguous permission evidence across CLI releases");
  const drifted = resolveSeatPermission({ ...requests.find((r) => resolveProbedSeatPermission(r).state === "confined")!, installedRelease: "999.0.0" });
  expect(drifted).toMatchObject({ state: "legacy", drift: { installed: "999.0.0" } });
});

test("an opted-in role resolves exactly what its probe decides and other roles stay unconfined", () => {
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "all");
  for (const request of requests) expect(resolveSeatPermission(request)).toEqual(resolveProbedSeatPermission(request));
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "worker");
  for (const request of requests) {
    const probed = resolveProbedSeatPermission(request);
    const launched = resolveSeatPermission(request);
    if (request.role === "worker" || probed.state === "legacy") expect(launched).toEqual(probed);
    else expect(launched.state).toBe("legacy");
  }
});

test("a visible agy review resolves from its headless probe for dispatch and diagnostics alike", () => {
  const headless = requests.find((r) => r.adapter === "agy" && r.role === "review" && r.launchMode === "headless")!;
  expect(requests.some((r) => r.adapter === "agy" && r.role === "review" && r.launchMode === "pane")).toBe(false);
  const pane = { ...headless, launchMode: "pane" as const };
  for (const optIn of ["", "all"]) {
    vi.stubEnv(SEAT_CONFINEMENT_ENV, optIn);
    expect(resolveSeatPermission(pane)).toEqual(resolveSeatPermission(headless));
    expect(seatPermissionLine(pane)).not.toContain("no probe for this launch mode");
    expect(seatPermissionLine(pane).replace(" pane ", " headless ")).toBe(seatPermissionLine(headless));
  }
});

test("doctor and plan say the probe is recorded but its confinement is not active", () => {
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "");
  const request = requests.find((r) => resolveProbedSeatPermission(r).state === "confined")!;
  const line = seatPermissionLine(request);
  expect(line).toContain(`${request.adapter} ${request.role} ${request.launchMode} permissions: unconfined (launch confinement not active`);
  expect(line).toContain("(probed confined)");
  vi.stubEnv(SEAT_CONFINEMENT_ENV, "all");
  expect(seatPermissionLine(request)).toContain("permissions: confined");
});

test("agy's released print command carries the dispatcher's owned activity log directly after its binary", () => {
  const agy = allAdapters().find((adapter) => adapter.id === "agy")!;
  const promptFile = "/tmp/p -p x/prompt.md";
  const activityLog = "/tmp/p -p x/agy-0.log";
  const legacy = { state: "legacy", requirement: "R", reason: "inactive" } as const;
  const launch = (log?: string, adapter = "agy") => withSeatPermission({ adapter, role: "review", launchMode: "headless",
    profile: legacy, invocation: { cwd: "/tmp", promptFile, ...(log ? { activityLog: log } : {}) } },
    () => agy.headlessCommand(promptFile, "m"));
  const plain = agy.headlessCommand(promptFile, "m");
  expect(plain.startsWith("agy --add-dir ")).toBe(true);
  expect(launch(activityLog)).toBe(`agy --log-file ${shq(activityLog)} ${plain.slice("agy ".length)}`);
  expect(launch()).toBe(plain);
  // A context owned by another adapter never reaches agy's builder.
  expect(launch(activityLog, "codex")).toBe(plain);
});
