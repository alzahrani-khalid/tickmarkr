import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseRecord } from "../../scripts/ci/reporter.js";

const files = (directory: string, names: string) =>
  names.trim().split(/\s+/).map(name => `tests/${directory}/${name}.test.ts`);

export const CLASS_A_FILES = [
  ...files("cli", "approve-recheck endpoint-preflight mode-visibility verify-worktree"),
  ...files("drivers", "herdr-app-host orca-placement orca pick-driver"),
  ...files("gates", "adjudicator-subject candidate-policy run-gates-fingerprint"),
  "tests/pane-banner.test.ts",
  ...files("plan", "scope-flow"),
  ...files("route", "failover"),
  ...files("run", `
    aa-key-strip context-materialize daemon-interactive dependency-reprovision environment fixture-resume
    git-worktree-lock herdr-app-driver herdr-app-read host-seam interactive-seed journal-repark judge-flake
    keep-awake lock overrun-fact process-liveness removed-task-authority resume-graph-hash resume-replay
    resume-task-removed split-release-held startup-disposition worker-result-cause worker-result-truth
    worktree-lifecycle worktree-stray
  `),
  ...files("run/daemon", `
    baseline-recapture bootstrap build-receipts fleet-and-gates harvest judge-disagreement recheck-counters
    recheck-red review-context-wiring stall suite-serial
  `),
];

// These standalone repos bypass setupRepo. Keep them in the release inventory and
// declare their intent explicitly when preparing the separate 2.35.0 dry activation.
export const CLASS_A_DRY_ACTIVATION_EXCEPTIONS = files("run", "fixture-resume resume-task-removed");

/** Inspect the original F3 records from one qualified release suite cohort. */
export function checkClassARecords(head: string, inputs: readonly unknown[]): string[] {
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("Class A requires a full candidate commit SHA");
  const missing = new Set(CLASS_A_FILES);
  const defects: string[] = [];
  const shards = new Set<number>();
  let shardCount: number | undefined;
  for (const [index, input] of inputs.entries()) {
    const source = `record ${index + 1}`;
    const record = parseRecord(input, source);
    if (record.head !== head) {
      defects.push(`${source} covers ${record.head}, expected ${head}`);
      continue;
    }
    if (record.shard) {
      const { index, count } = record.shard;
      shardCount ??= count;
      if (shardCount !== count || shards.has(index)) defects.push(`${source} does not belong to one shard cohort`);
      shards.add(index);
    }
    if (record.reason === "interrupted") defects.push(`${source} was interrupted`);
    for (const { file, state } of record.files) {
      if (!CLASS_A_FILES.includes(file)) continue;
      if (!missing.delete(file)) defects.push(`${file} appears more than once in the cohort`);
      if (state !== "passed") defects.push(`${file} is ${state}`);
    }
  }
  if (shardCount !== undefined && shards.size !== shardCount) defects.push("shard cohort is incomplete");
  return [...defects, ...Array.from(missing, file => `${file} is missing`)];
}

// Pass original record files for one release cohort (for example, one platform's
// shards and single-fork records). Repeat per cohort. The publication grader still
// decides release eligibility; this adds the stricter Class A per-file requirement.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , head, ...paths] = process.argv;
  try {
    const defects = checkClassARecords(head ?? "", paths.map(path => JSON.parse(readFileSync(path, "utf8"))));
    if (defects.length) {
      console.error(defects.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(`Class A passed: ${CLASS_A_FILES.length} files at ${head}`);
    }
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
