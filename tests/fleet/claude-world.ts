// Generated picker schema and local CLI double only. No real catalog or account data.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { claudeCode } from "../../src/adapters/claude-code.js";
import { shq } from "../../src/adapters/types.js";
import { fleetAction } from "../../src/cli/commands/fleet-actions.js";
import { loadFleetSource } from "../../src/fleet/load.js";
import { derive, initialScreen } from "../../src/fleet/screen.js";
import { inventoryView } from "../../src/fleet/succession.js";

export const now = Date.parse("2026-12-15T10:00:00Z");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const opus = "claude-opus-5-6", prior = "claude-opus-5-5", sonnet = "claude-sonnet-5-6", key = `claude-code:${opus}`;
export const request = { kind: "access", key } as const;
const scratch: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of scratch.splice(0)) rmSync(home, { recursive: true, force: true });
});
export function fixture() {
  const home = mkdtempSync(join(tmpdir(), "claude-inventory-"));
  scratch.push(home);
  const repo = join(home, "project"), state = join(repo, ".tickmarkr"), config = join(state, "config.yaml"), doctor = join(state, "doctor.json");
  const dir = join(home, "cache", "model-catalog"), profile = join(home, ".claude.json");
  for (const path of [dir, state]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const k of ["HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR", "PATH", "TMPDIR"]) vi.stubEnv(k, home);
  for (const k of Object.keys(process.env)) if (/^(CLAUDE_CODE_|ANTHROPIC_|FAKE_CLAUDE)/.test(k)) vi.stubEnv(k, undefined);
  const filename = (n: number) => join(dir, `${uuid(99)}-${createHash("sha256").update(uuid(n)).digest("hex").slice(0, 12)}-cc.json`);
  const put = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  const account = (n: number) => put(profile, { oauthAccount: { accountUuid: uuid(n), organizationUuid: uuid(99) }, unrelated: "do-not-render" });
  account(1);
  const bin = join(home, "claude"), calls = join(home, "calls");
  writeFileSync(bin, `#!/bin/sh\nexec ${shq(process.execPath)} "$HOME/fake.cjs" "$@"\n`, { mode: 0o700 });
  writeFileSync(join(home, "fake.cjs"), String.raw`
    const fs = require('node:fs'), args = process.argv.slice(2), home = process.env.HOME;
    const prompt = fs.readFileSync(0, 'utf8'), mode = process.env.FAKE_CLAUDE;
    const model = args[args.indexOf('--model')+1];
    fs.appendFileSync(home + '/calls', JSON.stringify({args, cwd:process.cwd()})+'\n');
    if (mode === 'switch') fs.writeFileSync(home + '/.claude.json', '{}');
    if (mode === 'bad') console.log('rejected');
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,num_turns:1,result:prompt.trim().split(' ').at(-1),
      modelUsage:{[mode === 'alias' ? 'opus' : model]: {outputTokens:12}}}));`);
  const overlay = `tiers:\n  claude-code:\n    models: { ${prior}: frontier }\nrouting:\n  deny: { models: [claude-code:sonnet] }\n  map:\n    implement: { pool: { mode: ordered, channels: [claude-code:${prior}] } }\njudge: { adapter: claude-code, model: ${prior} }\n`;
  writeFileSync(config, overlay);
  const data = { version: 2, fetchedAt: now - 1000, staleAt: now + 300_000, catalog: { surface: "cc", config: { id: "cc",
    models: [{ id: opus, section: "main", runtime: { default_effort: "medium", max_input_tokens: 100000 } }, { id: prior, section: "overflow" },
      { id: sonnet, section: "main" }, { id: "claude-sonnet-5-5", section: "overflow" }, { id: "claude-sonnet-4-6", disabled: true, section: "deprecated" }],
    provider_alias_targets: { opus: { default: opus, per_provider: { bedrock: prior } }, sonnet: { default: sonnet } },
  } } };
  const file = filename(1); put(file, data);
  const never = vi.fn(() => { throw new Error("must not run doctor"); });
  const adapters = [{ ...claudeCode, probe: never, invoke: never, headlessCommand: never }];
  const context = (time = now) => ({ repo, adapters, guided: true, now: time, src: loadFleetSource(repo, { adapters, now: time }) });
  const inspect = () => {
    const { src } = context();
    const base = derive(src, initialScreen()).base!;
    const inventory = inventoryView(src.inventory!, base);
    src.workspace = { policy: null, inventory };
    return { src, inventory, row: inventory.adapters[0], get: (id: string) => inventory.adapters[0].models.find(m => m.model === id) };
  };
  return { home, repo, state, doctor, config, file, filename, account, overlay, data, bin, context, inspect, put, adapters, never,
    preview: () => fleetAction(context(), request), calls: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
}
