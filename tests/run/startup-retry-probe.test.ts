import { expect, test } from "vitest";
import { parseQwenResult } from "../../src/adapters/qwen.js";
import { setStartupBannersForTests } from "../../src/adapters/startup-banners.js";
import { channelKey, shq } from "../../src/adapters/types.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal, pendingRepairFunding } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

test("test: the closed startup retry probe launches each eligible seat at most once in every combination of refund repair seat and evidence", async () => {
  const banner = "Not logged in. Please run /login to authenticate.";
  // A decoded startup failure goes through ordinary worker-result routing without a banner match.
  const decoded = JSON.stringify([{ type: "result", subtype: "error_during_execution", is_error: true,
    error: { message: "No auth type is selected." } }]);
  for (const spent of [false, true]) for (const pending of [false, true])
    for (const alternate of [false, true]) for (const evidence of [false, true]) {
      const cell = JSON.stringify({ spent, pending, alternate, evidence });
      const seats = alternate ? ["fake:fake-1", "fake:fake-2"] : ["fake:fake-1"];
      const failure = {
        shell: (spent ? `echo edit >> work.txt && ${COMMIT} edit && ` : "")
          + `printf '%s\\n' ${shq(evidence ? banner : decoded)}; exit 1`,
      };
      const seed = { shell: `echo broken > work.txt && ${COMMIT} draft`, result: { ok: true, summary: "draft" } };
      const { repo, fake } = setupRepo([T("T1", {
        files: ["work.txt"], acceptance: ["c1"],
        gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
      })], {
        judge: { pass: false, criteria: [{ criterion: "c1", met: false, reason: "work.txt needs repair" }] },
        tasks: { T1: pending ? [seed, failure] : [failure] },
      }, `routing: { map: { implement: { pool: { mode: ordered, channels: [${seats.join(", ")}] } } } }\n`);
      setStartupBannersForTests(fake, [/^Not logged in\. Please run \/login to authenticate\.$/]);
      const parse = fake.parse.bind(fake);
      fake.parse = (output, nonce) => output.includes(decoded) ? parseQwenResult(output, nonce) : parse(output, nonce);
      const launches: string[] = [];
      const runId = "run-startup-probe";
      const invoke = fake.invoke.bind(fake);
      fake.invoke = (task, cwd, assignment, ctx) => {
        launches.push(channelKey(assignment));
        // Stop locally even if routing regresses into an uncharged cycle.
        expect(launches.length, cell).toBeLessThanOrEqual(4);
        return invoke(task, cwd, assignment, ctx);
      };

      expect((await runDaemon(repo, { adapters: [fake], runId })).human, cell).toEqual(["T1"]);
      const startupLaunches = launches.slice(Number(pending));
      expect(startupLaunches[0], cell).toBe(seats[0]);
      expect(new Set(startupLaunches).size, cell).toBe(startupLaunches.length);
      expect(seats, cell).toEqual(expect.arrayContaining(startupLaunches));
      if (evidence) expect(startupLaunches, cell).toEqual(seats);
      const rows = Journal.open(repo, runId).read();
      const suspect = rows.filter(row => row.event === "channel-suspect");
      expect(suspect.map(row => row.data.channel), cell).toEqual(evidence ? seats : []);
      const results = rows.filter(row => row.event === "worker-result").slice(Number(pending));
      expect(results.map(row => row.data.cause), cell).toEqual(startupLaunches.map(() => "startup-failure"));
      expect(results.map(row => row.data.commitsAhead), cell).toEqual(startupLaunches.map(() => Number(spent)));
      const first = rows.filter(row => row.event === "task-dispatch")[Number(pending)]!;
      expect(Boolean(pendingRepairFunding(rows.slice(0, rows.indexOf(first)), "T1")), cell).toBe(pending);
    }
}, 180_000);
