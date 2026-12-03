import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export function resolveRealGit(env = process.env): string {
  const found = execFileSync("/bin/sh", ["-c", "command -v git"], { env, encoding: "utf8" });
  const first = realpathSync.native(found.replace(/\n$/, ""));
  const report = spawnSync(first, ["--exec-path"], { env, encoding: "utf8" });
  const execPath = report.stdout?.replace(/[\r\n]+$/, "");
  if (report.status !== 0 || !execPath || !isAbsolute(execPath)) return first;

  const sibling = join(dirname(dirname(execPath)), "bin", "git");
  try {
    accessSync(sibling, constants.X_OK);
  } catch {
    return first;
  }
  const version = spawnSync(sibling, ["--version"], { env, encoding: "utf8" });
  return version.status === 0 && /^git version/m.test(version.stdout) ? sibling : first;
}

// Capture the host binary before any fixture changes PATH.
export const fixtureGit = resolveRealGit();
