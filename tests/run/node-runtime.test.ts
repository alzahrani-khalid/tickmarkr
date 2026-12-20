import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stringify } from "yaml";
import { shq } from "../../src/adapters/types.js";
import { loadConfig } from "../../src/config/config.js";
import { SubprocessDriver } from "../../src/drivers/subprocess.js";
import { computeVerificationIdentity, getVerdictStore, resolveStateDir, verificationIdentityKey } from "../../src/gates/cache.js";
import { runGates } from "../../src/gates/run-gates.js";
import { graphDefinitionHash, loadGraph } from "../../src/graph/graph.js";
import { recordedEnvironments } from "../../src/report/compare.js";
import { runDaemon, verifyIntegrationTipCached } from "../../src/run/daemon.js";
import { gitHead, shGitOk, verificationProtocol } from "../../src/run/git.js";
import { Journal } from "../../src/run/journal.js";
import { ensureIntegration, integrationBranch } from "../../src/run/merge.js";
import { readNodeRuntimes, withNodeRuntimeObservations } from "../../src/run/node-runtime.js";
import { COMMIT, makeRepo, makeTestTempDir, setupRepo, T } from "../helpers/tmprepo.js";

const author = { adapter: "fake", model: "fake-1", channel: "sub", tier: "frontier" } as const;
const before = "v24.1.0";
const after = "v24.2.0";

