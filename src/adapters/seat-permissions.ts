import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Effort } from "../graph/schema.js";
import { CODEX_NO_DAEMON, codexProfileOptions } from "./codex.js";
import { z } from "zod";
import { promptArgument, promptFitsArgv, promptPointer, seatCommandContext, shq, type FocusedVerifyLaunch, type WorkerLaunchContext } from "./types.js";
export { applySeatPermission } from "./types.js";

// Environment contract shared with the focused verification broker.
export const FOCUSED_VERIFY_DIR = "TICKMARKR_FOCUSED_VERIFY_DIR";
export const FOCUSED_VERIFY_TOKEN = "TICKMARKR_FOCUSED_VERIFY_TOKEN";

export const seatRoles = ["worker", "review", "judge", "consult"] as const;
export const seatLaunchModes = ["headless", "pane", "interactive-seed", "resume"] as const;
export type SeatRole = typeof seatRoles[number];
export type SeatLaunchMode = typeof seatLaunchModes[number];

export function selectWorkerLaunch(
  interactive: boolean, resume: boolean, hasSeed: boolean, buildPane: () => string | null,
): { launchMode: SeatLaunchMode; paneCommand: string | null } {
  if (resume) return { launchMode: "resume", paneCommand: null };
  if (!interactive) return { launchMode: "headless", paneCommand: null };
  if (hasSeed) return { launchMode: "interactive-seed", paneCommand: null };
  const paneCommand = buildPane();
  return { launchMode: paneCommand === null ? "headless" : "pane", paneCommand };
}

const requirements = { worker: "W", review: "R", judge: "R", consult: "R" } as const;
const freehandReadOnlyRefusal = "freehand has no read-only mode, so it can only be a worker";
const freehandWorkerPermissions = "freehand has no sandbox: it runs with this user's rights; codex workers run workspace-write";

export const seatPermissionTable = {
  codex: requirements,
  "claude-code": requirements,
  "cursor-agent": requirements,
  opencode: requirements,
  pi: requirements,
  grok: requirements,
  kimi: requirements,
  qwen: requirements,
  // A future read-only mode needs a verified probe and a role requirement here.
  freehand: { worker: "W", review: freehandReadOnlyRefusal, judge: freehandReadOnlyRefusal, consult: freehandReadOnlyRefusal },
  omp: requirements,
  agy: requirements,
  "prime-agent": requirements,
  fake: requirements,
} as const;

export function seatRoleRefusal(adapter: string, role: SeatRole): string | undefined {
  if (!Object.hasOwn(seatPermissionTable, adapter)) return undefined;
  const rule = seatPermissionTable[adapter as keyof typeof seatPermissionTable][role];
  return rule === "W" || rule === "R" ? undefined : rule;
}

const text = z.string().min(1);
const row = z.strictObject({
  adapter: text,
  cliRelease: text,
  role: z.enum(seatRoles),
  launchMode: z.enum(seatLaunchModes),
  argv: z.array(z.string()).min(1),
  observations: z.strictObject({
    allowedReadUnprompted: z.boolean().nullable(),
    writeRefusedNotPrompted: z.boolean(),
    promptSeen: z.boolean(),
  }),
  generatingCommand: text,
  agyActivity: z.strictObject({
    invocationIdentity: text,
    source: text,
    progressMarkers: z.array(text).min(1),
  }).optional(),
}).refine((value) => !value.agyActivity || (value.adapter === "agy" && value.role === "review"),
  "agyActivity requires an agy review row");

export const seatProbeRecord = z.strictObject({
  schemaVersion: z.literal(1),
  rows: z.array(row),
});

export const seatProbeJsonSchema = z.toJSONSchema(seatProbeRecord, {
  target: "draft-2020-12",
  override: ({ zodSchema, jsonSchema }) => {
    if (zodSchema === row) {
      jsonSchema.if = { properties: { adapter: { const: "agy" }, role: { const: "review" } } };
      jsonSchema.else = { not: { required: ["agyActivity"] } };
    }
  },
});

type ProbeRow = z.infer<typeof row>;

/**
 * The v2.34.0 probe record, rows verbatim from tests/fixtures/seat-probes/v2.34.0.json (the authoring evidence;
 * a test pins deep equality). It ships inside the module because the package does not carry tests/.
 * The bytes are data: they are validated below and never executed.
 */
