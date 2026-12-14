---
name: tickmarkr-loop
description: 'Run one repository spec autonomously with tickmarkr. Triggers: "/tickmarkr-loop", "run this spec with tickmarkr", "tickmarkr the spec".'
metadata:
  installed-by: tickmarkr
---

# tickmarkr-loop — run one spec autonomously

Use this for any spec that `tickmarkr compile` accepts. It is SDD-agnostic: use the repository's requested spec format and keep the execution record beside that source spec.

`<skills-dir>` is the skills directory holding this skill.

## Two-tier by default — role check before the loop

`<label>` means the version only in the tickmarkr source repository (`package.json` named `tickmarkr`); elsewhere it means the mission or run, never the installed binary version.

When working in a multi-agent terminal environment (herdr, the Herdr app or Orca), decide your role before starting:

- **Orchestrator:** your session was started to execute the mission. Rename your own tab/pane `ORCH · <label>` (short labels: ≤20 chars, `ROLE · token`) and run the loop below.
- **Supervisor with a live orchestrator:** do not start a second run. Relay the mission to the existing orchestrator with a [verified handoff](#verified-handoffs-agent-to-agent-messaging), then supervise it as OVERSEER.
- **Primary session without an orchestrator:** rename your own tab `OVERSEER · <label>` and your agent `overseer`, spawn one child orchestration session with your host's launch form, label its tab `ORCH · <label>` and name its agent, give it the mission and these rules verbatim, then supervise it. Do not drive a duplicate single-tier run yourself. Before spawning, retire any PREVIOUS orchestrator through [mission-end teardown](#mission-end-teardown-queue-row-240-d-2138-add1-r3-add4).
  Follow [Tabs and waiting watchers](../tickmarkr-overseer/SKILL.md#tabs-and-waiting-watchers).
  - **On herdr (`HERDR_ENV=1`)**: **spawning on current herdr is two-step** — the one-shot `agent start --cwd/--tab/--no-focus` form was removed in the herdr CLI redesign and now fails with `unknown option` (OBS-138). First create the pane: `herdr tab create --workspace <ws> --cwd <repo> --label "ORCH · <label>"` (tab create does not steal focus unless `--focus` is passed; parse `result.root_pane.pane_id` from its JSON), then start the agent in it:
    - **Claude Code:** `herdr agent start orchestrator --kind claude --pane <root-pane-id> -- --permission-mode bypassPermissions`
    - **Codex:** `herdr agent start orchestrator --kind codex --pane <root-pane-id> -- --dangerously-bypass-approvals-and-sandbox` — the unsandboxed flag is REQUIRED, not optional: codex's `workspace-write` sandbox keeps `.git` refs read-only, so a sandboxed orchestrator's `tickmarkr run` dies at integration-branch creation (`git worktree add` cannot lock the ref). Do not downgrade this flag; the herdr pane and repo scope are the containment.
    - **Auxiliary seats run as the CLI's interactive TUI in their visible pane — never headless** (`claude -p` / `codex exec`): headless buffers output until exit so the pane renders idle for the entire run, is blind to SessionStart hook errors (a broken and a fixed hook both return green), and gives a stall watcher no midpoint — silent-time equals lifetime. Headless is for exit-code probes only (a quota check that wants `rc`), never for work anyone must watch.
  - **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: spawn it with `orca terminal create --worktree path:<repo> --title "ORCH · <label>" --command "<agent-cmd>" --json` and parse `result.terminal.handle` from the create receipt. **Auxiliary seats run as the CLI's interactive TUI in their visible terminal — never headless**, for the reasons the herdr branch gives.
  - **On the Herdr app (HC pair, no classic marker)**: the same two visible tiers through `hc`, never single-tier and never a classic herdr command: consume the Fleet pick, then launch the ORCH with `hc run --bg --json --no-parent --no-notify --name "orch-<label-slug>" --cwd "<repo>"` plus its `tickmarkr.owner`/`tickmarkr.repo` labels, the launcher's verified `herdr.space` label and its first task in the launch argv; record its address and socket, and verify the `hc get <address> --json` / `hc read <address> --json --lines 0` read-back. The canonical recipe is [On the Herdr app](../tickmarkr-overseer/SKILL.md#on-the-herdr-app-hc-pair-no-classic-marker). **Auxiliary seats run as the CLI's interactive TUI in their visible terminal — never headless.**
    `hc run --name` names only the TERMINAL: 1-32 of `a-z`, `0-9`, `-`, `_`, starting with a
    letter or digit, never id-shaped (`t7`); `<label-slug>` is lowercase (row 359; D-2184 add.16).
    At Setup, map your verified seat address to its unique tab via `terminals[].terminal` in `herdr-app ls`:
    `herdr-app do tab.rename --id "<tab-id>" --name "OVERSEER · <label>"`.
    `herdr-app ls` read-back verifies tab id, label and address.
    Right after the ORCH spawn read-back, map its address likewise, then
    `herdr-app do tab.rename --id "<tab-id>" --name "ORCH · <label>"` and verify them.
    On every state change the tab's owner repeats lookup, rename and read-back: progress fraction
    on every task-done, at most one hot-state token. Never rename a tab you did not create or
    worker tabs (the daemon's); uncertain mapping means leave it and report it.
  - **Auxiliary agents you spawn directly follow the visible launch forms above.** For daemon-managed seats, `tickmarkr doctor` and `tickmarkr plan` report each seat's effective profile. Confined workers can write in their worktree and use an attempt exchange if advertised. Confined reviews, judges, and consults are read-only with writable verdict transport and the existing dependency-cache leaf. Legacy seats keep the released argv and report why they are unconfined. Confinement is opt-in (`TICKMARKR_SEAT_CONFINEMENT`): an opted-in probe that prompts or fails blocks launch.

With neither herdr, the Herdr app (HC pair) nor Orca there is no role to decide and no seat to spawn: follow [On a plain host (neither herdr nor Orca)](#on-a-plain-host-neither-herdr-nor-orca) and run the loop directly, single-tier.

In a multi-tier session, the tiers clear each other at 50% context or more, after writing a handoff. A new spec or run is a mission boundary: write the handoff and clear before taking the next mission. Copy this duty into every brief and handoff. On a single-tier plain host, write your handoff and ask the operator to clear the session.

## On a plain host (neither herdr nor Orca)

Run [the loop](#the-loop) single-tier as the orchestrator, with headless workers and no board. Skip the two-tier setup.
Follow [Tabs and waiting watchers](../tickmarkr-overseer/SKILL.md#tabs-and-waiting-watchers).
On a positive Rex reading, follow [On Rex](../tickmarkr-overseer/SKILL.md#on-rex).

- **An empty mission is asked for, never assumed.** With no spec named, ask the operator what to run
  end-to-end before compiling anything; there is no other tier to relay it to.
- **Run and resume launch through the anchor-free lines** of the
  [detached launch](#host-owned-daemon-and-detached-beats): the same `node` detach with no address, one
  line for `tickmarkr run` and one for `tickmarkr resume <runId>`. The daemon places no board, so a
  missing board is never a fault; confirm the launch from the lock pid as that section says.
- **Run-end and parks are watched through the host's background wait**, never a foreground wait past
  the host's ten-minute tool cap: the cap kills that wait, ends the turn and leaves the run unwatched.
  Start the wait as a background task whose exit wakes this session, on journal lines after a baseline
  taken at arm time and on the lock holder's death:
  `tickmarkr wait <runId>` (background task; exits: 0 = run end, 3 = park, 4 = failed task, 5 = daemon death, 6 = timeout). Re-arm with `tickmarkr wait <runId> --after <line>`, where `<line>` is the journal line reported by the waiter.
  On every wake read CURRENT `tickmarkr status <runId>` first, then re-arm.
- **Optional Claude plugin:** `claude plugin install tickmarkr --marketplace alzahrani-khalid/tickmarkr`.
  Claude Desktop: Plugins → Add marketplace (`alzahrani-khalid/tickmarkr`) → Add plugin (`tickmarkr`).
  Adds the `/tickmarkr-board` pane and session-start waiter.
  `ON <host>` shows journal evidence. `QUIET` marks evidence past its freshness bound.
  `daemon liveness unknown` means insufficient liveness evidence.
- **Operator view** `tickmarkr status <runId>` or its `status --watch --plain` form.
- **Reviews and judges run headless.** The subprocess driver runs every worker, judge and review as a
  headless CLI call with no pane to watch: read their verdicts from the journal, the gate evidence and
  `tickmarkr status <runId>`, never from a screen.
- **Sessions hand off through the host's cross-session message tool**, confirmed by the peer's reply:
  there is no composer to read back, so a message no peer answered is not a handoff.
- **Use the effective role profile for daemon-managed seats** to select a permission mode that never stalls per command.
  Treat permission prompts as launch faults.

## Invariants

- Never run two tickmarkr runs in the same repository concurrently.
- Never let tickmarkr merge work to the main branch. New work consolidates on `tickmarkr/<runId>`.
- Do not edit the compiled graph to force an outcome; fix the source spec and compile again.
- Gates verify commits, diffs, acceptance criteria, and reviews independently. Never trust a worker's claim that work is complete.
- Treat missing or unparseable machine results and verdicts as failures. Do not release, resume, or merge around failed gates.
- A task changing what the daemon DOES must own every surface that TELLS the operator what the daemon does.

## Act by default

Proceed through the loop without seeking routine confirmation. Stop only for a blocked agent interaction, a genuinely unresolved stalled task, or a designed human gate. Diagnose from the journal and available evidence before escalating; if a harness defect is fixed and verified, resume the run.

## Binary preflight (before compile or run)

Before starting, on every host including a plain one (herdr, Orca or neither), read and follow the PROJECT MEMORY duty under [the `tickmarkr-overseer` skill's Setup](../tickmarkr-overseer/SKILL.md#setup).

**Spec-authoring law ships in the spec template** that `tickmarkr init` writes: the hard bounds and which
  direction each moves, what makes a criterion real, and why an absence or a source-text grep is never a
  criterion. Read it before authoring or repairing acceptance items.

Before `tickmarkr compile` or `tickmarkr run`:

1. Run `tickmarkr version --check` and **stop immediately on a non-zero exit**.
2. In a consumer repository, it compares installed agent guidance with this binary's packaged block and skills, never the app's manifest version. Refresh drifted guidance with `tickmarkr init --agent --force`.
3. Only in the tickmarkr source repository (`package.json` named `tickmarkr`), the check compares its version with the binary. If the binary and repository do not **agree on the entire version** (including the patch; e.g. binary `2.1.0` vs repo `2.1.1`), **stop immediately** and tell the operator to update the global install (`npm i -g tickmarkr@latest`), or to install this repository's build as a REAL COPY — `npm pack`, then `npm i -g ./<tarball>`. Do not compile, plan, or run on hope.
   > ⚠ **Never `npm i -g .` on the repository directory, and never link it.** npm SYMLINKS a directory install, which makes the working tree itself the machine-wide binary: every later build — including a gate's own `npm run build` — silently hot-swaps the CLI for every repository on the machine, with no version change to notice it by. Measured 2026-08-29: a verify build gate rewrote the shared binary while another repository's daemon was mid-run against it, and a positive control that rebuilds at a pre-fix ref would have installed the very defect it was proving fixed, machine-wide (OBS-771). Verify an install by comparing the global and repo **inodes** — they must DIFFER — never by `tickmarkr version`, which cannot go red when nothing is bumped.

A stale binary silently skips daemon gates shipped in newer releases — the v1.38 run exposed this when a global `1.36.0` binary missed the daemon tip-verify gate entirely (OBS-38). Preflight failure is always stop-and-report; never proceed-and-hope.

### No run may be live in THIS repository

The version check above is only half the preflight. Before `compile` or `run`, confirm no run is already
live **in this repository**:

1. Lead with this repository's own `.tickmarkr/graph.lock`. Read its recorded holder pid.
2. Treat the lock as held by a LIVE run until `kill -0 <pid>` proves that holder dead.
3. **Never require a machine-wide process pattern to be empty.** A lawful run in another repository — or
   the probing shell's own argv — matches such a pattern, so an empty result is not evidence of safety
   and a non-empty one is not evidence of danger.
4. If you use a process probe as secondary evidence, exclude the probing process itself, resolve every
   candidate's own working directory (for example `lsof -a -p <pid> -d cwd`), and count only candidates
   whose cwd is **this repository root**.

The invariant this protects is per-repository — *never run two tickmarkr runs in the same repository
concurrently* — so a machine-wide check answers a question nobody asked and blocks work that is lawful.

## Verified handoffs (agent-to-agent messaging)

Never report "briefed" or "relayed" without the confirmation your host gives:

- **On herdr (`HERDR_ENV=1`)**: when relaying missions between agents in a multi-agent terminal, **never use bare send-text** (`herdr agent send` / pane send-text) — it writes text without pressing Enter, so handoffs sit unsubmitted (OBS-39). Use one of:
  - `herdr pane run <pane> "<message>"` — text plus Enter in the target shell
  - `herdr notification show "<message>"` — OS-level delivery for the operator

  Confirm delivery by reading the TARGET composer afterward; if the sent text still sits unsubmitted after ~15 s, retry the Enter only when that composer read shows the staged text and no permission prompt or numbered choice holds focus — an Enter sent onto an active prompt approves it or picks a choice instead of submitting the message (OBS-1119). Under that guard, send-keys enter to that pane once and read again (OBS-975); when a prompt or choice holds focus instead, resolve it first and re-read before retrying. Never report "relayed" without read-back.
- **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: send with `orca terminal send --terminal <handle> --text "<message>" --enter --wait-submit 15 --json` and treat it as delivered only when `result.send.prompt.stages` carries a `turn_started` stage — `accepted: true` proves input acceptance, not a started turn.
- **On the Herdr app (HC pair, no classic marker)**: send only to a recorded, verified address with `hc send <address> "<message>" --json` (never `--force`). A booting seat, an occupied composer, a blocked dialog, an uncertain submit (`started` not `true`) or `first_message` false is no handoff: read the seat with `hc read <address> --json --lines 0`, resolve readiness, then send once more; a read proves submission only with composer or turn evidence.
- With no host (no herdr, no HC pair, no Orca), hand off through the host's cross-session message tool, confirmed by the peer's reply ([On a plain host (neither herdr nor Orca)](#on-a-plain-host-neither-herdr-nor-orca)).

## Dedicated consultant tab rule

When spawning consultants (agents gathering synthesis input for decisions like SCOPER analysis or architectural reviews), create them in a DEDICATED tab separate from the ORCHESTRATOR tab. The dedicated consultant tab persists beyond an orchestrator retirement only while the mission continues; keep the latest settled round during that mission, then apply mission-end teardown to close or reuse it (queue row 240; D-2138 add.1 R3).

## Stand-down (mission end and retirement)

At each terminal state (green, failed, or parked), finish the execution record beside the source spec.
The ORCH's artifact is this execution record. Append its named terminal marker BEFORE the record commit
(queue row 240; D-2138 add.1 R3): `printf '\n<!-- tickmarkr:orch-end %s -->\n' "<runId>" >> "<execution-record>"`.
Verify the final line is `<!-- tickmarkr:orch-end <runId> -->`, then commit that record when tracked
and notify the operator. Stop every monitor and background task you started, sweep your watcher
heartbeat/beat files, print a final stand-down line, and leave nothing queued in your input box.
After that stand-down, write `pids/<seat>.stood-down` with `mission=<mission>` as the brief requires.
The supervisor reads back the stand-down and exactly that execution record's end marker, then closes
the retired ORCH at its recorded address using the host's exact command and ownership proof below;
a plain host has no spawned terminal to close. Ghost-text suggestions are UI, not queued input.

## Mission-end teardown (queue row 240; D-2138 add.1 R3, add.4)

**The spawner closes the seat it created.** Manual closes and watcher closes follow this same law:
close only once its artifact and terminal marker are on disk, its stand-down is read back, and no
next mission is named for it. An agent's `done` signal, a bare handle, or a title alone is never enough.
The ORCH's artifact is the execution record ending in `<!-- tickmarkr:orch-end <runId> -->`;
the supervisor reads exactly that record and that run's marker before retiring the orchestrator.
Keep a reused seat only with its next mission named and a `/clear` at the mission boundary.
Keep the latest settled consult round only while the mission continues; at mission end apply this
same close or reuse rule. A dedicated consultant tab may outlive the orchestrator tab during that
continuing mission, never indefinitely after the mission ends.

**Record ownership at spawn**, beside watcher pids under `<state-dir>/overseer/pids/<seat>.handle`:
write `host`, `address`, `title`, `checkout`, and `mission`, one `key=value` per line, from the create
receipt; use the actual tab title and checkout. This is the spawn ledger, not a list reconstructed
from titles. Record an owned tab as `tab=<tab-id>` when the seat owns it. Every spawned seat's brief
ends with: after stand-down, write `pids/<seat>.stood-down` containing `mission=<mission>`.
On every new assignment, including named-next-mission reuse, rewrite the ledger's `mission` and
delete the old stood-down file BEFORE that mission starts (D-2138 add.6 V01). Read back the stood-down
file and require its mission to equal the ledger's current mission; an earlier mission's stand-down
never retires the reused seat.

**Before every close, first match the spawn record against the live tab title and checkout**, at its
recorded address. A mismatch closes nothing. Never close a tab you did not create, a recycled handle
now showing an operator's terminal, a seat matched by title alone, or your own launching terminal.
A stale or mismatched Orca handle permits read-only re-resolution by title and checkout to read the
seat; never close the replacement by title, never rewrite ownership from a title-only match.

- **On herdr (`HERDR_ENV=1`)**: verify `herdr pane list`: the recorded address equals `pane_id`,
  the recorded title equals `label`, and the recorded checkout equals `cwd` (filesystem identity).
  Only then use `herdr pane close <pane>` at the recorded address. Prove the pane absent from
  `herdr pane list`; for a seat owning its tab, use `herdr tab close <tab>` at its recorded tab id
  after the final owned pane closes, and prove the tab absent from `herdr tab list`. A shared tab
  with a pending sibling stays open. Never assume emptied tabs disappear without checking.
- **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: verify ownership with
  `orca terminal list --include-visual-layouts --json`: the spawn record's address is the leaf handle,
  its title is the live TAB title (never the shell's pane title), and its checkout matches the layout
  worktree and terminal row. An unbound checkout or truncated listing is unverifiable and closes nothing.
  Only then use `orca terminal close --terminal <handle> --json` with the recorded handle. Require
  `result.close.handle` equal to that handle, or the documented live-terminal refusal
  `ok:false`, `error.code:runtime_error`, `error.message:tab_not_found` from that same runtime.
  Prove the handle absent from `orca terminal list --json` AND its owned tab absent from
  `orca terminal list --include-visual-layouts --json` after its final terminal closes, in the same
  runtime as the pre-close listing. A surviving owned tab is a spec question, never permission to
  close by title. The Orca smoke e2e asserts this tab leg; a receipt alone is no close proof.
- **On the Herdr app (HC pair, no classic marker)**: verify `hc get <address> --json` at the recorded
  address: its `tickmarkr.owner` and `tickmarkr.repo` labels, `address` and `cwd` equal the ledger's exact
  owner, repo, address and checkout. Only then `hc kill <address> --json` and `hc rm <address> --json`
  (`removed` equals that address), and prove the terminal absent from `hc ls --all --json` and the app
  window. A mismatch or an unreadable read closes nothing and leaves the terminal protected; never target
  the other tier's terminal, a foreign terminal or your own launching terminal.

## The loop

1. **Prepare** — start from the requested spec. Run the [binary preflight](#binary-preflight-before-compile-or-run). Check `git status`, confirm no tickmarkr run is active, and work from a non-main branch.
2. **Compile** — run `tickmarkr compile <spec>`. Correct compilation errors in the spec, never in the generated graph.
3. **Plan** — run `tickmarkr plan`. Review the routing table, capability-floor warnings, and every human gate, including work that each gate blocks.
   - `tickmarkr approve <runId> <taskId>` — release a human gate
4. **Run** — launch `tickmarkr run` using the [detached launch](#host-owned-daemon-and-detached-beats), and start detached beats with their run-end stop items. A watch ending the seat's turn is no watch: keep a **blocking journal consumer** alive for the run's terminal events, and never rely on a `Monitor`-only wake. Watch the run journal rather than polling agents: the consumer takes a line baseline at arm time, then wakes ONCE on `run-end`, `task-human`, `task-failed` or `consult-verdict`. A run-end record is history, never green; the debt clause is yours — read CURRENT `tickmarkr status <runId>` (step 5). Re-arm after every wake. ⛔ Never `tail -F | grep -m1` (run-end is the journal's last line, so tail never notices the broken pipe and the watcher hangs forever) and never a pane-level done wait (it fires on every agent turn end, not mission end). ⚠ A bare whole-file `grep -q '"event":"run-end"'` is the trap the watcher exists to avoid: on a resume it matches the PREVIOUS run's run-end and returns instantly, so a re-armed watcher reads as coverage that does not exist. Resolve blocked interactions in the agent session; do not turn them into proxy questions. The consumer is host-specific; with no host (no herdr, no HC pair, no Orca) it is the background wait of [On a plain host (neither herdr nor Orca)](#on-a-plain-host-neither-herdr-nor-orca).
   - **On herdr (`HERDR_ENV=1`)**: the consumer is the shipped watcher — `<skills-dir>/tickmarkr-overseer/scripts/watch-journal.sh <state-dir>/runs 20 28800`, which grades the run-end summary's execution clauses for you, `EXECUTION COMPLETE` or `NOT GREEN`, never green — or a foreground `until grep` on the run's terminal events; ensure it is re-armed at most every twenty minutes.
   - **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: the consumer is that same shipped journal watcher or a foreground `until grep` on the run's terminal events; ensure it is re-armed at most every twenty minutes.
   - **On the Herdr app (HC pair, no classic marker)**: the consumer is `tickmarkr wait <runId>`, re-armed with `--after <line>` after every wake and supervised with `hc wait <ORCH address> --timeout <seconds> --json` at the recorded detached address — never a `--children` census of a `--no-parent` seat, never a sleep watcher and never agent-idle as mission completion; on every run-end or park wake read CURRENT `tickmarkr status <runId>` and re-arm.
5. **Verify and consolidate** — accept only a green run. A run is green only when ALL of these hold: the run-end event exists in the journal and is not fatal, tip verify is not "failed", the run-end summary's `failed`, `human`, `blocked` and `pending` buckets are every one of them empty, AND the owed checks in CURRENT `tickmarkr status <runId>` are outstanding empty AND known (`outstanding 0`; `outstanding unknown` is never empty). The shorter "run-end plus tip verify" form is NOT sufficient: a run ending `done=[T1,T3,T4] human=[T2] tipVerify=passed` is a closed PARTIAL run — three of four delivered, one parked — and calling it green is how a park becomes invisible. Empty execution buckets are not sufficient either (D-660): a run ending with every execution bucket empty and `tipVerify=passed` after an operator waived one review still owes that accepted-risk review check — status reads `outstanding 1 (T7 review)`, and `tickmarkr run` and `resume` exit 0 on execution alone — so it is execution complete, not green. Read the debt from CURRENT status, never from the run-end record: a `tickmarkr verify --record <runId>` discharge that lands after run-end moves current status to `outstanding 0` while the historical run-end row still carries 1, and only then is that run green; a legacy waiver without a recorded obligation reads `outstanding unknown` and is never green. A fatal run-end is never green either: the crash record (`fatal: true`) names its phase and error, every task it left running or gated sits in `pending` or `blocked`, and even with every bucket empty status and report lead with the crash and read `outstanding unknown` until the run is resumed; from then on the resumed engagement owns the debt. Never report green to the operator, tab titles, or records until every clause holds; when one does not, name the bucket that is not empty, the outstanding checks, or the unknown debt. A waived check whose defect is fixed later closes only by supersede, never by the waive itself or an unverified fix (queue row 339; D-2181): create a branch at the owed head with `git switch -c <branch> <owed head>`; commit the in-scope fix there; run `tickmarkr verify --record <runId> --task <T> --base <owed base> --supersede <check> --author <who wrote the fix>` on that branch; then merge that branch into the integration branch. The fixing HEAD must contain the owed range, and the task's same recorded criteria and file scope plus a green independent battery (its reviewer outside both the original and the fixing authors) still gate it. A fix made above other tasks' later integration merges carries their files and is scope-red by design; the owed-head branch keeps the verified diff to the owed task. The closure evidence is that fixing HEAD and CURRENT status reading `outstanding 0` with the check listed as superseded, never discharged; a historical run-end row never closes it. A broader or non-containing hand fix, a red or incomplete battery, or unknown debt closes nothing: verify refuses and appends nothing, the check stays outstanding or unknown — never widen the task's files to admit it. Ordinary `tickmarkr verify --record <runId>` discharge of the original work is unchanged. Tickmarkr consolidates accepted task work on `tickmarkr/<runId>`; it never signs off to the main branch. A human may later merge that integration branch through the repository's normal release process.
   - `tickmarkr verify --base <ref>` — run the gate battery standalone against merge-base(base, HEAD)..HEAD: no daemon, no retries, one fail-closed verdict (`--criteria <file>` or `--task <id>` adds the semantic gates; `--no-review` for deterministic-only); pass `--author <adapter:model of the agent that wrote it>` whenever an agent wrote the diff
6. **Record** — `tickmarkr report <runId> --md` prints Markdown to stdout. Redirect it explicitly beside the source spec (for example `tickmarkr report <runId> --md > feature.record.md`) then follow [stand-down](#stand-down-mission-end-and-retirement) to append the ORCH end marker before committing the execution record when tracked.

## Host-owned daemon and detached beats

Launch the daemon DETACHED, with no pane of its own: one `tickmarkr run` or `tickmarkr resume <runId>`
process in its own session, its stdout and stderr appended to `<state-dir>/daemon.log`, and on
herdr or Orca the ORCH's recorded address as its board anchor, so the daemon self-places its one
board beside the ORCH in the ORCH tab; with neither host it carries no address and places no board.
Never launch it in a visible split, pane or tab, as an agent harness background task, or tied to
an agent session: the launching shell may end, and the daemon keeps running and logging. The
detach wrapper is `node`, which tickmarkr already requires — no private script, no extra visible
daemon pane and no CLI log flag:

```bash
# On Orca: <ORCH handle> is the ORCH terminal handle
cd <repo> && ORCA_TERMINAL_HANDLE="<ORCH handle>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr run >> <state-dir>/daemon.log 2>&1 < /dev/null
cd <repo> && ORCA_TERMINAL_HANDLE="<ORCH handle>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr resume <runId> >> <state-dir>/daemon.log 2>&1 < /dev/null
# On herdr: <ORCH pane id> is the ORCH pane id
cd <repo> && HERDR_PANE_ID="<ORCH pane id>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr run >> <state-dir>/daemon.log 2>&1 < /dev/null
cd <repo> && HERDR_PANE_ID="<ORCH pane id>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr resume <runId> >> <state-dir>/daemon.log 2>&1 < /dev/null
# On a plain host (neither herdr nor Orca): the same detach with no address
cd <repo> && node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr run >> <state-dir>/daemon.log 2>&1 < /dev/null
cd <repo> && node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr resume <runId> >> <state-dir>/daemon.log 2>&1 < /dev/null
```

- **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: run the
  `ORCA_TERMINAL_HANDLE` lines; `<ORCH handle>` is the ORCH's own `$ORCA_TERMINAL_HANDLE`.
- **On herdr (`HERDR_ENV=1`)**: run the `HERDR_PANE_ID` lines; `<ORCH pane id>` is the ORCH's own
  `$HERDR_PANE_ID`.
- **On the Herdr app (HC pair, no classic marker)**: run the `env -u HC_SCOPE` lines below; `<ORCH terminal>` is the
  ORCH's `HC_TERMINAL_ID` and `<ORCH socket>` that core's `HC_TERMINAL_SOCKET`, both recorded at seat
  creation, so the daemon places its board right of the ORCH and inherits no launcher `HC_SCOPE`. When
  the OVERSEER launches the fallback, substitute that recorded ORCH address, never its own terminal.

  ```bash
  cd "<repo>" && env -u HC_SCOPE HC_TERMINAL_ID="<ORCH terminal>" HC_TERMINAL_SOCKET="<ORCH socket>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr run >> "<state-dir>/daemon.log" 2>&1 < /dev/null
  cd "<repo>" && env -u HC_SCOPE HC_TERMINAL_ID="<ORCH terminal>" HC_TERMINAL_SOCKET="<ORCH socket>" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr resume <runId> >> "<state-dir>/daemon.log" 2>&1 < /dev/null
  ```
- With no host at all (no `HERDR_ENV=1`, no HC pair, no Orca markers), run the two lines that carry no address
  ([On a plain host (neither herdr nor Orca)](#on-a-plain-host-neither-herdr-nor-orca)).

After any launch, read this repository's lock pid from `<state-dir>/graph.lock` and confirm it:
`kill -0 <pid>` succeeds, `ps -o pgid= -p <pid>` prints that same pid (its own session group;
ppid 1 is never proof on its own), walk its ppid chain and verify no agent session is an ancestor,
and read `<state-dir>/daemon.log`. No live holder means the launch failed: read the log, fix the
cause and run the same line again — never a second daemon beside a live holder, and never a
visible split to watch it.

- **On herdr (`HERDR_ENV=1`)**: the daemon-placed board is the live surface.
- **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: the daemon-placed board is the live surface.
- **On the Herdr app (HC pair, no classic marker)**: the daemon-placed board, right of the ORCH terminal, is the live surface.

Detached beats are product-owned, one per (tier, seat), from the repository root, through the
shipped lifecycle verbs — never a hand-rolled setsid plus nohup wrapper, pidfile or shell loop:

```bash
cd <repo> && tickmarkr beat start <tier> --seat <seat>
cd <repo> && tickmarkr beat status <tier> --seat <seat>
cd <repo> && tickmarkr beat stop <tier> --seat <seat>
```

`start` launches the `--loop` child in its own session, logs to `<state-dir>/supervision/<tier>.log`,
records its pid, birth, argv and cwd, and exits 0 only after it reads back that exact child's own
advancing beat. A repeat start for the same (tier, seat) is an "already running" no-op; a stale,
dead, foreign, reused-pid, unreadable or busy tier is a nonzero refusal that changes nothing.
Verify ppid 1 is never proof on its own — an orphan of a dying session shows it too; `status`
is the check: it reads the recorded process identity and beat freshness, writes nothing, and exits
nonzero for STALE, MISMATCH or UNREADABLE. `stop` signals only that recorded pid after its
generation and identity still match, and reads back DISARMED. Never put beats in a harness
background task or a visible tab. Include a run-end `beat stop` item for every beat started, also
on failure, park or handoff, and require its DISARMED read-back.

**Legacy beat migration.** `beat start` refuses a legacy (pre-lifecycle, unowned) arm nonzero and
prints its exit under the RECORDED seat; `beat stop` refuses it too, so a stop followed by a start
is a dead end, never a migration. When the refusal names `stop pid <N> first`, that pid is the old
`--loop` writer: stop exactly that pid yourself (`kill <N>`, then confirm `kill -0 <N>` fails) —
tickmarkr never signals a process it did not launch. Then run the printed step under the seat it
names, start again and read back ARMED:

```bash
cd <repo> && tickmarkr beat <tier> --seat <recorded seat> --stand-down
cd <repo> && tickmarkr beat start <tier> --seat <seat>
cd <repo> && tickmarkr beat status <tier> --seat <seat>
```

**Crash recovery.** A crashed owner, a writer killed inside its claimed tick or a killed recovery
taker leaves its claim, removal lock or stage directory behind. `beat status` only observes: it
exits nonzero, names the dead pids, prints the command that recovers them and changes no file —
status never recovers. Run the command it prints; the next ordinary `stop` or `start` recovers what
was left, with a notice naming each dead pid, and the start reads back ARMED:

```bash
cd <repo> && tickmarkr beat status <tier> --seat <seat>
cd <repo> && tickmarkr beat stop <tier> --seat <seat>
cd <repo> && tickmarkr beat start <tier> --seat <seat>
```

Never delete a claim, lock or stage file by hand. A live or unprovable holder refuses BUSY naming
it: wait for that holder to finish or exit, then run the same command.

Keep only watchers that must WAKE the seat in the harness. Re-arm them on each wake and at
their harness cap; daemon and beat lifetimes must not depend on that cap.

## Cockpit, parked decisions and printed twins

Read [the cockpit walkthrough](references/cockpit.md) before operating the cockpit, deciding a park or reading a printed twin.