function nodeScript() {
  const dir = makeTestTempDir("runtime-node-");
  const node = join(dir, "node");
  const probes = join(dir, "probes");
  const set = (version: string) => writeFileSync(node,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'probe\\n' >> ${shq(probes)}
  printf '%s\\n' ${shq(version)}
else
  exec ${shq(process.execPath)} "$@"
fi
`, { mode: 0o755 });
  set(before);
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  vi.stubEnv("npm_config_ignore_scripts", "false");
  return { node, set, probes };
}

afterEach(() => vi.unstubAllEnvs());

test("the run environment records the daemon runtime and the runtime that a gate command finds", async () => {
  const { node, set, probes } = nodeScript();
  const { repo, fake } = setupRepo([T("T1", { files: ["work.txt"] })],
    { tasks: { T1: [{ shell: `echo work > work.txt && ${COMMIT} work`, result: { ok: true, summary: "work" } }] } },
    stringify({ gates: { lint: "node --version" } }));
  const runId = "run-node-environment";
  await runDaemon(repo, { runId, adapters: [fake] });
  set(after);
  await runDaemon(repo, { runId, adapters: [fake], resume: true });

  const journal = Journal.open(repo, runId);
  const raw = journal.read().filter(e => e.event === "run-start" || e.event === "run-resume");
  const expected = [before, after].map(version => ({
    daemon: { path: process.execPath, version: process.version },
    gate: { path: node, version },
  }));
  expect(raw.map(e => (e.data.environment as { nodeRuntimes: unknown }).nodeRuntimes)).toEqual(expected);
  expect(recordedEnvironments(raw).map(e => e.environment?.nodeRuntimes)).toEqual(expected);
  expect(readFileSync(probes, "utf8").trim().split("\n").every(line => line === "probe")).toBe(true);
}, 120_000);

test("the runtime reader resolves relative PATH in the checkout and records absent and unknown explicitly", () => {
  const cwd = makeTestTempDir("runtime-checkout-");
  const env = { PATH: "." };
  const node = join(cwd, "node");
  expect(readNodeRuntimes(cwd, env).gate).toEqual({ version: "absent" });
  symlinkSync(process.execPath, node);
  expect(readNodeRuntimes(cwd, env).gate.version).toBe(process.version);

  const { set, probes } = nodeScript();
  set("unreadable version");
  withNodeRuntimeObservations(() => {
    expect(readNodeRuntimes(cwd).gate.version).toBe("unknown");
    expect(readNodeRuntimes(cwd).gate.version).toBe("unknown");
  });
  expect(readFileSync(probes, "utf8")).toBe("probe\n");
});

test("a stored gate verdict and a tip verdict and a replayed row of another gate runtime are measured again", async () => {
  const { set } = nodeScript();
  const log = join(makeTestTempDir("runtime-gate-log-"), "calls");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const lint = `printf 'lint\\n' >> ${shq(log)}`;
  const commands = { lint };
  const baseline = { commands: { lint: { exitCode: 0, fingerprints: [] } } };

  const repo = makeRepo();
  const cfg = loadConfig(repo);
  const baseRef = await gitHead(repo);
  const task = { ...T("T1"), status: "pending", gates: ["lint"] } as Parameters<typeof runGates>[0];
  const ctx = {
    worktree: repo, baseRef, commands, baseline, cfg, author, channels: [], adapters: [],
    result: { ok: true, summary: "", deviations: [], raw: "" },
  };
  const battery = () => runGates(task, ctx);
  await battery();
  expect((await battery()).results[0]?.meta?.reused).toBe(true);
  set(after);
  expect((await battery()).results[0]?.meta?.reused).not.toBe(true);
  expect(calls()).toEqual(["lint", "lint"]);

  // Even an older record placed at the current key cannot answer without the gate stamp.
  const id = await computeVerificationIdentity({ worktree: repo, gate: "lint", command: lint, baseline });
  expect(id).toBeDefined();
  const store = getVerdictStore(resolveStateDir(repo));
  const stored = join(store.dir, `verdict-${verificationIdentityKey(id!)}.json`);
  const legacy = JSON.parse(readFileSync(stored, "utf8"));
  delete legacy.identity.envParts.gateNodeVersion;
  writeFileSync(stored, JSON.stringify(legacy));
  expect((await battery()).results[0]?.meta?.reused).not.toBe(true);
  expect(calls()).toHaveLength(3);

  const tipJournal = Journal.create(repo, "run-node-tip");
  const tip = () => verifyIntegrationTipCached(repo, commands, tipJournal);
  await tip();
  await tip();
  expect(tipJournal.read().filter(e => e.event === "tip-verify-cached")).toHaveLength(1);
  expect(calls()).toHaveLength(4);
  set(before);
  await tip();
  expect(tipJournal.read().filter(e => e.event === "tip-verify-cached")).toHaveLength(1);
  expect(calls()).toHaveLength(5);
  expect(tipJournal.read().filter(e => e.event === "tip-verify").at(-1)?.data.tipEnvironment)
    .toMatchObject({ parts: { gateNodeVersion: before } });

  for (const recorded of [before, undefined, after]) {
    const f = setupRepo([T("T1", { files: ["work.txt"], gates: ["lint", "build", "test", "evidence", "scope"] })], {}, stringify({ gates: { test: "true", lint:
      `case "$PWD" in *--T1) ${lint} ;; esac` } }));
    const runId = "run-node-replay";
    const journal = Journal.create(f.repo, runId);
    const base = await gitHead(f.repo);
    const branch = integrationBranch(loadConfig(f.repo), runId);
    await ensureIntegration(f.repo, branch, base);
    const wt = await new SubprocessDriver().worktree(f.repo, `${branch}--T1`, base);
    await shGitOk("echo work > work.txt && git add work.txt && git commit --no-gpg-sign -m work", wt);
    journal.append("run-start", undefined, { baseRef: base, branch, graphDefinitionHash: graphDefinitionHash(loadGraph(f.repo)) });
    journal.append("task-dispatch", "T1", { assignment: author, attempt: 0, retryMode: "fresh" });
    journal.append("worker-result", "T1", { ok: true, summary: "work", deviations: [], finished: true, exitCode: 0, attempt: 0 });
    journal.phaseStart("T1", "gates");
    const commit = await gitHead(wt);
    for (const gate of ["build", "test", "lint"]) {
      journal.append("gate-result", "T1", { gate, pass: true, details: "exit 0", commit, attempt: 0,
        ...(gate === "test" ? { fullSuite: true } : {}),
        verification: verificationProtocol(process.env, wt),
        ...(recorded === undefined ? {} : { nodeVersions: { daemon: process.version, gate: recorded } }),
      });
    }
    writeFileSync(join(journal.dir, "baseline.json"), JSON.stringify(baseline));
    set(after);
    const count = calls().length;
    await runDaemon(f.repo, { runId, resume: true, adapters: [f.fake] });
    const events = journal.read();
    expect(events.some(e => e.event === "gate-reused" && e.data.gate === "lint")).toBe(recorded === after);
    expect(calls()).toHaveLength(count + (recorded === after ? 0 : 1));
  }
}, 120_000);
