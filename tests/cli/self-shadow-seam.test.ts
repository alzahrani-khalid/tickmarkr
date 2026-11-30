import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as registry from "../../src/adapters/registry.js";
import { shq } from "../../src/adapters/types.js";
import { doctor, resetSelfShadowProbeForTests, setSelfShadowProbeForTests } from "../../src/cli/commands/doctor.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const sourceVersion: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const staleVersion = "0.0.0-stale";
const options = { banner: false, askedKey: { prompted: false, error: "fixture" }, gateway: { env: {} } };

function recordedPath() {
  const repo = makeTestTempDir("self-shadow-");
  const first = join(repo, "first");
  const later = join(repo, "later");
  mkdirSync(first);
  mkdirSync(later);
  const log = join(repo, "calls");
  writeFileSync(log, "");
  for (const [dir, name, version] of [
    [first, "tickmarkr", sourceVersion], [later, "tickmarkr", staleVersion], [first, "tkr", sourceVersion],
  ]) {
    writeFileSync(join(dir, name), `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> ${shq(log)}\nprintf '%s\\n' ${shq(version)}\n`, { mode: 0o755 });
  }
  // Give the login shell only the utilities its resolver uses. BASH_ENV installs the
  // same complete PATH after the profile, even if the profile rewrites the parent's PATH.
  for (const tool of ["env", "grep", "sed"]) symlinkSync(`/usr/bin/${tool}`, join(first, tool));
  symlinkSync("/bin/bash", join(first, "bash"));
  const path = `${first}:${later}`;
  const bashEnv = join(repo, "bash-env");
  writeFileSync(bashEnv, `export PATH=${shq(path)}\n`);
  vi.stubEnv("HOME", repo);
  vi.stubEnv("PATH", path);
  vi.stubEnv("BASH_ENV", bashEnv);
  vi.stubEnv("ORCA_CLI_COMMAND", undefined);
  vi.stubEnv("NO_COLOR", "1");
  return { repo, first, later, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

beforeEach(() => { vi.spyOn(registry, "detectCandidateClis").mockReturnValue([]); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("test: under the suite setup doctor's self-shadow check starts no tickmarkr or tkr process and reports the source version for both names", async () => {
  const fixture = recordedPath();
  const resolve = vi.spyOn(registry, "resolveShellBinary");
  const report = await doctor([], fixture.repo, [], options);
  expect(report).toContain(`✓ tickmarkr-binary single install root at ${sourceVersion} (/fixture/bin/tickmarkr, /fixture/bin/tkr)`);
  const resolved = resolve.mock.calls.map(([bin]) => bin);
  expect(resolved).not.toContain("tickmarkr");
  expect(resolved).not.toContain("tkr");
  expect(fixture.calls()).toEqual([]);
});

test("test: with the seam off doctor's real resolver finds a recorded tickmarkr placed later on PATH and runs it", async () => {
  const fixture = recordedPath();
  resetSelfShadowProbeForTests();
  const report = await doctor([], fixture.repo, [], options);
  expect(report).toContain(`✗ tickmarkr-binary stale tickmarkr/tkr binaries on PATH: ${fixture.later}/tickmarkr → ${staleVersion} (running ${sourceVersion})`);
  expect(fixture.calls()).toEqual([`${fixture.first}/tickmarkr version`, `${fixture.later}/tickmarkr version`, `${fixture.first}/tkr version`]);
});

test("test: a stale tkr reported through the seam still fails the self-shadow check naming that binary", async () => {
  const fixture = recordedPath();
  setSelfShadowProbeForTests({
    resolve: (bin) => ({ all: [join(fixture.first, bin)] }),
    versionOf: (path) => path.endsWith("/tkr") ? staleVersion : sourceVersion,
  });
  const report = await doctor([], fixture.repo, [], options);
  expect(report).toContain(`✗ tickmarkr-binary stale tickmarkr/tkr binaries on PATH: ${fixture.first}/tkr → ${staleVersion} (running ${sourceVersion})`);
  expect(fixture.calls()).toEqual([]);
});

test("test: doctor loaded without the test setup has no default seam and resolves through the production resolver", async () => {
  const fixture = recordedPath();
  const moduleUrl = new URL("../../src/cli/commands/doctor.ts", import.meta.url).href;
  const script = `import { doctor } from ${JSON.stringify(moduleUrl)};
    console.log(await doctor([], process.cwd(), [], ${JSON.stringify(options)}));`;
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", createRequire(import.meta.url).resolve("tsx"), "--input-type=module", "-e", script],
    { cwd: fixture.repo, timeout: 15_000, killSignal: "SIGKILL" });
  expect(stdout).toContain(`✗ tickmarkr-binary stale tickmarkr/tkr binaries on PATH: ${fixture.later}/tickmarkr → ${staleVersion} (running ${sourceVersion})`);
  expect(fixture.calls()).toContain(`${fixture.later}/tickmarkr version`);
});
