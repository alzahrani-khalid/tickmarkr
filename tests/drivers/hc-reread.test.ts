import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { HcClient, HcError, HcReadUnavailableError } from "../../src/drivers/hc-client.js";

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), execFile }));

interface Answer {
  stdout: string;
  error?: { code?: number | string; signal?: string; killed?: boolean; message?: string };
  elapsed?: number;
}

// Exercise the real parsers and error classification. Only the child-process callback and time are scripted.
function script(...answers: Answer[]) {
  let time = 0;
  const pauses: number[] = [];
  execFile.mockReset().mockImplementation((_bin, _args, _options, done) => {
    const answer = answers.shift();
    if (!answer) throw new Error("unexpected additional CLI call");
    time += answer.elapsed ?? 0;
    done(answer.error ?? null, answer.stdout, "");
  });
  const client = new HcClient({
    hcBin: "hc", appBin: "herdr-app", timeoutMs: 1_000, placementTimeoutMs: 2_000, now: () => time,
    sleep: async (ms) => { pauses.push(ms); time += ms; },
  });
  return { client, pauses };
}

const status = { core: { id: "core-1" }, version: "1", pid: 17, live: 3, finished: 2 };

test("an empty server status answer with exit zero is read again after a pause and the whole answer that follows is returned", async () => {
  const { client, pauses } = script({ stdout: "", elapsed: 10 }, { stdout: JSON.stringify(status) });
  await expect(client.status()).resolves.toEqual({ coreId: "core-1", version: "1", pid: 17, live: 3, finished: 2 });
  expect(pauses).toEqual([250]);
  expect(execFile.mock.calls.map(([bin, args, opts]) => [bin, args, opts.timeout])).toEqual([
    ["hc", ["server", "status", "--json"], 1000],
    ["hc", ["server", "status", "--json"], 740],
  ]);
});

test("a get cut short three times in a row fails unreadable for the terminal family after exactly three calls inside the original budget", async () => {
  const cut = { stdout: '{"address":', elapsed: 20 };
  const { client, pauses } = script(cut, cut, { stdout: '{"address":"t8"' });
  const result = client.get("t8", 950);
  await expect(result).rejects.toBeInstanceOf(HcReadUnavailableError);
  await expect(result).rejects.toMatchObject({
    family: "terminal", diagnostics: { op: "hc get t8", exit: 0, stdout: '{"address":"t8"' },
  });
  expect(pauses).toEqual([250, 500]);
  expect(execFile.mock.calls.map(([, args, opts]) => [args, opts.timeout])).toEqual([
    [["get", "t8", "--json"], 950], [["get", "t8", "--json"], 680], [["get", "t8", "--json"], 160],
  ]);

  // Equality at either pause leaves no time for another call.
  for (const [budget, expectedPauses] of [[270, []], [790, [250]]] as const) {
    const bounded = script(cut, cut);
    await expect(bounded.client.get("t8", budget)).rejects.toMatchObject({ name: "HcReadUnavailableError", family: "terminal" });
    expect(bounded.pauses).toEqual(expectedPauses);
    expect(execFile).toHaveBeenCalledTimes(1 + expectedPauses.length);
  }
  const expired = script();
  await expect(expired.client.get("t8", 0)).rejects.toMatchObject({ name: "HcReadUnavailableError", family: "terminal" });
  expect(execFile).not.toHaveBeenCalled();
});

