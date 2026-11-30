import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { compileNative } from "../../src/compile/native.js";
import type { Task } from "../../src/graph/schema.js";
import { MEASURED_LEAF_CEILINGS, SYNC_HEAVY_LEAF_CEILINGS } from "../../vitest.config.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const tables = { MEASURED_LEAF_CEILINGS, SYNC_HEAVY_LEAF_CEILINGS };
type Table = keyof typeof tables;

// Put one grant per file immediately above the table declaration, including for a computed table:
// testBudget: tests/slow.test.ts <- specs/feature.spec.md#T3
function grantComments(config: ts.SourceFile, table: Table) {
  const statement = config.statements.find((s) => ts.isVariableStatement(s)
    && s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === table));
  if (!statement) return [];
  return (ts.getLeadingCommentRanges(config.text, statement.pos) ?? []).flatMap(({ pos, end }) => {
    const match = /^\/\/\s*testBudget:\s*(.+?)\s+<-\s+(.+\.md)#(T\d+)\s*$/.exec(config.text.slice(pos, end));
    if (!match) return [];
    const [, file, spec, task] = match;
    return [{ file, spec, task }];
  });
}

function ungranted(current: typeof tables, snapshot: typeof tables, configText: string, root: string): string[] {
  const config = ts.createSourceFile("vitest.config.ts", configText, ts.ScriptTarget.Latest);
  const tasksBySpec = new Map<string, Task[]>();
  const findings: string[] = [];
  for (const table of Object.keys(tables) as Table[]) {
    const grants = grantComments(config, table);
    for (const [file, ceiling] of Object.entries(current[table])) {
      const previous = snapshot[table][file];
      if (previous !== undefined && ceiling <= previous) continue;
      const granted = grants.some((grant) => {
        if (grant.file !== file || isAbsolute(grant.spec) || grant.spec.split(/[/\\]/).includes("..")) return false;
        const tasks = tasksBySpec.get(grant.spec) ?? compileNative(join(root, grant.spec)).tasks;
        tasksBySpec.set(grant.spec, tasks);
        return tasks.find((t) => t.id === grant.task)?.testBudget?.files.includes(file);
      });
      if (!granted) findings.push(`${table}: ${file} (${previous ?? "new"} -> ${ceiling} ms) needs a testBudget grant`);
    }
  }
  return findings;
}

test("both configured leaf ceiling tables have a task grant for every increase over the committed snapshot", () => {
  const root = join(__dirname, "../..");
  const snapshot = JSON.parse(readFileSync(join(root, "tests/fixtures/ceiling-ratchet/snapshot.json"), "utf8"));
  expect(ungranted(tables, snapshot, readFileSync(join(root, "vitest.config.ts"), "utf8"), root)).toEqual([]);
});

test("the ceiling ratchet flags an added or raised entry in either ceiling table that names no granting task", () => {
  const root = makeTestTempDir("ratchet-");
  const added = "tests/new.test.ts";
  const raised = "tests/raised.test.ts";
  writeFileSync(join(root, "retry.spec.md"), `<!-- tickmarkr:spec -->
## T1: Exercise a retry
- testBudget:
  - files: ${added}, ${raised}
  - reason: Exercise both sides of the retry deadline.
- acceptance:
  - command: true
## T2: Exercise another retry
- testBudget:
  - reason: Wait for a second attempt.
  - files: tests/other.test.ts
- acceptance:
  - command: true
`);
  const grant = (file: string, id: string) => `// testBudget: ${file} <- retry.spec.md#${id}`;
  const before = { [raised]: 100, lower: 40, same: 20, removed: 10 };
  const after = { [raised]: 101, [added]: 20, lower: 39, same: 20 };
  for (const table of Object.keys(tables) as Table[]) {
    const other = table === "MEASURED_LEAF_CEILINGS" ? "SYNC_HEAVY_LEAF_CEILINGS" : "MEASURED_LEAF_CEILINGS";
    const check = (comments: string) => ungranted(
      { ...tables, [table]: after }, { ...tables, [table]: before },
      `${grant(added, "T1")}\nconst ${other} = {};\n${comments}\nconst ${table} = {};`, root,
    );
    const raisedFinding = `${table}: ${raised} (100 -> 101 ms) needs a testBudget grant`;
    const addedFinding = `${table}: ${added} (new -> 20 ms) needs a testBudget grant`;
    expect(check("")).toEqual([raisedFinding, addedFinding]);
    expect(check(`${grant(added, "T2")}\n${grant(raised, "T9")}`)).toEqual([raisedFinding, addedFinding]);
    expect(check(grant(added, "T1"))).toEqual([raisedFinding]);
    expect(check(`${grant(added, "T1")}\n${grant(raised, "T1")}`)).toEqual([]);
  }
});
