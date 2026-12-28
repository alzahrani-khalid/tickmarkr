import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { OPENCODE_BUSY_FRAME_MARKERS } from "../../src/adapters/types.js";
import type { ExecutorDriver, Slot } from "../../src/drivers/types.js";
import { BrokenTrailer } from "../../src/run/broken-trailer.js";
import { runDaemon } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../helpers/tmprepo.js";

/** A pane whose worker does its work at once while its screen is `frame(look, nonce)`: the CLI's own timer goes on, or it doesn't. */
function painted(repo: string, runId: string, frame: (look: number, nonce: string) => string, status: string): ExecutorDriver {
  const inner = new SubprocessDriver();
  let look = 0;
  return {
    id: "painted", interactive: true,
    slot: inner.slot.bind(inner), run: inner.run.bind(inner), waitAgentStatus: inner.waitAgentStatus.bind(inner),
    notify: inner.notify.bind(inner), close: inner.close.bind(inner), worktree: inner.worktree.bind(inner),
    waitOutput: async () => false,
    status: async () => status,
    read: async (slot: Slot, lines?: number) => {
      if (!slot.name.includes("-worker-")) return inner.read(slot, lines);
      const brief = readFileSync(join(repo, ".tickmarkr", "runs", runId, "prompts", "T1-a0.md"), "utf8");
      return frame(look++, /TICKMARKR_RESULT_([0-9a-z]+)/.exec(brief)![1]!);
    },
  } as unknown as ExecutorDriver;
}

async function run(runId: string, frame: (look: number, nonce: string) => string, status = "unknown", marked = false) {
  const { repo, fake } = setupRepo([T("T1")], {
    tasks: { T1: [{ shell: `echo ok > ok.txt && ${COMMIT} ok`, result: { ok: true, summary: "never read" } }] }, consult: { action: "human", notes: "stop" },
  }, "taskTimeoutMinutes: 0.5\nmaxAttempts: 1\n");
  if (marked) Object.assign(fake, { busyFrameMarkers: OPENCODE_BUSY_FRAME_MARKERS });
  await runDaemon(repo, { adapters: [fake], runId, driver: painted(repo, runId, frame, status), approvalWindowMs: 0 });
  return Journal.open(repo, runId).read().find((e) => e.event === "worker-result" && e.taskId === "T1")!.data;
}

const looksItUp = (nonce: string) => `• Ran rg -n 'TICKMARKR_RESULT_${nonce}' .tickmarkr\n  └ prompts/T1-a0.md:95\n`;
const real = (nonce: string) => `TICKMARKR_RESULT_${nonce} {"ok":true,"summary":"the real one","deviations":[]}`;

test("a worker that looks its result line up and works on is not ended, and its real result is read", async () => {
  const result = await run("run-echo", (look, nonce) => `${looksItUp(nonce)}${look < 8 ? `• Working (${look}s • esc to interrupt)` : real(nonce)}`);
  expect(result).toMatchObject({ ok: true, finished: true, summary: "the real one" });
}, 60_000);

test("nor one on a still pane whose driver says that it works", async () => {
  const result = await run("run-still", (look, nonce) => `${looksItUp(nonce)}${look < 6 ? "• Working" : real(nonce)}`, "working");
  expect(result).toMatchObject({ ok: true, finished: true, summary: "the real one" });
}, 60_000);

test("a finished worker whose last word is a broken result line still reads malformed-trailer", async () => {
  const result = await run("run-broken", (_look, nonce) => `TICKMARKR_RESULT_${nonce} {"ok":true, "summary": "cut off\n\n> `);
  expect(result).toMatchObject({ ok: false, cause: "malformed-trailer" });
}, 60_000);

test("an old mark of work on a still screen does not hold a broken line for ever, nor call it unsettled, however late it comes", async () => {
  const began = Date.now();
  const broken = (nonce: string) => `- [ ] fix login\nTICKMARKR_RESULT_${nonce} {"ok":true, "summary": "cut off\n\n> `;
  const [early, late] = await Promise.all([
    run("run-marked", (_look, nonce) => broken(nonce), "unknown", true),
    run("run-late", (look, nonce) => (Date.now() - began < 26_000 ? `- [ ] fix login ${look}` : broken(nonce)), "unknown", true),
  ]);
  expect([early, late]).toMatchObject([{ ok: false, cause: "malformed-trailer" }, { ok: false, cause: "malformed-trailer" }]);
}, 120_000);

test("only a pane that has stopped ends the turn: a new frame, a busy worker and a line that is gone start the wait again", () => {
  const trailer = new BrokenTrailer(300_000);
  const ends = (frame: string | undefined, now: number, busy = false, marked = false) => trailer.ends(frame, busy, marked, now);
  expect([trailer.shown, ends("a", 0), trailer.shown]).toEqual([false, false, true]);
  expect(ends("a", 4_999)).toBe(false);
  expect(ends("a", 5_000)).toBe(true);
  expect(ends("b", 5_001)).toBe(false);
  expect(ends("b", 10_000, true)).toBe(false);
  expect(ends("b", 14_999)).toBe(false);
  expect(ends(undefined, 15_000)).toBe(false);
  expect(trailer.shown).toBe(false);
  // A mark of the CLI's own work in the frame can be an old one: then it takes a minute.
  expect([ends("c", 20_000, false, true), ends("c", 79_999, false, true), ends("c", 80_000, false, true)]).toEqual([false, false, true]);
  // A short stall window shortens the wait too, or the stall would come first.
  const short = new BrokenTrailer(8_000);
  expect([short.ends("a", false, false, 0), short.ends("a", false, false, 2_000)]).toEqual([false, true]);
});
