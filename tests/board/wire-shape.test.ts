import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, test } from "vitest";
import { parseBoard, view } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";
import { checkBoard } from "../../src/board/wire.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const base = JSON.parse(read("../fixtures/board/run-2493-snapshot.json").toString("utf8")) as RunSnapshot;
const snapshot = (recency: "absent" | "null" | "number") => ({ ok: true, kind: "snapshot", recency });
const defect = (field: string) => ({ ok: false, code: "snapshot-field", field });

test("the shared wire validator accepts base fixtures with absent null numeric or pre epoch minus one second recency but fails a malformed lastEventEpoch", () => {
  expect(checkBoard(base)).toEqual(snapshot("absent"));
  expect(parseBoard({ exitCode: 0, stdout: JSON.stringify(base) }).snapshot).toEqual(base);
  expect(checkBoard({ ...base, lastEventEpoch: null })).toEqual(snapshot("null"));
  for (const lastEventEpoch of [base.atEpoch, -1, -8640000000000, 8640000000000]) {
    expect(checkBoard({ ...base, lastEventEpoch })).toEqual(snapshot("number"));
  }
  for (const lastEventEpoch of ["-1", undefined, {}, NaN, Infinity, -8640000000001, 8640000000001]) {
    expect(checkBoard({ ...base, lastEventEpoch })).toEqual(defect("lastEventEpoch"));
  }
  expect(checkBoard({ ...base, from: "local" })).toEqual(snapshot("absent"));
  expect(checkBoard({ ...base, from: "remote" })).toEqual(snapshot("absent"));
  expect(checkBoard({ ...base, from: "third-source" })).toEqual(defect("from"));
});

test("the shared wire validator names the first failing schema path for nested task part and release defects without echoing a payload key or value", () => {
  const privateKey = "planted-payload-key";
  const privateValue = "planted-payload-value";
  const task = base.tasks[0]!;
  const badPart = { text: "phase", tone: privateValue, since: privateValue };
  const release = {
    version: "2.31.0", dir: "", ciRun: null, mirror: null, status: "", conclusion: "", polledAt: "",
    stages: [{ name: "CI", state: privateValue, detail: false }],
  };
  expect(checkBoard({ ...base, release, tasks: [{ ...task, gates: { [privateKey]: privateValue } }] }))
    .toEqual(defect("tasks[0].gates"));
  const tasks = [task, { ...task, history: [{ att: 1, start: "", parts: [badPart] }] }];
  expect(checkBoard({ ...base, release, tasks })).toEqual(defect("tasks[1].history[0].parts[0].tone"));
  expect(checkBoard({ ...base, release })).toEqual(defect("release.stages[0].state"));

  expect(checkBoard(null)).toEqual({ ok: false, code: "not-object" });
  expect(checkBoard({ version: 2, empty: false, [privateKey]: privateValue })).toEqual({ ok: false, code: "version" });
  expect(checkBoard({ ...base, empty: "no run" })).toEqual({ ok: false, code: "empty-shape" });
  expect(checkBoard({ version: 1, empty: false })).toEqual({ ok: false, code: "empty-shape" });
  expect(checkBoard({ version: 1, empty: "no run" })).toEqual({ ok: true, kind: "empty" });
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(checkBoard(proxy)).toEqual({ ok: false, code: "not-object" });
});

test("a halted record fails beside an ended run or a live daemon or a null recency or a different lastEventEpoch or an unrenderable epoch", () => {
  const halted = { at: -1, cause: "deliberate", signal: "SIGTERM", line: 1 };
  const stopped = { ...base, alive: false, ended: null, lastEventEpoch: -1, halted };
  const ended = { done: [], failed: [], human: [], blocked: [], pending: [], tipVerify: null, owed: null };
  expect(checkBoard(stopped)).toEqual(snapshot("number"));
  expect(checkBoard({ ...stopped, alive: null, halted: { ...halted, cause: "unrecorded", signal: null } }))
    .toEqual(snapshot("number"));
  expect(checkBoard({ ...stopped, ended })).toEqual(defect("halted"));
  expect(checkBoard({ ...stopped, alive: true })).toEqual(defect("halted"));
  expect(checkBoard({ ...stopped, lastEventEpoch: null })).toEqual(defect("halted"));
  expect(checkBoard({ ...stopped, lastEventEpoch: -2, from: false })).toEqual(defect("halted"));
  expect(checkBoard({ ...stopped, lastEventEpoch: 8640000000001 })).toEqual(defect("lastEventEpoch"));
  expect(checkBoard({ ...stopped, halted: { ...halted, at: 8640000000001 } })).toEqual(defect("halted.at"));
  expect(checkBoard({ ...stopped, halted: { ...halted, cause: "unclean" } })).toEqual(defect("halted.cause"));
  expect(checkBoard({ ...stopped, halted: { ...halted, signal: 15 } })).toEqual(defect("halted.signal"));
  for (const line of [0, -1, 1.5, "1"]) {
    expect(checkBoard({ ...stopped, halted: { ...halted, line } })).toEqual(defect("halted.line"));
  }
  expect(checkBoard({ ...stopped, halted: { ...halted, extra: true } })).toEqual(defect("halted"));
});

