import { fleetCommand } from "../../src/cli/commands/fleet-screen.js";
import { terminal } from "../cli/fleet-screen-world.js";
import { fleetAction } from "../../src/cli/commands/fleet-actions.js";
import { loadFleetSource } from "../../src/fleet/load.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { codex } from "../../src/adapters/codex.js";
import { readDoctor } from "../../src/adapters/registry.js";
import { shq, type AuthHealth, type WorkerAdapter } from "../../src/adapters/types.js";
import { loadConfigWithMode } from "../../src/config/config.js";
import { inspectFleet, stampDoctor } from "../../src/fleet/inventory.js";
import { buildFleetModel } from "../../src/fleet/model.js";
import { qualificationCommand, qualifiedKeys } from "../../src/fleet/qualification.js";
import { digest } from "../../src/fleet/qualification-receipts.js";
import { Stopped, withStopSignal } from "../../src/run/execution-budget.js";

const now = Date.parse("2026-12-17T10:11:12Z"), day = 86_400_000;
const old = "gpt-6.2-astra", next = "gpt-6.3-astra", key = `codex:${next}`;
const overlay = `tiers:\n  codex:\n    models: { ${old}: frontier }\n`;
const automatic = ["--auto", "--budget", "1"];
const targeted = ["--model", key, "--budget", "1"];
let home: string;
afterEach(() => {
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
});

// Synthetic answerer, not a vendor transcript. It only sees the rendered prompt
// and argv, not the scoring module, cases, checkout, or expected values.
const answerer = String.raw`
const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
const env = process.env, mode = env.QUAL_REPLY;
const args = process.argv.slice(2);
const nonce = /"([a-f0-9]{32})"/.exec(prompt)[1];
const long = prompt.includes('longest nonempty');
const answer = [nonce, [prompt.includes('strictly greater') ? '<=' : '<', 1, 0], ['-', -1, long ? 'first' : 'last', long ? 'max' : 'min']];
const leaked = ['ARTIFICIAL_ANALYSIS_API_KEY', 'REX_SESSION', 'GIT_DIR', 'TICKMARKR_FOCUSED_VERIFY_TOKEN', 'TICKMARKR_SEAT'].filter(k => env[k]);
fs.appendFileSync(env.HOME + '/calls', JSON.stringify({args, prompt, cwd: fs.realpathSync('.'), leaked}) + '\n');
if (mode === 'bad-boundary') answer[1][2] = -1;
if (mode === 'bad-span') answer[2][2] = long ? 'last' : 'first';
if (mode === 'replay') answer[0] = 'a'.repeat(32);
if (mode === 'drift') fs.writeFileSync(env.HOME + '/auth.json', 'changed');
if (mode === 'denied') console.error('access denied');
if (mode === 'exit') process.exitCode = 1;
if (mode === 'hang') setTimeout(() => {}, 60000);
if (mode === 'overflow') console.log(' '.repeat(4096));
if (mode === 'extra') console.log(JSON.stringify(answer));
if (mode === 'shell') console.log('$(echo x > "$HOME/injected")');
else if (mode === 'claim') console.log(JSON.stringify({ok:true,pass:true}));
else console.log(JSON.stringify(answer));`;

