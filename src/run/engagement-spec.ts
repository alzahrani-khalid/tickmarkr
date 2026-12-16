import type { RunGraph } from "../graph/schema.js";
import { effectiveEvents, recordedGraphDefinitionHash, scopeAdmissionApproval, SCOPE_REVERTED, type JournalEvent } from "./journal.js";

export type SpecVersion = readonly [major: number, minor: number, patch: number];

export interface EngagementSpec {
  engagementId: string;
  graphDefinitionHash: string;
  specPath: string | null;
  specVersion: SpecVersion | null;
}

function versionOf(path: string | null): SpecVersion | null {
  const match = path?.split("/").at(-1)?.match(/^v(\d+)\.(\d+)\.(\d+)-[^/]+\.spec\.md$/);
  if (!match) return null;
  const version = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  return version.every(Number.isSafeInteger) ? version : null;
}

export function graphSpecIdentity(graph: RunGraph): Pick<EngagementSpec, "specPath" | "specVersion"> {
  const specPath = graph.spec.paths.length === 1 ? graph.spec.paths[0] || null : null;
  return { specPath, specVersion: versionOf(specPath) };
}

export function engagementFields(data: Record<string, unknown>): EngagementSpec | undefined {
  const { engagementId, graphDefinitionHash, specPath, specVersion } = data;
  if (typeof engagementId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(engagementId)
      || typeof graphDefinitionHash !== "string" || !/^[a-f0-9]{16}$/.test(graphDefinitionHash)
      || (specPath !== null && (typeof specPath !== "string" || specPath.length === 0))) return;
  const version = versionOf(specPath);
  if (version === null ? specVersion !== null
    : !Array.isArray(specVersion) || specVersion.length !== version.length
      || version.some((part, index) => part !== specVersion[index])) return;
  return { engagementId, graphDefinitionHash, specPath, specVersion: version };
}

/** Fold classified, durable rows. Graph changes can update the audited hash between engagements. */
export function foldEngagementSpec(events: readonly JournalEvent[]): EngagementSpec | undefined {
  let current: EngagementSpec | undefined;
  let releaseSpec: Pick<EngagementSpec, "specPath" | "specVersion"> | undefined;
  let started = false;
  let modern = false;
  let legacyOrigin = false;
  let incompleteRelease = false;
  let contradictory = false;
  const ids = new Set<unknown>();
  const sameSpec = (a: Pick<EngagementSpec, "specPath" | "specVersion">, b: typeof a) =>
    a.specPath === b.specPath && JSON.stringify(a.specVersion) === JSON.stringify(b.specVersion);

  for (const [index, row] of events.entries()) {
    if (row.event !== "run-start" && row.event !== "run-resume" && row.event !== "graph-rehash" && row.event !== SCOPE_REVERTED) continue;
    const before = events.slice(0, index);
    const previousHash = recordedGraphDefinitionHash(before);
    const audited = [...before, row];
    const auditedHash = recordedGraphDefinitionHash(audited);
    if (row.event === "graph-rehash" || row.event === SCOPE_REVERTED) {
      if (!started) continue;
      const admitted = scopeAdmissionApproval(before, row);
      const rollback = row.event === SCOPE_REVERTED || row.data.source === "scope-refusal";
      const scope = row.data.source === "approval" && row.data.released !== true;
      const approval = scope ? effectiveEvents(audited).find((grant) => grant.event === "task-approved"
        && grant.taskId === row.taskId && grant.ts === row.data.approval && grant.data.amendment !== undefined) : undefined;
      if (scope && row.data.replay !== true && !approval && !admitted) continue; // the same inert approvals the comparator ignores
      const grant = approval?.data.amendment as { from?: unknown; to?: unknown } | undefined;
      const unboundScope = scope && !admitted && (!grant || (row.data.replay === true
        ? row.data.releaseKey === undefined && row.data.to !== previousHash
        : grant.from !== row.data.from || grant.to !== row.data.to));
      const backlink = row.data.from === (previousHash ?? null);
      const release = row.data.resumeAudit === true && row.data.releaseComplete === true
        && typeof row.data.releaseKey === "string" && row.data.releaseTarget === auditedHash;
      if (!auditedHash || row.data.to !== auditedHash || unboundScope
          || (modern && !backlink)) {
        contradictory = true;
        current = releaseSpec = undefined;
      } else if (release) {
        const stagedSpec = engagementFields({ ...row.data, engagementId: row.data.releaseKey, graphDefinitionHash: auditedHash });
        if (!stagedSpec) {
          contradictory = true;
          current = releaseSpec = undefined;
          continue;
        }
        contradictory = false;
        incompleteRelease = false;
        releaseSpec = stagedSpec;
        current = undefined;
      } else if ((scope || rollback) && row.data.releaseKey === undefined) {
        if (current) current = { ...current, graphDefinitionHash: auditedHash };
      } else if (legacyOrigin && row.data.releaseKey === undefined && backlink) {
        // Legacy releases audit the hash without attesting a new spec. A later lifecycle
        // can re-establish identity only if it agrees with the last attested spec.
        releaseSpec = current ?? releaseSpec;
        current = undefined;
      } else {
        incompleteRelease ||= row.data.releaseKey !== undefined;
        contradictory ||= modern && row.data.releaseKey === undefined;
        current = releaseSpec = undefined;
      }
      continue;
    }

    const candidate = engagementFields(row.data);
    const isStart = row.event === "run-start";
    const validPosition = isStart ? !started : started;
    if (isStart && validPosition) legacyOrigin = row.data.engagementId === undefined;
    started ||= isStart;
    const expectedSpec = current ?? releaseSpec;
    if (!candidate || !validPosition || contradictory || incompleteRelease || ids.has(candidate.engagementId)
        || candidate.graphDefinitionHash !== auditedHash
        || (!isStart && candidate.graphDefinitionHash !== previousHash)
        || (expectedSpec && !sameSpec(candidate, expectedSpec))) {
      current = undefined;
      if (row.data.engagementId !== undefined) contradictory = true;
    } else {
      modern = true;
      current = candidate;
    }
    ids.add(row.data.engagementId);
  }
  return current && recordedGraphDefinitionHash([...events]) === current.graphDefinitionHash ? current : undefined;
}
