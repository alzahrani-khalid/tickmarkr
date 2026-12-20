import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { EFFORTS } from "../graph/schema.js";
import { STALE_DAYS } from "./inventory.js";
import { ANSWER, passes } from "./qualification-challenge.js";
import { TIMEOUT_MS } from "./qualification-runner.js";

export const MAX_LAUNCHES = 10;
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const binding = z.strictObject({
  checkout: hash, context: hash, executable: hash, adapter: z.enum(["codex", "claude-code"]),
  model: z.string(), identity: z.string(), vendor: z.string(), billing: z.enum(["sub", "api"]), effort: z.enum(EFFORTS).nullable(),
});
export type Binding = z.infer<typeof binding>;
const count = z.int().min(1).max(MAX_LAUNCHES);
const receipt = z.strictObject({
  suite: z.literal("worker-algorithms-v1"), binding, at: z.int().nonnegative(), budget: count, launch: count,
  timeoutMs: z.int().positive().max(TIMEOUT_MS), elapsedMs: z.int().nonnegative(),
  outcome: z.union([ANSWER, z.enum(["pending", "failed", "timeout", "overflow", "incorrect"])]),
}).refine(r => r.launch <= r.budget && (typeof r.outcome === "string" || r.elapsedMs < r.timeoutMs));
type Receipt = z.infer<typeof receipt>;

// Keep out of the repository and out of inventory. One slot per checkout and
// exact model: an interrupted replacement cannot revive an older success.
function pathFor(b: Binding, write: boolean): string {
  const dir = join(homedir(), ".tickmarkr-qualifications-v1");
  if (write) mkdirSync(dir, { mode: 0o700, recursive: true });
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.uid !== process.getuid?.() || s.mode & 0o077) throw new Error("private qualification directory required");
  return join(dir, `${digest([b.checkout, b.adapter, b.model])}.json`);
}

// Canonical bytes reject duplicate keys; the checksum detects accidental edits,
// not an adversary with control of the user's home. No raw transcript here.
const encode = (r: Receipt) => JSON.stringify({ receipt: r, checksum: digest(r) });
export function saveReceipt(data: Omit<Receipt, "suite">): void {
  const r = receipt.parse({ suite: "worker-algorithms-v1", ...data });
  const path = pathFor(r.binding, true), tmp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(tmp, encode(r), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export function currentReceipt(expected: Binding, now: number): Receipt | undefined {
  try {
    const path = pathFor(expected, false), s = lstatSync(path);
    if (!s.isFile() || s.uid !== process.getuid?.() || s.mode & 0o077 || s.size > 4096) return;
    const text = readFileSync(path, "utf8"), r = receipt.parse(JSON.parse(text).receipt);
    if (text !== encode(r) || digest(r.binding) !== digest(binding.parse(expected))) return;
    if (!Number.isSafeInteger(now) || now < r.at || now - r.at > STALE_DAYS * 86_400_000) return;
    if (typeof r.outcome !== "string" && !passes(r.outcome)) return;
    return r;
  } catch { return undefined; } // Missing, unreadable, malformed or obsolete is no proof.
}
