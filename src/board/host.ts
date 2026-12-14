import { tsEpoch } from "./summarize.js";

export type BoardEvent = {
  ts?: unknown; event?: unknown; data?: unknown; taskId?: unknown; _line: number;
};
export type BoardHost = { name: string; relation: "foreign" | "unknown"; boundSec: number };
export type ReaderIdentity =
  | { state: "identified"; id: string }
  | { state: "empty" | "unverifiable" };
export type LockClaim =
  | { state: "absent" | "unreadable" }
  | { state: "present"; data: Record<string, unknown> };

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const HOST_ID = new RegExp(`^(?:linux:${UUID}:[1-9][0-9]*:)?${UUID}$`, "i");
export const qualifiedId = (id: unknown): string | null =>
  typeof id === "string" && id.trim() === id && HOST_ID.test(id) ? id.toLowerCase() : null;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function claim(value: unknown) {
  const data = record(value);
  const host = record(data.host);
  const pid = typeof data.pid === "number" && Number.isInteger(data.pid) && data.pid > 0 && data.pid <= 0x7fffffff
    ? data.pid : null;
  return {
    pid,
    id: qualifiedId(host.id),
    name: typeof host.name === "string" && host.name.trim() ? host.name : undefined,
    engagementId: typeof data.engagementId === "string" && data.engagementId.trim() ? data.engagementId : null,
  };
}

export function bindHost(lock: LockClaim, start: BoardEvent | undefined, runName: string, reader: ReaderIdentity) {
  const startData = record(start?.data);
  const lifecycle = claim(startData);
  const matchingLock = lock.state === "present" && lock.data.runId === runName;
  const owner = matchingLock ? claim(lock.data) : lifecycle;
  const name = owner.name ?? lifecycle.name;
  const unknown = { relation: "unknown", pid: matchingLock || lock.state === "absent" ? owner.pid : null, name } as const;
  if ((!matchingLock && lock.state !== "absent") || !owner.id || owner.pid === null || !owner.engagementId) return unknown;
  if (start && (startData.runId !== undefined && startData.runId !== runName
    || matchingLock && (owner.pid !== lifecycle.pid || owner.id !== lifecycle.id || owner.engagementId !== lifecycle.engagementId))) return unknown;

  if (reader.state === "unverifiable") return unknown;
  if (reader.state === "identified" && owner.id === reader.id) return { relation: "local", pid: owner.pid, name } as const;
  return { relation: "foreign", pid: owner.pid, name } as const;
}

export function isEngagementStart(row: BoardEvent): boolean {
  return row.event === "run-start" || row.event === "run-resume";
}

export function engagementEvidence(rows: readonly BoardEvent[], startIndex: number, completeThrough: number, typical: number | null | undefined) {
  const start = rows[startIndex];
  if (!start) return { latest: undefined, boundSec: 600 };
  const owner = claim(start.data);
  let matchingBeat = false;
  let latest: { at: number; line: number } | undefined;
  const tests = new Set<string>();
  for (const row of rows.slice(startIndex)) {
    const at = tsEpoch(row.ts);
    const data = record(row.data);
    if (row.event === "daemon-beat") {
      if (row._line > completeThrough || row._line <= start._line || row.taskId != null
        || owner.pid === null || owner.engagementId === null || data.pid !== owner.pid
        || data.engagementId !== owner.engagementId || Object.keys(data).length !== 2) continue;
      matchingBeat = true;
    }
    latest = { at, line: row._line };
    if (typeof row.taskId !== "string") continue;
    if (row.event === "phase-start" && data.phase === "gate:test" && (data.index != null || data.candidate === true)) {
      tests.add(row.taskId);
    } else if (row.event === "gate-result" && data.gate === "test"
      || ["task-dispatch", "repair-dispatch", "task-human", "task-done", "task-failed", "task-approved"].includes(String(row.event))) {
      tests.delete(row.taskId);
    }
  }
  const testBound = typeof typical === "number" && typical > 0 ? 1.5 * typical : NaN;
  const boundSec = matchingBeat ? 180 : tests.size > 0 && Number.isFinite(testBound) ? testBound : 600;
  return { latest, boundSec };
}
