import type { RegisteredCommand } from "./index.js";

type Help = { usage: string; description: string; options: Record<string, string>; examples: string[] };

// Queue row 367 Phase 2 (D-2187 add.18, add.21 (2)): the Artificial Analysis key recipe doctor and init both carry.
const AA_KEY_RECIPE = "Artificial Analysis key (free key: artificialanalysis.ai), for new-model tier evidence: export ARTIFICIAL_ANALYSIS_API_KEY, or save it once in the macOS Keychain with security add-generic-password -a \"$USER\" -s ARTIFICIAL_ANALYSIS_API_KEY -w (the trailing -w prompts, so the value stays out of argv). With neither, an interactive terminal is asked once with hidden input; without a terminal, in CI, in a seat or in a task checkout nothing is asked and the missing-key hint is printed. Agents never receive the key: workers, judge, review and consult seats and doctor's model probes run without ARTIFICIAL_ANALYSIS_API_KEY, while build, test, lint and oracle commands keep your environment.";

// Descriptions live beside dispatch, not in mutating command bodies. The parser/registry drift
// test checks these option names against production source; adding a command requires help here.
export const COMMAND_HELP = {
  clean: {
    usage: "clean [options]", description: "Preview abandoned checkouts with proven local ownership. Keep branches, existing recovery refs, journals and reports. With --setup: show what replaces the skills and guidance texts that an earlier version put into this project.",
    options: {
      "--setup": "Show what 3.0.0 would replace in this project, and change nothing. With --apply do it: only what equals a release byte for byte, with the originals in .tickmarkr/old-setup. Edited, linked and unknown files stay, and are named. Takes no other option than --apply, --keep-runs, --remove-runs and --json.",
      "--keep-runs": "With --setup: keep the skills that drive tickmarkr run.",
      "--remove-runs": "With --setup: move the skills that drive tickmarkr run away too. Refused while a run is unfinished.",
      "--apply": "Execute eligible actions under the repository run lock. The default is a read-only preview.",
      "--run <id>": "Limit cleanup to one run. Skip shared verification and baseline checkouts.",
      "--archive-staged": "Include staged checkouts and preserve their index separately before removal.",
      "--logs-older-than <days>": "Compress unchanged, successful worker logs of ended runs older than this many days. Off by default.",
      "--sessions-older-than <days>": "Delete the session files that Claude Code kept in your home for removed task checkouts of ended runs, when they are older than this many days. Off by default.",
      "--json": "Print the inventory and any action results as JSON.",
    },
    examples: ["clean --setup", "clean --setup --apply --remove-runs", "clean", "clean --run run-123 --archive-staged", "clean --logs-older-than 30 --apply", "clean --sessions-older-than 7"],
  },
  "focused-verify": {
    usage: "focused-verify <test-path>...",
    description: "Request up to eight exact tracked Vitest test paths at the active worker's committed HEAD. Prints JSON and exits 0 for green, 1 for red or 2 for inconclusive. Focused results are advisory.",
    options: {}, examples: ["focused-verify tests/run/focused-verify.test.ts"],
  },
  acp: {
    usage: "acp", description: "Serve Agent Client Protocol v1 over stdio. Stdout contains protocol lines only; diagnostics go to stderr. End of input exits without stopping any run.",
    options: {}, examples: ["acp"],
  },
  init: {
    usage: "init [options]", description: `Install the skill that checks commits, and say what the first check would miss. It asks nothing, needs no model and writes no settings. With --runs, --yes or --fresh, and in a project that has runs already: set up repository/global config, a starter spec and adapter health. ${AA_KEY_RECIPE}`,
    options: {
      "--global-dir <path>": "Use this global configuration directory.",
      "--agent": "Only the skill that checks commits, also in a project that has runs: install the skill that checks commits, tickmarkr-verify, for each coding agent that this project uses, and offer a short text for AGENTS.md or CLAUDE.md. It needs no settings and no model, and changes nothing that is there already.",
      "--runs": "Set this project up for tickmarkr run, as before 3.0.0: settings, a starter spec, a look at the agent programs and your team. With --agent also install or update the skills that drive runs. Remove leftovers only with shipped-bytes proof (one complete snapshot for directories, same-path released bytes for retired files); name every removal. Keep complete earlier snapshots intact until a forced or consented refresh is applied. Keep and report unproven content; never follow links, dangling links or linked host ancestors.",
      "--force": "Refresh existing reserved skill files/docs with consent; keep added files, report unproven paths and symbolic links, and never write through links.",
      "--docs": "Include agent guidance documents with --agent.",
      "--fresh": "Force fresh adapter probes instead of reusing recent health.",
      "--yes": "Skip the interactive setup wizard and use defaults.",
      "--remove": "Reverse init: delete state, docs block, unedited spec and prune worktrees; sweep proven retired files, then remove skills only with one complete shipped snapshot's path-and-byte proof, marker optional. Name removals; keep and report unproven content and symbolic links without following them.",
    }, examples: ["init --docs", "init --runs", "init --runs --yes", "init --agent --runs --force --docs", "init --remove"],
  },
  doctor: {
    usage: "doctor [options]", description: `Say what a check of a commit needs here: a commit, a base, a test command, current packages. No model call, no agent CLI, no write. With --probe or another option, and in a project that has runs already: probe configured adapters and models and print diagnostics. Probing may make model calls and refresh a stale catalog. Each configured provider endpoint (the Claude base URL, the codex model_provider base_url) gets one bounded TCP connect probe and a listening or down line. ${AA_KEY_RECIPE}`,
    options: {
      "--local": "Only what tickmarkr verify --local needs here, also in a project that has runs. Use it alone.",
      "--probe": "Ask the agent programs and their models: a review or a run needs them. Writes .tickmarkr/doctor.json.",
      "--models": "Include full per-model diagnostics.",
      "--adapter <id>": "Probe this adapter's configured models; repeatable, unioned with --model, including routing exclusions.",
      "--model <adapter:model>": "Probe exactly this configured model; repeatable, without role-preference expansion. Merge verdicts into the cache.",
      "--all": "Probe every configured model; default probes routing-reachable channels plus review, consult and judge preferences.",
      "--fix": "Run normal probes and repair the test-runner ignore when a safe edit exists.",
      "--fix-only": "Repair and verify the test-runner ignore locally; skip model probes and catalog refresh.",
      "--cached": "Read cached diagnostics without probing or refreshing the catalog.",
      "--cached-only": "Alias for --cached.",
      "--probe-preflight": "Disclose configured model/probe counts and affected files without probing.",
      "--preflight": "Alias for --probe-preflight.",
      "--refresh-catalog": "Refresh only the model catalog; use as the sole option.",
      "--catalog-only": "Alias for --refresh-catalog; use as the sole option.",
      "--ask-keys": "Ask again for a missing Artificial Analysis key even though this workspace recorded a skip (Enter at the prompt records one in doctor.json, never the key). On macOS a yes saves the entered key to the Keychain through security on stdin, never argv; elsewhere it serves this command only.",
    }, examples: ["doctor", "doctor --probe", "doctor --probe-preflight", "doctor --fix-only", "doctor --models", "doctor --refresh-catalog", "doctor --ask-keys"],
  },
  fleet: {
    usage: "fleet [options] | fleet scan | fleet sync | fleet policy | fleet qualify | fleet outcomes | fleet recommend [quality|balanced|economy|throughput] [--allow-paid]",
    description: [
      "Your AI team: ↑↓ choose, Enter open, Esc back. Start with Check model access or Recommend a team → Balanced.",
      "Browsing is free. Guided reviews default to Not now. Confirm separately to use quota, save settings or approve a team.",
      "See new models: preview a single listed Claude Code version with Check access (c in model details). No tier or job is granted.",
      "Check model access: preview the same configured models as fleet sync. Advanced r previews the full default doctor scope.",
      "Team across projects: make saved job choices your defaults, follow them here, or see which settings apply.",
      "Advanced controls:",
      "Tab or 1–5: Overview, Models, Team, Updates, Settings. / finds models across CLIs or filters Updates.",
      "g: preview a subscription team. In model details, v previews one worker challenge (Enter can spend quota), l stages a level. In Updates, p reviews a replacement.",
      "Team: Enter for quick choices, e for the full role editor. Settings: e for advanced membership and steering.",
      "Review questions and your cached team. Jump with a (actions), w (workers), b (blocked). Enter opens a row; ? shows help.",
      "Use s to review staged changes, then Enter to save. Use r to preview live checks, then Enter to spend quota or Esc to cancel. An invalid config exits 1.",
      "",
      "No model calls or team changes:",
      "  scan       Check local inventory and save private observations, even with --json. A new version is not an approved replacement.",
      "  sync       Preview the scoped doctor command. Running that command separately can spend tokens.",
      "  policy     Show your approved strategy, eligibility and fallbacks. Add a strategy to preview; repeat with --confirm TOKEN to approve for future runs. See policy history, rollback and disable.",
      "  qualify    Preview targeted challenges (--auto or --model adapter:model). Only --budget N authorizes up to N launches; API paths also require --allow-paid and an exact model.",
      "  outcomes   Summarize verified worker and reviewer evidence; reset starts a new local window.",
      "  recommend  Compare eligible teams (default: balanced, subscriptions only). A gap means a requirement could not be met.",
    ].join("\n"),
    options: {
      "--updates <mode>": "With policy: manual, assisted (default), or automatic. Automatic follows only approved families with fresh evidence.",
      "--latest <adapter:model>": "With policy: follow a versioned worker family from this approved model; repeat for different families.",
      "--confirm <token>": "With policy: approve exactly the current preview. An outdated token cannot apply a different team.",
      "--auto": "With qualify: consider eligible subscription candidates and new Codex successors.",
      "--model <adapter:model>": "With qualify: select an exact worker to challenge. Repeat instead of using --auto.",
      "--preview": "With qualify: explicitly request a read-only preview, incompatible with a budget.",
      "--budget <N>": "With qualify: authorize 1 to 10 launch attempts in this invocation, not a token or dollar limit.",
      "--timeout-ms <N>": "With qualify: limit each launch to 1 through 60000 milliseconds.",
      "--allow-paid": "Include API paths in recommend or policy. With qualify requires a specific --model and a separate --budget.",
      "--plain": "Print text with or without a terminal.",
      "--json": "Print the team, needs, editable lines and inventory, or the recommendation for recommend. For the main screen, read-only except for scan. Policy confirmation, qualification budgets and outcomes reset still act. Cannot combine with --yes, --set, --save or --fresh.",
      "--yes <id>": "Answer yes to an item by its id (from --json) and print the save as text: what each change is after and before, the files it writes and who reads them, and the lines of the file. Repeat for several items. Saves nothing without --save. An id the fleet does not ask about now (an item already answered, say) exits 1: a script that repeats the line reads --json first.",
      "--set <line>=<models>": "Change one line by hand, as Enter on the line does on the screen: a shape, judge, review or consult, and the models for it as adapter:model separated by commas, in order (from --json's lines). A shape's line is given out one of three ways, named before its models: plan=complexity:codex:gpt-6-astra,claude-code:opus (by how complex the task is), =ordered: (the first that works takes every task) or =any: (the cheapest does); a bare list keeps the line's way, and a line that has none is given out by complexity. hardFrom=<2 to 10> sets where very complex starts, for every line given out by complexity; mode=partner-led, risk-based or staff-led; <shape>.floor=cheap, mid, frontier or mode (the shape's own bar, or what the routing mode says); or a KEPT OUT list by its config path (deny.models, deny.workers.models), which may gain entries and keeps every entry it has. --set removes no KEPT OUT rule: naming a model a rule keeps out, or a list without an entry it has, is refused by the rule's name and nothing is written; a rule is removed from its own line of KEPT OUT on the screen, or in the config file. Prints the save. Repeat for several lines. Saves nothing without --save.",
      "--save": "With --yes or --set: write what the printed save shows, after the candidate config has loaded.",
      "--advanced": "Start in the five-section workspace. Esc on Overview returns to the guided menu.",
      "--edit": "Open the 2.24.0 model editor (models, shapes, steering) instead of the screen. With --edit a plain TTY run asks before probing models when the cache is stale (60 minutes): probe now, open cached verdicts, or quit.",
      "--require-current <adapter:alias>": "With --pick only. Require the selected seat to match a current Claude Code family target (e.g. claude-code:opus) and its own fresh doctor evidence. Reports current.identity or refuses; never replaces the pick or probes.",
      "--pick <role>": "Resolve one role seat as exactly one JSON object on stdout without launching it (worker and consult without prefer refuse). The JSON adds skips and cache { ageMs, stale }; each skipped preference also prints one stderr line `skipped <entry> (<channel>) — <reason>: <detail>`. The doctor cache is read at any age: a cache 60 minutes or older is reported stale in the JSON and by one stderr line `doctor cache is <age> old (stale)`; a missing cache refuses. Judge and review require --author: without it the pick exits 2 with stdout empty and one stderr context-required line.",
      "--author <adapter:model>": "The worker whose diff the judge or review seat would judge; returns the seat the run would choose for that author (a same-vendor judge fallback adds judgeIndependent: false). Only with --pick judge or review.",
      "--exclude-vendor <vendor>": "Exclude a vendor from --pick; repeat for multiple vendors.",
      "--print": "Print fleet configuration without opening the editor.",
      "--why": "Include routing eligibility explanations in printed output.",
      "--global-dir <path>": "Use this global configuration directory.",
      "--fresh": "Run live checks before opening the screen, without preview. Can spend quota or incur charges. Without this flag, the editor asks before a stale-cache probe.",
    }, examples: ["fleet", "fleet scan", "fleet sync --json", "fleet qualify --auto --preview", "fleet policy balanced --updates assisted --latest codex:gpt-6.2-astra", "fleet outcomes", "fleet recommend balanced", "fleet recommend quality --allow-paid --json", "fleet --plain", "fleet --json", "fleet --yes setup --save", "fleet --set implement=complexity:codex:gpt-6-astra,claude-code:opus --save", "fleet --set hardFrom=7", "fleet --print --why", "fleet --pick consult", "fleet --pick review --author claude-code:opus --exclude-vendor openai"],
  },
  do: {
    usage: 'do "<task>" [options] | do --committed [options]',
    description: "Preview one action in a clean, trusted Git repository. Confirm in the terminal, or repeat with the preview token. Scripts and JSON preview by default. Subscription seats only. Project checks can execute code. Never merges or starts a run.",
    options: {
      "--files <path>": "Exact tracked file; repeat for each approved path. Overrides a unique tracked name in edit requests. Required for committed work.",
      "--criteria <file>": "Trusted checks; bounded edits can suggest tracked criteria.txt or acceptance.txt. Commands can execute.",
      "--committed": "Check existing committed work without selecting a new worker.",
      "--base <ref>": "Required base for committed work. New edits always start at HEAD.",
      "--author <adapter:model|human>": "Required actual writer of committed work. Agent-written work needs independent review.",
      "--no-review": "Only for human commits with command/test criteria. No agent calls or review credit.",
      "--preview": "Show the exact proposed action and stop without dispatch.",
      "--from-preview <file>": "Reuse a saved JSON preview outside the checkout. Still requires approval.",
      "--confirm <token>": "Confirm the same preview once, within 15 minutes. May spend model quota.",
      "--json": "One JSON result. A preview is not completion or proof.",
    }, examples: ['do "Where is the parser?" --preview', 'do "Fix rounding" --files src/round.ts --criteria checks.txt --json', 'do --committed --base main --author human --files src/round.ts --criteria checks.txt --no-review'],
  },
  route: {
    usage: 'route "<task>" [options] | route --committed [options]',
    description: "Recommend a workflow and worker from cached evidence only. No writes, calls, dispatch or verification. Exit 0 for advice, 2 for missing information or staffing.",
    options: {
      "--files <path>": "Intended file or glob; repeat for each path. This does not set a gate scope.",
      "--committed": "Verify an existing committed diff; do not select a new worker.",
      "--allow-paid": "Preview explicit API channels within saved policy. Default: subscriptions only. Never grants consent.",
      "--json": "Print one decision on stdout, including blockers.",
    }, examples: ['route "Why does the parser stop?"', 'route "Fix rounding for negative values" --files src/round.ts --json', 'route --committed'],
  },
  start: {
    usage: 'start "<what you want built>" [options]', description: "Turn one sentence into specs/<slug>.intent.md, a drafted native spec, a compiled graph and a routed plan shown as a card. Drafting requires TTY confirmation or --yes and may make model calls; start never runs the graph.",
    options: {
      "--yes": "Confirm the disclosed drafting action without a TTY prompt.",
      "--force": "Allow overwriting an existing specs/<slug>.intent.md or specs/<slug>.spec.md.",
    }, examples: ['start "add a health endpoint" --yes'],
  },
  compile: {
    usage: "compile <spec-dir-or-md> [options]", description: "Compile source into .tickmarkr/graph.json; acceptance criteria are required.",
    options: {
      "--type <speckit|prd|gsd|native>": "Select the source format explicitly.",
      "--dry-run": "Validate and report without saving the graph.",
      "--strict": "Treat all native authoring lint findings as blocking errors.",
    }, examples: ["compile feature.spec.md --type native --dry-run", "compile feature.spec.md --strict"],
  },
  scope: {
    usage: "scope <intent-file> [options]", description: "Draft a native spec beside an answered intent. Authoring requires TTY confirmation or --yes and may make model calls.",
    options: {
      "--preview": "Validate locally and show cached candidate, destination and call budget; no probes, model calls or writes.",
      "--yes": "Confirm the disclosed authoring action without a TTY prompt.",
      "--force": "Allow overwriting the destination spec after confirmation.",
    }, examples: ["scope feature.intent.md --preview", "scope feature.intent.md --yes", "scope feature.intent.md --yes --force"],
  },
  plan: {
    usage: "plan [options]", description: "Print the compiled graph's routing preview, cost estimate and floor lints without dispatching workers. Exits 1 when a task cannot start.",
    options: {
      "--mode <risk-based|partner-led|staff-led>": "Preview routing under the selected mode.",
      "--driver <auto|herdr|subprocess|orca|herdr-app|rex>": "Preview the execution driver; auto picks herdr, then herdr-app, then orca, then rex from host markers, else subprocess.",
      "--concurrency <N|auto>": "Preview the run at this many tasks at once.",
    }, examples: ["plan", "plan --mode risk-based --driver subprocess"],
  },
  run: {
    usage: "run [options]", description: "Execute the compiled graph with production preflight, gates and run locking.",
    options: {
      "--concurrency <N|auto>": "Work on this many tasks at once. auto takes as many as the graph can use and this machine carries.",
      "--set concurrency=<N|auto>": "Change the live run's concurrency and exit. Starts no run and takes no other option. Tasks already running go on; a resume keeps the count.",
      "--driver <auto|herdr|subprocess|orca|herdr-app|rex>": "Choose the execution driver; auto picks herdr, then herdr-app, then orca, then rex from host markers, else subprocess.",
      "--route-strict": "Refuse routing conflicts and lints before dispatch.",
      "--no-explore": "Disable learned routing exploration for this run.",
      "--mode <risk-based|partner-led|staff-led>": "Override the routing mode for this run.",
      "--quality": "Compatibility alias for --mode partner-led; cannot combine with --mode.",
      "--supersedes <run-id>": "Record that this engagement supersedes the named run.",
    }, examples: ["run --concurrency 2 --driver subprocess --route-strict", "run --set concurrency=1"],
  },
  status: {
    usage: "status [<run-id>] [options]", description: "Show a named run or the latest run. With --watch --events, stdout is one JSON document per decision event and stderr carries keepalive lines. Do not merge stdout and stderr (2>&1 corrupts the JSON document stream).",
    options: {
      "--json": "Print one validated versioned snapshot of the named or newest run; cannot combine with --watch.",
      "--oneline": "Print a compact snapshot and exit.",
      "--watch": "Follow updates; on a TTY open Run unless plain output or event streaming is selected.",
      "--plain": "Use line-mode output with --watch, including on a TTY.",
      "--events": "With --watch, replay and follow decision events as JSON documents on stdout.",
      "--jsonl": "Alias for --events.",
      "--decision-events": "Alias for --events.",
      "--webhook <url>": "With --watch, POST decision events to this URL.",
    }, examples: ["status --oneline", "status run-example --watch --plain", "status run-example --watch --events"],
  },
  wait: {
    usage: "wait [<run>] [--after <line>] [--timeout <n>s|m|h] [--json]",
    description: "Wait once for a run to need attention or end. Without a run, attach to the live graph lock owner. Poll once per second; the earliest new run-end, task-human or task-failed row wins, then proven daemon death, then timeout. Exit codes: run-end 0 (including an already ended run that was not superseded), park 3, task-failed 4, daemon-death 5, disk-space-pause 5 (free space before resuming), superseded 5 (inspect the successor), timeout 6, no live lock unnamed 7, seat 8 (a nonblank TICKMARKR_SEAT returns at once: a seat never waits); unknown run, unreadable journal or bad flag 1. Prints the green-rule fields and each open park's admitted commands for you to run.",
    options: {
      "--after <line>": "Consider qualifying rows after this physical journal line; defaults to the line count when called.",
      "--timeout <n>s|m|h": "Exit once with code 6 after this duration unless a row or proven daemon death wins at that tick.",
      "--json": "Print one JSON object with cause, deciding journal line and a validated status snapshot.",
    }, examples: ["wait", "wait run-example --after 120 --timeout 30m", "wait run-example --json --timeout 1h"],
  },
  board: {
    usage: "board --json [--root <dir|glob>]... [--release <dir|glob>]... [--remote=COMMAND]",
    description: "Print the newest run across this repository's worktrees and any named state roots as exactly one JSON line (wire version 1) for the Claude Code board pane. With no run it prints the empty shape and still exits 0; invalid run data, a missing --json, an unknown option or a positional exits 1.",
    options: {
      "--json": "Required: print the board snapshot as exactly one JSON line on stdout.",
      "--root <dir|glob>": "Also search this state root (a .tickmarkr folder, or a glob of them); repeat for more roots.",
      "--release <dir|glob>": "Show a release card for the newest of these release folders (a folder or glob); repeat for more.",
      "--remote=COMMAND": "Run one shell command with a 10 s bound and require one board JSON line on stdout. Prefer its snapshot. Read the local board only if the remote reports an empty answer.",
    }, examples: ["board --json", "board --json --root '../*/.tickmarkr' --release 'releases/*'", "board --json '--remote=ssh board.example tickmarkr board --json'"],
  },
  stats: {
    usage: "stats", description: "Print all-run channel delivery, failure, rescue, author and reviewer statistics. Takes no run ID.",
    options: {}, examples: ["stats"],
  },
  resume: {
    usage: "resume <run-id> [options]", description: "Continue a run from its journal through production preflight and gates.",
    options: {
      // Queue row 372 (D-2186): the flag still accepts and journals the changed graph identity. The
      // sentences after that name only the release src/run/split-release.ts ships.
      "--graph-changed": "Accept and journal a changed graph identity for this run. A parked task whose definition changed is released at that resume as a new engagement with reset round counters when the change is proved, the read of its work proves a committed head or no commits, and the park is not a human-gate or an attempt-cap park. Its committed head is re-gated with no worker or, with no commits, a fresh worker is dispatched. A human-gate park whose definition keeps the gate, an attempt-cap park, an open park whose own definition did not change and an unproved change (a definition unrecorded at the park, or a task-work read that proves neither a committed head nor that there are no commits) keep their park and say so. The release output names the stop path: the run had ended, or the run was stopped before it ended. A grant on a changed task is recorded as incorporated when the loaded files[] cover the full approved scope. If coverage is missing or unproved, fold the named paths into the task’s files[] in the spec, recompile, and resume with --graph-changed.",
      "--retry-failed": "Retry failed tasks.",
      "--readmit <adapter:model>": "Readmit a channel this run excluded run-wide (a no-trailer demotion, a channel exclusion or a dead-channel failover): one channel-readmit journal row per channel is written before the exclusion replay, so the channel routes again and its no-trailer streak starts at zero. Every resume re-queues a task parked because those exclusions emptied its routing pool; a pool still empty parks it again. Repeatable.",
      "--driver <auto|herdr|subprocess|orca|herdr-app|rex>": "Choose the execution driver; auto picks herdr, then herdr-app, then orca, then rex from host markers, else subprocess.",
      "--concurrency <N|auto>": "Work on this many tasks at once from here on. Without it, the count the run was last given by a flag or by run --set stays; else the configuration decides.",
    }, examples: ["resume run-example --driver subprocess", "resume run-example --retry-failed"],
  },
  report: {
    usage: "report [<run-id>] [options]", description: "Report on a named or latest run. Markdown goes to stdout; redirect stdout to save an execution record beside the spec.",
    options: {
      "--md": "Write the Markdown execution record to stdout; does not create a Markdown file.",
      "--compare <baseline-run-id>": "Include cost, gate and duration deltas with an environment comparability guard.",
      "--bundle <path>": "Write a portable JSON proof bundle to this local path.",
    }, examples: ["report run-example --md > feature.record.md", "report run-example --compare run-baseline", "report run-example --bundle proof.json"],
  },
  profile: {
    usage: "profile [reset|discount <run-id> [<task-id>]|discounts] [options]",
    description: "Show learned routing, reset the history cursor, append a discount or list discounts. Use profile <operation> --help for details.",
    options: {
      "--explain <shape> <adapter:model> [sub|api]": "Explain the learned score for a shape and channel (default billing: sub).",
      "--weight <0|0.5>": "Required for discount: set the evidence weight.",
      "--reason <text>": "Required for discount: explain the evidence claim.",
    }, examples: ["profile", "profile --explain implement fake:fake-1 sub", "profile discount run-example T1 --weight 0.5 --reason 'infra incident'", "profile discounts", "profile reset"],
  },
  ui: {
    usage: "ui [<run-id>] [options]", description: "Open the cockpit on a TTY. Delivered views: 1 Home, 4 Run, 5 Evidence. Fleet, Plan and Health remain CLI commands: tickmarkr fleet, tickmarkr plan, tickmarkr doctor. Without a TTY use tickmarkr fleet --print or tickmarkr status --watch.",
    options: {
      "--view <home|run|evidence>": "Choose a delivered view; default home (an empty repository opens Home).",
      "--setup": "Open Run Parks for the positional run ID, or latest run; overrides --view.",
    }, examples: ["ui", "ui run-example --view run", "ui run-example --view evidence", "ui --setup run-example"],
  },
  unlock: {
    usage: "unlock <run-id> [--owner-stopped] [--yes] | tickmarkr unlock --garbage [--yes] | tickmarkr unlock --runner-lease [--yes]", description: "Recover a run lock or a dead holder’s runner lease after confirmation. Recovery rereads the preview before acting.",
    options: {
      "--owner-stopped": "Confirm that a daemon this machine cannot verify has stopped, for example after its host restarted. Releases that run's lock and repository claim. A lock refreshed within the last minute still refuses.",
      "--garbage": "Recover an unparseable lock identified by its bytes/inode; no run ID is invented.",
      "--runner-lease": "Preview a dead holder’s runner lease and its protected processes. End proved processes and move the lease aside once they are all gone.",
      "--yes": "Confirm removal without a TTY prompt; all holder and race checks still apply.",
    }, examples: ["unlock run-example --yes", "unlock --garbage --yes", "unlock --runner-lease"],
  },
  approve: {
    usage: "approve <run-id> <task-id> [options]", description: "Append a validated park decision. A running owner may enact it; a closed run requires a separate resume. Decisions cannot be undone.",
    options: {
      "--park <line>@<ts>": "Bind the decision to the park token status prints (a failed task's recheck binds its failure token); refused once a newer park opens.",
      "--definition <id>": "Bind the decision to the task you saw, by the `definition` its park has in `status --json`; refused, also by a later resume, once the task was compiled into another one.",
      "--gate <gate>": "Bind a waive to the park's failed gate; refused when the park failed another gate.",
      "--files <glob,…>": "Widen a scope-request park with comma-separated repository-relative globs (a comma inside braces stays in one glob, so brace globs stay whole; an unbalanced brace refuses), or grant exact recorded repair hint paths on a park released with --uphold or --recheck; required for scope approval.",
      "--by <name>": "Name the actor (default: current OS user).",
      "--reason <text>": "Record the decision reason.",
      "--ruling <text>": "Record a binding ruling for this task that the run's review briefs and verify's brief carry verbatim; the worker's prompt and repair brief do not carry it.",
      "--waive": "Waive only the identified failed gate. An infrastructure park left by a review with no verdict admits `--waive --gate review` only when its executed full test and every other enabled gate passed on the parked commit; it merges and owes the review until `verify --record` discharges it.",
      "--uphold": "Uphold a review failure and fund a fixed attempt.",
      // Row 413 (D-2187 add.69): the park default flips a documented behaviour, so the option states it.
      "--recheck": "Request rechecking an infra or failed-gate park; satisfies no gate. A red recheck parks the task on its first red gate unless --on-red repair is given.",
      "--on-red <park|repair>": "On a red recheck, park (the default) waits for your next decision; repair dispatches a repair at once.",
      "--review-rounds <N>": "Set a positive integer review-round ceiling that binds only this approval engagement; a later approval without --review-rounds restores the built-in default.",
    }, examples: [
      "approve run-example T1 --park 42@2026-09-26T08:00:00.000Z --by operator --reason 'ready to proceed'",
      "approve run-example T1 --waive --park 42@2026-09-26T08:00:00.000Z --gate review",
      "approve run-example T1 --recheck --park 42@2026-09-26T08:00:00.000Z --reason 'infra recovered'",
      "approve run-example T3 --recheck --park 57@2026-09-26T08:05:00.000Z --reason 'failed task: re-gate its landed commits'",
    ],
  },
  beat: {
    usage: "beat <start|stop|status> <orchestrator|orchestrator-context|overseer|overseer-context|watch> --seat <identity> | beat <tier> --seat <identity> [options]",
    description: "start launches one detached --loop beat per tier and exits 0 only after reading back that child's own advancing beat; stop retires only that recorded generation and reads back DISARMED; status is read-only and exits nonzero for STALE, MISMATCH, UNREADABLE or a dead invocation's leftovers. The legacy <tier> form writes one supervision beat using the recorded arm: stood-down arms stay DISARMED until explicitly re-armed; stopped beats become STALE. " +
      "Legacy migration: start refuses a legacy (unowned) ARMED/STALE arm nonzero and prints its exit under the RECORDED seat — `tickmarkr beat <tier> --seat <seat> --stand-down` (`--seat=<seat>` when the seat begins with a dash), after \"stop pid <N> first\" when its --loop writer is still alive (tickmarkr never signals a process it did not launch, nor takes its live claim; an arm with no recorded seat gets no invented one) — then start owns the tier and reads back ARMED. A writer stopped inside its claimed tick does not strand that step: the --stand-down reclaims the claim it died holding, printing the notice; while the writer lives, the step waits and refuses BUSY. " +
      "Claims — actors IN: compliant claim contenders (start, stop and each legacy write — one-shot, --new-arm, --loop tick, --stand-down — through this CLI), a crashed owner (holder pid ESRCH or a zombie, its claim and records left behind) and a killed compliant recovery or release taker (dead at any step of the one claim-removal path); OUT, the one residual: an external writer editing, replacing or deleting claim, lock or record files outside this CLI, under which nothing beyond the identity MISMATCH refusals is promised (its edit between a final claim check and the mutation's own system call is not seen — there is no filesystem compare-and-rename). A claim records its holder pid and birth (its runtime's own start record, read with no process probe) and, for a launch claim, the launched writer publishing under it. Every claimant takes over a held claim only when every pid read from that claim's own bytes is confirmed dead (ESRCH or a zombie) — the legacy {tier, token, pid, claimedAt} claim included — printing the reclaim notice with its final result even when it then had to wait or refuse; a live, reused or unreadable holder or writer is never taken over: start tries once, every other claimant waits at most 20 attempts 250 ms apart, then refuses BUSY with nothing written. A launched writer acts under its launcher's claim only while that launcher is not confirmed dead, recording itself as the claim's writer before its first act; once the launcher is dead, a writer past its first beat releases that claim itself (with a notice) and takes the tier claim like any writer — or, when that launcher died before binding its arm epoch, exits right after the release, leaving an abandoned launch the next start, stop or legacy write retires — and one still launching refuses having written nothing; a killed start neither strands stop nor lets recovery take the claim from a live writer. Under its launcher's claim the writer checks nothing after its last act (each act verified the claim last), so start's release after its read-back never ends the loop it launched. A claim is removed in one way only, by recovery and by its holder's release alike: under a per-claim removal lock that appears already naming its taker's pid and birth, once no claimed act is running under those bytes (a release waits up to 2 s, a recovery refuses BUSY), the checked bytes are moved aside into the lock and kept only when they are exactly those bytes — other bytes found there are put straight back, and a claim linked while that removal is under way is never acted under: its claimant withdraws exactly the claim it linked and refuses BUSY (its next attempt links afresh). Claim bytes an invocation could not remove — another live taker held them or moved them aside, even on a mistaken death proof, or its release was refused — stay provably that process's strand wherever they are (its pid, its checked birth and a token none of its invocations still holds): while a live taker holds them every claimant is BUSY naming it; once none does, that process's own next start, stop or legacy write withdraws them from the claim path, or discards them from a killed taker's lock instead of restoring them, with a notice; its own status reports them as its stranded claim wherever they are — on the claim path or moved aside into a live or dead taker's lock, naming that taker — with the recovery command (to run once a live taker has finished or exited); and once that process has exited they are a dead claim any start, stop or legacy write reclaims — so no caller, a long-lived bridge included, needs to exit before recovery completes, and no claim is left that nobody acts under and nobody can recover. Killed-taker recovery: a lock whose taker is confirmed dead is recovered by the next start, stop or legacy write with a notice naming that taker — bytes it moved aside are discarded when every pid they record is dead, otherwise restored — and that invocation also removes the act markers, <tier>.stage.<pid>.<id> directories and the pid-named entry a taker killed while assembling or releasing its lock (before its owner entry is written, or after it is moved out) left, each with a notice naming the dead pid; a live or unprovable taker's lock is never taken (BUSY, naming it). \"Never taken over\" therefore means: only a claim or lock proven dead is reclaimed, exactly as checked; nothing live or unknown is taken, and no claim, lock or stage directory is ever the operator's to remove by hand. Dead owners recover the same way: a generation whose recorded pid is confirmed dead, or a launch abandoned before it bound its pid or arm epoch (no launch holds the claim and no recorded process is alive), is retired — its owner record removed, nothing signalled — by the next stop (which stands its arm down and reads back DISARMED), by start (which stands it down, then launches and reads back ARMED) or by a legacy write from that seat (whose requested write then proceeds: a one-shot records its beat on that arm, --stand-down stands it down, --new-arm/--loop replace it), each printing the recovery; an owner whose recorded process lives is never retired this way. Every claimed mutation — each owner record rename, log open, spawn, signal and removal, and each record a staged stand-down, arm or beat write changed — is one claimed act: it marks the claim, re-runs its owner-generation check inside the act (a staged write also compares every supervision record with what it was staged from), then verifies the claim LAST, immediately before the mutation. No claim removal lands inside an act, and a claim, owner or arm replaced before that final check lands nothing further: nothing more is written, signalled or removed and the invocation refuses nonzero at its next check, its release included (a launched writer under its launcher's claim has no release: what its acts landed, they landed under the verified claim). Status (beat status <tier> and the legacy <tier> --status) only observes: over a dead claim or a killed taker's or writer's leftovers it changes no file, exits nonzero naming the dead pids and prints the command that recovers them, and it names every live holder (the claim's, and each removal lock's taker) beside the state it reads, `tickmarkr beat stop <tier> --seat <seat>` (the recorded seat, else the one given, quoted as one shell word) — start or a legacy write recovers the same way; status never does. " +
      "Identity: Linux teardown argv ([comm]) and a child dying mid-read stay UNREADABLE until a complete read or confirmed death (\"died before its beat read back\"); on Darwin a missing or unusable lsof refuses UNREADABLE naming lsof, and restoring lsof restores start/status/stop.",
    options: {
      "--seat <identity>": "Required for start, stop and every write: identify the supervising pane or agent; optional for status.",
      "--new-arm": "Create a new durable arm, allowing beats to resume after stand-down; the hand-off step for a seat taking over a stood-down tier (combine with --arm-id and --pct on a context tier).",
      "--loop": "Create a new durable arm and beat in this process every 10 seconds; exit nonzero with its reason within one interval after stand-down, supersession or a refused write.",
      "--arm-id <identity>": "Name a newly created arm; with --pct, identify the context observation arm. Never refuses a tick.",
      "--pct <0..100>": "Report current context consumption percentage.",
      "--threshold-pct <0..100>": "Set the context warning threshold (default 75).",
      "--stand-down": "Record an explicit handoff and stand down this tier. A later one-shot tick on the old arm exits non-zero; context observations still raise and discharge the clear duty. With the recorded seat it is the legacy migration step start prints — it reclaims a claim the stopped writer died holding, never a live one; then start owns the tier.",
      "--status": "Legacy spelling of beat status <tier>: the same read-only result, writing nothing.",
    }, examples: [
      "beat start overseer --seat supervisor", "beat status overseer --seat supervisor", "beat stop overseer --seat supervisor",
      "beat overseer --seat supervisor", "beat overseer --seat supervisor --loop", "beat overseer --seat supervisor --stand-down",
      "beat overseer --seat supervisor --new-arm", "beat overseer --status",
    ],
  },
  version: {
    usage: "version [--dist] [--check]", description: "Print the installed package version. Top-level aliases: --version and -v.",
    options: {
      "--dist": "Also print the resolved build directory and distribution fingerprint.",
      "--check": "Compare the entire source version when package.json is named tickmarkr; otherwise check installed agent guidance against this binary. Exit non-zero on drift; no installed guidance exits zero.",
    },
    examples: ["version", "version --dist", "version --check"],
  },
  verify: {
    usage: "verify [--base <ref>] [--criteria <file> | --task <id>] [options]",
    description: "Verify the committed merge-base(base, HEAD)..HEAD diff without a daemon or retries. Start from a clean, trusted checkout: commands are not sandboxed. A test that failed at the merge-base with the same message counts as an old failure. Review is on by default; name the real author. When the default test command can be read and skips the tests of every package containing the changed files, verify says INCOMPLETE and names a command to run their tests. The verdict and JSON result are written to stdout; progress and diagnostics are written to stderr. Do not merge stdout and stderr (2>&1 corrupts the verdict stream).",
    options: {
      "--base <ref>": "Compare against merge-base(ref, HEAD); default main, or master, or the remote's default branch, whichever exists first.",
      "--criteria <file>": "One per line: command: <shell>, test: <name>, or judge: <text>. Plain text also requests a model. Use this or --task.",
      "--task <id>": "Read acceptance criteria and default file scope from a compiled task.",
      "--files <glob>": "Declare file scope: a path, a folder or a glob; repeat for multiple globs, or put commas between them (overrides task scope).",
      "--author <adapter:model|human>": "Identify the author channel for independent reviewer selection; with --supersede it is required and names who wrote the fix.",
      "--reviewer <adapter:model>": "Nominate an independent reviewer for one exact owed review or a supersede. Requires --record, --task and review enabled. Global review denies apply. On a supersede, the reviewer must also be independent of --author.",
      "--local": "Ask no model: no reviewer and no judge. What needs one is named as not run.",
      "--test <command>": "Run this as the test command for this check, instead of the one from package.json or gates.test. It is named in the result.",
      "--require <checks>": "Say INCOMPLETE unless each of these ran and passed, for example evidence,scope,acceptance,test. For CI, where a missing check must not look like a passed one. With old-tests also when a test that the commit changed or removed passed before and its old version fails on the new code, or could not run there.",
      "--baseline <path>": "Read an existing baseline JSON file instead of capturing one.",
      "--config-overlay <file>": "Override gates.diffCap and review.timeoutMs for this verification using positive whole numbers in an ignored or external YAML file.",
      "--record <run-id>": "Append verification results to the named run journal.",
      "--supersede <check-id>": "Close one owed check of the --record run and --task with a verified fix whose range contains the owed range. Requires --author; the task's recorded criteria and scope still gate it, and a refusal appends nothing.",
      "--json": "Print a machine-readable verdict on stdout.",
      "--verbose": "Show gate progress, receipt diagnostics and full gate details.",
      "--no-review": "Disable semantic review; deterministic gates remain mandatory. Use command-only criteria for a local check without agent setup.",
      "--no-acceptance": "Disable all acceptance criteria, including command and test oracles.",
    }, examples: ["verify --local --base main --criteria criteria.txt --files shipping.cjs", "verify --base main --criteria criteria.txt --files shipping.cjs --require evidence,scope,acceptance,test",
      "verify --base main --task T1 --files 'src/**' --files 'tests/**' --author fake:fake-1 --json", "verify --base main --baseline baseline.json --record run-example --no-review --no-acceptance",
      "verify --record run-example --task T1 --base <owed-base> --supersede <check-id> --author human --reviewer <adapter:model>",
      "verify --record run-example --task T1 --base <owed-base> --reviewer <adapter:model>"],
  },
  eval: {
    usage: "eval [<fixtures-root>]", description: "Discover and validate fixture start/solution directories, seed valid fixtures into temporary git repositories, then clean them up. Defaults to fixtures/eval in the current directory.",
    options: {}, examples: ["eval", "eval ./fixtures", "eval -- --help"],
  },
} satisfies Record<RegisteredCommand, Help>;

