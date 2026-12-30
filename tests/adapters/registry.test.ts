import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execSync } from "node:child_process";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { codex } from "../../src/adapters/codex.js";
import { cursorAgent } from "../../src/adapters/cursor-agent.js";
import { FakeAdapter } from "../../src/adapters/fake.js";
import { grok } from "../../src/adapters/grok.js";
import { kimi } from "../../src/adapters/kimi.js";
import { opencode } from "../../src/adapters/opencode.js";
import { pi } from "../../src/adapters/pi.js";
import { qwen } from "../../src/adapters/qwen.js";
import * as registry from "../../src/adapters/registry.js";
import { discoverChannels, flagDriftWarnings, missingDeclaredFlags, modelAuthExclusions, probeAll, probeModels, readDoctor, writeDoctor } from "../../src/adapters/registry.js";
import { modelLints } from "../../src/adapters/model-lints.js";
import { DEFAULT_CONFIG, loadConfig } from "../../src/config/config.js";
import { channelsFromConfig, modelAuthed, shq, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { plan } from "../../src/cli/commands/plan.js";
import { saveGraph } from "../../src/graph/graph.js";
import { validateGraph } from "../../src/graph/schema.js";
import { isAgentEnv } from "../../src/drivers/agent-env.js";
import * as diskSpace from "../../src/run/disk-space.js";
import { slotRow } from "../../src/run/slots.js";
import { makeRepo } from "../helpers/tmprepo.js";

const stub = (id: string) =>
  ({ id, vendor: "x", probe: async () => ({ installed: true, authed: true, models: [] }) }) as unknown as WorkerAdapter;

const QWEN_PROBE_CAPTURE_DIR = join(import.meta.dirname, "../../.planning/assessments/2026-09-03-qwen-cli-probe");

// Pinned at v1.34 T3 (re-pinned v1.92: trust n/a roster + counted attention section; re-pinned for
// queue rows 196 and 197: the host and locale rows beside herdr, under a fixed environment; queue row 340, D-2180: the
// herdr-app runtime row, unselected and absent here, so never probed; v2.44.0: the concurrency row, which names this machine's
// cores): non-TTY
// doctor stdout must stay byte-identical when probe progress is stderr-only.
const NON_TTY_DOCTOR_PIN = `tickmarkr doctor — capability matrix:
  ✓ claude-code    installed
  ✓ codex          installed
  ✓ cursor-agent   installed
  ✓ opencode       installed
  ✓ pi             installed
  ✗ herdr          not detected — subprocess driver will be used
  ✓ host           no herdr, Herdr app, Orca or Rex host — seats run headless on the subprocess driver with no daemon board
  ${slotRow(3).verdict === "pass" ? "✓" : "!"} concurrency    ${slotRow(3).detail}
  ✓ disk           4096 MiB free, 0 bytes reclaimable (estimate)
  ✓ locale         LANG=en_US.UTF-8
workspace trust:
  = n/a (5): claude-code, codex, cursor-agent, opencode, pi
execution runtime:
  ✗ orca           CLI not installed
  ✗ herdr-app      hc not installed — herdr-app not selected here
attention (8):
  ! claude-code: no model-list surface — seeds stamped 2026-07-09; verify manually
  ! codex: no model-list surface — seeds stamped 2026-07-09; verify manually
  ! cursor-agent: no model-list surface — seeds stamped 2026-07-09; verify manually
  ! opencode: no model-list surface — seeds stamped 2026-07-09; verify manually
  ! pi: no model-list surface — seeds stamped 2026-07-09; verify manually
  ! routing seed names dead adapter 'cursor-agent' for shape 'implement' — no declared preference overrides it
  ! routing seed names dead adapter 'codex' for shape 'implement' — no declared preference overrides it
  ! routing seed names dead adapter 'opencode' for shape 'tests' — no declared preference overrides it
model status:
  claude-code
    fable    frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
    opus     frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
    sonnet   mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
    haiku    cheap    unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
  codex
    gpt-6-astra   frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
    gpt-6-sol     frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
    gpt-6-luna    cheap    unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
    gpt-5.6-sol   frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
    gpt-5.6-terra mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
    gpt-5.6-luna  cheap    unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#1
  cursor-agent
    composer-2.5      mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#0
    composer-2.5-fast cheap    unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#0
    claude-fable-5-1  frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#0
    gemini-3.8-flash  mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=implement#0
  opencode
    zai-coding-plan/glm-5.2 mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=tests#0
  pi
    zai/glm-5.2       mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
    zai/glm-5.3       frontier unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
    zai/glm-5.3-flash mid      unauthed: headless probe unavailable (2026-07-15)  denied=—  prefer=—
wrote .tickmarkr/doctor.json`;

// Intercept only the hang sentinel so probeModels timeout path is zero-token and fast; real sh for everything else.
vi.mock("../../src/run/git.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/run/git.js")>();
  return {
    ...actual,
    sh: vi.fn((cmd: string, cwd: string, timeoutMs?: number) => {
      if (typeof cmd === "string" && cmd.includes("__PROBE_TIMEOUT__")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "", timedOut: true });
      }
      return actual.sh(cmd, cwd, timeoutMs);
    }),
  };
});

describe("doctor cache hardening", () => {
  test("a corrupt doctor.json is tolerated and triggers a re-probe instead of a crash", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-corrupt-doctor-"));
    mkdirSync(join(repo, ".tickmarkr"));
    writeFileSync(join(repo, ".tickmarkr", "doctor.json"), "{");
    writeFileSync(join(repo, "fake.json"), JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(join(repo, "fake.json"));

    const health = await probeAll([fake]);
    expect(readDoctor(repo)).toBeNull();
    expect(health.fake.installed).toBe(true);
  });

  test("doctor.json writes land via tmp-plus-rename", () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-atomic-doctor-"));
    writeDoctor(repo, { fake: { installed: true, authed: true, models: [] } });
    expect(readDoctor(repo)?.fake.installed).toBe(true);
    expect(existsSync(join(repo, ".tickmarkr", "doctor.json.tmp"))).toBe(false);
  });
});