function fixture() {
  home = mkdtempSync(join(tmpdir(), "qualification-"));
  const repo = join(home, "repo"), state = join(repo, ".tickmarkr"), config = join(state, "config.yaml");
  mkdirSync(state, { recursive: true });
  const scratch = join(home, "scratch ' $(echo unsafe)"); mkdirSync(scratch);
  for (const k of ["HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PATH"]) vi.stubEnv(k, home);
  for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "QUAL_REPLY"]) vi.stubEnv(k, undefined);
  vi.stubEnv("TMPDIR", scratch);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "synthetic-private");
  vi.stubEnv("TICKMARKR_FLEET_ENDPOINT", "test.invalid");
  const bin = join(home, "codex"), cache = join(home, "models_cache.json"), doctor = join(state, "doctor.json");
  const receipts = join(home, ".tickmarkr-qualifications-v1"), log = join(home, "calls");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(s => JSON.parse(s)) : [];
  writeFileSync(join(home, "reply.cjs"), answerer);
  for (const name of ["codex", "claude"]) writeFileSync(join(home, name), `#!/bin/sh\nexec ${shq(process.execPath)} "$HOME/reply.cjs" "$@"\n`, { mode: 0o700 });
  writeFileSync(config, overlay);
  const list = (ids: string[], time = now) => writeFileSync(cache, JSON.stringify({ fetched_at: new Date(time).toISOString(),
    models: ids.map(slug => ({ slug, visibility: "list", upgrade: null })) }));
  list([old, next]);
  const never = vi.fn(() => { throw new Error("unexpected probe or worker"); });
  // The fake delegates only argv rendering, not execution, to shipped code.
  // Its isolated PATH has exactly two executables, both our synthetic script.
  const adapters: WorkerAdapter[] = [codex, claudeCode].map(a => ({ ...a, probe: never, invoke: never, headlessCommand: vi.fn(a.headlessCommand) }));
  function observed(adapter: string, model: string, at = now) {
    const h: AuthHealth = { installed: true, authed: true, models: [model], modelAuth: { [model]: { authed: true, probedAt: new Date(at).toISOString() } } };
    stampDoctor(loadConfigWithMode(repo).cfg, adapters, { [adapter]: h }, null, [{ adapter, model }], now);
    writeFileSync(doctor, JSON.stringify({ [adapter]: h }));
    return h;
  }
  const run = (...args: string[]) => qualificationCommand(args, repo, adapters, now);
  const view = (time = now) => {
    const { health, inventory } = inspectFleet(repo, loadConfigWithMode(repo).cfg, adapters, readDoctor(repo), time);
    const fleet = buildFleetModel({ adapters, userText: "", repoText: readFileSync(config, "utf8"), health, now: time });
    return { fleet, inventory, keys: qualifiedKeys(repo, fleet, inventory, time) };
  };
  return { repo, state, config, doctor, list, cache, receipts, calls, bin, never, adapters, observed, run, view };
}

test("default preview, missing selector, malformed/duplicate flags and mixed target lists never spend or write", async () => {
  const f = fixture();
  for (const args of [[], ["--model", key], ["--auto"], ["--auto", "--preview"]]) expect(await f.run(...args)).toContain("Preview only");
  for (const args of [["--budget", "1"], [...automatic, "--preview"], [...automatic, "--allow-paid"], [...automatic, "--auto"],
    [...automatic, "--budget", "2"], [...automatic, "--model", key], [...targeted, "--model", key], [...targeted, "--model", "codex:gpt-9"],
    [...targeted, "--model", "codex:$(echo surprise)"], [...targeted, "--timeout-ms", "60001"], [...automatic, "--fresh"],
    ...["", "0", "-1", "3.5", "1e2", "NaN", "11", "Infinity", " 1"].map(b => ["--auto", "--budget", b])]) {
    expect(await f.run(...args)).toMatchObject({ code: 2 });
  }
  expect(f.calls()).toEqual([]);
  expect(f.never).not.toHaveBeenCalled();
  expect(existsSync(f.receipts)).toBe(false);
  expect(readdirSync(f.state)).toEqual(["config.yaml"]);
});

