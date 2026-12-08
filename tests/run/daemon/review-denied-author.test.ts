import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { shq } from "../../../src/adapters/types.js";
import { approve } from "../../../src/cli/commands/approve.js";
import { SubprocessDriver } from "../../../src/drivers/subprocess.js";
import { extractPromptNonce } from "../../../src/gates/llm.js";
import { runDaemon } from "../../../src/run/daemon.js";
import { Journal } from "../../../src/run/journal.js";
import { COMMIT, setupRepo, T } from "../../helpers/tmprepo.js";

test("test: a production run whose review-denied author works gets its diff reviewed by an independent seat in the fresh round and in a recheck", async () => {
  const { repo, fake } = setupRepo([T("T1", {
    complexity: 8,
    routingHints: { pin: { via: "fake", model: "fake-1" } },
    files: ["t1.txt"], gates: ["build", "test", "lint", "evidence", "scope", "review"],
  })], {
    consult: { action: "human", notes: "operator decides" },
    tasks: { T1: [{ shell: `echo one > t1.txt && ${COMMIT} t1`, result: { ok: true, summary: "t1" } }] },
  }, "gates:\n  test: 'test -e .git'\nvisibility: { llm: pane }\nreview: { required: true }\nrouting: { deny: { review: { models: ['fake:fake-1'] } } }\n");
  const launch = fake.headlessCommand.bind(fake);
  const reviews: { model: string; prompt: string }[] = [];
  let green = false;
  fake.headlessCommand = (file, model) => {
    const prompt = readFileSync(file, "utf8");
    if (!prompt.startsWith("TICKMARKR-REVIEW")) return launch(file, model);
    reviews.push({ model, prompt });
    const prior = [...prompt.matchAll(/^Fingerprint: (.+)$/gm)].map((match) => match[1]);
    return `printf '%s\\n' ${shq(JSON.stringify({
      nonce: extractPromptNonce(prompt), approve: green, resolved: prior, reraised: [],
      findings: green ? [] : [{ note: "t1.txt:1 says one where the spec wants two", severity: "material" }],
    }))}`;
  };

  const runId = "run-review-denied-author";
  expect((await runDaemon(repo, { adapters: [fake], runId, driver: new SubprocessDriver() })).human).toEqual(["T1"]);
  expect(reviews.map(({ model }) => model)).toEqual(["fake-2"]);
  const journal = Journal.open(repo, runId);
  const dispatches = () => journal.read().filter((e) => e.event === "task-dispatch").map((e) => e.data.assignment);
  const verdicts = () => journal.read().filter((e) => e.event === "gate-result" && e.data.gate === "review");
  const freshVerdicts = verdicts();
  expect(freshVerdicts[0]?.data).toMatchObject({ pass: false, reviewer: "fake:fake-2" });
  expect(journal.read().find((row) => row.event === "run-start")?.data.commands).toMatchObject({ test: "test -e .git" });
  const freshDispatches = dispatches();
  // The material review funds one repair on the original author's seat before the park.
  expect(freshDispatches).toMatchObject([
    { adapter: "fake", model: "fake-1" },
    { adapter: "fake", model: "fake-1" },
  ]);
  await approve([runId, "T1", "--recheck"], repo);
  green = true;
  expect((await runDaemon(repo, { adapters: [fake], runId, resume: true, driver: new SubprocessDriver() })).done).toEqual(["T1"]);
  expect(reviews.map(({ model }) => model)).toEqual(["fake-2", "fake-2"]);
  for (const { prompt } of reviews) expect(prompt).toContain("+one");

  expect(dispatches()).toEqual(freshDispatches);
  expect(verdicts().slice(freshVerdicts.length).map((e) => [e.data.pass, e.data.reviewer]))
    .toEqual([[true, "fake:fake-2"]]);
}, 90_000);
