// Operator consent is private to this user and checkout. A checked-in file must
// not be able to opt a new machine into an API or an automatic replacement.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MODEL_ID_RE } from "../adapters/types.js";
import { TIERS } from "../graph/schema.js";
import { PREFERENCES } from "./recommend.js";

export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const key = z.string().max(256).regex(MODEL_ID_RE).refine(k => k.includes(":") && !k.endsWith(":"));
const seat = z.strictObject({ key, stamp: digest, context: digest, tier: z.enum(TIERS), vendor: z.string().min(1), billing: z.enum(["sub", "api"]) });
const seats = z.array(seat).refine(xs => new Set(xs.map(x => x.key)).size === xs.length);
export const rosterSchema = z.strictObject({ worker: seats, judge: seats, review: seats, consult: seats });
export const updates = z.enum(["manual", "assisted", "automatic"]);
const policy = z.strictObject({ preference: z.enum(PREFERENCES), paid: z.boolean(), updates,
  roster: rosterSchema, follow: z.array(z.strictObject({ anchor: seat, primary: seat })) });
export type SeatGrant = z.infer<typeof seat>;
export type Roster = z.infer<typeof rosterSchema>;
export type FleetPolicy = z.infer<typeof policy>;
const entry = z.strictObject({ id: digest, at: z.iso.datetime(), action: z.enum(["approve", "rollback", "disable"]), policy: policy.nullable() });
const history = z.array(entry).max(50);
export type Revisions = z.infer<typeof history>;
const encode = (revisions: Revisions) => JSON.stringify({ version: 1, revisions, checksum: hash(revisions) });
function files(repo: string, write: boolean) {
  const dir = join(homedir(), ".tickmarkr-policy-v1");
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o077)) throw new Error("fleet policy needs a private directory (0700)");
  const path = join(dir, `${hash(realpathSync(repo))}.json`);
  return { path, lock: `${path}.lock` };
}
export function revisions(repo: string): Revisions {
  const { path } = files(repo, false);
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return [];
  if (s.isFile() && s.uid === process.getuid?.() && !(s.mode & 0o077) && s.size <= 8_000_000) {
    try {
      const raw = readFileSync(path, "utf8"), parsed = history.parse(JSON.parse(raw).revisions);
      if (parsed.length && encode(parsed) === raw) return parsed;
    } catch { /* never downgrade malformed opt-in to unbounded legacy routing */ }
  }
  throw new Error(`fleet policy: restore a valid private history (0600) at ${path} before routing`);
}

export function commitPolicy(repo: string, base: string | undefined, next: Revisions[number]): void {
  const { path, lock } = files(repo, true), tmp = `${path}.${randomUUID()}`;
  try { mkdirSync(lock, { mode: 0o700 }); } catch { throw new Error(`fleet policy: concurrent update or lock at ${lock}; retry after checking the writer`); }
  try {
    const before = revisions(repo);
    if (before.at(-1)?.id !== base) throw new Error("fleet policy changed; preview again");
    const data = encode(history.parse([...before.slice(-49), next]));
    if (Buffer.byteLength(data) > 8_000_000) throw new Error("fleet policy history too large");
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}