test("command through fake CLI: qualify unscored 6.3 first without authorizing it or inheriting 6.2; cache and budget the remaining delta", async () => {
  const f = fixture();
  f.observed("codex", old);
  const original = readFileSync(f.doctor, "utf8");
  vi.stubEnv("ARTIFICIAL_ANALYSIS_API_KEY", "secret"); vi.stubEnv("REX_SESSION", "secret");
  vi.stubEnv("TICKMARKR_FOCUSED_VERIFY_TOKEN", "secret"); vi.stubEnv("TICKMARKR_SEAT", "worker");
  vi.stubEnv("GIT_DIR", "not-this-repo");
  writeFileSync(join(home, "profile"), 'echo yes > "$HOME/injected"'); vi.stubEnv("BASH_ENV", join(home, "profile"));
  expect(f.view().keys.size).toBe(0);
  const first = await f.run(...automatic, "--json");
  expect(first).toMatchObject({ code: 1 });
  expect(JSON.parse((first as {out:string}).out)).toMatchObject({ launches: 1, results: [
    { key, status: "passed" }, { key: `codex:${old}`, status: "deferred: budget" },
  ] });
  const [call] = f.calls();
  expect(call.args).toEqual(expect.arrayContaining(["--model", next, "read-only", "--no-daemon", "--disable", "plugins"]));
  expect(call.args).not.toContain("workspace-write");
  expect(call.leaked).toEqual([]);
  expect(call.prompt).not.toMatch(/synthetic-private|secret|\[-3,|\.tickmarkr/);
  // The fake CLI must have run in a direct child of our private scratch root, even through symlinks.
  expect(dirname(call.cwd)).toBe(realpathSync(tmpdir()));
  expect(call.cwd).not.toContain(f.repo);
  expect(existsSync(call.cwd)).toBe(false);
  expect(existsSync(join(home, "injected"))).toBe(false);
  const { fleet, keys } = f.view();
  expect(keys).toEqual(new Set([key]));
  expect(fleet.pools.worker.map(c => c.model)).toEqual([old]);
  expect(fleet.seat(key)).toBeUndefined();
  const path = join(f.receipts, readdirSync(f.receipts)[0]), text = readFileSync(path, "utf8");
  expect(statSync(f.receipts).mode & 0o777).toBe(0o700);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(text).not.toMatch(/synthetic-private|test\.invalid|secret|Repair two/);
  expect(JSON.parse(text).receipt).toMatchObject({ at: now, budget: 1, launch: 1,
    binding: { adapter: "codex", model: next, identity: next, billing: "sub", vendor: "openai", context: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  expect(await f.run(...automatic)).toContain(`codex:${old} (sub): passed`);
  expect(await f.run(...automatic)).toContain("0/1");
  expect(await f.run(...targeted)).toContain("cached pass");
  expect(f.calls()).toHaveLength(2);
  expect(f.view().keys).toEqual(new Set([key, `codex:${old}`]));
  expect(readFileSync(f.doctor, "utf8")).toBe(original);
  expect(readFileSync(f.config, "utf8")).toBe(overlay);
  expect(existsSync(join(home, ".tickmarkr-fleet-v1"))).toBe(false);
  expect(f.never).not.toHaveBeenCalled();
});

test("targeted API qualification requires separate consent; a versioned Claude worker gets only the confined profile", async () => {
  const f = fixture(), model = "claude-opus-5-5", id = `claude-code:${model}`;
  writeFileSync(f.config, `tiers:\n  claude-code:\n    channel: api\n    models: { ${model}: frontier }\n`);
  f.observed("claude-code", model);
  const args = ["--model", id, "--budget", "1"];
  expect(await f.run(...args)).toMatchObject({ code: 2 });
  expect(await f.run("--model", id)).toContain("requires --allow-paid");
  expect(f.calls()).toEqual([]);
  expect(await f.run(...args, "--allow-paid")).toContain("(api): passed");
  expect(f.calls()[0].args).toEqual(expect.arrayContaining([model, "plan", "--strict-mcp-config"]));
  expect(f.view().keys).toEqual(new Set([id]));
  vi.stubEnv("ANTHROPIC_BASE_URL", "https://changed.invalid");
  expect(f.view().keys.size).toBe(0);
});

test("a stopped challenge ends its CLI and is no failure of the model (row 607)", async () => {
  const f = fixture();
  f.observed("codex", old);
  vi.stubEnv("QUAL_REPLY", "hang");
  const stop = new AbortController();
  const stopped = withStopSignal(stop.signal, () => f.run(...automatic));
  await vi.waitFor(() => expect(f.calls()).toHaveLength(1), { timeout: 20_000 });
  const asked = performance.now();
  stop.abort(new Stopped("SIGINT"));
  expect(await stopped).toMatchObject({ code: 1, out: expect.stringContaining("Stopped after 1 launch slot(s)") });
  expect(performance.now() - asked).toBeLessThan(20_000); // not the challenge's own minute
  const kept = readdirSync(f.receipts).map((name) => readFileSync(join(f.receipts, name), "utf8")).join("\n");
  expect(kept).toContain('"pending"');
  expect(kept).not.toContain('"failed"');
}, 60_000);

test.each(["claim", "replay", "extra", "shell", "bad-boundary", "bad-span", "denied", "exit", "overflow", "hang", "drift"])("%s cannot produce proof or trigger implicit retries", async mode => {
  const f = fixture(); f.list([next]);
  vi.stubEnv("QUAL_REPLY", mode);
  const result = await f.run(...automatic, ...(mode === "hang" ? ["--timeout-ms", "1200"] : []));
  expect(result).toMatchObject({ code: 1, out: expect.stringContaining(mode === "hang" ? "timeout" : mode === "drift" ? "context changed" : "1/1") });
  expect(f.view().keys.size).toBe(0);
  expect(existsSync(join(home, "injected"))).toBe(false);
  if (mode !== "drift") expect(await f.run(...automatic)).toMatchObject({ code: 1, out: expect.stringContaining("0/1") });
  expect(f.calls()).toHaveLength(1);
  expect(existsSync(f.calls()[0].cwd)).toBe(false);
});

test("no proof after scope, receipt clock, executable, account, billing, effort, policy, identity, availability or auth changes", async () => {
  const f = fixture();
  expect(await f.run(...targeted)).toContain("passed");
  const { fleet, inventory } = f.view();
  const other = join(home, "other"); mkdirSync(other);
  expect(qualifiedKeys(other, fleet, inventory, now).size).toBe(0);
  for (const variable of ["TICKMARKR_FLEET_ACCOUNT", "TICKMARKR_FLEET_ENDPOINT", "OPENAI_BASE_URL", "OPENAI_API_KEY"]) {
    const before = process.env[variable]; vi.stubEnv(variable, "changed");
    expect(qualifiedKeys(f.repo, fleet, inventory, now).size).toBe(0); vi.stubEnv(variable, before);
  }
  f.list([next], now - day); expect(f.view(now - 1000).keys.size).toBe(0);
  f.list([next], now + 4 * day); expect(f.view(now + 4 * day).keys.size).toBe(0);
  f.list([old]); expect(f.view().keys.size).toBe(0);
  f.list([next]);
  for (const config of [`routing: { deny: { workers: { models: [${next}] } } }`, "routing: { allow: {} }", "tiers: { codex: { channel: api } }",
    `tiers: { codex: { modelOverrides: { ${next}: { effort: high } } } }`]) {
    writeFileSync(f.config, config); expect(f.view().keys.size).toBe(0);
  }
  writeFileSync(f.config, overlay);
  for (const extra of [{ modelBilling: { [next]: "api" } }, { modelIdentities: { [next]: old } }, { servable: [] },
    { modelAuth: { [next]: { authed: false } } }, { modelAuth: { [next]: { authed: true, probedAt: new Date(now - 4 * day).toISOString() } } }]) {
    writeFileSync(f.doctor, JSON.stringify({ codex: { installed: true, authed: true, models: [], ...extra } }));
    expect(f.view().keys.size).toBe(0);
    expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  }
  rmSync(f.doctor);
  expect(f.view().keys).toEqual(new Set([key]));
  writeFileSync(f.bin, "new executable"); expect(f.view().keys.size).toBe(0);
  expect(f.calls()).toHaveLength(1);
});

test("stale, partial, hidden, ambiguous, undated and future listings, missing credentials and unsafe IDs do not launch", async () => {
  const f = fixture();
  for (const at of [now - 4 * day, now + day]) {
    f.list([next], at); expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  }
  const listed = { slug: next, visibility: "list", upgrade: null };
  for (const models of [[listed, listed], [listed, {}], [{ ...listed, visibility: "hide" }], [listed, { ...listed, visibility: "hide" }],
    [listed, { ...listed, slug: "$(echo unsafe)" }], [{ ...listed, upgrade: { retirement_at: new Date(now).toISOString() } }]]) {
    writeFileSync(f.cache, JSON.stringify({ fetched_at: new Date(now).toISOString(), models }));
    expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  }
  writeFileSync(f.cache, JSON.stringify({ models: [listed] }));
  expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  f.list([next]); vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", undefined);
  expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  expect(f.calls()).toEqual([]);
});

test("malformed, over-budget or altered receipts fail closed, including valid-looking wrong answers with a new checksum", async () => {
  const f = fixture();
  expect(await f.run(...targeted)).toContain("passed");
  const path = join(f.receipts, readdirSync(f.receipts)[0]);
  const text = readFileSync(path, "utf8"), { receipt } = JSON.parse(text);
  for (const patch of [{ launch: 2 }, { elapsedMs: receipt.timeoutMs }, { suite: "other" }, { outcome: "pending" }, { outcome: [receipt.outcome[0], ["<", 0, 0], receipt.outcome[2]] }]) {
    const altered = { ...receipt, ...patch };
    writeFileSync(path, JSON.stringify({ receipt: altered, checksum: digest(altered) }));
    expect(f.view().keys.size).toBe(0);
  }
  for (const broken of ["{", text.replace('"at":', '"at":0,"at":'), text.replace(/"checksum":"./, '"checksum":"z')]) {
    writeFileSync(path, broken); expect(f.view().keys.size).toBe(0);
  }
  writeFileSync(path, text); chmodSync(path, 0o644); expect(f.view().keys.size).toBe(0);
  rmSync(path); const copy = join(home, "copy"); writeFileSync(copy, text, { mode: 0o600 });
  symlinkSync(copy, path); expect(f.view().keys.size).toBe(0);
});

test("automatic delta is numeric, worker-permitted and subscription-only; a changed listing adds just the new path", async () => {
  const f = fixture();
  f.list([next]);
  expect(await f.run(...automatic)).toContain("passed");
  const ids = [next, "gpt-6.10-astra", "gpt-6.9-astra", "gpt-7.1-astra", "gpt-6.11-astra-high", "gpt-6.12-terra"];
  f.list(ids);
  writeFileSync(f.config, `${overlay}routing: { deny: { workers: { models: [gpt-6.9-astra] } } }\n`);
  expect(await f.run(...automatic)).toContain("gpt-6.10-astra (sub): passed");
  expect(f.calls().map(c => c.args[c.args.indexOf("--model") + 1])).toEqual([next, "gpt-6.10-astra"]);
  vi.stubEnv("CODEX_API_KEY", "synthetic-only");
  expect(await f.run(...automatic)).toContain("0/1");
  expect(await f.run(...targeted)).toMatchObject({ code: 2 });
  expect(f.calls()).toHaveLength(2);
});

test("a command builder fault consumes the only slot; an explicit target can retry a recorded failure", async () => {
  const f = fixture();
  vi.mocked(f.adapters[0].headlessCommand).mockImplementationOnce(() => { throw new Error("not rendered"); });
  expect(await f.run(...automatic)).toMatchObject({ code: 1, out: expect.stringContaining("deferred: budget") });
  expect(f.calls()).toEqual([]);
  expect(f.view().keys.size).toBe(0);
  expect(await f.run(...targeted)).toContain("passed");
  expect(f.calls()).toHaveLength(1);
});

test("an insecure receipt directory stops before spend; a corrupt doctor cannot become an unprobed target", async () => {
  const f = fixture();
  mkdirSync(f.receipts); chmodSync(f.receipts, 0o755);
  expect(await f.run(...targeted)).toMatchObject({ code: 1, out: expect.stringContaining("after 0") });
  chmodSync(f.receipts, 0o700);
  writeFileSync(f.doctor, "{");
  expect(await f.run(...targeted)).toMatchObject({ code: 1, out: expect.stringContaining("after 0") });
  expect(f.calls()).toEqual([]);
});

test("one selected worker: review uses no quota; replay, expiry, account drift and API billing are refused", async () => {
  const f = fixture(), q = { kind: "challenge", key } as const;
  const context = () => ({ repo: f.repo, adapters: f.adapters, now, src: loadFleetSource(f.repo, { adapters: f.adapters, now }) });
  const preview = await fleetAction(context(), q);
  expect(preview.approval).toBeDefined();
  expect(preview.body.join(" ")).toContain("at most 1 launch");
  expect(f.calls()).toEqual([]);
  expect((await fleetAction({ ...context(), now: now + 300_000 }, q, preview.approval)).blocked).toBe(true);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "different");
  expect((await fleetAction(context(), q, preview.approval)).blocked).toBe(true);
  vi.stubEnv("TICKMARKR_FLEET_ACCOUNT", "synthetic-private");
  vi.stubEnv("OPENAI_API_KEY", "would-bill");
  expect((await fleetAction(context(), q)).approval).toBeUndefined();
  vi.stubEnv("OPENAI_API_KEY", undefined);
  expect(f.calls()).toEqual([]);
  vi.stubEnv("QUAL_REPLY", "bad-span");
  expect((await fleetAction(context(), q, preview.approval)).blocked).toBe(true);
  expect(f.calls()).toHaveLength(1);
  vi.stubEnv("QUAL_REPLY", undefined);
  expect((await fleetAction(context(), q, preview.approval)).blocked).toBe(true);
  expect(f.calls()).toHaveLength(1);
  const retry = await fleetAction(context(), q);
  expect(retry.approval).toBeDefined();
  expect((await fleetAction(context(), q, retry.approval)).title).toBe("Worker challenge passed");
  expect((await fleetAction(context(), q)).approval).toBeUndefined();
  expect(f.calls()).toHaveLength(2);
  expect(f.never).not.toHaveBeenCalled();
});

test("mounted Fleet: pasted approval and cancellation spend nothing; only a separate Enter qualifies the exact model", async () => {
  const f = fixture(), t = terminal();
  f.observed("codex", old);
  t.output.columns = 80; t.output.rows = 20;
  const done = fleetCommand(["--advanced"], f.repo, f.adapters, { now, input: t.input as never, output: t.output as never, doctor: f.never });
  const send = (chunk: string, label: string) => { const shown = t.frame(label); t.burst(chunk); return shown; };
  try {
    await t.frame("[1 Overview]");
    await send(`/${next}\r`, "v qualify");
    await send("v\r", "Enter use 1 launch");
    t.burst("\r\r");
    await send("\x1b", "v qualify");
    expect(f.calls()).toEqual([]);
    await send("v", "Enter use 1 launch");
    await send("\r", "Worker challenge passed");
    expect(f.calls()).toHaveLength(1);
    expect(f.calls()[0].args).toContain(next);
    await send("\x1b", "Worker challenge passed; not approval");
    await send("v", "Worker challenge already passed");
    expect(f.calls()).toHaveLength(1);
    expect(f.never).not.toHaveBeenCalled();
    expect(readFileSync(f.config, "utf8")).toBe(overlay);
  } finally { t.burst("q"); await done; }
});
