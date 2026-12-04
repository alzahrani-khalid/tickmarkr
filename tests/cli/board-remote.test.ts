import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseBoard } from "../../hooks/board/model.js";
import type { RunSnapshot } from "../../hooks/board/state.js";
import { readRemoteBoard } from "../../src/cli/board-remote.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/board/run-2493-snapshot.json", import.meta.url), "utf8"),
) as RunSnapshot;
const snapshot = { ...fixture, lastEventEpoch: null };
const print = (stdout: string) => `printf '%s' '${stdout.replaceAll("'", "'\\''")}'`;
const read = (board: unknown) => readRemoteBoard(print(JSON.stringify(board)));
const refused = (reason: string) => ({ ok: false, reason });
const misshapen = (field: string) => `printed a misshapen snapshot (${field})`;

test("the remote reader accepts one empty answer line or one snapshot line the shared validator accepts with a null or numeric lastEventEpoch", async () => {
  const empty = { version: 1, empty: "no run" };
  const stopped = {
    ...snapshot, alive: false, ended: null, lastEventEpoch: -1,
    halted: { at: -1, cause: "deliberate", signal: "SIGTERM", line: 1 },
  };
  for (const board of [empty, snapshot, stopped]) {
    const stdout = ` \t\r\n  ${JSON.stringify(board)} \t\r\n \r\n`;
    expect(await readRemoteBoard(print(stdout))).toEqual({ ok: true, board });
  }
});

test("the malformed payloads the pane refuses or a malformed run id or an unrenderable wire version or a snapshot without lastEventEpoch are refused at the remote boundary with their fixed reasons", async () => {
  const cases = [
    [null, "printed a misshapen answer"],
    [{ version: 1, empty: false }, "printed a misshapen empty answer"],
    [{ ...snapshot, tasks: [{ ...fixture.tasks[0], gates: { build: "open" } }] }, misshapen("tasks[0].gates")],
    [{
      ...snapshot, alive: false, ended: null, lastEventEpoch: -2,
      halted: { at: -1, cause: "deliberate", signal: "SIGTERM", line: 1 },
    }, misshapen("halted")],
    [{ ...snapshot, lastEventEpoch: 8640000000001 }, misshapen("lastEventEpoch")],
  ] as const;
  for (const [board, reason] of cases) {
    expect(parseBoard({ exitCode: 0, stdout: JSON.stringify(board) }).error).not.toBeNull();
    expect(await read(board)).toEqual(refused(reason));
  }

  for (const runId of ["", "run-", "run-_bad", "runs-good", "run-good/other", "run-good\n"]) {
    expect(await read({ ...snapshot, runId })).toEqual(refused(misshapen("runId")));
  }
  for (const version of [undefined, 1000, -1, 1.5, "1000", "１２", "2\n", {}, true]) {
    expect(await read({ version })).toEqual(refused("printed an unreadable wire version"));
  }
  expect(await read(fixture)).toEqual(refused("is older than tickmarkr 2.31.0"));
});

test("compound format failures report the first failing check in the closed order", async () => {
  const badSnapshot = { ...fixture, runId: "bad", tasks: false };
  const cases = [
    [" \r\n\t\r\n", "printed nothing"],
    ["{bad json\r\n \r\nnull\r\n{\"version\":2}", "printed 3 lines, expected one board JSON line"],
    ["null trailing", "printed malformed JSON"],
    ['[{"version":2,"empty":false}]', "printed a misshapen answer"],
    [JSON.stringify({ ...badSnapshot, empty: false }), "printed a misshapen empty answer"],
    [JSON.stringify(badSnapshot), misshapen("tasks")],
    [JSON.stringify({ ...fixture, runId: "bad" }), misshapen("runId")],
  ];
  for (const [stdout, reason] of cases) {
    expect(await readRemoteBoard(print(stdout))).toEqual(refused(reason));
  }
  for (const version of [0, 999, "1", "003"]) {
    expect(await read({ ...badSnapshot, version, empty: false }))
      .toEqual(refused(`printed wire version ${version}, expected 1`));
  }
  expect(await readRemoteBoard(`${print("{bad json\nnull")}; exit 7`, { timeoutMs: 1000 }))
    .toEqual(refused("exited 7"));
});

test("a credential planted in a payload key or value appears in no remote format reason", async () => {
  const key = "synthetic-credential-key";
  const value = "synthetic-credential-value";
  const cases = [
    [`{"${key}":"${value}"}\nnull`, "printed 2 lines, expected one board JSON line"],
    [`{"${key}":${value}}`, "printed malformed JSON"],
    [JSON.stringify({ version: value, [key]: value }), "printed an unreadable wire version"],
    [JSON.stringify({ version: 1, empty: value, [key]: value }), "printed a misshapen empty answer"],
    [JSON.stringify({ ...snapshot, tasks: [{ ...fixture.tasks[0], gates: { [key]: value } }] }), misshapen("tasks[0].gates")],
    [JSON.stringify({ ...snapshot, runId: value, [key]: value }), misshapen("runId")],
  ];
  for (const [stdout, reason] of cases) {
    const result = await readRemoteBoard(print(stdout));
    expect(result).toEqual(refused(reason));
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(result)).not.toContain(value);
  }
});
