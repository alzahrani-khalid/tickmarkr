import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { stateDirName } from "../graph/graph.js";
import { gitSync } from "../run/git.js";

const RUN_SKILLS = ["tickmarkr-loop", "tickmarkr-auto", "tickmarkr-overseer"];
/** What an earlier `init` wrote begins with this line. */
const TEMPLATE = /^# tickmarkr config overlay/m;
/** The settings that only runs read. The others say how a commit is checked. One that nobody knows is a typing mistake, and no sign of runs. */
export const RUN_SETTINGS = new Set(["executionPolicy", "concurrency", "driver", "integrationBranchPrefix", "taskTimeoutMinutes", "approvalWindowSeconds", "contextWarnTokens", "setup", "compile", "cliproxy", "routing", "tiers", "pricing", "cost", "judge", "consult", "visibility",
  "gates.tipTest", "gates.stack", "gates.dataFixtures", "gates.evidenceQuotaBytes", "gates.repairSelection", "gates.byShape"]);

/** Whether these settings are for runs. A file that nobody can read says nothing. */
function runSettings(text: string): boolean {
  if (TEMPLATE.test(text)) return true;
  let parsed: unknown;
  try { parsed = parse(text); } catch { return false; }
  if (typeof parsed !== "object" || parsed === null) return false;
  return Object.entries(parsed).flatMap(([key, value]) => key === "gates" ? Object.keys((value ?? {}) as object).map((gate) => `gates.${gate}`) : [key]).some((key) => RUN_SETTINGS.has(key));
}

/** v3.0.1: whether this project has agents do the work, by what earlier commands left: a compiled spec, runs, their skills or settings. Probed models are no sign of it, since a review asks for them too. */
export function usesRuns(cwd: string): boolean {
  const common = gitSync(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const roots = [...new Set([resolve(cwd), ...(common.status === 0 && /[\\/]\.git\s*$/.test(common.stdout) ? [resolve(common.stdout.trim(), "..")] : [])])];
  return roots.some((root) => {
    const state = join(root, stateDirName(root));
    const config = (() => { try { return readFileSync(join(state, "config.yaml"), "utf8"); } catch { return ""; } })();
    const runs = (() => { try { return readdirSync(join(state, "runs")).length > 0; } catch { return false; } })();
    return runs || runSettings(config) || existsSync(join(state, "graph.json"))
      || [".claude", ".agents"].some((host) => RUN_SKILLS.some((skill) => existsSync(join(root, host, "skills", skill, "SKILL.md"))));
  });
}

/** Options of `init` that only its setup for runs has. */
const FOR_RUNS = ["--runs", "--agent", "--remove", "--yes", "--fresh", "--global-dir", "--json"];

/**
 * v3.0.1: `init` and `doctor` without a word about runs are about checking commits, and ask nothing about models. A project that has runs
 * already gets from them what it always got. Everything else is as it was typed.
 */
export function plainly(command: string, argv: string[], cwd = process.cwd()): string[] {
  if (command === "doctor" && !argv.length && !usesRuns(cwd)) return ["--local"];
  if (command === "init" && !argv.some((arg) => FOR_RUNS.includes(arg.split("=", 1)[0]!)) && !usesRuns(cwd)) return ["--agent", ...argv];
  return argv;
}
