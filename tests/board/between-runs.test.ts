import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readRunBoard } from "../../src/board/read.js";
import { graphDefinitionHash } from "../../src/graph/graph.js";
import type { RunGraph } from "../../src/graph/schema.js";
import { graphSpecIdentity } from "../../src/run/engagement-spec.js";
import type { JournalEvent } from "../../src/run/journal.js";

const host = vi.hoisted(() => ({ id: "38a5c211-e387-4607-bdad-1ad7c7e54c8b", name: "fixture" }));
vi.mock("../../src/run/host-identity.js", () => ({ readHostIdentity: () => host }));

const end = 1_800_000_000;
const id = "run-20270115-080000-0000000000000001";
const first = "7e712351-8991-439a-ad87-c641df164d1e";
const resumed = "dad16c9a-48cc-4c70-841c-a7edc53e31fd";
const original = "v2.9.0-original.spec.md";
const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(path: string, body = "", at = end + 1): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  utimesSync(path, at, at);
  return path;
}

function graph(name: string): RunGraph {
  return { version: 1, spec: { source: "native", paths: [`specs/${name}`], hash: "fixture" }, tasks: [] };
}

const identity = (g: RunGraph) => ({ graphDefinitionHash: graphDefinitionHash(g), ...graphSpecIdentity(g) });
const row = (event: string, at: number, data: JournalEvent["data"] = {}): JournalEvent =>
  ({ event, ts: new Date(at * 1000).toISOString(), data });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tkr-board-next-"));
  scratch.push(directory);
  const cwd = join(directory, "main");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const state = join(cwd, ".tickmarkr");
  const run = join(state, "runs", id);
  const initial = graph(original);
  const spec = (name: string, at?: number, checkout = cwd) => put(join(checkout, "specs", name), "# spec\n", at);
  spec(original, end - 200);
  put(join(run, "graph.json"), JSON.stringify(initial));
  const start = row("run-start", end - 100, { ...identity(initial), runId: id, host, engagementId: first, pid: 42 });
  const finish = row("run-end", end, { runId: id });
  const write = (rows: JournalEvent[], into = run) =>
    put(join(into, "journal.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  write([start, finish]);
  const read = (releases: string[] = [], from = cwd, roots: string[] = []) => {
    const board = readRunBoard(from, roots, releases, end + 3600);
    if ("empty" in board) throw new Error(board.empty);
    return board;
  };
  return { cwd, directory, state, run, start, finish, spec, write, read };
}

const next = (name: string, atEpoch: number) => ({ kind: "spec", name, atEpoch });

test("a newer release card beats an overlapping successor file and a rewritten root graph", () => {
  const f = fixture();
  const successor = "v2.10.0-followup.spec.md";
  f.spec(successor, end + 20);
  put(join(f.state, "graph.json"), JSON.stringify(graph("v90.0.0-rewrite.spec.md")));
  const release = join(f.cwd, "releases", "2.10.0");
  put(join(release, "publish.log"), "", end);
  expect(f.read([release])).toMatchObject({ supersededBy: null, next: next(successor, end + 20) });
  put(join(release, "backup-push.log"), "", end + 1);
  expect(f.read([release])).toMatchObject({ release: { version: "2.10.0" }, supersededBy: "2.10.0", next: null });
});

test("a locally halted run uses its halt timestamp while a live run has no next signal", () => {
  const f = fixture();
  f.write([f.start, row("exit-cause", end, { cause: "deliberate", signal: "SIGTERM" })]);
  f.spec("v4.0.0-before-halt.spec.md", end - 1);
  f.spec("v4.0.0-at-halt.spec.md", end);
  const kill = vi.spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("missing"), { code: "ESRCH" });
  });
  expect(f.read()).toMatchObject({ halted: { at: end }, next: null });
  const successor = "v3.0.0-after-halt.spec.md";
  f.spec(successor, end + 1);
  expect(f.read()).toMatchObject({ halted: { at: end }, next: next(successor, end + 1) });
  const release = join(f.cwd, "releases", "3.0.0");
  put(join(release, "publish.log"), "", end + 1);
  expect(f.read([release])).toMatchObject({ supersededBy: "3.0.0", next: null });
  kill.mockReturnValue(true);
  expect(f.read([release])).toMatchObject({ alive: true, supersededBy: null, next: null });
});

