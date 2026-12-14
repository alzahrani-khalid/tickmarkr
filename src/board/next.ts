// Board-phase decisions over the selected run and file observations. No filesystem or clock reads.
import { graphDefinitionHash } from "../graph/graph.js";
import type { RunGraph } from "../graph/schema.js";
import { foldEngagementSpec, graphSpecIdentity, type SpecVersion } from "../run/engagement-spec.js";
import { recordedGraphDefinitionHash, type JournalEvent } from "../run/journal.js";

export type NextSpec = { kind: "spec"; name: string; atEpoch: number };
type FileTime = { name: string; t: bigint };

export function nextBoundary(ended: boolean, endEpoch: number | null, localHaltAt: number | undefined): bigint | null {
  const boundary = ended ? endEpoch : localHaltAt;
  // Journal timestamps have millisecond precision. Keep file ordering at nanosecond precision.
  return typeof boundary === "number" && Number.isFinite(boundary)
    ? BigInt(Math.round(boundary * 1000)) * 1_000_000n : null;
}

export function supersedingRelease(cutoff: bigint | null, card: FileTime | null, version: string | undefined): string | null {
  return cutoff !== null && card && card.t > cutoff ? version || card.name : null;
}

export function runSpec(events: readonly JournalEvent[], snapshot: RunGraph | undefined) {
  const attested = foldEngagementSpec(events);
  if (attested) return attested;

  // A legacy snapshot records the origin only. Seed the existing engagement fold with that
  // identity so it can verify intervening scope amendments without accepting a legacy release.
  const origin = events.find(row => row.event === "run-start");
  if (!snapshot || !origin || !Array.isArray(snapshot.spec?.paths)
    || graphDefinitionHash(snapshot) !== origin.data.graphDefinitionHash) return;

  const spec = graphSpecIdentity(snapshot);
  if (!spec.specPath || !spec.specVersion) return;
  const seeded: JournalEvent[] = [];
  for (const row of events) {
    if (row.event === "run-start" || row.event === "run-resume") {
      if (row.data.engagementId !== undefined || row.data.graphChanged === true) return;
      const hash = row === origin ? origin.data.graphDefinitionHash : recordedGraphDefinitionHash(seeded);
      if (row.data.graphDefinitionHash !== undefined && row.data.graphDefinitionHash !== hash) return;
      const engagementId = `00000000-0000-0000-0000-${seeded.length.toString(16).padStart(12, "0")}`;
      seeded.push({ ...row, data: { ...row.data, engagementId, graphDefinitionHash: hash, ...spec } });
    } else {
      if (row.event === "graph-rehash" && (row.data.releaseKey !== undefined || row.data.released === true)) return;
      seeded.push(row);
    }
  }
  return foldEngagementSpec(seeded);
}

/** Strings by Unicode code point, independent of locale and UTF-16 surrogate ordering. */
export function byCodePoint(a: string, b: string): number {
  for (let i = 0; ; ) {
    const x = a.codePointAt(i);
    const y = b.codePointAt(i);
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? -1 : 1;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
  }
}

export function successorSpec(cutoff: bigint, floor: SpecVersion, files: readonly FileTime[]): NextSpec | null {
  let best: FileTime | undefined;
  for (const file of files) {
    if (file.t <= cutoff) continue;
    const match = /^v(\d+)\.(\d+)\.(\d+)-[^/]+\.spec\.md$/u.exec(file.name);
    if (!match) continue;
    const version = match.slice(1).map(Number);
    if (!version.every(Number.isSafeInteger)) continue;
    const diff = version.findIndex((part, index) => part !== floor[index]);
    if (diff === -1 || version[diff] < floor[diff]) continue;
    if (!best || file.t > best.t || (file.t === best.t && byCodePoint(file.name, best.name) > 0)) best = file;
  }
  return best ? { kind: "spec", name: best.name, atEpoch: Number(best.t / 1_000_000_000n) + Number(best.t % 1_000_000_000n) / 1e9 } : null;
}
