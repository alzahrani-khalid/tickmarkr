#!/usr/bin/env node
import { DiskSpacePause } from "../run/disk-space.js";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { approve } from "./commands/approve.js";
import { acp } from "./commands/acp.js";
import { beat } from "./commands/beat.js";
import { board } from "./commands/board.js";
import { clean } from "./commands/clean.js";
import { compile } from "./commands/compile.js";
import { doCommand } from "./commands/do.js";
import { doctor } from "./commands/doctor.js";
import { evalCommand } from "./commands/eval.js";
import { fleetCommand as fleet } from "./commands/fleet-screen.js";
import { focusedVerify } from "./commands/focused-verify.js";
import { init } from "./commands/init.js";
import { planCommand } from "./commands/plan.js";
import { profile } from "./commands/profile.js";
import { report } from "./commands/report.js";
import { resume } from "./commands/resume.js";
import { routeCommand } from "./commands/route.js";
import { run } from "./commands/run.js";
import { scope } from "./commands/scope.js";
import { start } from "./commands/start.js";
import { stats } from "./commands/stats.js";
import { status } from "./commands/status.js";
import { ui } from "./commands/ui.js";
import { unlock } from "./commands/unlock.js";
import { verify } from "./commands/verify.js";
import { version } from "./commands/version.js";
import { wait } from "./commands/wait.js";
import { commandHelp, commandOptions, hasHelpFlag } from "./help.js";
import { letItPrint, stoppable } from "./interrupt.js";
import { plainly } from "./plain.js";
import { didYouMean } from "./nearest.js";

/** `report`: the output is the command's answer and goes to stdout whatever its exit code. */
export type CommandResult = string | { out: string; code: number; report?: true };
export type CommandMap = Record<string, (argv: string[]) => Promise<CommandResult>>;

const normalize = (r: CommandResult): { out: string; code: number; report?: true } =>
  typeof r === "string" ? { out: r, code: 0 } : r;

export const COMMANDS = {
  acp, init, doctor, clean, fleet, route: routeCommand, do: doCommand, start, compile, scope, plan: planCommand, run, status, wait, board, stats, resume, report, profile, ui, unlock, approve, beat, version, verify, "focused-verify": focusedVerify, eval: evalCommand,
} satisfies CommandMap;
export type RegisteredCommand = keyof typeof COMMANDS;

const VERSION_FLAGS = new Set(["version", "--version", "-v"]);

const HELP_CMDS = new Set(["help", "-h", "--help"]);

import { BANNER } from "../brand.js";

export const USAGE = `tickmarkr — Checks the commit, not the agent's claim.
usage: tickmarkr <command>
  First time in a project: tickmarkr doctor
  Check a committed branch: tickmarkr verify --local --base main --criteria criteria.txt --files shipping.cjs
  For your coding agent: tickmarkr init

Check a commit
  verify        run the gate battery standalone against merge-base(--base, HEAD)..HEAD — verdict/JSON on stdout, progress on stderr; 2>&1 corrupts the verdict stream (--base main --criteria <file> | --task <id> [--files <glob>] [--author adapter:model] [--no-review] [--verbose] [--json])
  doctor        what a check needs here; asks no model and writes nothing. --probe asks the agent programs and models too, for a review or a run; print capability matrix (--fix writes the test-runner ignore when a safe edit exists)
  init          installs the skill that checks commits (--docs: with a short text for AGENTS.md or CLAUDE.md). --runs: guided setup + doctor for runs (--agent --runs [--force] adds their skills)
  clean         preview reclaimable checkouts and optional log compression (--apply to execute); --setup: what replaces the setup of an earlier version
  version       print the installed version (--dist adds build location and fingerprint)

Have agents do the work, and check it (runs)
  Run one feature: init --runs → start "<idea>" → run → status
  start "<idea>" one sentence → drafted spec, compiled graph and routed plan card (--yes --force; never runs)
  scope <intent> preview locally with --preview; draft after confirmation or --yes (--force to overwrite)
  compile <src> spec → .tickmarkr/graph.json (fails without acceptance criteria)
  plan          dry-run routing table + cost estimate + floor lints
  run           execute the graph (--concurrency N|auto --driver auto|herdr|subprocess|orca|herdr-app|rex --route-strict; auto: herdr, herdr-app, orca, rex, else subprocess)
  status        live run state (--watch --events: JSON documents on stdout, keepalives on stderr; 2>&1 corrupts the stream)
  wait [<run>]  block until attention or run end (--after <line> --timeout <n>s|m|h --json)
  resume <id>   continue a run from its journal
  approve <id> <task>  release a park (--uphold sides with the reviewer and funds a fixed attempt; --by <name> --reason <text>); takes effect on resume
  report <id>   cost/quality report (--md writes Markdown to stdout; redirect to save a record)
  board --json  print the newest run as one JSON line for the Claude Code board pane (--root <dir|glob> --release <dir|glob>, each repeatable). --remote=COMMAND prefers a remote run (10 s bound, one board JSON line), e.g. '--remote=ssh board.example tickmarkr board --json'
  ui            open Home, Run or Evidence (--view home|run|evidence; --setup <id> opens Run Parks)
  stats         all-run channel delivery, red, rescue, author and reviewer statistics
  focused-verify <paths>  request focused tests of the worker’s committed HEAD through its daemon
  unlock        recover a stale run lock or a dead holder’s runner lease
  beat <tier>   supervision beats for orchestrator|orchestrator-context|overseer|overseer-context|watch, --seat <identity> required: beat start|stop|status <tier> owns one detached loop per tier (status is read-only); the legacy beat <tier> records one beat (--stand-down to hand off), and status reads the tier STALE once the beats stop
  do "<task>"    preview, then confirm one routed action (no automatic merge or full run)
  route "<task>" choose a workflow and eligible model from cached evidence (advice only)
  fleet         your team and what needs you (--plain, --json; --edit opens the model editor; --print for CI drift checks)
  fleet recommend [quality|balanced|economy|throughput] [--allow-paid] [--json]  preview only
  fleet policy  preview a reversible team; fleet qualify tests models with a budget; fleet outcomes explains verified history
  fleet scan    refresh local inventory (no model calls); fleet sync previews scoped doctor calls
  profile       show learned routing profile (profile reset = forget history via cursor, keeps telemetry)

Leaving in 4.0.0
  acp           serve Agent Client Protocol v1 over stdio (stdout is protocol only)
  eval          discover and validate fixtures, seed isolated temp repos, then clean them up
  Also: specs in PRD, Spec Kit or GSD form (write native specs), and the Pi Roam panel.

Use tickmarkr <command> --help (or -h) for all options and examples.
Use tickmarkr profile <operation> --help for nested profile help.`;

