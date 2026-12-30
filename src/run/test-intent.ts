import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TickmarkrConfig } from "../config/config.js";
import { detectGateCommands } from "../gates/baseline.js";
import { runStartTestEvidence, type JournalEvent } from "./journal.js";
import { MASK } from "./redact.js";

export type TestIntent = "configured" | "declared-no-tests";
type ResolvedTestIntent = { commands: Record<string, string>; intent: TestIntent | undefined };

export const TEST_INTENT_REMEDY =
  "Set gates.test, add a project test script, or set gates.noTests: true if this project has no tests.";

export function resolveTestIntent(repo: string, cfg: TickmarkrConfig): ResolvedTestIntent {
  const explicit = cfg.gates.test?.trim() ? cfg.gates.test : undefined;
  const commands = detectGateCommands(repo, { ...cfg, gates: { ...cfg.gates, test: explicit } });
  if (explicit === undefined && commands.test !== undefined) {
    // The detector supplies the package-manager command. Its backing script must also have content.
    const { scripts } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    // That of `npm init` fails before and after each change, so it would pass as an old failure.
    if (typeof scripts?.test !== "string" || !scripts.test.trim() || /^echo .*no test specified/.test(scripts.test)) delete commands.test;
  }
  return {
    commands,
    intent: commands.test !== undefined ? "configured" : cfg.gates.noTests === true ? "declared-no-tests" : undefined,
  };
}

export type RecordedTestIntent =
  | { kind: TestIntent }
  | { kind: "park"; reason: "legacy" | "mismatch" | "drift" };

/** Recorded intent check. The caller resolves current settings at the point of use. */
export function recordedTestIntent(events: readonly JournalEvent[], current: ResolvedTestIntent): RecordedTestIntent {
  const { intent, commands } = runStartTestEvidence(events);
  if (intent === undefined) return { kind: "park", reason: "legacy" };
  if (intent !== "configured" && intent !== "declared-no-tests") return { kind: "park", reason: "mismatch" };
  if (!commands || typeof commands !== "object" || Array.isArray(commands)) return { kind: "park", reason: "mismatch" };
  const { test, tipTest } = commands as Record<string, unknown>;
  const usable = (value: unknown): value is string =>
    typeof value === "string" && !!value.trim() && !value.includes(MASK) && !value.includes("\0");
  if ((intent === "configured" ? !usable(test) : test !== undefined) || (tipTest !== undefined && !usable(tipTest))) {
    return { kind: "park", reason: "mismatch" };
  }
  if (intent !== current.intent || test !== current.commands.test || tipTest !== current.commands.tipTest) {
    return { kind: "park", reason: "drift" };
  }
  return { kind: intent };
}