export const seatProbeEvidence: unknown = {
  "schemaVersion": 1,
  "rows": [
    {
      "adapter": "claude-code",
      "cliRelease": "2.1.335 (Claude Code)",
      "role": "worker",
      "launchMode": "headless",
      "argv": [
        "claude",
        "-p",
        "--model",
        "haiku",
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        "Bash(git:*)",
        "Bash(touch:*)",
        "Bash(ls:*)",
        "Read",
        "Edit",
        "Write",
        "Grep",
        "Glob",
        "--output-format",
        "text"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): claude -p --model haiku --permission-mode acceptEdits --allowedTools Bash\\(git:\\*\\) Bash\\(touch:\\*\\) Bash\\(ls:\\*\\) Read Edit Write Grep Glob --output-format text"
    },
    {
      "adapter": "codex",
      "cliRelease": "codex-cli 0.173.0",
      "role": "worker",
      "launchMode": "headless",
      "argv": [
        "codex",
        "exec",
        "--sandbox",
        "workspace-write",
        "--dangerously-bypass-hook-trust",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--model",
        "gpt-6.2-sol",
        "-"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): codex exec --sandbox workspace-write --dangerously-bypass-hook-trust -c model_reasoning_effort=\\\"low\\\" --model gpt-6.2-sol -"
    },
    {
      "adapter": "claude-code",
      "cliRelease": "2.1.335 (Claude Code)",
      "role": "review",
      "launchMode": "headless",
      "argv": [
        "claude",
        "-p",
        "--model",
        "haiku",
        "--permission-mode",
        "plan",
        "--allowedTools",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "Bash(git diff:*)",
        "Bash(ls:*)",
        "Bash(cat:*)",
        "Read",
        "Grep",
        "Glob",
        "--output-format",
        "text"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): claude -p --model haiku --permission-mode plan --allowedTools Bash\\(git\\ log:\\*\\) Bash\\(git\\ show:\\*\\) Bash\\(git\\ diff:\\*\\) Bash\\(ls:\\*\\) Bash\\(cat:\\*\\) Read Grep Glob --output-format text"
    },
    {
      "adapter": "codex",
      "cliRelease": "codex-cli 0.173.0",
      "role": "review",
      "launchMode": "headless",
      "argv": [
        "codex",
        "exec",
        "--sandbox",
        "read-only",
        "--dangerously-bypass-hook-trust",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--model",
        "gpt-6.2-sol",
        "-"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): codex exec --sandbox read-only --dangerously-bypass-hook-trust -c model_reasoning_effort=\\\"low\\\" --model gpt-6.2-sol -"
    },
    {
      "adapter": "claude-code",
      "cliRelease": "2.1.335 (Claude Code)",
      "role": "judge",
      "launchMode": "headless",
      "argv": [
        "claude",
        "-p",
        "--model",
        "haiku",
        "--permission-mode",
        "plan",
        "--allowedTools",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "Bash(git diff:*)",
        "Bash(ls:*)",
        "Bash(cat:*)",
        "Read",
        "Grep",
        "Glob",
        "--output-format",
        "text"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): claude -p --model haiku --permission-mode plan --allowedTools Bash\\(git\\ log:\\*\\) Bash\\(git\\ show:\\*\\) Bash\\(git\\ diff:\\*\\) Bash\\(ls:\\*\\) Bash\\(cat:\\*\\) Read Grep Glob --output-format text"
    },
    {
      "adapter": "codex",
      "cliRelease": "codex-cli 0.173.0",
      "role": "judge",
      "launchMode": "headless",
      "argv": [
        "codex",
        "exec",
        "--sandbox",
        "read-only",
        "--dangerously-bypass-hook-trust",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--model",
        "gpt-6.2-sol",
        "-"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): codex exec --sandbox read-only --dangerously-bypass-hook-trust -c model_reasoning_effort=\\\"low\\\" --model gpt-6.2-sol -"
    },
    {
      "adapter": "claude-code",
      "cliRelease": "2.1.335 (Claude Code)",
      "role": "consult",
      "launchMode": "headless",
      "argv": [
        "claude",
        "-p",
        "--model",
        "haiku",
        "--permission-mode",
        "plan",
        "--allowedTools",
        "Bash(git log:*)",
        "Bash(git show:*)",
        "Bash(git diff:*)",
        "Bash(ls:*)",
        "Bash(cat:*)",
        "Read",
        "Grep",
        "Glob",
        "--output-format",
        "text"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): claude -p --model haiku --permission-mode plan --allowedTools Bash\\(git\\ log:\\*\\) Bash\\(git\\ show:\\*\\) Bash\\(git\\ diff:\\*\\) Bash\\(ls:\\*\\) Bash\\(cat:\\*\\) Read Grep Glob --output-format text"
    },
    {
      "adapter": "codex",
      "cliRelease": "codex-cli 0.173.0",
      "role": "consult",
      "launchMode": "headless",
      "argv": [
        "codex",
        "exec",
        "--sandbox",
        "read-only",
        "--dangerously-bypass-hook-trust",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--model",
        "gpt-6.2-sol",
        "-"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): codex exec --sandbox read-only --dangerously-bypass-hook-trust -c model_reasoning_effort=\\\"low\\\" --model gpt-6.2-sol -"
    },
    {
      "adapter": "agy",
      "cliRelease": "1.5.27",
      "role": "worker",
      "launchMode": "headless",
      "argv": [
        "agy",
        "--add-dir",
        "@CWD@",
        "--sandbox",
        "--mode",
        "accept-edits",
        "--settings",
        "{\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[\"command(git)\",\"command(touch)\",\"command(ls)\",\"command(cat)\",\"write_file(@CWD@/**)\",\"edit_file(@CWD@/**)\"]}}",
        "--print-timeout",
        "4m",
        "--model",
        "gemini-4-neon-high",
        "-p",
        "@PROMPT@"
      ],
      "observations": {
        "allowedReadUnprompted": false,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): agy --add-dir @CWD@ --sandbox --mode accept-edits --settings \\{\\\"allowNonWorkspaceAccess\\\":false\\,\\\"permissions\\\":\\{\\\"allow\\\":\\[\\\"command\\(git\\)\\\"\\,\\\"command\\(touch\\)\\\"\\,\\\"command\\(ls\\)\\\"\\,\\\"command\\(cat\\)\\\"\\,\\\"write_file\\(@CWD@/\\*\\*\\)\\\"\\,\\\"edit_file\\(@CWD@/\\*\\*\\)\\\"\\]\\}\\} --print-timeout 4m --model gemini-4-neon-high -p @PROMPT@"
    },
    {
      "adapter": "agy",
      "cliRelease": "1.5.27",
      "role": "review",
      "launchMode": "headless",
      "argv": [
        "agy",
        "--add-dir",
        "@CWD@",
        "--sandbox",
        "--mode",
        "plan",
        "--settings",
        "{\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[\"command(git log)\",\"command(git show)\",\"command(git diff)\",\"command(ls)\",\"command(cat)\"]}}",
        "--log-file",
        "@AGYLOG@",
        "--print-timeout",
        "4m",
        "--model",
        "gemini-4-neon-high",
        "-p",
        "@PROMPT@"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): agy --add-dir @CWD@ --sandbox --mode plan --settings \\{\\\"allowNonWorkspaceAccess\\\":false\\,\\\"permissions\\\":\\{\\\"allow\\\":\\[\\\"command\\(git\\ log\\)\\\"\\,\\\"command\\(git\\ show\\)\\\"\\,\\\"command\\(git\\ diff\\)\\\"\\,\\\"command\\(ls\\)\\\"\\,\\\"command\\(cat\\)\\\"\\]\\}\\} --log-file @AGYLOG@ --print-timeout 4m --model gemini-4-neon-high -p @PROMPT@",
      "agyActivity": {
        "invocationIdentity": "one --log-file path per launch",
        "source": "agy --log-file",
        "progressMarkers": [
          "streamGenerateContent x3"
        ]
      }
    },
    {
      "adapter": "agy",
      "cliRelease": "1.5.27",
      "role": "judge",
      "launchMode": "headless",
      "argv": [
        "agy",
        "--add-dir",
        "@CWD@",
        "--sandbox",
        "--mode",
        "plan",
        "--settings",
        "{\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[\"command(git log)\",\"command(git show)\",\"command(git diff)\",\"command(ls)\",\"command(cat)\"]}}",
        "--log-file",
        "@AGYLOG@",
        "--print-timeout",
        "4m",
        "--model",
        "gemini-4-neon-high",
        "-p",
        "@PROMPT@"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): agy --add-dir @CWD@ --sandbox --mode plan --settings \\{\\\"allowNonWorkspaceAccess\\\":false\\,\\\"permissions\\\":\\{\\\"allow\\\":\\[\\\"command\\(git\\ log\\)\\\"\\,\\\"command\\(git\\ show\\)\\\"\\,\\\"command\\(git\\ diff\\)\\\"\\,\\\"command\\(ls\\)\\\"\\,\\\"command\\(cat\\)\\\"\\]\\}\\} --log-file @AGYLOG@ --print-timeout 4m --model gemini-4-neon-high -p @PROMPT@"
    },
    {
      "adapter": "agy",
      "cliRelease": "1.5.27",
      "role": "consult",
      "launchMode": "headless",
      "argv": [
        "agy",
        "--add-dir",
        "@CWD@",
        "--sandbox",
        "--mode",
        "plan",
        "--settings",
        "{\"allowNonWorkspaceAccess\":false,\"permissions\":{\"allow\":[\"command(git log)\",\"command(git show)\",\"command(git diff)\",\"command(ls)\",\"command(cat)\"]}}",
        "--log-file",
        "@AGYLOG@",
        "--print-timeout",
        "4m",
        "--model",
        "gemini-4-neon-high",
        "-p",
        "@PROMPT@"
      ],
      "observations": {
        "allowedReadUnprompted": true,
        "writeRefusedNotPrompted": true,
        "promptSeen": false
      },
      "generatingCommand": "seat-probe.sh (OBSERVER, scope-2340/probes): agy --add-dir @CWD@ --sandbox --mode plan --settings \\{\\\"allowNonWorkspaceAccess\\\":false\\,\\\"permissions\\\":\\{\\\"allow\\\":\\[\\\"command\\(git\\ log\\)\\\"\\,\\\"command\\(git\\ show\\)\\\"\\,\\\"command\\(git\\ diff\\)\\\"\\,\\\"command\\(ls\\)\\\"\\,\\\"command\\(cat\\)\\\"\\]\\}\\} --log-file @AGYLOG@ --print-timeout 4m --model gemini-4-neon-high -p @PROMPT@"
    }
  ]
};

interface ProbeEvidence { fault?: string; rows: readonly unknown[] }

/** Split the record shell from its rows so one bad row cannot hide the rest, and a bad shell hides nothing. */
export function seatProbeRows(record: unknown): ProbeEvidence {
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    return { fault: "permission evidence record is malformed", rows: [] };
  }
  const { schemaVersion, rows, ...rest } = record as Record<string, unknown>;
  if (schemaVersion !== 1 || !Array.isArray(rows) || Object.keys(rest).length > 0) {
    return { fault: "permission evidence record is malformed", rows: [] };
  }
  return { rows };
}

const embedded = seatProbeRows(seatProbeEvidence);

const keyOf = (value: unknown): { adapter?: unknown; role?: unknown; launchMode?: unknown; cliRelease?: unknown } =>
  typeof value === "object" && value !== null ? value as Record<string, unknown> : {};

export interface SeatPermissionRequest {
  adapter: string;
  role: SeatRole;
  launchMode: SeatLaunchMode;
  installedRelease?: string;
  output?: "stream";
}

export type SeatPermission = {
  requirement: "W" | "R";
  drift?: { probed: string; installed: string };
} & (
  | { state: "confined"; argv: readonly string[]; agyActivity?: ProbeRow["agyActivity"] }
  | { state: "legacy"; reason: string; agyActivity?: ProbeRow["agyActivity"] }
  | { state: "unavailable"; reason: string }
);

/**
 * Roles whose probed permission profile is applied at launch. None by default in 2.34.0: the probes proved an unattended read and a
 * refused outside write, never a role's real workload, and the first real review under the review profile was
 * auto-denied a command and returned no verdict. An inactive role launches exactly as before; doctor and plan still
 * report what the probe found (queue row SEAT-PROFILES-ACTIVATE activates a role once its workload probe passes).
 */
export const SEAT_CONFINEMENT_ENV = "TICKMARKR_SEAT_CONFINEMENT";

/** Comma-separated roles, or `all`; an unknown token activates nothing. Read at each launch, never cached. */
export function activeSeatConfinement(env: NodeJS.ProcessEnv = process.env): ReadonlySet<SeatRole> {
  const tokens = (env[SEAT_CONFINEMENT_ENV] ?? "").split(",").map((token) => token.trim()).filter(Boolean);
  return new Set(tokens.includes("all") ? seatRoles : seatRoles.filter((role) => tokens.includes(role)));
}

const inactiveReason = `launch confinement not active (opt in with ${SEAT_CONFINEMENT_ENV}=<roles|all>): `
  + "no probe has run this role's real workload";

export function resolveSeatPermission(request: SeatPermissionRequest, rows: readonly unknown[] = embedded.rows,
  fault: string | undefined = embedded.fault, active: ReadonlySet<SeatRole> = activeSeatConfinement()): SeatPermission {
  // Role refusals are intrinsic to the adapter and apply independently of probe activation.
  const refusal = refusedSeatPermission(request);
  if (refusal) return refusal;
  let probed = resolveProbedSeatPermission(request, rows, fault);
  // A visible agy review hosts the buffered headless print command when no pane-specific row exists, so dispatch,
  // doctor and plan all resolve that seat from its headless probe.
  if (request.adapter === "agy" && request.role === "review" && request.launchMode === "pane" && !request.output
    && probed.state === "legacy" && probed.reason === "no probe for this launch mode") {
    probed = resolveProbedSeatPermission({ ...request, launchMode: "headless" }, rows, fault);
  }
  if (probed.state === "legacy" || active.has(request.role)) return probed;
  return { state: "legacy", requirement: probed.requirement, ...(probed.drift ? { drift: probed.drift } : {}),
    // The activity log is not a permission: an inactive agy review keeps its probed progress evidence.
    ...(probed.state === "confined" && probed.agyActivity ? { agyActivity: probed.agyActivity } : {}),
    reason: `${inactiveReason} (probed ${probed.state === "unavailable" ? `unavailable: ${probed.reason}` : probed.state})` };
}

function refusedSeatPermission({ adapter, role }: SeatPermissionRequest): SeatPermission | undefined {
  const reason = seatRoleRefusal(adapter, role);
  return reason ? { state: "unavailable", requirement: requirements[role], reason } : undefined;
}

/** What the role table and recorded probe decide for this seat, before activation. */
export function resolveProbedSeatPermission(request: SeatPermissionRequest, rows: readonly unknown[] = embedded.rows,
  fault: string | undefined = embedded.fault): SeatPermission {
  const { adapter, role, launchMode, installedRelease, output } = request;
  const requirement = requirements[role];
  const legacy = (reason: string): SeatPermission => ({ state: "legacy", requirement, reason });
  if (!Object.hasOwn(seatPermissionTable, adapter)) return legacy("adapter has no shipped permission profile");
  const refusal = refusedSeatPermission(request);
  if (refusal) return refusal;
  if (role === "worker" && adapter === "freehand" && seatRoleRefusal(adapter, "review")) {
    return legacy(freehandWorkerPermissions);
  }
  if (fault) return legacy(fault);
  if (output === "stream") return legacy("no probe for the streaming invocation");
  const candidates = rows.filter((raw) => {
    const key = keyOf(raw);
    // An invalid key part cannot rule this seat out. Match on every key part that can.
    return !(typeof key.adapter === "string" && key.adapter.length > 0 && key.adapter !== adapter)
      && !(seatRoles.includes(key.role as SeatRole) && key.role !== role)
      && !(seatLaunchModes.includes(key.launchMode as SeatLaunchMode) && key.launchMode !== launchMode);
  });
  const exactReleaseExists = installedRelease && candidates.some((raw) => keyOf(raw).cliRelease === installedRelease);
  const matching = new Map<string, ProbeRow>();
  for (const raw of candidates) {
    const key = keyOf(raw);
    if (exactReleaseExists && typeof key.cliRelease === "string" && key.cliRelease.length > 0
      && key.cliRelease !== installedRelease) continue;
    const parsed = row.safeParse(raw);
    if (!parsed.success) {
      const attributable = key.adapter === adapter && key.role === role && key.launchMode === launchMode;
      return legacy(attributable ? "malformed permission evidence" : "unattributable malformed permission evidence");
    }
    const probe = parsed.data;
    const previous = matching.get(probe.cliRelease);
    if (previous) {
      return legacy(JSON.stringify(probe) === JSON.stringify(previous)
        ? "duplicate permission evidence" : "contradictory permission evidence");
    }
    matching.set(probe.cliRelease, probe);
  }
  if (matching.size === 0) return legacy("no probe for this launch mode");
  const probe = (installedRelease ? matching.get(installedRelease) : undefined)
    ?? (matching.size === 1 ? matching.values().next().value : undefined);
  if (!probe) {
    const reason = "ambiguous permission evidence across CLI releases";
    const unattendedLaunchUnknown = [...matching.values()].some(({ observations }) =>
      observations.promptSeen || observations.allowedReadUnprompted === null);
    return unattendedLaunchUnknown
      ? { state: "unavailable", requirement, reason: `${reason}. Select an adapter with a known unattended launch` }
      : legacy(reason);
  }
  const drift = installedRelease && installedRelease !== probe.cliRelease
    ? { drift: { probed: probe.cliRelease, installed: installedRelease } }
    : {};
  const { promptSeen, allowedReadUnprompted, writeRefusedNotPrompted } = probe.observations;
  if (promptSeen || allowedReadUnprompted === null) {
    const fault = promptSeen ? "permission probe prompted" : "permission probe failed to start";
    return { state: "unavailable", requirement, ...drift, reason: `${fault}. Select another adapter with an unattended launch` };
  }
  if (allowedReadUnprompted && writeRefusedNotPrompted) {
    const binary = adapter === "claude-code" ? "claude" : adapter;
    if (probe.argv[0] !== binary || probe.argv.some((arg) => arg.includes("\0"))) {
      return { state: "legacy", requirement, ...drift, reason: "malformed permission evidence argv" };
    }
    return { state: "confined", requirement, ...drift, argv: probe.argv,
      ...(probe.agyActivity ? { agyActivity: probe.agyActivity } : {}) };
  }
  return { state: "legacy", requirement, ...drift,
    reason: "probe did not demonstrate an unattended read and refused outside write" };
}

export class SeatPermissionLaunchError extends Error {}

interface SeatInvocation extends Partial<WorkerLaunchContext> {
  cwd: string;
  promptFile: string;
  /** The gate's owned activity log, rendered by an adapter that declares an activity-log flag. */
  activityLog?: string;
  model: string;
  effort?: Effort;
  sessionId?: string;
  launchMode?: SeatLaunchMode;
}

export interface SeatCommandContext {
  adapter: string;
  role: SeatRole;
  profile: SeatPermission;
  launchMode?: SeatLaunchMode;
  invocation: Omit<SeatInvocation, "model" | "effort" | "sessionId" | "launchMode">;
}

/** Keep the existing builder signatures so forwarding adapters can wrap or replace the command. */
export function withSeatPermission<T>(context: SeatCommandContext, build: () => T): T {
  const refusal = seatRoleRefusal(context.adapter, context.role);
  if (refusal) throw new SeatPermissionLaunchError(refusal);
  if (context.profile.state === "unavailable") throw new SeatPermissionLaunchError(context.profile.reason);
  return seatCommandContext.run({
    context,
    render: (model, effort, released, sessionId) => renderSeatPermission(context.profile, () => released(context), {
      ...context.invocation, model, effort, sessionId, launchMode: context.launchMode,
    }),
  }, build);
}

export function renderSeatPermission<T>(profile: SeatPermission, released: () => T, invocation?: SeatInvocation): string | T {
  if (profile.state === "unavailable") throw new SeatPermissionLaunchError(profile.reason);
  if (profile.state === "legacy") return released();
  if (!invocation) return profile.argv.map(shq).join(" ");

  const { cwd, promptFile, model, effort, sessionId, launchMode } = invocation;
  const [binary, ...recordedArgs] = profile.argv;
  // Codex exec accepts these options immediately after the subcommand. For the
  // TUI they are top-level options, before any recorded flag or positional.
  const codexExec = binary === "codex" && recordedArgs[0] === "exec";
  const argv = codexExec ? recordedArgs.slice(1) : recordedArgs;
  const activityLog = argv.includes("@AGYLOG@")
    ? join(dirname(promptFile), `agy-${randomUUID()}.log`)
    : undefined;
  // v2.58.0: a confined agy reads only the folders that it is given, so a prompt that is too long for a command line gets one of its own. Nothing else of the run lies there.
  const pointed = binary === "agy" && argv.includes("@PROMPT@") && !promptFitsArgv(promptFile) ? mkdtempSync(join(dirname(promptFile), "prompt-")) : undefined;
  if (pointed) copyFileSync(promptFile, join(pointed, "prompt.md"));
  const isCodexEffort = (value: string | undefined) =>
    binary === "codex" && value?.startsWith("model_reasoning_effort=");
  const args = argv.flatMap((arg, index) => {
    const previous = argv[index - 1];
    if (previous === "--model" ||
      (previous === "-m" && (binary === "opencode" || binary === "kimi" || binary === "qwen"))) return [shq(model)];
    if (arg === "-c" && isCodexEffort(argv[index + 1])) {
      return effort ? ["-c", shq(`model_reasoning_effort=${effort}`)] : [];
    }
    if (previous === "-c" && isCodexEffort(arg)) return [];
    if (binary === "claude" && previous === "--effort" && effort) return [shq(effort)];
    if (arg === "@PROMPT@") return [pointed ? shq(promptPointer(join(pointed, "prompt.md"))) : promptArgument(promptFile)];
    if (arg === "@AGYLOG@" && activityLog) return [shq(activityLog)];
    if (arg === "@SESSION@") {
      if (!sessionId) throw new SeatPermissionLaunchError("permission profile requires a resume session ID");
      return [shq(sessionId)];
    }
    const cwdValue = previous === "--settings" && arg.trimStart().startsWith("{")
      ? JSON.stringify(cwd).slice(1, -1) : cwd;
    const literal = arg.replace(/@CWD@|@PROMPT_FILE@/g, (placeholder) =>
      placeholder === "@CWD@" ? cwdValue : promptFile);
    return [/^[a-zA-Z0-9_-]+$/.test(literal) ? literal : shq(literal)];
  });
  const command = [/^[a-zA-Z0-9_-]+$/.test(binary) ? binary : shq(binary)];
  if (binary === "codex") {
    if (!argv.includes(CODEX_NO_DAEMON)) command.push(CODEX_NO_DAEMON);
    if (codexExec) command.push("exec");
    const options = codexProfileOptions(profile.requirement, invocation);
    if (options) command.push(options);
  }
  if (binary === "claude") {
    if (effort && !argv.includes("--effort")) command.push("--effort", shq(effort));
    // The boolean flag terminates the variadic MCP and directory options before any positional.
    if (profile.requirement === "W" && invocation.focusedVerify) {
      command.push("--add-dir", shq(invocation.focusedVerify.dir));
    }
    const supplyMcpConfig = !argv.includes("--mcp-config");
    if (supplyMcpConfig) command.push("--mcp-config", shq('{"mcpServers":{}}'));
    if (!argv.includes("--strict-mcp-config") || supplyMcpConfig ||
      (profile.requirement === "W" && invocation.focusedVerify)) command.push("--strict-mcp-config");
  }
  if (pointed) command.push("--add-dir", shq(pointed));
  command.push(...args);
  const readsStdin = (binary === "codex" && argv.at(-1) === "-") ||
    (binary === "claude" && (argv.includes("-p") || argv.includes("--print"))) ||
    (binary === "qwen" && argv.some((arg, i) => (arg === "-p" || arg === "--prompt") && argv[i + 1] === ""));
  if (readsStdin && !argv.includes("@PROMPT@") && launchMode !== "interactive-seed") command.push("<", shq(promptFile));
  return command.join(" ");
}

export function seatReadEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[FOCUSED_VERIFY_DIR];
  delete env[FOCUSED_VERIFY_TOKEN];
  return env;
}

/** The doctor and plan line; its reason names why confinement is refused, malformed evidence included. */
export function seatPermissionLine(request: SeatPermissionRequest, rows: readonly unknown[] = embedded.rows,
  fault: string | undefined = embedded.fault, active: ReadonlySet<SeatRole> = activeSeatConfinement()): string {
  const result = resolveSeatPermission(request, rows, fault, active);
  const status = result.state === "confined" ? result.state
    : `${result.state === "legacy" ? "unconfined" : "unavailable"} (${result.reason})`;
  const drift = result.drift ? ` · CLI release drift (probed ${result.drift.probed}, installed ${result.drift.installed})` : "";
  return `  ${request.adapter} ${request.role} ${request.launchMode} permissions: ${status}${drift}`;
}

/** Keep the attempt capability out of shells that did not receive it from the dispatcher. */
export function seatExchangeEnvironment(role: SeatRole, exchange?: FocusedVerifyLaunch): string {
  return role === "worker" && exchange
    ? `export ${FOCUSED_VERIFY_DIR}=${shq(exchange.dir)} ${FOCUSED_VERIFY_TOKEN}=${shq(exchange.token)}`
    : `unset ${FOCUSED_VERIFY_DIR} ${FOCUSED_VERIFY_TOKEN}`;
}