describe("model auth probes", () => {
  test("per-model verdicts are recorded in the configured model order, not in probe completion order", async () => {
    // Queue row 430: two probes run at once, so the slower first model used to land after the second and
    // doctor.json changed bytes between two runs with the same verdicts.
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-order-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    // Sequenced, not timed: the first model's probe cannot exit before the second model's verdict is stored.
    const stored = join(repo, "quick-stored");
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      // bounded at 5 s: if the quick probe itself fails to run, this ends and the control below reds, with no hang
      model === "fake-slow" ? `i=0; until [ -e ${shq(stored)} ] || [ $i -ge 100 ]; do sleep 0.05; i=$((i+1)); done; printf OK` : "printf OK");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-slow": "mid", "fake-quick": "cheap" } };
    const health = await probeAll([fake]);
    const finished: string[] = [];

    await probeModels(cfg, repo, [fake], health, (_adapter, model) => {
      finished.push(model);
      if (model === "fake-quick") writeFileSync(stored, "");
    });

    // control: the quick model did finish first, so completion order is the other order
    expect(finished).toEqual(["fake-quick", "fake-slow"]);
    expect(Object.keys(health.fake.modelAuth ?? {})).toEqual(["fake-slow", "fake-quick"]);
  });

  test("probes only classified fake models and records the per-model verdict", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-probe-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const calls: string[] = [];
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) => {
      calls.push(model);
      return model === "fake-denied" ? "printf 'HTTP 403: auth denied'; exit 1" : "printf OK";
    });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-1": "mid", "fake-denied": "cheap" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    // v1.52 T4 / OBS-72: the failing model is probed twice — once concurrent, once serial.
    expect(calls).toEqual(["fake-1", "fake-denied", "fake-denied"]);
    expect(calls).not.toContain("fake-2");
    expect(health.fake.modelAuth).toMatchObject({
      "fake-1": { authed: true },
      "fake-denied": { authed: false, reason: "HTTP 403: auth denied" },
    });
    expect(health.fake.modelAuth?.["fake-denied"].probedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // OBS-150 regression. Verbatim reason captured from .tickmarkr/doctor.json on 2026-07-24, when a HEALTHY
  // codex:gpt-5.6-sol probe (replies "OK", exit 0) was marked unauthed: the bare 4xx alternative matched
  // "485" inside the token footer "tokens used 26,485". Any comma-grouped number whose last group starts
  // with 4 hit this — a fleet-wide dice roll, not a sol defect. If this string is ever classified as an
  // auth failure again, the digit-group guard in LABELLED_4XX_RE has regressed.
  const SOL_TOKEN_FOOTER = "SessionStart hook: SessionStart hook: SessionStart Completed hook: SessionStart Completed hook: SessionStart Completed hook: UserPromptSubmit hook: UserPromptSubmit Completed codex OK hook: Stop hook: Stop Completed tokens used 26,485 OK";

  test("reads a comma-grouped token footer as healthy but a bare 4xx code as an auth failure (OBS-150)", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-footer-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      model === "fake-4xx" ? "printf '%s' 'HTTP 403 Forbidden.'" : `printf '%s' ${JSON.stringify(SOL_TOKEN_FOOTER)}`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-footer": "mid", "fake-4xx": "cheap" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(health.fake.modelAuth).toMatchObject({
      "fake-footer": { authed: true },
      "fake-4xx": { authed: false, reason: "HTTP 403 Forbidden." },
    });
  });

  test("retries a timed-out probe once when its retry succeeds", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-retry-success-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    let calls = 0;
    vi.spyOn(fake, "headlessCommand").mockImplementation(() => ++calls === 1 ? "echo __PROBE_TIMEOUT__; sleep 999" : "printf OK");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-flaky": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(calls).toBe(2);
    expect(health.fake.modelAuth?.["fake-flaky"].authed).toBe(true);
  });

  test("records a double-timeout after retrying once", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-timeout-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const command = vi.spyOn(fake, "headlessCommand").mockReturnValue("echo __PROBE_TIMEOUT__; sleep 999");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-hang": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(command).toHaveBeenCalledTimes(2);
    expect(health.fake.modelAuth?.["fake-hang"]).toMatchObject({
      authed: false,
      reason: "probe timed out twice (60000ms)",
    });
  });

  // v1.21 T2 rule, retitled to the v1.52 T4 criterion — behavior unchanged.
  test("a repeat timeout still skips the retry per the prior-timeout rule", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-repeat-timeout-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const command = vi.spyOn(fake, "headlessCommand").mockReturnValue("echo __PROBE_TIMEOUT__; sleep 999");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-dead": "mid" } };
    const health = await probeAll([fake]);
    writeDoctor(repo, {
      fake: { installed: true, authed: true, models: [], modelAuth: { "fake-dead": { authed: false, reason: "probe timed out twice (30000ms)", probedAt: "2026-07-01T00:00:00.000Z" } } },
    });

    await probeModels(cfg, repo, [fake], health);

    expect(command).toHaveBeenCalledTimes(1);
    expect(health.fake.modelAuth?.["fake-dead"]).toMatchObject({
      authed: false,
      reason: "probe timed out (repeat — retry skipped) (60000ms)",
    });
  });

  test("T2: still retries once when the prior doctor.json verdict was authed, not a timeout", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-prior-authed-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const command = vi.spyOn(fake, "headlessCommand").mockReturnValue("echo __PROBE_TIMEOUT__; sleep 999");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-flake": "mid" } };
    const health = await probeAll([fake]);
    writeDoctor(repo, {
      fake: { installed: true, authed: true, models: [], modelAuth: { "fake-flake": { authed: true, probedAt: "2026-07-01T00:00:00.000Z" } } },
    });

    await probeModels(cfg, repo, [fake], health);

    expect(command).toHaveBeenCalledTimes(2);
    expect(health.fake.modelAuth?.["fake-flake"]).toMatchObject({
      authed: false,
      reason: "probe timed out twice (60000ms)",
    });
  });

  test("T2: with no prior doctor.json, a timing-out probe still retries once", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-no-prior-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const command = vi.spyOn(fake, "headlessCommand").mockReturnValue("echo __PROBE_TIMEOUT__; sleep 999");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-first": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(command).toHaveBeenCalledTimes(2);
    expect(health.fake.modelAuth?.["fake-first"]).toMatchObject({
      authed: false,
      reason: "probe timed out twice (60000ms)",
    });
  });

  test("test: a model probe whose retry exits nonzero showing EMFILE in its output records probeError EMFILE keeping authed true when the prior doctor verdict was authed or authed false when no prior verdict exists whereas the shipped probe that records authed false naming the errno as its reason fails", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-probe-error-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake: WorkerAdapter = new FakeAdapter(script);
    fake.probeConcurrency = 1;
    const calls = new Map<string, number>();
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) => {
      calls.set(model, (calls.get(model) ?? 0) + 1);
      return calls.get(model) === 1 ? "printf transient; exit 1" : "printf 'node: Error: spawn EMFILE'; exit 1";
    });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-prior": "mid", "fake-none": "cheap" } };
    const health = await probeAll([fake]);
    writeDoctor(repo, {
      fake: { installed: true, authed: true, models: [], modelAuth: { "fake-prior": { authed: true, probedAt: "2026-07-01T00:00:00.000Z" } } },
    });

    await probeModels(cfg, repo, [fake], health);

    const prior = health.fake.modelAuth!["fake-prior"];
    const none = health.fake.modelAuth!["fake-none"];
    expect(prior).toMatchObject({ authed: true, probeError: "EMFILE" });
    expect(none).toMatchObject({ authed: false, probeError: "EMFILE" });
    expect("reason" in prior).toBe(false);
    expect("reason" in none).toBe(false);
  });

  test("T2: caps per-adapter probe concurrency at 2", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-concurrency-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    let inflight = 0;
    let maxInflight = 0;
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) => `printf ${model}`);
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    shMock.mockImplementation(async (_cmd: string, _cwd: string, _timeoutMs?: number) => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 20));
      inflight--;
      return { code: 0, stdout: "OK", stderr: "", timedOut: false };
    });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { m1: "mid", m2: "mid", m3: "mid", m4: "mid", m5: "mid" } };
    const health = await probeAll([fake]);

    try {
      await probeModels(cfg, repo, [fake], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }

    expect(maxInflight).toBeLessThanOrEqual(2);
    expect(Object.keys(health.fake.modelAuth ?? {})).toHaveLength(5);
  });

  // v1.52 T4 / OBS-72: a "conclusive" failure inside the concurrent batch may be adapter
  // self-contention — every first-pass failure now earns exactly one serial re-probe, and only the
  // retry's outcome is stored (supersedes the v1.21 "does not retry a conclusive auth failure" rule).
  test("a probe that fails in the concurrent batch retries once serially before its verdict is stored", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-serial-retry-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    let calls = 0;
    vi.spyOn(fake, "headlessCommand").mockImplementation(() =>
      ++calls === 1 ? "printf 'transient contention error'; exit 1" : "printf 'HTTP 403: auth denied'; exit 1");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-flap": "mid" } };
    const health = await probeAll([fake]);
    const stored: string[] = [];

    await probeModels(cfg, repo, [fake], health, (_adapter, model) => stored.push(model));

    expect(calls).toBe(2);
    // one verdict, stored after the retry — never one per attempt
    expect(stored).toEqual(["fake-flap"]);
    expect(health.fake.modelAuth?.["fake-flap"]).toMatchObject({ authed: false, reason: "HTTP 403: auth denied" });
  });

  test("a probe that succeeds on the serial retry is recorded authed", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-serial-retry-ok-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    let calls = 0;
    vi.spyOn(fake, "headlessCommand").mockImplementation(() =>
      ++calls === 1 ? "printf 'HTTP 403: auth denied'; exit 1" : "printf OK");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-contended": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(calls).toBe(2);
    expect(health.fake.modelAuth?.["fake-contended"].authed).toBe(true);
  });

  test("the serial retry runs with one probe in flight", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-serial-retry-flight-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) => `probe ${model}`);
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    const attempts = new Map<string, number>();
    let inflight = 0;
    let firstPassDone = 0;
    let retryMaxInflight = 0;
    let retryStartedBeforeDrain = false;
    shMock.mockImplementation(async (cmd: string) => {
      const model = String(cmd).split(" ").pop() ?? "";
      const n = (attempts.get(model) ?? 0) + 1;
      attempts.set(model, n);
      inflight++;
      if (n === 2) {
        retryMaxInflight = Math.max(retryMaxInflight, inflight);
        if (firstPassDone < 4) retryStartedBeforeDrain = true;
      }
      await new Promise((r) => setTimeout(r, 10));
      inflight--;
      if (n === 1) firstPassDone++;
      return { code: 1, stdout: "contention", stderr: "", timedOut: false };
    });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { m1: "mid", m2: "mid", m3: "mid", m4: "mid" } };
    const health = await probeAll([fake]);

    try {
      await probeModels(cfg, repo, [fake], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }

    expect([...attempts.values()]).toEqual([2, 2, 2, 2]);
    expect(retryMaxInflight).toBe(1);
    expect(retryStartedBeforeDrain).toBe(false);
  });

  // The public export omits the private assessment record; the private suite must replay its bytes in place.
  test.skipIf(!existsSync(QWEN_PROBE_CAPTURE_DIR))("test: a model probe whose adapter parse classifies the replayed unknown-model capture as startup-failure records the decoded API error naming 401 and Invalid API-key as its reason while an adapter whose parse yields no startup failure keeps the generic tail whereas a probe that records the event stream tail for the decoded case fails", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-qwen-probe-reason-"));
    const parsedQwen: WorkerAdapter = { ...qwen, id: "probe-qwen", channels: () => [{ adapter: "probe-qwen", vendor: "alibaba", model: "qwen-unknown", channel: "api", tier: "mid" }] };
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers["probe-qwen"] = { vendor: "alibaba", channel: "api", models: { "qwen-unknown": "mid" } };
    const health: Record<string, AuthHealth> = { "probe-qwen": { installed: true, authed: true, models: [] } };
    const capture = readFileSync(
      join(QWEN_PROBE_CAPTURE_DIR, "unknown-model-live.stdout"),
      "utf8",
    );
    const capturedEvents = JSON.parse(capture) as Array<Record<string, unknown>>;
    expect(capturedEvents.map((event) => event.type)).toEqual(["system", "assistant", "result"]);
    expect(capturedEvents.at(-1)).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      stats: { models: { "tickmarkr-probe-no-such-model": { api: { totalErrors: 1 } } } },
    });
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    shMock.mockResolvedValue({ code: 0, stdout: capture, stderr: "", timedOut: false });
    try {
      await probeModels(cfg, repo, [parsedQwen], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }
    const reason = health["probe-qwen"].modelAuth?.["qwen-unknown"].reason;
    expect(reason).toContain("401");
    expect(reason).toContain("Invalid API-key");
    expect(reason).not.toContain("assistant");

    const generic = stub("generic");
    generic.headlessCommand = () => "generic";
    generic.interactiveCommand = () => null;
    generic.invoke = () => ({ command: "generic" });
    generic.parse = () => ({ ok: false, summary: "no trailer", deviations: [], raw: capture });
    generic.channels = () => [{ adapter: "generic", vendor: "x", model: "m", channel: "api", tier: "mid" }];
    const genericCfg = structuredClone(DEFAULT_CONFIG);
    genericCfg.tiers.generic = { vendor: "x", channel: "api", models: { m: "mid" } };
    const genericHealth: Record<string, AuthHealth> = { generic: { installed: true, authed: true, models: [] } };
    shMock.mockResolvedValue({ code: 1, stdout: capture, stderr: "", timedOut: false });
    try {
      await probeModels(genericCfg, repo, [generic], genericHealth);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }
    const genericReason = genericHealth.generic.modelAuth?.m.reason;
    expect(genericReason).toContain('"skills":{"totalCalls":0');
    expect(genericReason).not.toContain("Invalid API-key");
  });

  test("a stored failure reason carries the tail of the probe output", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-reason-tail-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const long = `HEAD-MARKER ${"x".repeat(300)} tail-error: not inside a trusted directory`;
    vi.spyOn(fake, "headlessCommand").mockReturnValue(`printf %s "${long}"; exit 1`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-tail": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    const reason = health.fake.modelAuth?.["fake-tail"].reason;
    expect(reason?.endsWith("tail-error: not inside a trusted directory")).toBe(true);
    expect(reason).not.toContain("HEAD-MARKER");
    // v1.55 T3: word-boundary trim means at most the cap, no longer exactly it.
    expect(reason!.length).toBeLessThanOrEqual(240);
  });

  test("a probe failure reason longer than the cap starts at a word boundary", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-reason-boundary-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    // 11-char cycle: the raw 240-char tail slice deterministically lands mid-word.
    const long = `${"abcdefghij ".repeat(40)}tail-error: quota exhausted`;
    vi.spyOn(fake, "headlessCommand").mockReturnValue(`printf %s "${long}"; exit 1`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-boundary": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    const reason = health.fake.modelAuth?.["fake-boundary"].reason;
    expect(reason!.length).toBeLessThanOrEqual(240);
    expect(reason!.endsWith("tail-error: quota exhausted")).toBe(true);
    // the reason is an untouched suffix of the output that opens on a fresh word
    expect(long.endsWith(reason!)).toBe(true);
    expect(long[long.length - reason!.length - 1]).toBe(" ");
    expect(reason!.startsWith("abcdefghij ")).toBe(true);
  });

  test("a short probe failure reason is stored unchanged", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-reason-short-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const short = "HTTP 403: auth denied for model grok-composer";
    vi.spyOn(fake, "headlessCommand").mockReturnValue(`printf %s "${short}"; exit 1`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-short": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(health.fake.modelAuth?.["fake-short"].reason).toBe(short);
  });

  test("codex model probes run with concurrency one", async () => {
    // the codex adapter declares it...
    expect(codex.probeConcurrency).toBe(1);
    // ...and the registry honors an adapter-declared cap over the default of 2.
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-probe-conc-one-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake: WorkerAdapter = new FakeAdapter(script);
    fake.probeConcurrency = 1;
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) => `printf ${model}`);
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    let inflight = 0;
    let maxInflight = 0;
    shMock.mockImplementation(async () => {
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((r) => setTimeout(r, 10));
      inflight--;
      return { code: 0, stdout: "OK", stderr: "", timedOut: false };
    });
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { m1: "mid", m2: "mid", m3: "mid" } };
    const health = await probeAll([fake]);

    try {
      await probeModels(cfg, repo, [fake], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }

    expect(maxInflight).toBe(1);
    expect(Object.keys(health.fake.modelAuth ?? {})).toHaveLength(3);
  });

  test("requires a verdict by default but can retain pre-probe compatibility", () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-legacy-"));
    mkdirSync(join(repo, ".tickmarkr"));
    writeFileSync(join(repo, ".tickmarkr", "doctor.json"), JSON.stringify({ fake: { installed: true, authed: true, models: [] } }));

    expect(modelAuthed(readDoctor(repo)?.fake, "fake-1")).toBe(false);
    expect(modelAuthed(readDoctor(repo)?.fake, "fake-1", true)).toBe(true);
  });

  // v1.27 T2: bare "auth" substrings are not failures; exit 0 so only LABELLED_4XX_RE / AUTH_WORDS_RE can mark unauthed.
  test("benign auth substrings do not produce a failure verdict", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-benign-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const benign: Record<string, string> = {
      "oauth-ok": "OAuth token ok",
      authored: "authored by",
      "auth-mode": "provider: openai auth mode chatgpt",
    };
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      `printf ${JSON.stringify(benign[model] ?? "OK")}`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = {
      vendor: "fake",
      channel: "sub",
      models: Object.fromEntries(Object.keys(benign).map((m) => [m, "mid" as const])),
    };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    for (const model of Object.keys(benign)) {
      expect(health.fake.modelAuth?.[model], model).toMatchObject({ authed: true });
    }
  });

  // Queue row 20 (D-1148 (1)): the closed probe-output table — exit 0 unless the row says otherwise; healthy = authed.
  test.each([
    ["P1 a healthy reply whose telemetry carries a 4xx-looking duration stays authed", `OK {"type":"result","totalGenerationDurationMs":438,"durationMs":429}`, 0, true],
    ["P2 a comma-grouped token footer stays authed", "OK tokens used 26,485", 0, true],
    ["P3 a bare 4xx with no status label stays authed", "OK 401", 0, true],
    ["P4 an HTTP/1.1 status line with a 4xx fails", "HTTP/1.1 403", 0, false],
    ["P5 a status code phrase with a 4xx fails", "Request failed with status code 401", 0, false],
    ["P6 a JSON status field with a 4xx fails", `{"error":{"status":401,"message":"invalid api key"}}`, 0, false],
    ["P7 an error label with a 4xx fails", "API Error: 401 bad credentials", 0, false],
    ["P8 an HTTP 429 fails", "HTTP 429", 0, false],
    ["P9 a rate-limit sentence fails as quota", "rate limit exceeded, retry later", 0, false],
    ["P10 a nonzero exit fails whatever it printed", "OK", 1, false],
    ["P11 a JSON statusCode field with a 4xx fails", `{"statusCode":403}`, 0, false],
    ["P12 a code label with a 4xx fails", "code: 403", 0, false],
    ["P13 an unlabelled 429 Too Many Requests still fails on its phrase", "429 Too Many Requests", 0, false],
    ["P14 a too-many-requests sentence without a number fails as quota", "Too Many Requests, slow down", 0, false],
    ["P15 a label glued to a 4xx-looking number stays authed", "status401", 0, true],
    ["P16 a labelled number longer than three digits stays authed", "status 4010", 0, true],
    ["P17 a labelled 4xx with a decimal tail stays authed", "status 401.5", 0, true],
    ["P18 a labelled 4xx with a digit-group tail stays authed", "status 401,000", 0, true],
    ["P19 a camel-case httpStatus field with a 4xx fails", `{"httpStatus":401}`, 0, false],
    ["P20 an errorCode label with a 4xx fails", "errorCode: 401", 0, false],
    ["P21 a snake-case http_status label with a 4xx fails", "http_status=403", 0, false],
    ["P22 a 4xx after code inside the word unicode stays authed", `OK {"unicode":401}`, 0, true],
    ["P23 a 4xx after code inside the word barcode stays authed", `OK {"barcode":438}`, 0, true],
    ["P24 a 4xx after error inside the word standardError stays authed", `OK {"standardError":401}`, 0, true],
    ["P25 a 4xx after code inside the word zipCode stays authed", "OK zipCode: 401", 0, true],
    ["P26 a 4xx after code inside the token foo_code stays authed", "OK foo_code=401", 0, true],
    ["P27 an AWS httpStatusCode field with a 4xx fails", `{"$metadata":{"httpStatusCode":403}}`, 0, false],
    ["P28 a 4xx after status run into an accented letter stays authed", "OK \u00e9status:401", 0, true],
    ["P29 a 4xx after status run into a combining accent stays authed", "OK e\u0301status:401", 0, true],
    ["P30 a 4xx after code run into an Arabic-Indic digit stays authed", "OK \u0663code:401", 0, true],
    ["P31 a 4xx after error run into a Greek letter stays authed", "OK \u03a9error: 401", 0, true],
    ["P32 a status label after a typographic quote with a 4xx fails", "\u201cstatus: 401\u201d", 0, false],
    ["P33 a code label after an em dash with a 4xx fails", "\u2014code: 403", 0, false],
    ["P34 unauthorised spelled with a long s stays authed as at the base", "unauthori\u017fed", 0, true],
    ["P35 access denied spelled with a long s stays authed as at the base", "acce\u017fs denied", 0, true],
    ["P36 credits exhausted spelled with long s stays authed as at the base", "credit\u017f exhau\u017fted", 0, true],
  ] as const)("the model probe classifies output row %s", async (_row, output, exit, authed) => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-probe-table-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockImplementation(() => `printf '%s' ${shq(output)}; exit ${exit}`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-row": "mid" } };
    const health = await probeAll([fake]);
    await probeModels(cfg, repo, [fake], health);
    expect(health.fake.modelAuth?.["fake-row"]?.authed).toBe(authed);
  });

  test("conclusive auth-failure strings still produce failure verdicts", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-fail-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    const failing: Record<string, string> = {
      "code-401": "Error: 401",
      unauthorized: "unauthorized",
      "authn-failed": "authentication failed",
      "credit-out": "credit exhausted",
    };
    // exit 0: only LABELLED_4XX_RE / AUTH_WORDS_RE (not nonzero exit) may mark unauthed
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      `printf ${JSON.stringify(failing[model] ?? "OK")}`);
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = {
      vendor: "fake",
      channel: "sub",
      models: Object.fromEntries(Object.keys(failing).map((m) => [m, "mid" as const])),
    };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    for (const [model, text] of Object.entries(failing)) {
      expect(health.fake.modelAuth?.[model]?.authed, model).toBe(false);
      expect(health.fake.modelAuth?.[model]?.reason, model).toContain(text);
    }
  });

  test("test: a probe that fails on an auth denial without an errno still records authed false without probeError so the errno state cannot launder a real 403 whereas a classifier that reads every nonzero exit as a probe error fails", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-denial-not-probe-error-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    let calls = 0;
    vi.spyOn(fake, "headlessCommand").mockImplementation(() =>
      ++calls === 1 ? "printf transient; exit 1" : "printf 'HTTP 403 Forbidden'; exit 1");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-403": "mid" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    expect(health.fake.modelAuth?.["fake-403"]).toMatchObject({ authed: false, reason: "HTTP 403 Forbidden" });
    expect(health.fake.modelAuth?.["fake-403"].probeError).toBeUndefined();
  });
});

