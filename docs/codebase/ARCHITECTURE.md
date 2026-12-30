<!-- refreshed: 2026-12-20 -->
# Architecture

**2.36.0:** entry paths, execution boundaries and Adaptive Fleet, updated 2026-12-20. The detailed cockpit and gate walkthrough dates from 2026-09-07.

## System Overview

Choose the entry point by what the caller needs. These are **alternatives**, not steps every task must follow. Only full orchestration requires compiling a RunGraph.

| Entry | What happens | What the caller gets |
| --- | --- | --- |
| `tkr route` | Classify intent and consequences locally. For new work, simulate an eligible assignment using available evidence. | Advice, a blocker, a verification handoff or a question. No dispatch or model call. |
| `tkr do` | Preview one action. Recompute its inputs and require confirmation before execution. | An answer, an **unverified** editorial proposal, a checked edit on a separate branch, a verdict on committed work, or a draft spec. A draft starts no run. |
| `tkr verify` | Check a committed change against its base, scope and criteria, without assigning another worker. | A verdict for that subject and the checks actually obtained. Local command/test criteria with review omitted need no model login. |
| `tkr compile` → `plan` → `run` | Translate a spec into tasks, plan assignments and let the daemon coordinate workers and gates. | Integration history, evidence and resumable run state. |

A model recommendation is not an execution grant. [Fleet](../../FLEET.md) supplies eligible choices where a model is needed. Approval binds an action; the verifier establishes evidence; the daemon alone coordinates a full run. A trusted checkout matters: Git worktrees separate changes but do not sandbox project commands.

### How the paths connect

```text
route ── intent + optional model selection ── advice only
                  │ shared planning logic
   do ── preview + confirmation ─┬─ answer / proposal / draft → stop
                                 └─ bounded edit or existing commit ─┐
verify ─────────────────────────────────────────────────────────────┴─ verifier ── verdict
                                                                          │
                                                                    shared gates
                                                                          │
spec ── compile ── RunGraph ── plan ── run / resume ── worker tasks ──────┘
                                        └─ journal + integration branch
```

`route` does not invoke `do`. A user can enter at `do` or `verify` directly. A reviewed draft may later become input to `compile`; there is no automatic transition from an approved action to a run.

## Component Responsibilities

| Component | Responsibility | File |
|-----------|----------------|------|
| CLI dispatcher | Resolves both binary names through the same `COMMANDS` map | `src/cli/index.ts` |
| Workflow advice | Classifies intent, then uses the production router for eligible new work | `src/route/intake.ts`, `src/cli/commands/route.ts` |
| Single action | Resolves tracked suggestions, binds approval and validates restricted model responses | `src/cli/do-suggestions.ts`, `src/cli/do-plan.ts`, `src/cli/do-approval.ts`, `src/cli/do-model.ts`, `src/cli/commands/do.ts` |
| Standalone verification | Watches the candidate, stages verdicts and checks required results; `do` validates the returned evidence | `src/cli/commands/verify.ts`, `src/cli/verify-subject.ts`, `src/cli/verify-summary.ts`, `src/gates/satisfaction.ts`, `src/cli/do-proof.ts` |
| Adaptive Fleet | Separates availability, qualification, approved policy and run admission | `src/fleet/inventory.ts`, `src/fleet/qualification.ts`, `src/fleet/policy.ts`, `src/fleet/admission.ts` |
| Compile front-ends | Turn a spec artifact into a validated RunGraph; fail loudly if `acceptance[]` would be empty | `src/compile/index.ts`, `src/compile/native.ts` (primary), `src/compile/speckit.ts`, `src/compile/prd.ts`, `src/compile/gsd.ts`, `src/compile/collateral.ts` (advisory scope-lint only) |
| RunGraph schema + ops | Single source-of-truth data model: zod validation, duplicate-id/unknown-dep/cycle checks, pure CRUD | `src/graph/schema.ts`, `src/graph/graph.ts` |
| Config loader | Layered YAML config (built-in defaults < global < repo overlay) with null-tombstone deep merge | `src/config/config.ts` |
| Router | Resolves a task to `{adapter, model, channel, tier}` + an escalation ladder; learned scores from telemetry live in `profile.ts` | `src/route/router.ts`, `src/route/profile.ts`, `src/route/preference.ts`, `src/route/candidates.ts` |
| Plan helpers | LLM-backed scope/intent clarification for `tickmarkr scope` and human-in-the-loop plan gates | `src/plan/scope.ts`, `src/plan/prompt.ts` |
| Report cost | Pure telemetry → per-channel cost estimates (no network) | `src/report/cost.ts` |
| Eval fixture harness | Discovers checked-in fixtures, validates their required parts, and seeds each into an isolated temporary git repository before any check or dispatch runs | `src/eval/fixtures.ts` |
| Cockpit entry / runtime | TTY launcher and production Ink mount for Home 1, Run 4, Evidence 5 | `src/cli/commands/ui.ts`, `src/tui/cockpit/live.ts`, `src/tui/cockpit/live-runtime.tsx` |
| Frame / state | Measured shell, shared bounded store and pure lifecycle fold | `src/tui/cockpit/shell.tsx`, `src/tui/cockpit/layout.ts`, `src/tui/cockpit/live-store.ts`, `src/run/operator-state.ts` |
| Existing Fleet / init UI | Separate Ink apps pending Fleet/Bootstrap follow-on | `src/tui/ink/fleet-app.tsx`, `src/tui/ink/init-app.tsx`, `src/tui/ink/frame.tsx`, `src/tui/ink/components.tsx` |
| Adapter registry | Discovers installed/authed CLIs (`probe()`), builds the available `BillingChannel[]` | `src/adapters/registry.ts` |
| Worker adapters | Translate model requests, role restrictions and results for each CLI | `src/adapters/registry.ts`, `src/adapters/seat-permissions.ts`, `src/adapters/claude-code.ts`, `src/adapters/codex.ts`, `src/adapters/freehand.ts`, `src/adapters/fake.ts` |
| Executor drivers | Manage execution slots on a supported host or in a subprocess | `src/drivers/index.ts`, `src/drivers/herdr.ts`, `src/drivers/herdr-app.ts`, `src/drivers/hc-client.ts`, `src/drivers/orca.ts`, `src/drivers/rex.ts`, `src/drivers/rex-client.ts`, `src/drivers/rex-seat.ts`, `src/drivers/subprocess.ts`, `src/drivers/types.ts` |
| Daemon | Main dispatch loop: ready-task selection, concurrency cap, escalation, journaling | `src/run/daemon.ts` |
| Journal / ledger | Append-only event log + telemetry log; resumable status replay | `src/run/journal.ts` |
| Git worktree ops | `git worktree add/remove`, HEAD lookup, shell helper | `src/run/git.ts` |
| Installed packages of a worktree | One link for a project of one package. In a monorepo a link for each package, copies of what uses the project's own ones, and a barrier in `.tickmarkr/node_modules` against finding them further up | `src/run/dependency-links.ts`, `src/run/dependency-barrier.ts`, `src/run/dependency-inventory.ts` |
| Packages that a change adds | One installation per state of the manifests in `.tickmarkr/installs.noindex`, made with the project's own package manager. Checkouts with that state link there, and the main checkout's packages are never changed. An outdated main checkout counts as another state: its installed versions are compared with the lockfile | `src/run/installation.ts`, `src/run/installed-packages.ts` |
| Merge | Integration-branch lifecycle, serialized task-branch merges | `src/run/merge.ts` |
| Consult | Frontier-model escalation on stall/gate-fail/merge-conflict, structured verdict | `src/run/consult.ts` |
| Run lock | Advisory per-run lock over `.tickmarkr/graph.json` (link idiom + heartbeat) | `src/run/lock.ts` |
| Pane reconcile | Pure fold over journal rows → desired herdr pane set for orphan cleanup | `src/run/reconcile.ts` |
| Stall normalize | Presentation-token stripper for stall-inactivity compare (spinner-safe) | `src/run/stall.ts` |
| Gate sequencer | Cheap build/lint/evidence/scope checks stop at first failure; enabled acceptance/review then run concurrently before any test payload, both fail closed; only an admitted attributed test-red diagnostic precedes them, and one full merge-candidate job still runs last | `src/gates/run-gates.ts` |
| LLM dispatch | Shared headless-vs-pane execution for judge/review/consult prompts + defensive JSON extraction | `src/gates/llm.ts` |

