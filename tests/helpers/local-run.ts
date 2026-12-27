import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ensureHostIdentity } from "../../src/run/host-identity.js";

/** What a daemon on this machine records beside its pid. A seeded pid is probed only when its row carries this. */
export const LOCAL_RUN = { host: ensureHostIdentity(), engagementId: randomUUID() };

/** Seed historical lifecycle rows for read-only folds without simulating daemon admission. */
export function seedEngagement(journal: { dir: string }, event: "run-start" | "run-resume", data: Record<string, unknown>) {
  appendFileSync(join(journal.dir, "journal.jsonl"), JSON.stringify({ ts: new Date().toISOString(), event, data }) + "\n");
}