describe("model auth discovery", () => {
  const adapter = {
    id: "fake",
    channels: () => [{ adapter: "fake", vendor: "fake", model: "fake-1", channel: "sub" as const, tier: "mid" as const }],
  } as unknown as WorkerAdapter;

  test("excludes a model without a verdict and tells the operator to run doctor", () => {
    const health = { fake: { installed: true, authed: true, models: [] } };

    expect(discoverChannels(DEFAULT_CONFIG, [adapter], health)).toEqual([]);
    expect(modelAuthExclusions(DEFAULT_CONFIG, [adapter], health)).toEqual([
      { key: "fake:fake-1", adapter: "fake", reason: "no model auth verdict — run tickmarkr doctor --probe", probedAt: "not recorded" },
    ]);
  });

  test("allows legacy unknown models only when configured", () => {
    const legacyCfg = structuredClone(DEFAULT_CONFIG);
    legacyCfg.routing.allowUnverifiedModels = true;
    const health = { fake: { installed: true, authed: true, models: [] } };

    expect(discoverChannels(legacyCfg, [adapter], health).map((c) => c.model)).toEqual(["fake-1"]);
  });

  test("keeps an explicitly unauthed model excluded in either mode", () => {
    const legacyCfg = structuredClone(DEFAULT_CONFIG);
    legacyCfg.routing.allowUnverifiedModels = true;
    const health = {
      fake: {
        installed: true,
        authed: true,
        models: [],
        modelAuth: { "fake-1": { authed: false, reason: "HTTP 403", probedAt: "2026-07-16T00:00:00.000Z" } },
      },
    };

    expect(discoverChannels(DEFAULT_CONFIG, [adapter], health)).toEqual([]);
    expect(discoverChannels(legacyCfg, [adapter], health)).toEqual([]);
  });

  test("test: modelAuthExclusions names a probe-error exclusion as probe-error carrying the errno rather than the unauthed reason so discoverChannels keeps a channel whose last known authed verdict survived a probe error whereas a matrix that drops that channel from the pools fails", () => {
    const multi = {
      id: "fake",
      channels: () => [
        { adapter: "fake", vendor: "fake", model: "fake-keep", channel: "sub" as const, tier: "mid" as const },
        { adapter: "fake", vendor: "fake", model: "fake-drop", channel: "sub" as const, tier: "mid" as const },
      ],
    } as unknown as WorkerAdapter;
    const health = {
      fake: {
        installed: true,
        authed: true,
        models: [],
        modelAuth: {
          "fake-keep": { authed: true, probeError: "EMFILE" as const, probedAt: "2026-07-16T00:00:00.000Z" },
          "fake-drop": { authed: false, probeError: "ENOSPC" as const, probedAt: "2026-07-16T00:00:00.000Z" },
        },
      },
    };

    expect(discoverChannels(DEFAULT_CONFIG, [multi], health).map((c) => c.model)).toEqual(["fake-keep"]);
    expect(modelAuthExclusions(DEFAULT_CONFIG, [multi], health)).toEqual([
      { key: "fake:fake-drop", adapter: "fake", reason: "probe-error (ENOSPC)", probedAt: "2026-07-16T00:00:00.000Z" },
    ]);
  });
});