test("successor selection is checkout-contained and resolves equal file times by basename and a newer spec visible only in a sibling checkout yields null", () => {
  const f = fixture();
  const sibling = join(f.directory, "sibling");
  const admin = join(f.cwd, ".git", "worktrees", "sibling");
  put(join(sibling, ".git"), `gitdir: ${admin}\n`);
  put(join(admin, "gitdir"), join(sibling, ".git") + "\n");
  put(join(admin, "commondir"), "../..\n");
  const elsewhere = f.spec("v9.0.0-sibling.spec.md", end + 50, sibling);
  f.spec("nested/v10.0.0-nested.spec.md", end + 60);
  mkdirSync(join(f.cwd, "specs", "v11.0.0-directory.spec.md"));
  symlinkSync(elsewhere, join(f.cwd, "specs", "v9.0.0-link.spec.md"));
  expect(f.read([], sibling).next).toBeNull();

  // U+10000 sorts above U+FFFD by code point and below it by UTF-16 code unit.
  f.spec("v3.0.0-\uFFFD.spec.md", end + 2);
  const winner = "v3.0.0-\u{10000}.spec.md";
  f.spec(winner, end + 2);
  expect(f.read([], sibling).next).toEqual(next(winner, end + 2));

  const named = join(f.cwd, "named-state");
  const namedRun = join(named, "runs", id);
  put(join(namedRun, "graph.json"), JSON.stringify(graph(original)));
  f.write([f.start, f.finish], namedRun);
  utimesSync(join(namedRun, "journal.jsonl"), end + 100, end + 100);
  expect(f.read([], f.cwd, [named]).next).toBeNull();

  rmSync(join(f.cwd, "specs"), { recursive: true });
  symlinkSync(join(sibling, "specs"), join(f.cwd, "specs"));
  expect(f.read().next).toBeNull();
});

test("a path-changing approved resume sets the successor version floor despite a later root graph rewrite while an unprovable legacy release yields null and older spec edits are ignored", () => {
  const f = fixture();
  const adopted = "v3.2.0-adopted.spec.md";
  const present = identity(graph(adopted));
  const from = f.start.data.graphDefinitionHash;
  const to = present.graphDefinitionHash;
  f.spec(adopted, end + 90);
  const older = "v3.1.99-older.spec.md";
  f.spec(older, end + 100);
  put(join(f.state, "graph.json"), JSON.stringify(graph("v91.0.0-rewrite.spec.md")));
  const rehash = row("graph-rehash", end - 20, { from, to, by: "resume --graph-changed", resumeAudit: true,
    auditTarget: to, releaseKey: resumed, releaseTarget: to, releaseComplete: true, ...graphSpecIdentity(graph(adopted)) });
  const resume = row("run-resume", end - 19, { ...present, graphChanged: true, engagementId: resumed });
  f.write([f.start, rehash, resume, f.finish]);
  expect(f.read().next).toBeNull();
  const successor = "v3.10.0-next.spec.md";
  f.spec(successor, end + 10);
  expect(f.read().next).toEqual(next(successor, end + 10));
  rmSync(join(f.cwd, "specs", adopted));
  expect(f.read().next).toBeNull();
  f.spec(adopted);

  const legacy = row("run-start", end - 100, { runId: id, graphDefinitionHash: from });
  f.write([legacy, f.finish]);
  expect(f.read().next).toEqual(next(older, end + 100));
  f.write([legacy, row("graph-rehash", end - 20, { from, to }), row("run-resume", end - 19, { graphChanged: true }), f.finish]);
  expect(f.read().next).toBeNull();
});