type Operation = {
  family: string; capture: string; field: string; call: (c: HcClient) => Promise<unknown>;
};
const queries: Operation[] = [
  { family: "status", capture: "C6", field: "pid", call: (c) => c.status() },
  { family: "ls", capture: "Q3-list", field: "terminals", call: (c) => c.list() },
  { family: "terminal", capture: "Q4-split-get", field: "reported", call: (c) => c.get("t8") },
  { family: "app-ls", capture: "Q4-split-layout", field: "spaces", call: (c) => c.app("app-ls", ["ls"]) },
  { family: "read", capture: "Q3-direct-read", field: "complete", call: (c) => c.read("t8", 100) },
];
const singleShot: Operation[] = [
  { family: "run", capture: "Q1-create", field: "state", call: (c) => c.run(["--", "true"]) },
  { family: "send", capture: "Q2-send", field: "turn", call: (c) => c.send("t8", "hello") },
  { family: "keys", capture: "Q3-keys", field: "turn", call: (c) => c.keys("t8", ["enter"]) },
  { family: "rm", capture: "CLEAN-real-split-rm", field: "removed", call: (c) => c.rm("t8") },
  { family: "wait", capture: "Q2-wait", field: "children", call: (c) => c.wait("t8", 200) },
  { family: "pane-split", capture: "Q4-split", field: "pane", call: (c) => c.app("pane-split", ["do", "pane.split"]) },
  { family: "tab-rename", capture: "Q4-rename", field: "ok", call: (c) => c.app("tab-rename", ["do", "tab.rename"]) },
  { family: "terminal", capture: "Q4-split-get", field: "reported", call: (c) => c.kill("t8") },
  { family: "terminal", capture: "Q4-split-get", field: "reported", call: (c) => c.keepOff("t8") },
  { family: "terminal", capture: "Q4-split-get", field: "reported", call: (c) => c.label("t8", ["name=value"]) },
];
const { captures } = JSON.parse(readFileSync(new URL("../fixtures/herdr-app/captures.json", import.meta.url), "utf8")) as {
  captures: Record<string, { stdout?: string; output: string }>;
};

test("the closed answer table holds for every read-only family and every mutation family", async () => {
  for (const op of [...queries, ...singleShot]) {
    const capture = captures[op.capture];
    const whole = { stdout: capture.stdout ?? capture.output };
    const body = JSON.parse(whole.stdout);
    const missing = { ...body };
    delete missing[op.field];
    const healthy = script(whole);
    const parsed = await op.call(healthy.client);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(healthy.pauses).toEqual([]);
    if (queries.includes(op)) {
      const empty = { stdout: "" };
      const exhausted = script(empty, empty, empty);
      await expect(op.call(exhausted.client)).rejects.toMatchObject({ name: "HcReadUnavailableError", family: op.family });
      expect(execFile).toHaveBeenCalledTimes(3);
      expect(exhausted.pauses).toEqual(op.family === "read" ? [] : [250, 500]);
    }

    for (const stdout of ["", "{", "{bad}", "null", "[]", JSON.stringify(missing), JSON.stringify({ ...body, [op.field]: {} })]) {
      const { client, pauses } = script({ stdout }, whole);
      if (queries.includes(op)) {
        await expect(op.call(client), op.family).resolves.toEqual(parsed);
        expect(execFile).toHaveBeenCalledTimes(2);
        expect(pauses).toEqual(op.family === "read" ? [] : [250]);
      } else {
        await expect(op.call(client), op.family).rejects.toMatchObject({ name: "HcError", family: op.family });
        expect(execFile).toHaveBeenCalledTimes(1);
        expect(pauses).toEqual([]);
      }
    }

    const failures: Answer[] = [
      { stdout: '{"error":{"kind":"refused","message":"no"}}' },
      { ...whole, error: { code: 1 } }, { stdout: "", error: { killed: true, signal: "SIGKILL" } },
      { stdout: "", error: { signal: "SIGTERM" } }, { stdout: "{", error: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" } },
      { stdout: "", error: { code: "ENOENT", message: "could not spawn" } },
    ];
    if (op.family === "terminal") failures.push({ stdout: JSON.stringify({ ...body, address: "t9" }) });
    for (const failure of failures) {
      const { client, pauses } = script(failure, whole);
      const result = op.call(client);
      await expect(result, op.family).rejects.toBeInstanceOf(HcError);
      await expect(result, op.family).rejects.toMatchObject({ name: "HcError", family: op.family });
      expect(execFile).toHaveBeenCalledTimes(1);
      expect(pauses).toEqual([]);
    }
  }
});