## Pattern Overview

**Overall:** A local CLI with shared routing and verification. `route` and `do` share workflow advice. `do` calls the standalone verifier for actions that require checks. Standalone verification and the daemon both use the gate engine, but they own different results: a verdict for a committed change versus publication to an integration branch.

**Key Characteristics:**
- Files + git are the only state store — no database, no long-running services (tickmarkr invariant, `CLAUDE.md`)
- A RunGraph (`.tickmarkr/graph.json`) describes the tasks for a full run. Advice, an action preview and a standalone verdict are not graph tasks.
- For orchestration, `journal.jsonl` is the append-only record of execution and recovery. A standalone verdict does not change an existing run by default; recording against a run requires an explicit `verify --record` request.
- `WorkerAdapter` describes how to use a CLI. `ExecutorDriver` describes where a full-run command executes. FreeHand is a worker-only adapter, not a driver.
- Fail-closed by default: gates never trust worker claims; unparseable LLM output becomes a failure or a "human" verdict, never a silent pass
- The router applies configuration, capability floors and eligibility before ranking. Historical routing profiles (`src/route/profile.ts`) and verified worker outcomes (`src/fleet/outcomes.ts`) are separate inputs, not grants.

## Layers

**ACP (`src/acp/`):**
- Purpose: Agent Client Protocol v1 over newline-delimited JSON-RPC on stdio, with no protocol SDK dependency
- Location: `src/acp/peer.ts` (closed decode table and UTF-8 framing), `src/acp/server.ts` (initialization, sessions, text prompts and cancellation)
- Entry: `src/cli/commands/acp.ts` saves the protocol writer and redirects console and other stdout stream writes to stderr before starting the peer. The CLI entry prints nothing after the session; EOF exits without signalling or modifying a run.
- Contains: in-memory sessions and a free-text directory/command answer; no model calls or run ownership

