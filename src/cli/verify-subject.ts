import { copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getVerdictStore, type StoredVerdictRecord } from "../gates/cache.js";
import type { GateResult } from "../gates/types.js";
import { isUnconfiguredProof } from "../run/outcome.js";

type Witness = { code: number; lines: string[] };
type Observation = { head(): Promise<string | undefined>; witness(): Promise<Witness>; dirt(): Promise<string | undefined> };

// Every boundary uses the same readers as capture. Check again even after a
// refusal, but never release the first observation, including a restored HEAD.
export function watchSubject(head: string, captured: Witness, read: Observation) {
  const original = captured.lines.join("\n");
  let changed: string | undefined;
  return async () => {
    const now = await read.head();
    const witness = now === head ? await read.witness() : undefined;
    const why = now === undefined ? "HEAD is unreadable"
      : now !== head ? `HEAD moved from ${head.slice(0, 12)} to ${now.slice(0, 12)}`
      : !witness || witness.code !== 0 || witness.lines[0] !== head || witness.lines.join("\n") !== original
        ? `HEAD moved and was restored to ${head.slice(0, 12)} (its reflog recorded the move)`
        : await read.dirt();
    if (why) changed ??= why;
    return changed;
  };
}

export const refusedSubject = (why: string) => `refusing the verdict: the candidate changed while its gates ran, so no one subject carries every gate — ${why}`;

function withdraw(row: GateResult, why: string): GateResult {
  if (row.meta?.subjectChanged) return row;
  const unconfigured = isUnconfiguredProof(row.meta?.testProof);
  return { ...row, pass: false,
    details: unconfigured ? refusedSubject(why) : `${refusedSubject(why)}\n${row.details}`,
    meta: { ...row.meta, ...(unconfigured ? { testProof: undefined, skipped: undefined } : {}), subjectChanged: why } };
}

function* storedRows(dir: string) {
  for (const file of readdirSync(dir)) {
    if (!file.startsWith("verdict-") || !file.endsWith(".json")) continue;
    try {
      const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as StoredVerdictRecord | null;
      if (record?.verdict) yield { file, record };
    } catch { continue; }
  }
}

// A command may mutate the very bytes it measures. Its result is private
// until the last subject check. A killed invocation leaves no reusable seed.
export function stageVerdicts(root: string, artifactDir: string, head: string, check: () => Promise<string | undefined>) {
  const shared = getVerdictStore(join(root, ".tickmarkr"));
  const stateDir = join(artifactDir, "staged-verdicts");
  const staged = getVerdictStore(stateDir);
  for (const { file, record } of storedRows(shared.dir)) {
    if (typeof record.verdict.meta?.validatedSubject === "string") copyFileSync(join(shared.dir, file), join(staged.dir, file));
  }
  const discard = () => rmSync(stateDir, { recursive: true, force: true });
  return { stateDir, discard, async finish(rows: GateResult[]) {
    const changed = await check();
    try {
      if (changed) return { changed, rows: rows.map(row => withdraw(row, changed)) };
      for (const { record } of storedRows(staged.dir)) {
        if (record.verdict.meta?.runDir === artifactDir) shared.set(record.identity, { ...record.verdict, meta: { ...record.verdict.meta, validatedSubject: head } });
      }
      return { changed, rows };
    } finally { discard(); }
  } };
}
