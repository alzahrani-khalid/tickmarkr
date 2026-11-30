import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { FakeAdapter } from "../../src/adapters/fake.js";
import type { WorkerAdapter } from "../../src/adapters/types.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { fleet } from "../../src/cli/commands/fleet.js";
import { Journal } from "../../src/run/journal.js";
import { makeRepo } from "../helpers/tmprepo.js";

// Row 491 (b): doctor's "review times" rows and fleet --print's comment lines read the same run journals.
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const doctorStub = { id: "fixture", vendor: "x", probe: async () => ({ installed: true, authed: true, models: [] }) } as unknown as WorkerAdapter;
const writeRun = (repo: string, n: number, lines: string[]) => {
  const journal = Journal.create(repo, `run-20261117-000000-${String(n).padStart(16, "0")}`);
  writeFileSync(join(journal.dir, "journal.jsonl"), lines.join("\n") + "\n");
};
const reviewRow = (reviewer: string, ms: number, ts: string) =>
  JSON.stringify({ ts, event: "gate-result", taskId: "T1", data: { gate: "review", pass: true, reviewer, seatDurationMs: ms } });
const ended = (rows: string[]) => [
  JSON.stringify({ ts: "2026-11-17T00:00:00.000Z", event: "run-start", data: {} }), ...rows,
  JSON.stringify({ ts: "2026-11-17T23:59:00.000Z", event: "run-end", data: {} }),
];
const measuredRepo = () => {
  const repo = makeRepo({ "keep.txt": "x" });
  // codex: 12 reviews whose median is 252 s = 4m 12s; omp: one 22m 24s review
  writeRun(repo, 1, ended(Array.from({ length: 12 }, (_, i) => reviewRow("codex:gpt-5.6", i < 6 ? 240_000 : 264_000, `2026-11-1${i < 6 ? 6 : 7}T10:00:00.000Z`))));
  writeRun(repo, 2, ended([reviewRow("omp:google/gemini-4-carbon", 1_344_000, "2026-11-15T08:00:00.000Z")]));
  return repo;
};
const fakeAdapter = (repo: string) => {
  const script = join(repo, "fake.json");
  writeFileSync(script, JSON.stringify({ tasks: {} }));
  return new FakeAdapter(script);
};

describe("row 491 (b) review times on doctor and fleet", () => {
  test("doctor and fleet print each review seat's median review time beside its count and newest date", async () => {
    const repo = measuredRepo();
    const report = strip(await doctor(["--"], repo, [doctorStub], { banner: false }) as string);
    expect(report).toContain("review times:");
    expect(report).toMatch(/codex:gpt-5\.6\s+median 4m 12s over 12 reviews \(newest 2026-11-17\)/);
    expect(report).toMatch(/omp:google\/gemini-4-carbon\s+median 22m 24s over 1 review \(newest 2026-11-15\)/);
    const out = strip(await fleet(["--print", "--global-dir", mkdtempSync(join(tmpdir(), "tkr-rd-"))], repo, [fakeAdapter(repo)]) as string);
    const lines = out.trimEnd().split("\n");
    expect(lines.slice(-2)).toEqual([
      "# review times: codex:gpt-5.6 — median 4m 12s over 12 reviews (newest 2026-11-17)",
      "# review times: omp:google/gemini-4-carbon — median 22m 24s over 1 review (newest 2026-11-15)",
    ]);
    // comment lines: the YAML body still parses, and no key named for the times appears in it
    expect(JSON.stringify(parse(out))).not.toContain("review times");
    // journal-derived text with a line break stays inside its comment line
    writeRun(repo, 4, ended([reviewRow("evil\nkey: injected", 60_000, "2026-11-17T12:00:00.000Z")]));
    const broken = strip(await fleet(["--print", "--global-dir", mkdtempSync(join(tmpdir(), "tkr-rd-"))], repo, [fakeAdapter(repo)]) as string);
    expect(broken).toContain("# review times: evil key: injected — median 1m 0s over 1 review (newest 2026-11-17)");
    expect(parse(broken)).not.toHaveProperty("key");
  });

  test("an unreadable run journal reads as unknown in the doctor review times", async () => {
    const repo = measuredRepo();
    writeRun(repo, 3, ["{not json"]);
    const report = strip(await doctor(["--"], repo, [doctorStub], { banner: false }) as string);
    expect(report).toMatch(/codex:gpt-5\.6\s+unknown — median 4m 12s over 12 reviews \(newest 2026-11-17\) in readable journals; 1 run journal unreadable/);
    expect(report).toMatch(/unreadable\s+unknown — run-20261117-000000-0000000000000003 did not parse; review times there are unmeasured/);
    // only the unreadable journal: unknown, never a zero
    const lone = makeRepo({ "keep.txt": "x" });
    writeRun(lone, 1, ["{not json"]);
    const loneReport = strip(await doctor(["--"], lone, [doctorStub], { banner: false }) as string);
    const times = loneReport.slice(loneReport.indexOf("review times:"));
    expect(times).toMatch(/unreadable\s+unknown — run-20261117-000000-0000000000000001 did not parse/);
    expect(times.split("\n").slice(0, 3).join("\n")).not.toMatch(/over 0 reviews|median 0m 0s/);
  });
});