export const PROFILE_HELP: Record<string, Help> = {
  reset: {
    usage: "profile reset", description: "Move the learned-history cursor to the latest run. Writes .tickmarkr/profile-since; preserves all telemetry. Help never resets it.",
    options: {}, examples: ["profile reset"],
  },
  discount: {
    usage: "profile discount <run-id> [<task-id>] --weight <0|0.5> --reason <text>", description: "Append an evidence discount to .tickmarkr/profile-discounts. Omitting the task ID discounts the entire run.",
    options: { "--weight <0|0.5>": "Required evidence weight.", "--reason <text>": "Required nonempty reason for the evidence claim." },
    examples: ["profile discount run-example T1 --weight 0.5 --reason 'infra incident'"],
  },
  discounts: {
    usage: "profile discounts", description: "List recorded evidence discounts without modifying them.", options: {}, examples: ["profile discounts"],
  },
};

export function hasHelpFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") break;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

function helpOf(command: string, argv: readonly string[]): Help | undefined {
  const operation = argv.find((arg) => arg !== "--help" && arg !== "-h");
  const nested = command === "profile" && operation && Object.hasOwn(PROFILE_HELP, operation) ? PROFILE_HELP[operation] : undefined;
  return nested ?? (Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command as RegisteredCommand] : undefined);
}

/** The long options that a command's help names, without their values. */
export const commandOptions = (command: string, argv: readonly string[] = []): string[] =>
  Object.keys(helpOf(command, argv)?.options ?? {}).flatMap((line) => line.match(/--[a-z][a-z-]*/g) ?? []);

export function commandHelp(command: string, argv: readonly string[] = []): string {
  const help = helpOf(command, argv);
  if (!help) return `usage: tickmarkr ${command}\n  --help, -h  Show help without running the command.`;
  return [
    `usage: tickmarkr ${help.usage}`, help.description, "", "Options:",
    ...Object.entries(help.options).map(([flag, description]) => `  ${flag}  ${description}`),
    "  --help, -h  Show help without running the command.",
    "", "Examples:", ...help.examples.map((example) => `  tickmarkr ${example}`),
    "", "Help flags are recognized only before --; arguments after -- are literal data.",
  ].join("\n");
}
