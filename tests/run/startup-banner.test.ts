import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { allAdapters, getAdapter } from "../../src/adapters/registry.js";
import { setStartupBannersForTests, STARTUP_BANNERS } from "../../src/adapters/startup-banners.js";
import { shq } from "../../src/adapters/types.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import type { Slot } from "../../src/drivers/types.js";
import { runDaemon, StartupFailureDetector, WORKER_STARTUP_WINDOW_MS } from "../../src/run/daemon.js";
import { Journal } from "../../src/run/journal.js";
import { COMMIT, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const adapters = allAdapters({ operatorYaml: null, operatorPath: false });
const unknownModel = "ERROR: The 'tickmarkr-no-such-model' model is not supported when using Codex with a ChatGPT account.";
const codexUnauthorized = "ERROR: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses, cf-ray: fixture-JED, request id: req_fixture";
const claudeSignedOut = "Not logged in. Please run /login to authenticate.";
const ompMissingKey = "No API key found for xai-oauth. Use /login, set an API key environment variable, or create ~/.omp/agent/agent.db";
const realRows = [
  { id: "codex", row: unknownModel },
  { id: "codex", row: codexUnauthorized },
  { id: "claude-code", row: claudeSignedOut },
  { id: "omp", row: ompMissingKey },
];

test("the startup banner closed table classifies each listed adapter's real startup banner and none of its baits", () => {
  expect(new Set(realRows.map(({ id }) => id))).toEqual(new Set(STARTUP_BANNERS.keys()));
  const launchedAt = Date.now();
  for (const { id, row } of realRows) {
    const adapter = getAdapter(id, adapters);
    const sample = (text: string) => new StartupFailureDetector(adapter).sample(text, launchedAt);
    expect(sample("\n" + row + "\n"), id).toEqual({ matchedBytes: row, offset: 1, row, rowNumber: 2 });
    const rendered = "\x1b[31m" + row + "\x1b[0m\r";
    expect(sample(rendered + "\n")?.matchedBytes, id).toBe(rendered);
    const baits = {
      title: 'test("reports ' + row + '")',
      inlineQuote: '"' + row + '"',
      quotedRows: 'echo "quoted text\n' + row + '\n"',
      quotedAssignment: 'const example = "\n' + row + '\n";',
      fence: "```text\n" + row + "\n```",
      diff: "diff --git a/notes.txt b/notes.txt\n@@ -1 +1 @@\n " + row,
      diffContinuation: "@@ -1 +1 @@\n" + row,
      log: "[INFO] captured startup example: " + row,
      heredoc: "cat <<'SAMPLE'\n" + row + "\nSAMPLE",
      lineSeparator: "example\u2028" + row,
      paragraphSeparator: "example\u2029" + row,
      carriageReturn: "example\r" + row,
      trailingText: row + " was quoted above",
    };
    for (const [bait, text] of Object.entries(baits)) {
      expect(sample(text + "\n"), id + " " + bait).toBeUndefined();
    }
    for (const other of realRows.filter(other => other.id !== id)) {
      expect(sample(other.row + "\n"), id + " received " + other.id).toBeUndefined();
    }
    expect(new StartupFailureDetector(adapter).sample(row, launchedAt - WORKER_STARTUP_WINDOW_MS - 1)).toBeUndefined();
  }

  const codex = getAdapter("codex", adapters);
  const promptEnd = 'TICKMARKR_RESULT_fixture {"ok":true|false}';
  const echoed = "user\n" + unknownModel + "\n" + promptEnd + "\n";
  expect(new StartupFailureDetector(codex, { promptEnd }).sample(echoed, launchedAt)).toBeUndefined();
  expect(new StartupFailureDetector(codex, { promptEnd }).sample(echoed + unknownModel, launchedAt)?.rowNumber).toBe(4);
});

test("a worker whose own message quotes model-not-found inside the startup window keeps running and harvests normally", async () => {
  const release = join(makeTestTempDir("startup-banner-"), "read");
  const task = T("T1", {
    gates: ["build", "test", "lint", "evidence", "scope", "acceptance"],
    acceptance: [{ oracle: "command", command: "test -f harvested.txt" }],
  });
  const { repo, fake } = setupRepo([task], { tasks: { T1: [{
    shell: [
      "printf '%s\\n' " + shq('• I will add a test titled "quotes model-not-found" with this example:') + " " + shq(unknownModel),
      `for ((i = 0; i < 500; i++)); do [ ! -e ${shq(release)} ] || break; sleep 0.02; done`,
      `test -e ${shq(release)} && echo harvested > harvested.txt && ${COMMIT} harvested`,
    ].join("\n"),
  }] } }, "visibility:\n  worker: print\ngates: { test: 'test -f base.txt' }\n");
  setStartupBannersForTests(fake, STARTUP_BANNERS.get("codex")!.rows);
  let sawMessage = false;
  const driver = new class extends SubprocessDriver {
    override async read(slot: Slot, lines: number): Promise<string> {
      if (!sawMessage && slot.name.includes("-worker-")) {
        await this.waitOutput(slot, unknownModel, 5_000);
        const output = await super.read(slot, lines);
        sawMessage = output.includes("quotes model-not-found") && output.includes(unknownModel);
        writeFileSync(release, "");
        return output;
      }
      return super.read(slot, lines);
    }
  }();
  const runId = "run-worker-quotes-startup-banner";
  const summary = await runDaemon(repo, { adapters: [fake], driver, runId });
  // The driver sampled the live worker before allowing its commit.
  expect(sawMessage).toBe(true);
  expect(summary.done).toEqual(["T1"]);
  const events = Journal.open(repo, runId).read();
  expect(events.filter(({ event }) => event === "task-dispatch")).toHaveLength(1);
  expect(events.find(({ event }) => event === "worker-result")?.data.cause).toBe("clean-exit-no-trailer");
  expect(events.some(({ event }) => event === "worker-result-harvested")).toBe(true);
  expect(events.some(({ event }) => event === "merge")).toBe(true);
}, 30_000);

test("a table banner that first appears after the worker's own first byte is not a startup failure", () => {
  const codex = getAdapter("codex", adapters);
  const launchedAt = Date.now();
  const firstFrames = [
    "\x1b[32m• I have started the task.\x1b[0m\n",
    "codex\nI have started the task.\n",
    '{"type":"assistant","message":{"content":[]}}\n',
    '{"type":"item.started","item":{"type":"command_execution"}}\n',
    "› Ask Codex to do anything\n\n  gpt-5.6-sol · high\n",
  ];
  for (const first of firstFrames) {
    const detector = new StartupFailureDetector(codex);
    expect(detector.sample(first, launchedAt)).toBeUndefined();
    // The rendered first byte can scroll away on the next read.
    expect(detector.sample(unknownModel + "\n", launchedAt)).toBeUndefined();
    expect(new StartupFailureDetector(codex).sample(first + unknownModel, launchedAt)).toBeUndefined();
  }
  expect(new StartupFailureDetector(codex).sample(unknownModel + "\n" + firstFrames[0], launchedAt)?.rowNumber).toBe(1);

  const claude = getAdapter("claude-code", adapters);
  const dispatchMarker = "TICKMARKR_DISPATCH_fixture";
  const header = "worker · T1 · attempt 0\n" + dispatchMarker + "\n";
  expect(new StartupFailureDetector(claude, { dispatchMarker }).sample(header + claudeSignedOut, launchedAt)?.rowNumber).toBe(3);
  expect(new StartupFailureDetector(claude, { dispatchMarker })
    .sample(header + "I have started the task.\n" + claudeSignedOut, launchedAt)).toBeUndefined();
});

test("an adapter without a table entry never classifies a startup banner from its stream", () => {
  const launchedAt = Date.now();
  for (const adapter of [getAdapter("qwen", adapters), { id: "fake" }, { id: "constructor" }]) {
    for (const { row } of realRows) {
      expect(new StartupFailureDetector(adapter).sample(row + "\n", launchedAt)).toBeUndefined();
    }
  }
});