describe("v1.34 T3 probe progress", () => {
  afterEach(() => vi.useRealTimers());

  test("doctor.json model verdicts carry a durationMs field", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-duration-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      model === "fake-denied" ? "printf 'HTTP 403: auth denied'; exit 1" : "printf OK",
    );
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-1": "mid", "fake-denied": "cheap" } };
    const health = await probeAll([fake]);

    await probeModels(cfg, repo, [fake], health);

    for (const model of ["fake-1", "fake-denied"]) {
      const verdict = health.fake.modelAuth?.[model];
      assert(verdict && "durationMs" in verdict, model);
      expect(verdict.durationMs, model).toEqual(expect.any(Number));
      expect(verdict.durationMs, model).toBeGreaterThanOrEqual(0);
    }
  });

  const fixedDoctorReport = async (check?: (out: string, repo: string, adapters: WorkerAdapter[]) => Promise<void>) => {
    // Hold the host, disk and locale inputs constant for the complete stdout comparison.
    for (const key of ["HERDR_ENV", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "TERM_PROGRAM", "ORCA_TERMINAL_HANDLE", "TICKMARKR_PI_ROAM", "TICKMARKR_MIN_FREE_MIB", "CLAUDE_CODE_ENTRYPOINT", "LC_ALL", "LC_CTYPE"]) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv("LANG", "en_US.UTF-8");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    const repo = makeRepo({ "keep.txt": "x" });
    mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
    writeFileSync(join(repo, ".tickmarkr", "config.yaml"), "");
    const stderrTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const pathPrev = process.env.PATH;
    const emptyPath = mkdtempSync(join(tmpdir(), "tickmarkr-pin-path-"));
    try {
      const git = execSync("which git", { encoding: "utf8" }).trim();
      process.env.PATH = `${emptyPath}:${dirname(git)}`;
    } catch {
      process.env.PATH = emptyPath;
    }
    const space = vi.spyOn(diskSpace, "availableMiB").mockReturnValue(4096);
    const stderrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: false });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    try {
      const adapters = ["claude-code", "codex", "cursor-agent", "opencode", "pi"].map(stub);
      const out = await doctor(["--"], repo, adapters);
      const [matrix, permissions] = out.split("\nseat permissions:\n");
      const footerAt = permissions.indexOf("\nwrote ");
      expect(matrix + permissions.slice(footerAt)).toBe(NON_TTY_DOCTOR_PIN);
      const permissionRows = permissions.slice(0, footerAt).split("\n");
      expect(permissionRows).toHaveLength(50);
      expect(permissionRows).toContain("  codex worker resume permissions: unconfined (no probe for this launch mode)");
      const stderr = stderrSpy.mock.calls.map((c) => c[0]).join("\n");
      expect(stderr).toContain("tickmarkr doctor — probe preflight:");
      expect(stderr).toContain("configured model-call scope:");
      expect(stderr).toContain("cache policy:");
      expect(stderr).toContain("affected destinations: .tickmarkr/doctor.json");
      expect(stderr).toContain("catalog-only alternative: tickmarkr doctor --refresh-catalog");
      expect(stderr.indexOf("probe preflight:")).toBeLessThan(stderr.indexOf("probing installed agent CLIs"));
      expect(out).not.toMatch(/fake:\S+ (ok|timeout|failed) \(\d+\.\ds\)/);
      await check?.(out, repo, adapters);
    } finally {
      vi.unstubAllEnvs();
      space.mockRestore();
      stderrSpy.mockRestore();
      if (pathPrev !== undefined) process.env.PATH = pathPrev;
      else delete process.env.PATH;
      if (stderrTTY) Object.defineProperty(process.stderr, "isTTY", stderrTTY);
      else delete (process.stderr as { isTTY?: boolean }).isTTY;
      if (stdoutTTY) Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
  };

  test("doctor's non-interactive output under a fixed environment with no host markers, no entry point and an en_US.UTF-8 LANG equals its pin with exactly the host row and the locale row added beside the herdr row and the attention count unchanged, so a row added elsewhere or a pin that reads the ambient environment fails", () => fixedDoctorReport());

  // Queue row 243 (D-2141; D-2152): the re-pinned report agrees with interactive doctor and plan.
  test("doctor's non-interactive report under a fixed environment states that no declared preference overrides a dead seed adapter, the disposition plan and an interactive doctor print, and never says auto-prefer routes around it, so a report naming the mechanism deleted in v1.86 fails", () => fixedDoctorReport(async (out, repo, adapters) => {
    saveGraph(repo, validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T1", title: "t", goal: "g", shape: "chore", complexity: 2, acceptance: ["a"] }],
    }));
    const planningAdapters = adapters.map((adapter) => ({
      ...adapter, channels: (cfg: typeof DEFAULT_CONFIG) => channelsFromConfig(adapter.id, cfg),
    }));
    const planned = await plan([], repo, planningAdapters);
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    vi.stubEnv("NO_COLOR", undefined);
    const interactive = await doctor([], repo, adapters, { banner: false });
    const reused = registry.formatDoctorReport(repo, loadConfig(repo), readDoctor(repo)!, adapters, { wrote: false });
    for (const report of [out, planned, interactive, reused]) {
      for (const [adapter, shape] of [["cursor-agent", "implement"], ["codex", "implement"], ["opencode", "tests"]]) {
        expect(report).toContain(`routing seed names dead adapter '${adapter}' for shape '${shape}' — no declared preference overrides it`);
      }
      expect(report).not.toContain("auto-prefer");
    }
  }));

  test("TTY probe progress lines go to stderr only, never stdout", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-auth-progress-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockImplementation((_prompt, model) =>
      model === "fake-hang" ? "echo __PROBE_TIMEOUT__; sleep 999" : "printf OK",
    );
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-1": "mid", "fake-hang": "cheap" } };
    const health = await probeAll([fake]);
    const progress: string[] = [];
    const stderrSpy = vi.spyOn(console, "error").mockImplementation((msg) => progress.push(String(msg)));

    await probeModels(cfg, repo, [fake], health, (adapter, model, status, durationMs) => {
      progress.push(`  ${adapter}:${model} ${status} (${(durationMs / 1000).toFixed(1)}s)`);
    });

    expect(progress.some((l) => /fake:fake-1 ok \(\d+\.\ds\)/.test(l))).toBe(true);
    expect(progress.some((l) => /fake:fake-hang timeout \(\d+\.\ds\)/.test(l))).toBe(true);
    expect(progress.every((l) => !l.startsWith("tickmarkr doctor"))).toBe(true);
    stderrSpy.mockRestore();
  });
});