// pure, testable dispatcher: resolves a command, forwards argv, shapes the result — no side effects.
// missing cmd → USAGE, exit 0; an unknown one is named, with the command it most likely meant, exit 1; a handler throw becomes
// a one-line `tickmarkr <cmd>: <message>` (never a raw stack) at exit 1.
export async function dispatch(
  cmd: string | undefined,
  argv: string[],
  commands: CommandMap = COMMANDS,
): Promise<{ out: string; code: number; report?: true }> {
  const usage = process.stdout.isTTY ? BANNER + USAGE : USAGE;
  if (!cmd || HELP_CMDS.has(cmd)) return { out: usage, code: 0 };
  if (VERSION_FLAGS.has(cmd)) cmd = "version";
  const fn = Object.hasOwn(commands, cmd) ? commands[cmd] : undefined;
  if (!fn) {
    return { out: `tickmarkr: unknown command ${JSON.stringify(cmd)}${didYouMean(cmd, Object.keys(commands)) ?? ""}\nusage: tickmarkr <command>. tickmarkr --help lists the commands.`, code: 1 };
  }
  if (hasHelpFlag(argv)) return { out: commandHelp(cmd, argv), code: 0 };
  try {
    // These two legacy handlers scan the entire argv for help before parsing. Preserve their
    // direct-call API, but never let a literal positional turn back into help at the CLI boundary.
    // verify accepts no positionals; status accepts a run ID, which cannot start with a dash.
    const separator = argv.indexOf("--");
    const literalHelp = separator < 0 ? undefined : argv.slice(separator + 1).find((arg) => arg === "--help" || arg === "-h");
    if (literalHelp && (fn === verify || fn === status)) {
      throw new Error(`literal argument ${JSON.stringify(literalHelp)} after -- ${fn === verify ? "is not accepted: verify takes no positional arguments" : "is not a valid run ID"}`);
    }
    return normalize(await fn(commands === COMMANDS ? plainly(cmd, argv) : argv));
  } catch (err) {
    // Node explains here how to pass a dash as text, which a misspelled option does not need.
    const [, option] = (err as { code?: unknown }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? /^Unknown option '(-[^']*)'/.exec((err as Error).message) ?? [] : [];
    if (option) {
      return { out: `tickmarkr ${cmd}: Unknown option '${option}'${didYouMean(option, commandOptions(cmd, argv)) ?? "."} tickmarkr ${cmd} --help lists the options.`, code: 1 };
    }
    return { out: `tickmarkr ${cmd}: ${(err as Error).message}`, code: err instanceof DiskSpacePause ? 2 : 1 };
  }
}

/** What was written to it so far is out, or nobody reads it any more. */
const drained = (stream: NodeJS.WriteStream): Promise<void> => new Promise((done) => { stream.on("error", () => done()); stream.write("", () => done()); });

/* v8 ignore start -- binary entry: printing + process.exit side effects, not unit-testable (ROADMAP crit 2) */
// node realpaths the main module (import.meta.url) but argv[1] keeps the symlink path —
// a globally-linked `tickmarkr` bin silently no-oped here (OBS-10); compare realpaths
const argv1Real = (() => { try { return process.argv[1] ? realpathSync(process.argv[1]) : ""; } catch { return ""; } })();
if (argv1Real && import.meta.url === pathToFileURL(argv1Real).href) {
  const [cmd, ...argv] = process.argv.slice(2);
  stoppable(process.argv.slice(2), () => dispatch(cmd, argv)).then(({ out, code, report }) => {
    const written = letItPrint(process.argv.slice(2), code);
    // byte-identical streams: usage + success → stdout; a handler throw → stderr (original behavior).
    // A focused-verify verdict is JSON on stdout whatever its exit; only its thrown errors use stderr.
    // So is a clean report: a partly failed cleanup still names the recovery refs of what it removed.
    const verdict = report || (cmd === "focused-verify" || cmd === "clean" || code > 128) && out.startsWith("{");
    if (out) ((code === 1 || code > 128) && !out.endsWith(USAGE) && !verdict ? console.error : console.log)(out);
    // A report can be larger than a pipe takes at once (a red `verify --json`), and leaving at once would cut it off.
    const all = () => Promise.all([process.stdout, process.stderr].map(drained)).then(written);
    if (cmd === "do" || cmd === "clean") { process.exitCode = code; void all(); }
    else if (code !== 0) void all().then(() => process.exit(code));
    else void all();
  });
}
/* v8 ignore stop */