test("a rejected board read shows only the fixed rejection text so a planted credential in the rejection never reaches the pane state", () => {
  const text = "the board read was rejected";
  const credential = "synthetic-credential-1234";
  for (const rejected of [new Error(credential), credential]) {
    const state = parseBoard({ rejected });
    expect(state).toEqual({ snapshot: null, empty: null, error: text });
    expect(view(state)).toEqual({ text });
  }
});

test("the canonical src wire validator and its hooks copy are byte identical and import nothing", () => {
  const canonical = read("../../src/board/wire.ts");
  expect(canonical.equals(read("../../hooks/board/wire.ts"))).toBe(true);
  const source = ts.createSourceFile("wire.ts", canonical.toString("utf8"), ts.ScriptTarget.Latest, true);
  function checkImports(node: ts.Node): void {
    expect(ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isImportTypeNode(node)
      || node.kind === ts.SyntaxKind.ImportKeyword || (ts.isExportDeclaration(node) && Boolean(node.moduleSpecifier)))
      .toBe(false);
    ts.forEachChild(node, checkImports);
  }
  checkImports(source);
});

test("host wire states permit unknown liveness but exclude a simultaneous halted record", () => {
  const uncertain = { ...base, ended: null, alive: null, lastEventEpoch: -1 };
  const halted = { at: -1, cause: "unrecorded", signal: null, line: 1 };
  expect(checkBoard({ ...uncertain, halted })).toEqual(snapshot("number"));
  for (const relation of ["foreign", "unknown"]) {
    const host = { name: "runner", relation, boundSec: 180 };
    expect(checkBoard({ ...uncertain, host })).toEqual(snapshot("number"));
    expect(checkBoard({ ...uncertain, host, halted })).toEqual(defect("host"));
    for (const alive of [true, false]) expect(checkBoard({ ...uncertain, alive, host })).toEqual(defect("host"));
    for (const boundSec of [0, -1, Infinity, "180"]) {
      expect(checkBoard({ ...uncertain, host: { ...host, boundSec } })).toEqual(defect("host.boundSec"));
    }
    expect(checkBoard({ ...uncertain, host: { ...host, name: "" } })).toEqual(defect("host.name"));
    expect(checkBoard({ ...uncertain, host: { ...host, relation: "local" } })).toEqual(defect("host.relation"));
  }
});

test("the optional configured root record checks every problem row and uses its own source vocabulary", () => {
  const problems = ["holds no run", "not found", "not a directory", "cannot be read", "matches nothing"]
    .map(state => ({ root: "./root", state }));
  for (const from of ["configured", "session"]) {
    expect(checkBoard({ ...base, roots: { problems, from } })).toEqual(snapshot("absent"));
  }
  expect(checkBoard({ ...base, roots: { problems: [], from: "local" } })).toEqual(defect("roots.from"));
  expect(checkBoard({ ...base, roots: { problems } })).toEqual(defect("roots.from"));
  expect(checkBoard({ ...base, roots: { problems: {}, from: "session" } })).toEqual(defect("roots.problems"));
  expect(checkBoard({ ...base, roots: { problems: [{ root: 3, state: "not found" }], from: "session" } }))
    .toEqual(defect("roots.problems[0].root"));
  expect(checkBoard({ ...base, roots: { problems: [...problems, { root: "./other", state: "missing" }], from: "session" } }))
    .toEqual(defect("roots.problems[5].state"));
  expect(checkBoard({ version: 1, empty: "no run", roots: { problems, from: "session" } }))
    .toEqual({ ok: false, code: "empty-shape" });
});
