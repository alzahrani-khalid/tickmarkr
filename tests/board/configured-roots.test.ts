import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readRunBoard } from "../../src/board/read.js";

const failures = vi.hoisted(() => ({ stat: new Map<string, string>(), list: new Map<string, string>() }));
vi.mock("node:fs", async original => {
  const real = await original<typeof fs>();
  function failAt(paths: Map<string, string>, path: unknown) {
    const code = paths.get(String(path));
    if (code) throw Object.assign(new Error(code), { code });
  }
  return {
    ...real,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      failAt(failures.stat, args[0]);
      return real.statSync(...args);
    },
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      failAt(failures.list, args[0]);
      return real.readdirSync(...args);
    },
  };
});

const now = 1_803_000_000;
const scratch: string[] = [];
afterEach(() => {
  failures.stat.clear();
  failures.list.clear();
  for (const path of scratch.splice(0)) fs.rmSync(path, { recursive: true, force: true });
});

function checkout() {
  const cwd = fs.mkdtempSync(join(tmpdir(), "tkr-board-configured-"));
  scratch.push(cwd);
  fs.mkdirSync(join(cwd, ".git"));
  return cwd;
}

function run(root: string, runId: string, mtime = now) {
  const journal = join(root, "runs", runId, "journal.jsonl");
  fs.mkdirSync(dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ ts: new Date(now * 1000).toISOString(), event: "run-start", data: { runId } }) + "\n");
  fs.utimesSync(journal, mtime, mtime);
  return journal;
}

test("the closed configured root table gives each root its one state in the snapshot", () => {
  const cwd = checkout();
  run(join(cwd, "good"), "run-good");
  run(join(cwd, "mixed", "has-run"), "run-mixed", now - 1);
  for (const folder of ["mixed/empty", "mixed/closed/runs", "empty-set/a/runs", "empty-set/b", "no-runs", "file-runs"]) {
    fs.mkdirSync(join(cwd, folder), { recursive: true });
  }
  for (const file of ["file", "file-runs/runs", "empty-set/file"]) fs.writeFileSync(join(cwd, file), "");
  fs.symlinkSync(join(cwd, "missing"), join(cwd, "broken"));
  fs.symlinkSync("cycle", join(cwd, "cycle"));
  failures.list.set(join(cwd, "mixed", "closed", "runs"), "EACCES");

  const roots = ["./missing", "good", "empty-set/*", "no-runs", "none-?", "mixed/*", "file-runs",
    "file", "broken", "cycle"];
  expect(readRunBoard(cwd, roots, [], now)).toMatchObject({
    runId: "run-good",
    roots: { from: "configured", problems: [
      { root: "./missing", state: "not found" },
      { root: "empty-set/*", state: "holds no run" },
      { root: "no-runs", state: "holds no run" },
      { root: "none-?", state: "matches nothing" },
      { root: join(cwd, "mixed", "closed"), state: "cannot be read" },
      { root: "file-runs", state: "holds no run" },
      { root: "file", state: "not a directory" },
      { root: "broken", state: "not found" },
      { root: "cycle", state: "cannot be read" },
    ] },
  });
  expect(readRunBoard(cwd, ["good", "mixed/[he]*"], [], now)).not.toHaveProperty("roots");
});

test("a configured root that cannot be read is named and the runs of the other roots are still read", () => {
  const cwd = checkout();
  const session = join(cwd, ".tickmarkr");
  run(session, "run-session", now - 100);
  run(join(cwd, "closed-root"), "run-newest", now + 100);
  run(join(cwd, "closed-runs"), "run-closed-runs", now + 90);
  const inaccessible = dirname(run(join(cwd, "closed-run"), "run-closed-run", now + 80));
  const journal = run(join(cwd, "journal-stat"), "run-journal-stat", now + 70);
  run(join(cwd, "readable"), "run-readable");
  failures.stat.set(join(cwd, "closed-root"), "EIO");
  failures.stat.set(inaccessible, "EPERM");
  failures.stat.set(journal, "ESTALE");
  failures.list.set(join(cwd, "closed-runs", "runs"), "EACCES");

  expect(readRunBoard(cwd, ["closed-root", "closed-runs", "readable", "closed-run", "journal-stat"], [], now))
    .toMatchObject({ runId: "run-readable", roots: { from: "configured", problems: [
      { root: "closed-root", state: "cannot be read" },
      { root: "closed-runs", state: "cannot be read" },
      { root: "closed-run", state: "cannot be read" },
      { root: "journal-stat", state: "cannot be read" },
    ] } });

  failures.list.set(join(session, "runs"), "EACCES");
  expect(() => readRunBoard(cwd, ["readable"], [], now)).toThrow("EACCES");
  expect(() => readRunBoard(cwd, [".tickmarkr", "readable"], [], now)).toThrow("EACCES");
});

test("a run under no configured root is marked as the session folder's and a linked path to the same folder counts as configured", () => {
  const cwd = checkout();
  const session = join(cwd, ".tickmarkr");
  run(session, "run-session");
  run(join(cwd, "configured"), "run-older", now - 1);
  fs.symlinkSync(session, join(cwd, "alias"));
  const read = (roots: string[]) => readRunBoard(cwd, roots, [], now);
  expect(read(["configured"])).toMatchObject({ runId: "run-session", roots: { from: "session", problems: [] } });
  expect(read(["alias", "./missing"])).toMatchObject({
    runId: "run-session", roots: { from: "configured", problems: [{ root: "./missing", state: "not found" }] },
  });
  expect(read(["alias"])).toEqual(read([]));

  const other = join(cwd, "other-project");
  fs.mkdirSync(join(other, ".git"), { recursive: true });
  run(join(other, "root"), "run-foreign", now + 1);
  fs.symlinkSync(other, join(cwd, "foreign-link"));
  expect(read(["foreign-link/root", "foreign-link/*", "foreign-link/absent/state"])).toEqual(read([]));

  const outside = checkout();
  fs.rmdirSync(join(outside, ".git"));
  expect(read([join(outside, "missing")])).toMatchObject({
    roots: { from: "session", problems: [{ root: join(outside, "missing"), state: "not found" }] },
  });
});

test("the empty answer names the unusable roots in its text and keeps exactly two keys", () => {
  const cwd = checkout();
  fs.mkdirSync(join(cwd, "empty"));
  fs.mkdirSync(join(cwd, "closed", "runs"), { recursive: true });
  fs.mkdirSync(join(cwd, "foreign", ".git"), { recursive: true });
  const foreign = join(cwd, "foreign", "state");
  fs.mkdirSync(foreign);
  failures.list.set(join(cwd, "closed", "runs"), "EPERM");
  const response = readRunBoard(cwd, ["./absent", "empty", "foreign/state", "foreign/missing", "closed", "none-*"], [], now);
  const searched = [join(cwd, ".tickmarkr"), join(cwd, "empty"), join(cwd, "closed")];
  expect(response).toStrictEqual({
    version: 1,
    empty: `no tickmarkr run under ${searched.join(", ")}; ignored as another project's: ${foreign}`
      + "; configured roots: ./absent: not found, empty: holds no run, closed: cannot be read, none-*: matches nothing",
  });
});
