import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readRunBoard, type RunBoard } from "../../src/board/read.js";
import { dispatch } from "../../src/cli/index.js";

vi.mock("../../src/board/read.js", () => ({ readRunBoard: vi.fn() }));
const localRead = vi.mocked(readRunBoard);
afterEach(() => localRead.mockReset());

const cli = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const fixture = JSON.parse(readFileSync(new URL("../fixtures/board/run-2493-snapshot.json", import.meta.url), "utf8"));
const remote = {
  ...fixture, from: "local", alive: false, pid: 4321, readAt: "00:01:02", lastEventEpoch: -1,
  halted: { at: -1, cause: "deliberate", signal: "SIGTERM", line: 4 },
  release: { version: "2.31.0", dir: "/remote/releases", ciRun: null, mirror: null, status: "", conclusion: "", polledAt: "", stages: [] },
};
const local: RunBoard = { ...fixture, runId: "run-local", lastEventEpoch: 2_000_000_000, readAt: "23:50:00" };
const localEmpty = { version: 1, empty: "no local run" } as const;
const remoteEmpty = { version: 1, empty: "no remote run" };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const print = (value: string) => `printf '%s\\n' ${quote(value)}`;
const offer = (answer: unknown) => `--remote=${print(JSON.stringify(answer))}`;
const board = (...args: string[]) => dispatch("board", ["--json", ...args]);
const invalid = "invalid board arguments; see tickmarkr board --help";

test("a remote snapshot is answered with from remote whatever the local side holds and the local board is never read", async () => {
  for (const value of [local, localEmpty, new Error("corrupt local run")]) {
    localRead.mockImplementation(() => {
      if (value instanceof Error) throw value;
      return value;
    });
    const result = await board(offer(remote), "--release", "local-releases/*");
    expect(result).toEqual({ code: 0, out: JSON.stringify({ ...remote, from: "remote", cli }) });
    expect(localRead).not.toHaveBeenCalled();
  }
});

test("a remote empty answer yields the local run with from local or one empty answer naming both sides", async () => {
  localRead.mockReturnValue(local);
  expect(await board()).toEqual({ code: 0, out: JSON.stringify({ ...local, cli }) });
  expect(await board(offer(remoteEmpty), "--root", "local-state", "--release", "local-releases/*"))
    .toEqual({ code: 0, out: JSON.stringify({ ...local, from: "local", cli }) });
  expect(localRead).toHaveBeenLastCalledWith(process.cwd(), ["local-state"], ["local-releases/*"], expect.any(Number));

  localRead.mockReturnValue(localEmpty);
  expect(await board(offer(remoteEmpty))).toEqual({
    code: 0, out: JSON.stringify({ version: 1, empty: "no local run; remote: no remote run" }),
  });

  localRead.mockImplementation(() => { throw new Error("corrupt local run"); });
  expect(await board(offer(remoteEmpty))).toEqual({ code: 1, out: "tickmarkr board: corrupt local run" });
});

test("every remote refusal or board argument error exits one with a fixed reason through the real dispatcher and a planted credential reaches neither stdout nor stderr", async () => {
  localRead.mockReturnValue(local);
  const credential = "synthetic-remote-credential";
  const remoteCases = [
    [`:${"\0"}${credential}`, "could not start"],
    ["sleep 20", "timed out after 10 s"],
    ["kill -TERM $$", "killed by SIGTERM"],
    ["head -c 4194305 /dev/zero", "printed more than 4 MiB"],
    [`${print(credential)}; exit 7`, "exited 7"],
    [":", "printed nothing"],
    [print(`${credential}\nnull`), "printed 2 lines, expected one board JSON line"],
    [print(credential), "printed malformed JSON"],
    [print(JSON.stringify(credential)), "printed a misshapen answer"],
    [print(JSON.stringify({ version: 2, [credential]: credential })), "printed wire version 2, expected 1"],
    [print(JSON.stringify({ version: credential })), "printed an unreadable wire version"],
    [print(JSON.stringify({ ...remoteEmpty, [credential]: credential })), "printed a misshapen empty answer"],
    [print(JSON.stringify({ ...remote, alive: credential })), "printed a misshapen snapshot (alive)"],
    [print(JSON.stringify({ ...remote, runId: credential })), "printed a misshapen snapshot (runId)"],
    [print(JSON.stringify({ ...fixture, [credential]: credential })), "is older than tickmarkr 2.31.0"],
  ];
  for (const [command, reason] of remoteCases) {
    const result = await board(`--remote=${print(credential)} >&2; ${command}`);
    expect(result).toEqual({ code: 1, out: `remote board source: ${reason}` });
  }

  for (const args of [[`--${credential}`], [credential], ["--", credential], ["--", "--remote="], ["--root"], ["--release"]]) {
    expect(await board(...args)).toEqual({ code: 1, out: invalid });
  }
  expect(localRead).not.toHaveBeenCalled();
});

test("bare blank or repeated remote flags refuse before any command runs through the real dispatcher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tkr-board-remote-"));
  const marker = join(dir, "ran");
  const wouldRun = `--remote=: > ${quote(marker)}; ${print(JSON.stringify(remoteEmpty))}`;
  try {
    for (const [args, reason] of [
      [[wouldRun, "--remote"], "--remote takes its command in the same argument: --remote=COMMAND"],
      [["--remote", wouldRun.slice("--remote=".length)], "--remote takes its command in the same argument: --remote=COMMAND"],
      [["--remote= \t ", wouldRun], "--remote needs a command"],
      [[wouldRun, wouldRun], "--remote may be given once"],
      [[wouldRun, "--", "--help"], invalid],
    ] as const) {
      expect(await board(...args)).toEqual({ code: 1, out: reason });
      expect(existsSync(marker)).toBe(false);
    }
    expect(localRead).not.toHaveBeenCalled();
    localRead.mockReturnValue(localEmpty);
    expect((await board(wouldRun)).code).toBe(0);
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