describe("OBS-31 probeCwd", () => {
  test("neutral probeCwd runs model probes from an existing empty directory, not the repo root", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-probe-neutral-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake: WorkerAdapter = new FakeAdapter(script);
    fake.probeCwd = "neutral";
    vi.spyOn(fake, "headlessCommand").mockReturnValue("printf OK");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-1": "mid" } };
    const health = await probeAll([fake]);
    const cwds: string[] = [];
    const cwdContents: string[][] = [];
    const skipsHistory: unknown[] = [];
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    shMock.mockImplementation(async (_cmd: string, cwd: string, _ms: number, opts: { env: NodeJS.ProcessEnv }) => {
      cwds.push(cwd);
      cwdContents.push(readdirSync(cwd));
      skipsHistory.push(opts.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY, isAgentEnv(opts.env));
      return { code: 0, stdout: "OK", stderr: "", timedOut: false };
    });

    try {
      await probeModels(cfg, repo, [fake], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }

    expect(cwds).toHaveLength(1);
    expect(cwds[0]).not.toBe(repo);
    expect(skipsHistory).toEqual(["1", true]); // row 609: Claude Code keeps no session of a folder that is gone right after
    expect(cwdContents).toEqual([[]]);
    expect(existsSync(cwds[0]!)).toBe(false);
  });

  test("default probeCwd runs model probes from the repo root", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tickmarkr-probe-repo-"));
    const script = join(repo, "fake.json");
    writeFileSync(script, JSON.stringify({ tasks: {} }));
    const fake = new FakeAdapter(script);
    vi.spyOn(fake, "headlessCommand").mockReturnValue("printf OK");
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.tiers.fake = { vendor: "fake", channel: "sub", models: { "fake-1": "mid" } };
    const health = await probeAll([fake]);
    const cwds: string[] = [];
    const gitMock = await import("../../src/run/git.js");
    const shMock = gitMock.sh as unknown as ReturnType<typeof vi.fn>;
    const priorImpl = shMock.getMockImplementation();
    shMock.mockImplementation(async (_cmd: string, cwd: string) => {
      cwds.push(cwd);
      return { code: 0, stdout: "OK", stderr: "", timedOut: false };
    });

    try {
      await probeModels(cfg, repo, [fake], health);
    } finally {
      if (priorImpl) shMock.mockImplementation(priorImpl);
    }

    expect(cwds).toEqual([repo]);
  });

  test("scan-heavy adapters declare neutral probeCwd; repo-trust adapters do not", () => {
    expect(claudeCode.probeCwd).toBe("neutral");
    expect(opencode.probeCwd).toBe("neutral");
    expect(pi.probeCwd).toBe("neutral");
    expect(grok.probeCwd).toBe("neutral");
    expect(codex.probeCwd).toBeUndefined();
    expect(cursorAgent.probeCwd).toBeUndefined();
  });
});

