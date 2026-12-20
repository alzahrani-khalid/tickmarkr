import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { hash } from "../fleet/policy-store.js";
import { parseResponse } from "./do-model.js";
import type { Plan } from "./do-plan.js";

const savedInput = z.strictObject({ request: z.string(), files: z.array(z.string()), committed: z.boolean().optional(),
  base: z.string().optional(), criteria: z.string().optional(), author: z.string().optional(), noReview: z.boolean().optional() });

export function readPreview(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Expected a regular JSON preview up to 1 MiB.");
  const data = parseResponse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
  return z.strictObject({ status: z.literal("preview"), input: savedInput, plan: z.record(z.string(), z.unknown()), confirm: z.string() }).parse(data);
}

// No storage or execution here. Atomic reservation still happens under the
// run lock, after a second live check of every plan input.
export function approval(key: string, plan: Plan, confirm?: string, saved?: ReturnType<typeof readPreview>) {
  if (saved && (hash(saved.plan) !== hash(plan) || (confirm !== undefined && saved.confirm !== confirm))) {
    throw new Error("Saved plan changed. Preview again.");
  }
  const issued = confirm === undefined ? `${Date.now()}-${randomBytes(8).toString("hex")}` : confirm.split(".")[0];
  const token = `${issued}.${hash([issued, key]).slice(0, 24)}`;
  const valid = () => {
    const age = Date.now() - Number(issued.slice(0, 13));
    return (confirm === undefined || confirm === token) && /^\d{13}-[a-f0-9]{16}$/.test(issued) && age >= 0 && age < 15 * 60 * 1000;
  };
  return { issued, token, valid };
}