**Board (`src/board/`):**
- Purpose: the board's file-only run reader: what the run board shows, computed from a run's own files, never from git or a live process (queue rows 331 and 332)
- Location: `src/board/summarize.ts` (`summarize()`, a pure port of the frozen reference summarizer in `tests/fixtures/board/reference/`, held to rules S1–S6 of `tests/fixtures/board/PORT-RULES.md` by the reference's own goldens)
- Contains: no file, process or clock access; the caller passes the journal events, graph, lock, `now`, typical phase times and suite progress, and times format in the process's local time zone
- Depends on: nothing else in `src/`

**CLI (`src/cli/`):**
- Purpose: thin argv-parsing shell around the engine; each command is a one-function module
- Location: `src/cli/index.ts` (dispatch table + usage text), `src/cli/commands/*.ts` (one file per subcommand)
- Contains: `parseArgs`-based option handling, calls into config/graph/route/daemon, formats human-readable stdout
- Depends on: config, graph, route, adapters/registry, drivers, run/daemon, run/journal
- Used by: the `tickmarkr` binary only (`package.json` `bin` → `dist/cli/index.js`)

**Compile (`src/compile/`):**
- Purpose: adapt heterogeneous spec formats into the one RunGraph shape; native tickmarkr specs (`<!-- tickmarkr:spec -->`) are the primary front-end
- Location: `src/compile/index.ts` (detection + dispatch), `native.ts` (primary), `speckit.ts`, `prd.ts`, `gsd.ts`, `common.ts` (shared `CompileError`, `sha256`, `inferShape`), `collateral.ts` (advisory plan-time scope-lint scan — never fails compile)
- Contains: markdown/YAML-frontmatter parsers, no I/O beyond reading the spec source and repo-relative path resolution
- Depends on: `graph/schema.ts` (`validateGraph`)
- Used by: `src/cli/commands/compile.ts`, `src/plan/scope.ts` (native compile for scope flow)

**Graph (`src/graph/`):**
- Purpose: own the RunGraph/Task data model and its on-disk lifecycle
- Location: `src/graph/schema.ts` (zod schema, types, `validateGraph`), `src/graph/graph.ts` (load/save/query/mutate helpers)
- Contains: `TaskSchema`, `RunGraphSchema`, cycle detection, `readyTasks()`, `isComplete()`, `isStalled()`; all mutators (`setStatus`, `addEvidence`) return new objects via spread, never mutate in place
- Depends on: zod only
- Used by: compile, route (via `Task` type), daemon, CLI status/plan/compile commands

**Config (`src/config/config.ts`):**
- Purpose: single seed table + layered override resolution for routing, tiers, gates, judge/review/consult, visibility
- Location: `src/config/config.ts`
- Contains: `DEFAULT_CONFIG`, `deepMerge()` (supports `null`-as-tombstone), `loadConfig()`, `configTemplate()` (the commented YAML written by `tickmarkr init --runs`)
- Depends on: `yaml` package, `graph/schema.ts` (`Shape` type)
- Used by: nearly every other layer (router, adapters/registry, daemon, gates, CLI commands)

**Route (`src/route/`):**
- Purpose: classify a request with `src/route/intake.ts`; separately resolve assignments, rank alternatives and compute escalation ladders. The intake decision alone does not choose a channel.
- Location: `src/route/router.ts` (`route()`, `nextChannel()`, `marginalCostRank()`), `profile.ts` (telemetry-learned scores + exploration), `preference.ts` (doctor-derived prefer/exclude ranks), `candidates.ts` (`rankCandidates()` for plan output — each rank is a production `route()` call)
- Contains: pin > map-tier > floor > auto by marginal cost, then learned-score tie-break within tier; escalation/failover via growing exclusion sets
- Depends on: `adapters/types.ts` (`BillingChannel`, `Assignment`), `config/config.ts` (`TIER_RANK`), `run/journal.ts` (`TelemetryRow` type for profile ingest)
- Used by: `run/daemon.ts`, `src/cli/commands/plan.ts`, `src/cli/commands/run.ts` (`--route-strict`), `src/cli/commands/profile.ts`, `src/plan/scope.ts`, `src/gates/review.ts` (`pickReviewer` reuses `marginalCostRank`), `src/adapters/registry.ts` (doctor prefer hints)

**Adapters (`src/adapters/`):**
- Purpose: encapsulate everything CLI-specific — command strings, output parsing, channel/tier declaration
- Location: `src/adapters/types.ts` (the `WorkerAdapter` contract + shared types), `claude-code.ts`, `codex.ts`, `cursor-agent.ts`, `opencode.ts` (real adapters), `fake.ts` (deterministic scripted adapter for tests), `registry.ts` (discovery/doctor persistence), `prompt.ts` (task-prompt template + trailer parsing shared by every real adapter)
- Depends on: `config/config.ts` (channel/tier lookups), `graph/schema.ts` (`Task`)
- Used by: router (channel discovery), daemon (dispatch), gates (judge/review LLM calls)

**Drivers (`src/drivers/`):**
- Purpose: abstract "where does a command actually run and how do we watch it" behind one interface
- Location: `src/drivers/types.ts` (`ExecutorDriver`, `Slot`), `herdr.ts` (visible panes), `herdr-app.ts` (hc terminals via `hc-client.ts`), `orca.ts`, `rex.ts` (one Rex tab per seat, via `rex-client.ts` and `rex-seat.ts`), `subprocess.ts` and `index.ts` (`pickDriver()`). A Rex that cannot be driven runs headless under `auto`, with the reason on the driver line.
- Herdr app (queue row 340; D-2180): `HerdrAppDriver` creates one hc terminal per slot on its first run (`hc run --bg --json --no-parent --no-notify --cwd` with `tickmarkr.owner`/`tickmarkr.repo` labels), whose argv is `bash -lc` of a payload that saves the terminal's own fresh `HC_SCOPE`, applies `herdrSealShellPrefix()`, restores that scope, then explicit exports and the command — the core supplies the terminal's environment, never the client's. Every later call re-verifies owner label, repo label (canonical git common dir), canonical checkout and core identity at the pinned address; later runs/nudges are readiness-gated `hc send` (never `--force`) confirmed only by evidence attributable to that send (a new echo, or a working transition from the last pre-send observation — a get after the readiness read and the status the send met); `sendKey` is the closed set Enter/Down/Up/Esc/ctrl+c; transport closure and a negative `waitOutput` need a finished terminal plus a screen-only read answering complete with how screen (a history answer or an incomplete one never proves drain); close is kill → rm → proven absence, and absence is proven only by an exhaustive listing (`hidden_finished` 0), a receipt-bound but unconfirmed creation is re-verified at its receipt address before that, and an issued creation with no receipt closes as a reported unresolved failure (never success, never a guessed kill). `hc-client.ts` is the only JSON seam: argv (no shell), deadline, output cap, closed consumed fields per response family, fail-closed with bounded diagnostics
- Contains: slot lifecycle (`slot`/`run`/`waitOutput`/`waitAgentStatus`/`status`/`read`/`notify`/`close`), worktree creation delegated to `run/git.ts`
- Depends on: `run/git.ts` (`createWorktree`), `adapters/types.ts` (`shq` shell-quoting)
- Used by: `run/daemon.ts`, `run/consult.ts`, `gates/llm.ts` (judge/review pane dispatch)

**Plan (`src/plan/`):**
- Purpose: LLM-backed scope/intent helpers for `tickmarkr scope` and plan-time human gates — not part of the run dispatch loop
- Location: `src/plan/scope.ts` (clarification gate + scope LLM dispatch), `src/plan/prompt.ts` (prompt templates)
- Depends on: compile/native, adapters/registry, drivers, gates/llm, route, graph/schema
- Used by: `src/cli/commands/scope.ts`, `src/cli/commands/plan.ts`

**Report (`src/report/`):**
- Purpose: pure post-run cost estimation from telemetry rows + operator price table
- Location: `src/report/cost.ts` (`estimateCosts()`)
- Depends on: adapters/types (TokenUsage), config (pricing tables), run/journal (TelemetryRow)
- Used by: `src/cli/commands/report.ts`

**Eval (`src/eval/`):**
- Purpose: checked-in fixture harness for the `tickmarkr eval` qualification lab
- Location: `src/eval/fixtures.ts` (`discoverFixtures()`, `seedFixture()`)
- Depends on: `src/run/git.ts` (`shGitOk`) for temp-repo git plumbing
- Used by: `src/cli/commands/eval.ts`

**Fleet (`src/fleet/`):**
- **Observe:** `src/fleet/observations.ts` and `src/fleet/inventory.ts` distinguish a binary, a listing and a context-bound doctor result. `fleet scan` can store local observations; `sync` previews probes. Neither launches models. A missing listing is not retirement.
- **Qualify:** `src/fleet/qualification.ts` and `src/fleet/qualification-receipts.ts` record scoped worker evidence. The explicit budget caps launch attempts, not dollars. A pass neither authenticates nor authorizes a model.
- **Approve:** `src/fleet/recommend.ts` proposes choices. `src/fleet/policy-store.ts` stores reversible, checkout-specific policy revisions. Automatic succession considers only permitted, qualified workers in explicitly followed families. It does not expand checker permissions. Comparable verified outcomes may break ties; sparse evidence stays neutral.
- **Admit:** `src/fleet/admission.ts` provides a preview snapshot for a decision. A new policy-backed run records its team and task orders at `run-start`. Resume intersects that frozen roster with current eligibility: it may lose a seat but cannot add a new successor. A run without a policy retains standard routing.
- **Edit:** the interactive screen below edits the underlying configuration, not a running team's snapshot.
- Screen components:
  - `src/fleet/model.ts` (`buildFleetModel()`, `consequence()`: 400 sample tasks per shape through `route()` and the seat resolver)
  - `src/fleet/edits.ts` (`applyEdits()`, `combineEdits()`, `layerDiff()`: YAML edits that keep comments and order)
  - `src/fleet/rules.ts` (`freeSeat()`, `ruleEdits()`: the deny and allow lists; a lift takes away a model's own rule, never a wider one)
  - `src/fleet/seen.ts` (`withFirstSeen()`: when each CLI first listed each model; `writeDoctor` stores it inside doctor.json)
  - `src/fleet/draw.ts` (segments measured in terminal cells; outside text drawn without control characters)
  - `src/fleet/needs.ts` (`needs()`: the closed list of yes-or-no items, each a list of config edits)
  - `src/fleet/hand.ts` (`handLines()`, `handEdit()`, `handEdits()`: the lines a hand can change with `e` or `--set`, and the edits a choice becomes)
  - `src/fleet/hand-view.ts` (`linesView()`, `pickView()`: the two views of a change by hand)
  - `src/fleet/screen.ts` (`frame()`, `press()`, `plainScreen()`: the screen as pure functions)
  - `src/fleet/load.ts` (`loadFleetSource()`: every file the screen reads; answers of no)
- Screen rendering is pure. The loader reads its inputs. Explicit probes, policy and configuration changes have separate effects from drawing the screen.
- Depends on: `src/config/config.ts`, `src/route/`, `src/gates/review.ts` (`gateReviewerFloor`), `src/adapters/registry.ts`
- Used by: `src/adapters/registry.ts` (`writeDoctor` records when a model was first listed)
- Used by: `src/cli/commands/fleet-screen.ts` (the command and its one guarded write)
- Used by: `src/tui/ink/fleet-screen.tsx` (the Ink mount)

**TUI (`src/tui/`):**
- Public entry: `src/cli/commands/ui.ts` lazily imports `runLiveCockpit` from `src/tui/cockpit/live.ts`, which calls `runConsolidatedCockpit` in `src/tui/cockpit/live-runtime.tsx`. That runtime uses Ink 6 / React 19 and mounts `src/tui/cockpit/home-view.tsx`, `src/tui/cockpit/run-view.tsx` and `src/tui/cockpit/evidence-view.tsx` through `CockpitShell` in `src/tui/cockpit/shell.tsx`.
- Frame: `planShell` in `src/tui/cockpit/layout.ts` budgets display cells using `src/tui/cockpit/width.ts`; `src/tui/cockpit/components.tsx`, `src/tui/cockpit/theme.ts`, `src/tui/cockpit/keys.ts` and `src/tui/cockpit/pointer.ts` own measured content, palette, input and pointer geometry. Only Home 1, Run 4 and Evidence 5 are delivered. `ui --setup <runId>` opens Run Parks; Fleet/Bootstrap and Plan/Health remain follow-ons using existing `fleet`, `init`, `plan` and `doctor` CLI entries. The public demo flag is retired; `src/tui/cockpit/demo.ts` and legacy renderers remain internal fixture/compatibility consumers.
- State: `createLiveStore` / `JournalTail` in `src/tui/cockpit/live-store.ts` tail by byte offset and file identity, preserve UTF-8 partial lines and original `#L` identities, bound history, and page older evidence from disk. `readOperatorState` in `src/run/operator-state.ts` supplies lifecycle and graph comparability; `src/tui/cockpit/derive.ts` retains pure projections. Graph/config/cache/lock/beat changes, clock, input and resize invalidate independently of journal growth; observations delayed beyond two one-second target intervals are visible. No hard one-second latency guarantee follows from that target.
- Board contract: `createLiveStore` accepts graph JSON up to the separate finite `STORE_LIMITS.graphBytes` bound of 16 MiB, including a complete matching 1.8 MiB plan. Journal records remain capped at 1 MiB, with 256 rows / 2 MiB of retained history; graph capacity does not enlarge journal retention. A missing graph is named absent; an oversized, invalid or unreadable graph is named unreadable with its source error and contributes no cached plan. A readable graph with a mismatched definition hash is not comparable. Only a matching graph contributes planned counts, titles, dependencies and declarations; otherwise the board shows journal tasks and an unknown denominator.
- Gate cells: `OperatorStateFold` and `runGateCells` share current evidence with the board. `task-approved` with `release: recheck` resets old cells and verdict labels immediately, without inventing a dispatch. The daemon's actual `phase-start` rows (`gate:<name>`, `judge`, `review`, with gate attribution) establish running; legacy `gate-start` and protocol `gate-phase-start` remain supported. `suite-wait` and `host-degraded` establish queued and retain the count/reason. The daemon names a gate only when exactly one current gate phase is open, never from a previous red or last parallel sibling. Unattributed waits say gate unknown. After admission the daemon emits an attributed `phase-start` to restore running, or `suite-admitted` to clear an unattributed wait without inventing a gate or another battery round. `gate-result` supplies passed, failed, disabled, not-run or unknown; queued Q and running R stay distinct on the board and in run detail. Evidence references always point to the row responsible for the current cell, so a reset cannot inherit a stale failure label.
- Decisions: `src/tui/cockpit/decision-actions.ts` previews exact argv, calls authoritative `approve` in `src/cli/commands/approve.ts`, then reads back the appended decision. Permission is not dispatch; a closed run needs `src/cli/commands/resume.ts` and its preflight. Missing reviewer-floor metadata stays unknown.
- Park-bound approval (OBS-1178): every `task-approved` row records `park: { line, ts }` — the physical journal line and timestamp of the newest `task-human` row when the command started (`approve <run> <task> --park <line>@<ts>` names it; `--gate <gate>` names a waive's failed gate) — and a failed task's recheck records `failure: { line, ts }` of its newest `task-failed` row (`approve <run> <task> --recheck --park <line>@<ts>`). `approve` revalidates the binding under the approval serializer. ONE fold decides whether a decision happened: `foldDecisions` / `effectiveDecisions` in `src/run/journal.ts`, keyed by PHYSICAL journal line (every row read from a journal remembers its line, so a blank or torn line never shifts a binding or a refusal). A `task-approved` row takes effect only when it was sound as an enactment row consumed it (bound to the task's newest park — a waive also to that park's failed gate — or a recheck to the newest failure with no park after it; enacted legacy rows without a binding stay readable unless a park or failure superseded them before enactment), or, still open, is sound now. A refused row, an unbound open row, and an open row a newer park or failure superseded never take effect — a later park or failure row is not enactment. Enactment consumes the task's park and failure, so a decision naming either after the task moved on is stale while the decisions already enacted stay effective. Every consumer reads decisions through that fold (`effectiveEvents`): the status, resume-budget and satisfied-gate replays, the failure brief, outstanding review findings and the uphold brief, the daemon's startup, resume and sweep folds, pending actions and rechecks, outstanding approvals, scope-amendment replay with its rehash audits and the recorded engagement identity, status's failure token and activity, the run view's projections and satisfied labels, the live board (refolded whenever its rows hold a decision that is not effective, whatever state the raw fold shows) and both cockpits' already-released check. `runDaemon` records the fold's verdict at startup and at each sweep: every open decision that may not be enacted (`staleApprovals`) gets an `approval-refused` row whose `lines` name exactly the voided rows, so a sound decision beside it survives. Status, the park notice (`park <line>@<ts>`), the operator summary's next action and both cockpits' argv carry the token.
- Print boundary: `src/cli/commands/status.ts` uses the pure lifecycle reader and its own `renderFrame` / `oneLine` formatters. Only unbounded TTY `status --watch` without `--plain` or event flags lazily launches UI on Run. Non-TTY default watch and `--watch --plain` retain line/ANSI output; `--watch --events` (aliases `--jsonl`, `--decision-events`) keeps projected JSON stdout and stderr keepalives separate. `src/cli/commands/report.ts` provides text and `renderMarkdownRecord` (Markdown stdout), compare and explicit bundle writes; `src/cli/commands/stats.ts` prints all-run statistics. These printed paths do not transitively import Ink. Separate `fleet --print` and `fleet --why` contracts remain in `src/cli/commands/fleet.ts`; one-shot colors remain `TOKENS` in `src/brand.ts`.
- Runtime lifetime: `live-runtime.tsx` explicitly borrows/restores raw mode, pointer tracking, title and alternate screen, and disposes timers/listeners/store on quit, signals and read/render failure. `borrowRuntimeTimeline` drains React DevTools performance measures with a shared, reference-counted observer; repeated journal reads alone did not establish the historical OOM's cause. Ink is retained with this runtime mitigation, not exonerated by a source inspection or an accelerated test. Duration stability requires separately recorded production soaks; this architecture refresh makes no new soak claim.
- Observation ownership: `src/run/supervision.ts` supplies `observeNamedRun`; each named unbounded observer owns its own presence. `watchCommand` in `src/run/daemon.ts` launches the same Run cockpit; `src/drivers/herdr.ts` checks repository/run ownership for replacement, requests graceful board shutdown and verifies presence stand-down before pane close. Manual observers keep their final receipt; unconfirmed cleanup stays diagnostic. Keep task/gate grouping, short titles and right-side placement without focus theft; optional pane focus is ownership-checked through `src/drivers/types.ts`.
- Remaining Ink consumers: `src/tui/ink/fleet-app.tsx` and `src/tui/ink/init-app.tsx` still use `src/tui/ink/frame.tsx` and `src/tui/ink/components.tsx`. Their removal waits for Fleet/Bootstrap migration and all importers/tests. Working cockpit captures may change through explicit contract-moved retirement; frozen anchors/source bytes remain evidence and re-freezing waits for accepted UAT.

The existing `visibility.keepPanes: forever` debug override disables the daemon's pane
sweep, including automatic board close. Durable names use
`tickmarkr:<role>:<taskId>:<attempt>:<runId>` (`formatOwnedName` in `src/drivers/types.ts`);
human tab titles are not ownership evidence. Shared report/usage data lives in the pure
`src/report/operator-record.ts`, consumed by report and Evidence without an Ink dependency
on the print side.

**Run (`src/run/`):**
- Purpose: the orchestration runtime — daemon loop, ledger, git integration, merge, escalation, locking, pane hygiene, stall detection
- Location: `daemon.ts` (main loop + `execTask`), `journal.ts` (event/telemetry log), `git.ts` (shell + worktree primitives), `merge.ts` (integration branch), `consult.ts` (frontier-model escalation), `lock.ts` (graph.json advisory lock), `reconcile.ts` (desired pane set from journal), `stall.ts` (spinner-safe inactivity compare)
- Depends on: graph, route, adapters, drivers, gates, config
- Used by: `src/cli/commands/run.ts`, `src/cli/commands/resume.ts`, `src/cli/commands/unlock.ts`

**Gates (`src/gates/`):**
- Purpose: independently re-verify every worker claim before merge
- Location: `types.ts` (`GateResult`), `run-gates.ts` (sequencer), `baseline.ts` (build/test/lint vs pre-run baseline), `evidence.ts` (commits/diff exist), `scope.ts` (`picomatch` file-scope check), `acceptance.ts` (LLM judge vs `acceptance[]`), `review.ts` (cross-vendor LLM review + `pickReviewer`), `llm.ts` (shared headless-vs-pane LLM dispatch + `extractJson`)
- Depends on: adapters (judge/review run through a `WorkerAdapter`), drivers (pane-visible LLM calls), config (thresholds, judge/review/consult selection)
- Used by: `run/daemon.ts` (post-dispatch, pre-merge)

`src/graph/schema.ts` declares **build test lint evidence scope acceptance review** in that
order. The first five are mandatory; only acceptance and review may be omitted by task or
disabled by supported shape policy. Declaration order is the Run matrix/returned-record
order, not the execution timeline. The single pipeline in `src/gates/run-gates.ts`
rejects a dirty entry and screens evidence/scope before shell work, then runs the cheap
checks — build, lint, evidence, scope — stopping at the first deterministic red.
`src/gates/baseline.ts` compares tool failures against the recorded baseline. The cheap
screen does not replace the later evidence/scope checks. After the cheap checks the closed
order table decides when any test-gate payload starts; all callers and fixtures use this path:

- **Fresh candidate or semantic repair:** enabled acceptance and review start concurrently
  before any test payload; both must pass, and each completion is journaled when it arrives. A
  decisive semantic red ends the round with zero diagnostic or full test-gate payloads (a required
  acceptance oracle still executes); otherwise ONE full verification job follows, with no screen.
- **Attributed behavioral test-red repair** (`src/run/repair-selection.ts`; row 561): leg one
  (`known-failing-rerun`) reruns exactly the surviving required failing files whatever their cost,
  ratio, estimate or capacity — their price is recorded, never a bound. Leg two
  (`diagnostic-admitted`) runs one manifest of the failing files plus the tests the import scan
  reaches from the diff, only when that covering set adds a file and is admitted on comparable
  harness timing with ratio <= 0.15 AND estimated cost <= 60000 ms (`diagnosticAdmission`;
  admission evidence, not a kill ceiling). Vitest preflight compares the runner's listing with
  the planned files and refuses a mismatch (`selected-manifest-mismatch`).
  Each leg that launches a test payload journals one execution row. An exact cache hit journals
  a reuse row with the original receipt and contributes no files to this round's selection.
  A behavioral red ends the round before semantics. An inconclusive leg skips subsequent selected
  legs and lets semantics and the full job decide the round. Every returned round projects one
  test result with the last launched leg's files, including after a semantic red, owed proof or a
  dirty-tree refusal. The full job supplies
  its own manifest and receipts, which survive a refusal that withdraws its result.
- **No screen at all — selection disabled, a missing required file, an unsupported test command,
  test-only verification, an explicit full recheck, or a full green that already answers:**
  semantics, then the full job.
- **Leg two dropped, leg one still first — a covering scan that rejects the diff (renames,
  deletions, unreachable changes), the 3000 analyzable-path cap (counted after planning and other
  non-analyzable paths are filtered), no covering file beyond the failing ones, or unknown,
  mismatched or over-bound covering timing:** the surviving known failing files still rerun alone
  before semantics; only when none survives is there no screen. The recorded `selectionDecision`
  names the reason that actually decided scope.
- **Recoverable seatless or no-verdict review:** acceptance finishes and publishes independently;
  the full job still runs in-round absent a decisive red; the review stays unsatisfied until the
  daemon's review-only recovery (`runReviewRecovery`) supplies a verdict. A judge that then cannot
  launch cancels nothing: acceptance is missing proof, owed (`gateOwed`) beside that full job.
- **Seatless acceptance with review pending:** the sibling is cancelled (a genuinely cancelled
  round); the test is owed (`testOwed`) and (D-974) every other enabled gate left without a
  verdict, an unrecorded review included, gets an owed row (`pass: false`, `skipped`, `infra`,
  `retryable: false`, `gateOwed`); no merge, an infra park. Owed rows land only when no decisive
  red is present, and a gate the task omits or its shape disables is never owed.
- **Actual cancellation or a thrown sibling:** cleanup is awaited and the round throws, leaving no
  mergeable or recoverable partial set.
- **Test-only verification (no acceptance or review gate enabled, daemon or standalone) or an
  explicit full recheck:** full scope, no invented semantic gate, no diagnostic
  (`selectionDecision.reason` `test-only-verification` or `recheck-full-suite`).

Nothing merges on a subset: the full suite runs on the same merge-candidate commit, and a
selected green never replaces it; an exact full green from the verdict store answers only after
its identity, environment, cleanliness and current complete-manifest checks succeed. A fresh full green —
test-only verification included — answers only while the identity it measured and the complete
manifest the runner lists after its own command still hold: stale, it is published unverdicted and
one fresh job measures again, and a stale last job fails closed; neither is cached.
Replay of the T4 shape — a review-driven repair whose worker lands no change: build and lint
reuse their verdicts for the unchanged tree, the review re-judges the same subject first, and
when it re-reds the round buys no test run; when it passes, the one full job on the
merge-candidate commit still decides, so semantic success never stands in for full proof.

A declared gate is not a passed gate. Replay `task-dispatch T1` without a build result:
build is **not-run**, not pass. `gate-start build` makes it **running**; a `gate-result`
without a boolean verdict is **unknown**; only a result with `pass: true` establishes a
recorded pass. Disabled/skipped, inherited evidence and an explicitly satisfied gate
remain separately labeled; a new attempt does not inherit an old pass silently. Missing
or unparseable worker/judge/review results fail closed, even if their prose claims zero
findings. In the three-task partial case, a passed tip with human T2 and blocked T3 is
PARTIAL; approval alone is permission, resume resets current tip to PENDING, and completion
needs the latest run-end plus matching recorded merges, known nonfailed tip, empty
failed/human/blocked/pending buckets, and owed checks outstanding empty AND known in the
CURRENT fold (`foldOwedChecks`, re-read after a post-run `verify --record` discharge; the
run-end row's copy is history). `run`/`resume` keep execution-based exit codes; their final
line says `verified` only when that fold is known and empty. See the canonical
[loop walkthrough](../../skills/tickmarkr-loop/SKILL.md#cockpit-parked-decisions-and-printed-twins).

Command help is dispatched before handlers by `src/cli/index.ts` using
`src/cli/help.ts`; help before `--` performs no command actions, including eval seeding,
unlock or profile reset. Canonical skill sources stay under `skills/tickmarkr-loop/SKILL.md`,
`skills/tickmarkr-auto/SKILL.md` and `skills/tickmarkr-overseer/SKILL.md`; installed
`.claude/skills/` links resolve to those sources. Siblings link to the loop walkthrough
instead of introducing another help skill or independent instructions.

## Data Flow

### Advice and one approved action

1. `route` can ask for clarification or direct an existing commit to verification without finding a worker. A prospective assignment uses `advise()` and the production router without exploration. It is not the identity of an existing change's author.
2. `do` resolves file and criteria suggestions before planning. `prepare()` uses one Fleet snapshot for that decision, restricting model calls to supported Codex and Claude Code subscription profiles. A request for orchestration becomes a planning action, not an implementation dispatch. Local verification of a human commit with command/test criteria and explicit `--no-review` needs no snapshot.
3. A saved preview carries inputs, not standing consent. The CLI rechecks the plan, including the commit, criteria, configuration and grants. It reserves the single-use confirmation under the run lock; the token expires after 15 minutes. A changed plan requires a new preview, not a substitute model.
4. A restricted model returns data. The CLI validates the response and, for edits, creates the proposal commit in a separate worktree. Only the bounded edit and committed-work actions invoke `verify`. `evaluateVerification()` checks the subject, required rows and approved checker identities before reporting success.

### Standalone verification

`verify` checks the repository's Git ref store before choosing a baseline, including on reuse. `runGates()` checks the requested subject; `watchSubject()` and `stageVerdicts()` protect against publishing evidence for a changed candidate. `phaseSatisfied()` checks completeness, not just the absence of failures in the rows returned. Executed, reused, skipped and omitted checks have different meanings. A declared absence of tests is not passing suite evidence.

### Full run (`tickmarkr run`)

1. `tickmarkr run` parses flags and calls `runDaemon()` (`src/cli/commands/run.ts`, `src/run/daemon.ts`).
2. The daemon loads the graph, resolves configuration, admits the fleet through `admitFleet()`, and prepares the journal and pre-run baseline. Resume uses the original admission when present.
3. Daemon creates the integration branch create-only at `baseRef` and keeps its published tip E in memory (`ensureIntegration`, `src/run/merge.ts`); 2.8.1 T2 (ANL-023 §7.2): no checkout of the integration branch exists — a resume takes E from the regular ref, recreates a missing one at `baseRef` only when the journal holds no merge row, and otherwise refuses before journaling anything
4. `readyTasks()` finds dependency-ready work. The daemon schedules up to its concurrency limit; `execTask()` resolves the assignment from the eligible pool via `src/route/router.ts`.
5. The driver runs the worker in a task worktree. The adapter parses the `TICKMARKR_RESULT` trailer. The daemon handles stalls, quota failures and missing results separately from code defects.
6. `runGates()` evaluates the candidate (`src/gates/run-gates.ts`, order and recovery rules above). A failed check can lead to repair, escalation or a human decision; an infrastructure interruption is not proof of a behavioral defect.
7. The daemon serializes integration updates through `mergeSerial()` and `mergeTask()` (`src/run/merge.ts`). Starting a gate, recording a worker result or producing a standalone verdict does not itself advance the integration ref.
8. The journal (`src/run/journal.ts`) records progress for recovery. Inspect final-tip verification and outstanding checks as well as task completion when interpreting the result.

### Compile Flow

1. `tickmarkr compile <src>` calls `compileSource()`, which auto-detects the spec type from the path shape (directory with `tasks.md` → speckit; GSD phase dir or `*-PLAN.md` → gsd; `.md` with `<!-- tickmarkr:spec -->` → native; other `.md` → prd) unless `--type` is passed (`src/compile/index.ts:12-36`)
2. The matched front-end parses the artifact and builds task drafts; every front-end throws a typed `CompileError` if any task would compile with an empty `acceptance[]` (invariant enforced independently in `native.ts`, `speckit.ts`, `prd.ts`, `gsd.ts`)
3. The assembled graph is passed through `validateGraph()` (schema + duplicate-id + unknown-dep + cycle checks) before being returned
4. `saveGraph()` writes `.tickmarkr/graph.json` (`src/graph/graph.ts:23-26`)

### Consult Flow (frontier-model escalation)

1. Triggered by: worker stall (no trailer within timeout), a failing gate at the `escalate`/`consult` ladder step, or a merge conflict (`src/run/daemon.ts:239-249, 299-311, 280-285`)
2. `consult()` builds a dossier (journal tail, transcript tail, diff/feedback, gate results) into a prompt (`buildDossierPrompt`, `src/run/consult.ts:23-48`)
3. Dispatched to the configured consult adapter through the driver as a named, visible pane (`<taskId>-consult-<n>`) (`src/run/consult.ts:61-71`)
4. Output is parsed defensively (`extractJson`); any unparseable or unrecognized-action verdict fails closed to `{action: "human"}` (`src/run/consult.ts:76-79`)
5. The daemon's `applyVerdict()` turns `retry`/`reroute`/`decompose`/`human` into a continue-attempting or park-the-task decision (`src/run/daemon.ts:125-143`)

**State Management:**
- RunGraph (`.tickmarkr/graph.json`) is the current-state snapshot — read-modify-write, no in-memory-only state survives a process restart
- `journal.jsonl` is the append-only event log; `Journal.replayStatuses()` reconstructs task statuses from it on `--resume` (a `running` status at crash time replays back to `pending`) (`src/run/journal.ts:77-88`)
- `telemetry.jsonl` is a side log of per-(shape × route) outcomes for `tickmarkr report`; not consulted by routing in the current version (the spec calls out telemetry-learned routing as a later increment)

## Key Abstractions

**RunGraph / Task (`src/graph/schema.ts`):**
- Purpose: the one data model every compiler emits and the daemon consumes; zod-validated, immutably updated
- Examples: `TaskSchema`, `RunGraphSchema`
- Pattern: schema-as-source-of-truth — `Task`/`RunGraph` TypeScript types are `z.infer<>` from the schema, not hand-written interfaces

**WorkerAdapter (`src/adapters/types.ts`):**
- Purpose: isolate everything specific to one agent CLI behind `probe/channels/headlessCommand/interactiveCommand/invoke/parse`
- Examples: `src/adapters/claude-code.ts`, `src/adapters/codex.ts`, `src/adapters/cursor-agent.ts`, `src/adapters/opencode.ts`, `src/adapters/fake.ts`
- Pattern: adapter pattern — new CLI support is a new file implementing the interface, registered once in `src/adapters/registry.ts`

**ExecutorDriver (`src/drivers/types.ts`):**
- Purpose: isolate "where/how a command runs and is observed" from the daemon's control flow
- Examples: `src/drivers/herdr.ts` (visible pane via the `herdr` CLI), `src/drivers/herdr-app.ts` (owned hc terminal in the Herdr app), `src/drivers/subprocess.ts` (plain child process)
- Pattern: strategy pattern selected once per run by `pickDriver()` (`src/drivers/index.ts:6-11`); `Slot` is the addressable execution unit both implementations return

**BillingChannel / Assignment (`src/adapters/types.ts`):**
- Purpose: the routing currency — `{adapter, vendor, model, channel: sub|api, tier: cheap|mid|frontier}`
- Examples: built from `TickmarkrConfig.tiers` via `channelsFromConfig()`
- Pattern: value objects with a stable string key (`channelKey()`) used for dedup, exclusion lists, and lookups throughout routing/gates

**GateResult (`src/gates/types.ts`):**
- Purpose: uniform shape every gate returns, so `run-gates.ts` can sequence heterogeneous checks (shell commands, git introspection, LLM judges) identically
- Examples: every file in `src/gates/`
- Pattern: `{gate, pass, details, meta?}` — `meta` (added v1.1) carries machine-readable extras like the reviewer channel for failover, keeping `details` human-readable-only

**Journal (`src/run/journal.ts`):**
- Purpose: append-only, crash-tolerant event sourcing for run state, replayable on resume
- Examples: `.tickmarkr/runs/<runId>/journal.jsonl`, `.tickmarkr/runs/<runId>/telemetry.jsonl`
- Pattern: event log — never rewritten, only appended; torn trailing lines from a crash are dropped, not fatal

## Entry Points

**CLI binary:**
- Location: `src/cli/index.ts`
- Triggers: `tickmarkr <command>` or `tkr <command>` (both point to `dist/cli/index.js` after `npm run build`)
- Responsibilities: parse `argv[2]` against the `COMMANDS` table, print usage on no/unknown command, print the resolved promise or a `tickmarkr <cmd>: <message>` error and exit 1

**`runDaemon()` (`src/run/daemon.ts`):**
- Location: `src/run/daemon.ts`
- Triggers: `src/cli/commands/run.ts` (fresh run) and `src/cli/commands/resume.ts` (`resume: true`)
- Responsibilities: the actual reusable orchestration engine — everything downstream of "I have a graph and a driver" lives here; also the seam used by integration tests (`tests/run/daemon.test.ts`, `tests/run/daemon-interactive.test.ts`) with the fake adapter and a fake/subprocess driver

**npm scripts (`package.json`):**
- `npm test` / `npm run test:coverage`: vitest against `tests/**/*.test.ts`, fake-adapter only, zero tokens
- `npm run schema`: runs `scripts/emit-schema.ts`, regenerating `schema/rungraph.schema.json` from `RunGraphSchema`
- `npm run e2e`: `TICKMARKR_E2E=1 vitest run tests/e2e` — opt-in, spends tokens, requires a real installed agent CLI

## Architectural Constraints

- **Threading:** single-threaded Node event loop throughout; task concurrency is cooperative async dispatch (an `inflight` `Map<taskId, Promise<void>>` raced with `Promise.race`), not worker threads or child-process parallelism at the daemon level (`src/run/daemon.ts:318-336`)
- **Global state:** module-level counters/caches require explicit lifetimes. The cockpit's `borrowRuntimeTimeline` in `src/tui/cockpit/live-runtime.tsx` shares a reference-counted performance observer across mounts and disconnects after the last release; one observer quitting must not disable another.
- **Merge serialization:** concurrent tasks can finish gating at the same time, but merges are forced through one promise chain (`mergeSerial`, `src/run/daemon.ts`) so each publication is a compare-and-swap from the stored tip E and its `task-done` and `merge {commit, from}` rows land in publication order. 2.8.1 T2: `mergeTask` builds the merge with `git merge-tree --write-tree` and `git commit-tree` and publishes it with `git update-ref --no-deref <M> <E>` from the repository root — no checkout; a ref found away from E parks the task infra (`integrationMoved`) with a printed repair, never merging onto what it found
- **Operator view of a live run (2.8.1 T2):** a live run has no integration checkout. View it through a detached snapshot in the seats-directory home `<repo>-seats/<name>`, a sibling of the repository root — `git worktree add --detach <repo>-seats/<name> tickmarkr/<runId>` (or an Orca-managed worktree on Orca). Append its path, snapshot purpose, owner seat and mission-end removal condition to `.tickmarkr/overseer/checkouts.ledger` before use. Follow the shipped overseer skill's hand-made checkout law (queue row 240; D-2138 add.1 R4, add.4): before refresh or mission-end removal of a clean detached HEAD, prove reachability from a retained named ref with `git for-each-ref --contains <sha>`; otherwise pin `refs/tickmarkr/preserved/<sha>` and write that handle on its ledger line first. Refresh or remove at mission end only if clean and with no keep reason, using `git worktree remove <repo>-seats/<name>` without force, then close its ledger line; a refresh re-adds it and appends a new line. Dirty checkouts stay with status reported, recorded keep reasons retain their owner and condition, and unledgered or other seats' checkouts are untouched. Check the branch out attached only with the daemon stopped (no live `graph.lock`). Run `tickmarkr verify` and `report` from the main checkout or a snapshot. A legacy attached view from a 2.8.0 run goes stale at the first publication and is never read, written or removed by the daemon
- **herdr availability is env-gated, not feature-detected per call:** `HerdrDriver.available()` is a single `process.env.HERDR_ENV === "1"` check (`src/drivers/herdr.ts:11-13`); `pickDriver()` uses it once at startup to choose herdr vs subprocess for the whole run, never mid-run
- **Environment is asymmetric across a run, and which side inherits it depends on the driver (OBS-542):** the two halves of a run are seeded differently, and nothing reconciles them. Gate commands and `command:`/`test:` acceptance oracles are children of the daemon — `shell()` spawns them with `{...process.env}` minus the routing seams (`src/run/git.ts:70-79`), so they inherit whatever the daemon was launched with (`set -a; . .env.test` before `tickmarkr run` reaches every one of them). A **herdr** worker runs in a pane whose *ambient* environment is fresh — none of the daemon's exports reach it — carrying only what the seed line writes explicitly (`src/drivers/herdr.ts:547-556`): the run's workspace id, the pane's identity, and the `herdrSealShellPrefix()` seal, which exports `VITEST_MAX_FORKS` (the daemon's own value when the operator set one) and unsets the herdr control vars (`src/drivers/subprocess.ts:26-38`). That fork cap is the one daemon value that crosses; a secret, a token, or an exported `PATH` edit does not, by deliberate design. A **subprocess** worker inherits the daemon's environment wholesale, minus the sealed herdr control vars (`src/drivers/subprocess.ts:69-73`). Which of those two worker seams serves a graph is known only at **run start**: `pickDriver()` resolves `auto` against `HERDR_ENV` once, when the daemon starts (`src/drivers/index.ts:6-13`), so compile cannot know it and no spec can declare it. Consequence: an acceptance criterion demanding a credentialed worker-side observation is satisfiable under the subprocess driver and impossible under herdr, while the byte-identical command inside a `command:` oracle passes under both — same repo, same worktree, same commit, opposite outcome decided by which seam executes it.
- **Circular imports:** none — dependency direction is a clean DAG: `cli → run/compile/plan/report/route → gates/adapters/drivers → graph/config`; `graph/`, `config/`, and `adapters/types.ts` have no dependencies back into higher layers

## Anti-Patterns

### Trusting process exit code as the completion signal

**What happens:** code assumes a dispatched CLI process exiting (or a captured exit code) means the task finished.
**Why it's wrong:** interactive workers (`visibility.worker: interactive`, the current default) run the CLI's real TUI, which never exits on its own — it sits waiting for the next prompt. Exit-code-based completion detection would hang forever or misfire on the wrong condition.
**Do this instead:** detect completion from the `TICKMARKR_RESULT {"ok":...}` trailer appearing in the pane transcript, regex-anchored so it cannot match the unfilled template text embedded in the prompt itself (`TRAILER_PATTERN`, `src/adapters/prompt.ts:37`; consumed via `driver.waitOutput(slot, ..., {regex: true})` in `src/run/daemon.ts:190`). The `TICKMARKR_EXIT:` marker is kept only as a fast-fail path for a TUI that crashes or quits (`EXIT_RE`, `src/run/daemon.ts:35, 210-211`).

### Caching a herdr pane id across calls

**What happens:** storing the pane id returned by `slot()` once, then reusing it for every later `run`/`read`/`close` call on that slot.
**Why it's wrong:** herdr pane ids compact/renumber as other panes in the workspace open and close, so a cached id can silently start addressing a different pane than intended.
**Do this instead:** re-resolve the pane id fresh from the durable agent name on every operation — see `HerdrDriver.paneId()` (`src/drivers/herdr.ts:20-29`), called at the top of `run`, `waitOutput`, `waitAgentStatus`, `read`, and `close`.

### Taking the first (or most recent) regex match of a trailer as the result

**What happens:** matching `TICKMARKR_RESULT {...}` once in captured output and parsing that match as the worker's verdict.
**Why it's wrong:** the task prompt itself contains the literal trailer template (so CLIs that echo their input reproduce it verbatim), and interactive TUIs redraw/duplicate lines on refresh — a naive single match can parse the unfilled template placeholder or a torn duplicate instead of the real result.
**Do this instead:** scan `TICKMARKR_RESULT` occurrences backward from the end of the output and return the last candidate that actually `JSON.parse()`s cleanly, after rejoining hard-wrapped lines and stripping box-drawing margin characters — `parseWorkerResult()` (`src/adapters/prompt.ts:39-73`).

### Letting concurrent tasks publish onto the integration branch directly

**What happens:** each task, on passing its gates, publishes its merge onto the integration branch as soon as it finishes (before 2.8.1, a `git merge` in one shared integration worktree).
**Why it's wrong:** with `concurrency > 1`, two tasks can pass gates around the same time; two publications from the same stored tip race, and the rows that name them can land out of publication order.
**Do this instead:** funnel every merge through a single promise chain so publications execute strictly one at a time regardless of how many tasks finish concurrently — `mergeSerial()` (`src/run/daemon.ts`), each a compare-and-swap from E whose callback advances E and appends its rows with no await in between.

## Error Handling

**Strategy:** fail-closed everywhere a claim must be trusted — an unparseable or missing result is treated as a failure (or routed to a human), never silently accepted as success.

**Patterns:**
- Typed, named error classes per concern: `CompileError` (`src/compile/common.ts:4-9`), `RoutingError` (`src/route/router.ts:8-13`), `GraphValidationError` (`src/graph/schema.ts:72-77`) — each carries a domain-specific message, no generic `Error` thrown across module boundaries for expected failure modes
- LLM verdict parsing (`extractJson`, `src/gates/llm.ts:69-104`) never throws; it returns `null` on failure, and every caller (`acceptance.ts:42-44`, `review.ts:72-79`, `consult.ts:76-79`) turns a `null`/malformed verdict into an explicit failing `GateResult` or a `human` `ConsultVerdict` rather than propagating an exception
- Per-task execution errors are caught at the dispatch loop boundary (`src/run/daemon.ts:324-331`), converted into a `task-failed` journal event and `status: failed` — one bad task never crashes the whole run
- The journal tolerates a torn trailing line from a crash mid-`appendFileSync`: `Journal.read()` catches the per-line `JSON.parse` and drops only the unparseable line, keeping everything before it intact (`src/run/journal.ts:63-75`)
- Gate baseline comparison fails closed on ambiguity: if a command was green at baseline but now exits non-zero with no recognizable failure-line fingerprint, that's still a fail, not a pass-by-default (`src/gates/baseline.ts:58-64`)

## Cross-Cutting Concerns

**Logging:** no logging framework. `console.log`/`console.error` appear only at the CLI boundary (`src/cli/index.ts:32-37`) and in `SubprocessDriver.notify()` (`src/drivers/subprocess.ts:67`, the no-herdr notification fallback). All durable operational history goes to the structured `journal.jsonl` event log (`src/run/journal.ts`), not to stdout.

**Validation:** one boundary — `RunGraphSchema`/`TaskSchema` (zod) in `src/graph/schema.ts`. Enforced at every compile (`validateGraph()` call at the end of each `compile*.ts` front-end) and at every graph load (`loadGraph()`, `src/graph/graph.ts:17-21`). No other schema-validation boundary exists in the codebase (config is loaded as plain YAML with no schema check beyond TypeScript's structural typing).

**Authentication:** none in-app. Delegated entirely to each installed CLI's own auth/session state, discovered via `probe()` (`AuthHealth`, `src/adapters/types.ts:6`) and cached to `.tickmarkr/doctor.json` (`src/adapters/registry.ts:32-39`) so a run doesn't re-probe every adapter on every task.

---

*Cockpit and gate execution checked against source: 2026-09-07; other subsystem analysis retains its earlier scope.*

## Operator evidence projections

Tracking is limited to **registered run evidence**, not arbitrary agents or machine-wide process discovery. `src/run/protocol.ts` defines command receipt attribution and outcomes; `src/run/journal.ts` preserves physical source identities. `src/run/activity.ts` (`projectActivity`) folds recorded phases and build receipts without predicting the next phase or inferring liveness from silence. `src/run/operator-summary.ts` (`projectOperatorSummary`) derives blockers, recorded responsibility and next actions using a caller-supplied production decision snapshot. `src/run/operator-page-summary.ts` (`foldOperatorPages`) groups equivalent notification rows while retaining every source line, first/last evidence and distinct observed/suppressed counts.

`src/tui/cockpit/run-view.tsx` renders each task's recorded role/agent, phase, build evidence, blocker and next action with journal references. Recorded agent evidence is reached through Run (`4`) source `#L` references and Evidence (`5`), where ↑/↓ select raw rows and Enter opens the evidence. `src/tui/cockpit/evidence-view.tsx` keeps RAW JOURNAL alongside OPERATOR PAGE GROUPS and complete selected details/artifact locations. Missing identity stays unknown; a recorded pane is unavailable for navigation until host verification exists. Reading these views does not operate terminals.

**Attribution contract (OBS-1153).** Merged authors and the last dispatch are separate facts. `task-done` carries `authors` — the distinct producing channels whose patches reached the merged subject, joined by stable patch identity in `subjectAuthors` (`src/run/daemon.ts`) — beside `assignment`, the last-dispatched seat. A seat that only carried earlier work forward authored nothing, so a task authored by A and finished by B projects `authors A` with last dispatch B; a mixed subject projects `A+B`. Engine preserve commits (`preserveWorktree` in `src/run/git.ts`) record their producing attempt in a `Tickmarkr-Producer` trailer and in the `producer`/`producerAttempt` fields of every `worktree-preserved` and dirty-refusal row; the producer is the attempt whose worker last launched into that checkout (`knownProducer`), never the newest dispatch, and it survives refusal recreation and cherry-pick resume. A caller with no known producer records an explicit `unknown`, and legacy preservation without producer evidence projects `unknown` — never inferred from the newest seat. `OperatorStateFold` (`src/run/operator-state.ts`), `status` (`src/cli/commands/status.ts`) and the cockpit board keep `channel` as the last dispatch and show `authors …` only when the merged authors differ from it; a pre-feature `task-done` row carries no `authors` and projects none.

[Operator progress](../operator-progress.md) walks through the phase, build and decision contracts. Both documents are repo-only **HYGIENE** (`docs/` is not shipped in `package.json` files[]). The **SHIP condition** is a consumer request, at which point the walkthrough moves into the `tickmarkr init` guidance block. Deferred work includes global agent discovery, verified host pane navigation and terminal control, Fleet/Bootstrap and Plan/Health follow-ons, and the TypeSafe prescreen ledger deferral; this projection work does not implement them.