// v1.65 T3: hardcoded-flag drift is advisory display only — it must never touch health or channels.
describe("hardcoded flag drift (v1.65 T3)", () => {
  test("test: drift warnings never change channel availability or routing", () => {
    const adapter = {
      id: "fake",
      vendor: "x",
      hardcodedFlags: { binary: "fake-cli", flags: ["--gone-flag"] },
      channels: () => [{ adapter: "fake", vendor: "fake", model: "fake-1", channel: "sub" as const, tier: "mid" as const }],
    } as unknown as WorkerAdapter;
    const health = {
      fake: {
        installed: true, authed: true, models: [],
        modelAuth: { "fake-1": { authed: true, probedAt: "2026-07-22T00:00:00.000Z" } },
      },
    };
    const before = structuredClone(health);
    const channelsBefore = discoverChannels(DEFAULT_CONFIG, [adapter], health);

    const warnings = flagDriftWarnings([adapter], health, () => "Usage: fake-cli (help lists no flags at all)");

    expect(warnings).toEqual([
      "flag drift: fake hardcodes --gone-flag but fake-cli --help no longer lists it (advisory — routing unchanged)",
    ]);
    // the drift check mutated nothing: the doctor.json payload and channel discovery are byte-identical
    expect(health).toEqual(before);
    expect(discoverChannels(DEFAULT_CONFIG, [adapter], health)).toEqual(channelsBefore);
    expect(channelsBefore.map((c) => c.model)).toEqual(["fake-1"]);
  });

  test("declared flags match whole help tokens only — never substrings of longer flags", () => {
    const help = "Usage: cli [options]\n  --print          print mode\n  --output-format <fmt>";
    expect(missingDeclaredFlags(help, ["-p"])).toEqual(["-p"]); // "-p" inside "--print" is not listed
    expect(missingDeclaredFlags(help, ["--output"])).toEqual(["--output"]); // prefix of --output-format is not listed
    expect(missingDeclaredFlags("  -p, --print", ["-p", "--print"])).toEqual([]);
  });

  test("an adapter without a declaration or without installed health is skipped", () => {
    const bare = { id: "bare", vendor: "x" } as unknown as WorkerAdapter;
    const declared = { id: "gone", vendor: "x", hardcodedFlags: { binary: "gone-cli", flags: ["-p"] } } as unknown as WorkerAdapter;
    const health = {
      bare: { installed: true, authed: true, models: [] },
      gone: { installed: false, authed: false, models: [] },
    };
    const helpOf = vi.fn(() => "no flags");
    expect(flagDriftWarnings([bare, declared], health, helpOf)).toEqual([]);
    expect(helpOf).not.toHaveBeenCalled(); // uninstalled ⇒ not even a help spawn
  });

  // v2.1.3 T7: the check above is ONE-WAY — it walks the DECLARED list and looks for each entry in the
  // command strings. A flag the builders gained but nobody declared is invisible to it, so the probe
  // silently stops watching `claude --help` for that flag's drift. This closes the other direction.
  test("test: every flag these builders hardcode is declared for the capability probe including the newly added one; a declaration list left unchanged still satisfies the one-way honesty check that only reads declared flags and fails", () => {
    const builders = (a: WorkerAdapter) => [
      a.headlessCommand("/tmp/p.md", "m"),
      a.interactiveCommand("/tmp/p.md", "m") ?? "",
      a.resumeCommand?.("sid", "/tmp/p.md", "m") ?? "",
      a.headlessCommand("/tmp/p.md", "m", "high"), // OBS-1182: --effort is emitted only with an effort
      a.headlessCommand("/tmp/p.md", "m", undefined, "stream"),
    ].join("\n");
    // every token these builders emit that a CLI would parse as a flag
    const usedFlags = (cmd: string) =>
      new Set(cmd.split(/\s+/).filter((t) => /^--?[A-Za-z][A-Za-z0-9-]*$/.test(t)));

    const used = usedFlags(builders(claudeCode));
    const declared = claudeCode.hardcodedFlags!.flags;
    expect(used.has("--prompt-suggestions")).toBe(true);
    expect(used.has("--settings")).toBe(true); // both launch-hygiene flags are actually in use
    for (const f of used) expect(declared, `claude uses ${f}`).toContain(f);

    // the declaration list left unchanged: exactly what shipped before the setting was added.
    const UNCHANGED = ["-p", "--model", "--permission-mode", "--strict-mcp-config", "--mcp-config", "--output-format", "-r"];
    expect(UNCHANGED).not.toContain("--prompt-suggestions");
    expect(UNCHANGED).not.toContain("--settings");
    // the one-way check reads ONLY declared flags — so the stale list is green on every one of them
    // and reports nothing at all about the flag it is missing.
    const oneWayHonest = (list: string[]) => list.every((f) => used.has(f));
    expect(oneWayHonest(UNCHANGED)).toBe(true);
    expect(oneWayHonest(declared)).toBe(true);
    // and the drift probe, which reads the same declared list, never even asks claude --help about it
    const asked: string[] = [];
    const stale = { ...claudeCode, id: "claude-code", hardcodedFlags: { binary: "claude", flags: UNCHANGED } } as WorkerAdapter;
    flagDriftWarnings([stale], { "claude-code": { installed: true, authed: true, models: [] } }, () => {
      asked.push("help");
      return UNCHANGED.join(" ");
    });
    expect(asked).toEqual(["help"]);
    // this direction is the one that catches it: a used-but-undeclared flag
    const undeclared = [...used].filter((f) => !UNCHANGED.includes(f));
    expect(undeclared).toEqual(["--settings", "--prompt-suggestions", "--effort", "--verbose", "--no-session-persistence"]);
  });

  test("every adapter whose command strings hardcode flags declares those flags for the probe", () => {
    const tokens = (s: string) => new Set(s.split(/[^A-Za-z0-9_-]+/));
    for (const a of [claudeCode, codex, cursorAgent, opencode, pi, grok, kimi]) {
      expect(a.hardcodedFlags, a.id).toBeDefined();
      expect(a.hardcodedFlags!.flags.length, a.id).toBeGreaterThan(0);
      // the declaration is honest: each declared flag appears verbatim in the adapter's own command strings
      // (rendered with an effort too, so an effort-only flag such as claude's --effort is seen — OBS-1182)
      const t = tokens([
        a.headlessCommand("/tmp/p.md", "m"),
        a.interactiveCommand("/tmp/p.md", "m") ?? "",
        a.resumeCommand?.("sid", "/tmp/p.md", "m") ?? "",
        a.headlessCommand("/tmp/p.md", "m", "high"),
        a.headlessCommand("/tmp/p.md", "m", undefined, "stream"),
      ].join("\n"));
      for (const f of a.hardcodedFlags!.flags) expect(t.has(f), `${a.id} declares ${f}`).toBe(true);
    }
  });
});

