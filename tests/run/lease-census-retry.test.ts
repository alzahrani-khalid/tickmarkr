import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { protectedProcesses, type RepositoryLeaseHolder } from "../../src/run/lease.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

afterEach(() => { vi.unstubAllEnvs(); });

// v3.1.0: a check that had passed ended with "Command failed: ps eww -A", since the process list was asked once.
test("a process list that fails once is asked again, and one that fails twice still refuses", async () => {
  const bin = makeTestTempDir("census-"), asked = join(bin, "asked"), ps = join(bin, "ps");
  const holder = { pid: process.pid, cwd: bin, token: "census-retry" } as unknown as RepositoryLeaseHolder;
  writeFileSync(ps, `#!/bin/sh\nif [ -e '${asked}' ]; then exec /bin/ps "$@"; fi\n: > '${asked}'\nexit 1\n`);
  chmodSync(ps, 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  expect(await protectedProcesses(holder)).toEqual([]);
  expect(existsSync(asked)).toBe(true);
  writeFileSync(ps, "#!/bin/sh\nexit 1\n");
  await expect(protectedProcesses(holder)).rejects.toThrow("ps");
}, 60_000);
