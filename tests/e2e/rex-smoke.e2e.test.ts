// Queue row 391: the Rex driver against the installed Rex, on a server and session of the test's own. It never contacts the
// operator's Rex server and launches no agent, so it spends no tokens. TICKMARKR_E2E=1 and an installed `rex` are both needed;
// without either the leaf is a visible skip, never a pass.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { admitRex, rexBinary, RexClient } from "../../src/drivers/rex-client.js";
import { readSeats, seatAlive } from "../../src/drivers/rex-seat.js";
import { RexDriver } from "../../src/drivers/rex.js";
import { formatOwnedName } from "../../src/drivers/types.js";
import { shOk } from "../../src/run/git.js";

const RUN = "run-rex-smoke";
const nameOf = (taskId: string): string => formatOwnedName({ role: "worker", taskId, attempt: 0, runId: RUN });

async function live(prove: (at: { env: NodeJS.ProcessEnv; repo: string; runDir: string; rex: (...args: string[]) => string; anchor: string }) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync("/tmp/tkr-rex-")); // a socket path must stay short
  const socket = `unix://${join(root, "s.sock")}`;
  const base = { ...process.env };
  const bin = rexBinary(base)!;
  const rex = (...args: string[]): string => execFileSync(bin, ["--autostart=false", "-S", socket, ...args], { env: base, encoding: "utf8", timeout: 20_000 });
  let server: ChildProcess | undefined;
  try {
    server = spawn(bin, ["server", "run", "--listen", socket], { env: base, stdio: "ignore" });
    const end = Date.now() + 20_000;
    for (;;) {
      try { rex("session", "new", "smoke", "--json"); break; } catch (e) { if (Date.now() > end) throw e; await new Promise((r) => setTimeout(r, 250)); }
    }
    const anchor = (JSON.parse(rex("block", "ls", "-s", "smoke", "--json")) as { blocks: { block_id: string }[] }).blocks[0]!.block_id;
    const repo = join(root, "repo");
    const runDir = join(repo, ".tickmarkr", "runs", RUN);
    mkdirSync(runDir, { recursive: true });
    await shOk("git init -q", repo);
    await prove({ env: { ...base, TERM_PROGRAM: "rex", REX_SERVER: socket, REX_BLOCK: anchor }, repo, runDir, rex, anchor });
  } finally {
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  }
}

test("the installed Rex shows a seat, returns its bytes and exit code, survives a tab closed by hand, and is left with only its own pane", async (ctx) => {
  if (process.env.TICKMARKR_E2E !== "1" || !rexBinary(process.env)) return ctx.skip();
  await live(async ({ env, repo, runDir, rex, anchor }) => {
    const asked = await admitRex(env);
    if (!asked.ok) throw new Error(asked.reason);
    const driver = new RexDriver({ admission: asked.admission, env });
    const rows: string[] = [];
    driver.journalWith((event) => { rows.push(event); });
    const client = new RexClient({ bin: asked.admission.bin, env });

    const done = await driver.slot(repo, nameOf("T1"));
    await driver.run(done, "echo out; test -t 0 && echo tty; sleep 1; echo TICKMARKR_RES''ULT_smoke; exit 3");
    const blockId = readSeats(runDir)[0]!.blockId!;
    expect(await client.inspect(blockId)).toMatchObject({ label: nameOf("T1"), sessionId: asked.admission.sessionId });
    expect(rex("window", "ls", "-s", "smoke")).toMatch(/\bT1\b/);
    expect(await driver.waitOutput(done, "TICKMARKR_RESULT_smoke", 30_000)).toBe(true);
    expect(await driver.waitAgentStatus(done, "done", 30_000)).toBe(true);
    expect(await driver.read(done, 50)).toBe("out\nTICKMARKR_RESULT_smoke\n");
    expect(await driver.transportState(done)).toMatchObject({ closed: true, exitCode: 3 });
    await driver.close(done);

    const byHand = await driver.slot(repo, nameOf("T2"));
    await driver.run(byHand, "echo up; sleep 300");
    expect(await driver.waitOutput(byHand, "up", 30_000)).toBe(true);
    const held = readSeats(runDir)[0]!;
    rex("block", "close", "-s", held.blockId!, held.blockId!);
    expect(await driver.waitAgentStatus(byHand, "done", 30_000)).toBe(true);
    expect(await driver.read(byHand, 5)).toContain("up");
    await driver.close(byHand);

    const running = await driver.slot(repo, nameOf("T3"));
    await driver.run(running, "trap '' TERM HUP; echo up; sleep 300");
    await driver.waitOutput(running, "up", 30_000);
    const { files, leader } = readSeats(runDir)[0]!;
    await driver.close(running);
    expect(await seatAlive(files, leader!)).toBe(false);

    const board = await driver.narrator(repo, "exec sleep 300", RUN);
    expect((await driver.narrator(repo, "exec sleep 300", RUN)).id).toBe(board.id);
    await driver.retireLostWatch(board);

    expect((JSON.parse(rex("block", "ls", "-s", "smoke", "--json")) as { blocks: { block_id: string }[] }).blocks.map((b) => b.block_id)).toEqual([anchor]);
    expect(readdirSync(join(runDir, "rex"))).toEqual([]);
    expect(rows).toEqual(["rex-admitted"]);
  });
}, 180_000);