describe("B1a retirement notices survive the doctor.json round trip", () => {
  // production codex adapter + its cache reader (via CODEX_HOME); no version binary, headless probe or trust store
  const cacheCodex = {
    ...codex,
    probe: async () => ({ installed: true, authed: true, version: "codex-cli fixture", models: [] }),
    hardcodedFlags: undefined,
    headlessCommand: undefined,
    trust: undefined,
  } as unknown as WorkerAdapter;
  const NOW = new Date("2026-10-01T00:00:00.000Z");

  test("doctor reloads retirement metadata through probeAll writeDoctor and readDoctor while an old doctor record renders retirement unknown and a listed model without an upgrade remains known clean", async () => {
    const repo = makeRepo({ "keep.txt": "x" });
    mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
    writeFileSync(join(repo, ".tickmarkr", "config.yaml"), "tiers:\n  codex:\n    models:\n      gpt-5.5: frontier\n      gpt-5.6-sol: frontier\n");
    const cfg = loadConfig(repo);
    const configured = Object.keys(cfg.tiers.codex!.models);
    const home = mkdtempSync(join(tmpdir(), "tickmarkr-b1a-reload-"));
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({
      fetched_at: "2026-09-29T16:09:00Z",
      models: configured.map((slug) => ({
        slug,
        visibility: "list",
        upgrade: slug === "gpt-5.5" ? { model: "gpt-5.6-sol", retirement_at: "2026-10-14T19:00:00Z" } : null,
      })),
    }));
    const candidates = vi.spyOn(registry, "detectCandidateClis").mockReturnValue([]);
    vi.stubEnv("CODEX_HOME", home);
    try {
      // doctor = probeAll → the listing (models + notices) → writeDoctor
      await doctor(["--"], repo, [cacheCodex], { banner: false, now: () => NOW });
    } finally {
      vi.unstubAllEnvs();
      candidates.mockRestore();
    }

    // a fresh reader: readDoctor reloads the notices the listing carried, null (known clean) kept distinct
    const reloaded = readDoctor(repo)!;
    expect(reloaded.codex.modelRetirements?.["gpt-5.5"]).toEqual({ retiresAt: "2026-10-14T19:00:00Z", successor: "gpt-5.6-sol" });
    expect(reloaded.codex.modelRetirements?.["gpt-5.6-sol"]).toBeNull();
    const fresh = modelLints(cfg, reloaded, [cacheCodex], { now: NOW });
    expect(fresh).toContain("codex: gpt-5.5 retires 2026-10-14T19:00:00Z per the CLI's notice; successor gpt-5.6-sol (named by the CLI — not a tier claim; classify it per benchmark policy) — tombstone it (gpt-5.5: null overlay) before then (advisory — routing unchanged)");
    expect(fresh.filter((l) => l.startsWith("codex: gpt-5.6-sol"))).toEqual([]);
    expect(fresh.some((l) => l.includes("retirement unknown"))).toBe(false);

    // an old doctor record (pre-2.6.4 bytes: same listing, no notice field) renders unknown — never clean
    const { modelRetirements: _dropped, ...old } = reloaded.codex;
    writeFileSync(join(repo, ".tickmarkr", "doctor.json"), JSON.stringify({ codex: old }, null, 2) + "\n");
    const legacy = modelLints(cfg, readDoctor(repo)!, [cacheCodex], { now: NOW });
    expect(legacy).toContain(`codex: retirement unknown for ${configured.join(", ")} — doctor record carries no CLI retirement notices; rerun tickmarkr doctor`);
    expect(legacy.some((l) => /codex: gpt-5\.5 retir/.test(l))).toBe(false);
    expect(configured).toContain("gpt-5.6-sol");
  });

  test("doctor records the ids the codex CLI hides so routing read back from doctor.json keeps a hidden configured model out even when no configured id is listed", async () => {
    // D-1526: the CLI hides gpt-5.5 and lists only an unconfigured successor — the listed/configured overlap is empty
    const repo = makeRepo({ "keep.txt": "x" });
    mkdirSync(join(repo, ".tickmarkr"), { recursive: true });
    writeFileSync(join(repo, ".tickmarkr", "config.yaml"), "tiers:\n  codex:\n    models:\n      gpt-5.5: frontier\n");
    const home = mkdtempSync(join(tmpdir(), "tickmarkr-hidden-reload-"));
    writeFileSync(join(home, "models_cache.json"), JSON.stringify({ fetched_at: "2026-10-08T00:00:00Z", models: [
      { slug: "gpt-5.5", visibility: "hide", upgrade: { model: "gpt-6.1-sol", retirement_at: "2026-10-14T19:00:00Z" } },
      { slug: "gpt-6.1-sol", visibility: "list", upgrade: null },
    ] }));
    const candidates = vi.spyOn(registry, "detectCandidateClis").mockReturnValue([]);
    vi.stubEnv("CODEX_HOME", home);
    try {
      await doctor(["--"], repo, [cacheCodex], { banner: false, now: () => NOW });
    } finally {
      vi.unstubAllEnvs();
      candidates.mockRestore();
    }
    const reloaded = readDoctor(repo)!;
    expect(reloaded.codex.models).toEqual(["gpt-6.1-sol"]);
    expect(reloaded.codex.modelsHidden).toEqual(["gpt-5.5"]);
    // an older probe still says both answered — the recorded hidden flag is what keeps gpt-5.5 out
    const probed = { authed: true, probedAt: "2026-10-01T00:00:00.000Z" };
    const health = { codex: { ...reloaded.codex, modelAuth: { "gpt-5.5": probed, "gpt-6-sol": probed } } };
    const cfg = loadConfig(repo, { globalDir: mkdtempSync(join(tmpdir(), "tickmarkr-hidden-reload-g-")) });
    const routable = discoverChannels(cfg, [cacheCodex], health).map((c) => c.model);
    expect(routable).not.toContain("gpt-5.5");
    expect(routable).toContain("gpt-6-sol");
  });
});
