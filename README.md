```
       ▄▖
     ▄█▀
▗▄ ▄█▀             tickmarkr
 ▝█▛               spec in, verified work out.
```

# tickmarkr

**Spec in, verified work out.** Keep your coding agent. Give tickmarkr the requirements and
allowed files, and it checks what the agent actually committed. For new work, it can recommend
a model, handle one approved task, or coordinate a multi-task feature. You decide what to merge.

[Install](#installation) · [Usage](#usage) · [Try without a login](#try-it-without-a-login) · [Fleet](#coordinate-a-fleet) · [CI](#ci-require-a-verdict) · [Releases](https://github.com/alzahrani-khalid/tickmarkr/releases)

## Installation

Use macOS or Linux with Bash, Git, Node.js **20.3+** and npm. The demo uses `mktemp` and Git
2.28+. Native Windows isn't supported. You don't need an agent account to try verification.

```sh
npm install -g tickmarkr@latest
tkr version
tkr --help
```

`tickmarkr` and `tkr` run the same CLI. Repeat the install command to upgrade. In a project
with [agent guidance](#agent-ready-repos-tickmarkr-init---agent), run `tkr version --check`
after upgrading to check for stale instructions.

**No global install?** Try `npx --yes --package=tickmarkr@latest -- tkr verify --help` or
jump straight to the [self-contained demo](#try-it-without-a-login).

## Usage

| What do you want to do? | Start here | What happens |
| --- | --- | --- |
| Check an existing commit | [`tkr verify`](#verify-a-branch) | Compare committed changes with the base, allowed files and acceptance criteria. |
| Pick a workflow and model | [`tkr route`](#choose-a-workflow-before-drafting-a-spec) | Get advice from local evidence. No model call or code change. |
| Ask a question or make a small change | [`tkr do`](#approve-one-action) | Preview one action, then decide whether to proceed. |
| Find usable models | [`tkr fleet sync`](#coordinate-a-fleet) | See which models need checking without spending quota. |
| Build a multi-task feature | [`tkr start`](#run-one-feature) | Draft a spec and review the plan before launching a separate run. |

> **Use trusted repositories only.** Git worktrees isolate changes, not processes. Project
> checks, hooks and criteria can execute code with your permissions. Don't run an untrusted
> pull request with credentials available.

## Verify a branch

### Try it without a login

Orders of **$50 or more** should ship free. The existing tests check $49 and $100, so they
pass even when the code incorrectly charges shipping at exactly $50. The acceptance check
in `criteria.txt` catches the missing case.

Paste this whole block into Bash or Zsh. It installs a temporary copy and uses a disposable
[demo repository](fixtures/verify-first/README.md). It doesn't edit your project, change your
shell's `PATH` afterwards, or call an agent.

```sh
(
  set -e
  tool=$(mktemp -d)
  npm install --prefix "$tool" tickmarkr@latest
  export PATH="$tool/node_modules/.bin:$PATH"
  repo=$(sh "$tool/node_modules/tickmarkr/fixtures/verify-first/setup.sh")
  cd "$repo"
  check() { tkr verify --base main --criteria criteria.txt --files shipping.cjs --no-review; }

  npm test
  check || test "$?" -eq 2

  printf '%s\n' 'module.exports = total => total >= 50 ? 0 : 5' > shipping.cjs
  git commit -qam 'Ship orders of exactly $50 for free'
  check
)
```

| Step | Expected result |
| --- | --- |
| `npm test` | Both tests pass, but neither covers the boundary. |
| First `check` | `verify RED` · `FAIL acceptance` (exit 2). The implementation uses `> 50`. |
| Second `check` | `verify GREEN` (exit 0). The fix now includes the boundary. |

The [extended demo](fixtures/verify-first/README.md) also shows why a correct fix that edits
an unrelated file fails the scope check.

### Use your own change

Commit your work on a feature branch. From a **clean repository root**, replace `main`, the
file and the criteria below with your target branch, allowed paths and trusted checks. The
criteria file should already be on the base branch or live outside the checkout.

For example, `criteria.txt` in the demo contains one line:

```text
command: node -e "require('node:assert/strict').equal(require('./shipping.cjs')(50), 0, '50 must ship free')"
```

```sh
tkr verify --base main --files shipping.cjs --criteria criteria.txt --no-review
```

- The comparison is `merge-base(base, HEAD)..HEAD`, not your uncommitted changes. You can use
  `--base origin/main` if that ref is available. Repeat `--files` for more paths or quoted globs.
- Use one `command:` (exit 0) or `test:` (named test) per line for local checks. Plain text and
  `judge:` ask a model **even with `--no-review`**. This example omits independent review.
- Read which checks ran, were reused or were skipped. Without a file list there is no scope
  check; without criteria there is no acceptance check. Configure `gates.test` or a package
  test script for test coverage. Baseline comparison can forgive pre-existing failures.
  Use `--verbose` for evidence or the [CI recipes](#ci-require-a-verdict) to require specific checks.

### Add an independent reviewer

Review is **on by default**. After [setting up your fleet](#coordinate-a-fleet), omit
`--no-review` and identify the **actual writer**. For example, only if `codex:gpt-5` wrote it:

```sh
tkr verify --base main --files shipping.cjs --criteria criteria.txt --author codex:gpt-5
```

Use an installed, doctor-listed or configured `adapter:model` identity. Use `--author human`
only for human work. Omitting the author assumes human and can let the writer's vendor review
its own work. The reviewer must be authenticated, allowed, capable enough and independent of
the writer's vendor and provider. A second CLI alone isn't enough. If none qualifies, fix the
fleet; `--no-review` never provides review evidence.

## Coordinate a fleet

A **fleet** is the set of models tickmarkr can use as workers, judges and reviewers. Install
and sign in to your coding CLIs first. For example, use Codex and Claude Code if you want an
independent reviewer from a different vendor.

**1. Inspect without spending model quota.** From your project root, record local observations,
preview missing or stale probes, and inspect the probe counts and files:

```sh
tkr fleet scan
tkr fleet sync
tkr doctor --probe-preflight
```

**2. Set up a new project.** `init` creates configuration and a starter spec. It runs doctor,
which **can make real model calls**. Skip this step if the project is already set up; review
the targeted `tkr doctor` command suggested by `sync` before running it instead.

```sh
tkr init
```

Review any files created by `init` and keep the checkout clean before asking `do` to edit code.

**3. Review your team.** The recommendation previews subscription options without saving.
Compare `balanced` with `quality`, `economy` or `throughput`. Open Fleet to resolve missing
roles and review the proposed changes before you save.

```sh
tkr fleet recommend balanced
tkr fleet
```

Start on **Your AI team**. Use `↑↓` to choose, `Enter` to open and `Esc` to go back.
**Check model access** previews the checks suggested by `fleet sync`. **See new models**
lets you check a single listed Claude Code release. Browsing is free; confirming a live
check can use quota. To share saved job choices or inspect local overrides, choose
[**Team across projects**](FLEET.md#where-a-fleet-save-lands).

Choose **Advanced** or run `tkr fleet --advanced` for the five-section editor. Press `Tab`
to switch between Overview, Models, Team, Updates and Settings. Try `/astra` in Models,
`Enter` for details or `s` to review staged changes. Advanced `r` previews all default checks.

**When models change:** run `tkr fleet sync` again. `tkr fleet qualify --auto --preview`
shows possible worker challenges without launching them. Check `tkr fleet policy` for the
approved order and fallbacks. New generations do not inherit permissions or replace a pinned
model just because they appear. See [policy, qualification and upgrades](FLEET.md#approve-a-strategy-for-new-runs).

## Choose a workflow before drafting a spec

`route` is advice, **not dispatch**. It uses cached evidence and makes no model calls.

```sh
tkr route 'Where is shipping calculated?'
tkr route 'Fix shipping at the threshold' --files shipping.cjs --json
tkr route 'Change the authorization check'
tkr route --committed
```

Look for the suggested workflow, eligible model and any missing inputs. Exit 2 means the
request needs clarification or a required role is unavailable. Start with `tkr fleet sync`;
real doctor probes can spend tokens. For existing commits, [verify the branch](#use-your-own-change)
with the actual writer instead of starting a new worker.

### Approve one action

From a clean, trusted repository, preview the exact plan. Use your own tracked filename and
criteria. `--preview` makes no model calls and writes no changes.

```sh
tkr do 'Fix shipping at the threshold in shipping.cjs' --preview
```

Check the model, files, commands and review plan. To proceed, omit `--preview` in a terminal
and answer `y` at the prompt. You can also specify the inputs explicitly:

```sh
tkr do 'Fix shipping at the threshold' --files shipping.cjs --criteria criteria.txt
```

| Request | What confirmation authorizes |
| --- | --- |
| Question | A model answer, not a verified claim. |
| Editorial correction | An unverified proposal on a separate branch. |
| Bounded fix | A proposed commit on a separate branch, checked with independent review. Inspect the diff and verdict. |
| Broad or high-impact change | A draft spec to review, not implementation. |

`do` can suggest a unique tracked file and a tracked root `criteria.txt` or `acceptance.txt`.
Model actions share project context and use eligible **Codex or Claude Code subscription**
profiles. FreeHand is a worker for full runs, not a `do` executor, judge or reviewer.
`do` never starts a full run or merges. See [saved previews and approvals](FLEET.md#one-action-tickmarkr-do).

## Run one feature

### From an idea to an integration branch

After [fleet setup](#coordinate-a-fleet), choose **one** starting point in your own repository.
Stop if `version --check` reports a mismatch. Drafting and execution can use model quota.

**Describe a feature.** `start` asks before drafting, writes the intent and native spec under
`specs/`, then compiles and shows the plan. It doesn't start workers.

```sh
tkr version --check && tkr start 'Add a health endpoint'
```

**Or write the spec yourself.** Edit the `tickmarkr.spec.md` template created by `init`.
List allowed files and [acceptance criteria](#acceptance-criteria-assertions) for each task.

```sh
tkr version --check && tkr compile tickmarkr.spec.md && tkr plan
```

Review the scope, models, cost and checks first. If the plan is right and no other run is
active in this repository, launch it separately:

```sh
tkr version --check && tkr run
```

Check the latest run and print a Markdown report, or pass a run ID to select a specific run:

```sh
tkr status --oneline
tkr report --md
```

Workers edit isolated Git worktrees. tickmarkr verifies each task and checks the integration
tip on `tickmarkr/<runId>`. Inspect the [status and evidence](#monitor-and-supervise) before
merging. **Nothing merges to your main branch automatically.**

### Troubleshooting

| Symptom | Next step |
| --- | --- |
| `tkr` not found or still on an old version | Check `command -v tkr` and `npm prefix -g`. The active npm prefix's `bin` directory must be on `PATH`. Reopen the shell after changing it. |
| `version --check` reports stale guidance | Review the named files and the [agent setup options](#agent-ready-repos-tickmarkr-init---agent) before overwriting anything. |
| `No readable doctor cache` | Follow [fleet setup](#coordinate-a-fleet). A local scan can find a CLI, but it cannot prove access to a model. |
| No eligible model or reviewer | Check `tkr fleet sync`, the signed-in account, role restrictions and vendor independence. `tkr doctor --cached` shows saved results without new probes. |
| Verification refuses a dirty checkout | Commit the intended changes or put unrelated work aside. Verify the committed branch, not the working copy. |

## Invariants

These rules apply to a full run:

- `acceptance[]` required on every task; compile fails without it
- new engagements consolidate to a `tickmarkr/<runId>` branch — never main
- gates never trust worker claims; each task is checked for no new baseline failures and the merged
  integration tip is strictly re-verified
- state is files + git only; no DB, no services
- worker/judge/review/consult prompts end with machine-parseable trailers
  (structured JSON verdicts); parse defensively, fail closed

## Agent-ready repos: `tickmarkr init --agent`

`tickmarkr init --agent` composes with the base `init` above and additionally installs the
consumer-facing skills (`tickmarkr-loop`, `tickmarkr-auto`, `tickmarkr-overseer`) that ship in the npm tarball, so a
coding agent working in your repo knows how to drive tickmarkr without reading its source:

```bash
tickmarkr init --agent            # installs host skills, offers CLAUDE.md/AGENTS.md notes
tickmarkr init --agent --force    # also overwrite skill files that already exist
tickmarkr init --agent --docs     # also append the agent-docs section without an interactive prompt
```

**Direct agent permissions.** The three slash skills default to limited launches. If you need an
exception, request it explicitly, e.g. `/tickmarkr-overseer --bypass-permissions=orchestrator <mission>`.
Confirm the exact agent and checkout first. This skips Claude permission checks or removes Codex
approvals **and** its sandbox for that session. It is a one-launch skill instruction, not a `tkr`
flag, persistent option, or permission for a retry. It does not change `tkr do`, verification gates,
or daemon-managed role profiles (which can include unconfined legacy adapters).

Consent rules (queue row 244; D-2141; D-2152):

- an existing currently shipped host skill file (`tickmarkr-loop`, `tickmarkr-auto` or `tickmarkr-overseer`) is left untouched unless you answer
  yes to a per-file prompt, or pass `--force`
- `--agent` removes retired skill directories only when their complete, nonempty tree,
  including a regular `SKILL.md` and no extra directory, equals one complete shipped snapshot
  path for path and byte for byte. This shipped-bytes proof works with or without the ownership
  marker; a marker alone never proves ownership. Inside today's skills it also removes retired
  files whose bytes were shipped at that same skill path. A complete earlier snapshot stays intact
  when its refresh is skipped; its retired files are removed only after a forced or consented
  refresh is applied. Each deletion says `removed leftover <path>`.
- `--remove` sweeps those proven retired files before removing skill directories with the same
  complete-snapshot proof at both host locations. Unproven content is kept byte for byte and reported
  by path under reserved names or with the exact `metadata.installed-by: tickmarkr` marker;
  unmarked user skills outside reserved names stay untouched and unlisted. Today's reserved names
  keep the install and `--force` refresh behavior above; refresh preserves added files.
- the no-follow boundary covers linked host roots and their ancestors within the consumer,
  skill entries, files and nested directories, including dangling links. Nothing is read, copied,
  written or deleted through them; each is named as `kept <path> (symbolic link)`.
  `tickmarkr version --check` names every `leftover <path>` and `unproven <path>`, including when
  leftovers are the only installed guidance, and exits non-zero with a remedy naming each path.
  Move an added file out of the skill directory; modified or missing shipped files use
  `tickmarkr init --agent --force`.
- a short "tickmarkr" block contains only the five invariants, the version check stop, the one-line
  green rule and the routing line naming the loop, auto and overseer skills. It is appended to each
  applicable host's guidance (`AGENTS.md`, plus `CLAUDE.md` when the repo uses Claude) only after
  you say yes, or pass `--docs`; it is wrapped in `<!-- tickmarkr:agent-docs begin/end -->` markers
  and never inserted twice. The loop and auto skills hold the commands, role check, preflight, seat
  hygiene, verified handoffs, full green rule and spec-template pointer; both point every host to
  the overseer skill's PROJECT MEMORY duty under Setup (queue row 241; D-2141; D-2152)
- declining a prompt still lets the rest of `init` complete
- non-interactive shells (no TTY) never prompt: missing skills are installed, eligible proven leftovers
  are removed, and existing shipped files needing overwrite consent are skipped with their complete
  earlier snapshots intact; use `--force` to refresh them. The summary names
  what was removed, kept or skipped and which flag would enable a refresh

## CI: require a verdict

Use these as separate shell steps. Pin a trusted CLI and trusted checks, use a clean checkout with
history (including the target ref and a HEAD reflog), and keep diagnostics on stderr. Never use
`2>&1` here. Each step checks the command **and** parses exactly one stdout document. A refusal,
missing tool, empty stream, invalid JSON or unexpected verdict fails the step.

**Standalone shipping candidate.** `.green` covers this invocation only. Unconfigured commands can
skip; baseline comparison can forgive existing failures. This stricter example requires evidence,
scope, the command criterion and a successful project test command with exit-zero receipt for HEAD
(fresh or valid reuse). It doesn't require build, lint or review, prove test adequacy, or merge anything.
Use trusted criteria outside the candidate in real CI; adapt the allowlist and suite to your project.

```sh
# CI: standalone
head=$(git rev-parse HEAD) || exit 1
base=$(git merge-base main HEAD) || exit 1
result=$(tickmarkr verify --base main --criteria criteria.txt --files shipping.cjs --no-review --json) || exit 1
printf '%s' "$result" | node -e '
  const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const [, head, base] = process.argv;
  if (r.green !== true || r.head !== head || r.mergeBase !== base ||
      r.testIntent?.kind !== "configured" || !Array.isArray(r.results)) process.exit(1);
  for (const gate of ["evidence", "scope", "acceptance", "test"]) {
    const rows = r.results.filter(x => x.gate === gate);
    if (rows.length !== 1 || rows[0].pass !== true || rows[0].meta?.skipped) process.exit(1);
  }
  const proof = r.results.find(x => x.gate === "test").evidenceReceipt;
  const end = proof?.termination;
  if (proof?.availability !== "available" || proof.subject?.gate !== "test" ||
      proof.subject.subjectCommit !== head || end?.kind !== "exit" ||
      end.exitCode !== 0 || end.signal !== null || end.timedOut !== false) process.exit(1);
' "$head" "$base" || exit 1
```

**Orchestrated run.** Set `RUN_ID` to the exact run in the checkout holding its graph, journal and
artifacts. Check the preceding `run` or `resume` command too, but exit 0 alone isn't proof. The
current `status --json` snapshot's `.verdict.green` is the canonical decision, not the historical
`run-end` row: it includes completion, fatal and tip state and current obligations (including later
discharges). This policy follows the run's configured coverage, not an extra test or review mandate.
It doesn't approve, waive or repair anything.

```sh
# CI: run
: "${RUN_ID:?set the exact run ID}"
result=$(tickmarkr status "$RUN_ID" --json) || exit 1
printf '%s' "$result" | node -e '
  const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (r.version !== 1 || r.runId !== process.argv[1] || !Array.isArray(r.tasks) ||
      r.verdict?.green !== true) process.exit(1);
' "$RUN_ID" || exit 1
```

## Monitor and supervise

`tickmarkr ui [runId]` opens one cockpit with **1 Home, 4 Run, 5 Evidence**. Without a
run ID it selects the latest journal; an empty repository opens Home. Use
`tickmarkr ui <runId> --view run` or `--view evidence` to open a delivered view directly.
`tickmarkr ui --setup <runId>` opens Run Parks and preserves the requested run identity.
Fleet/Bootstrap and Plan/Health are explicit follow-ons: keys 2/3/6 are not installed.
Use the existing `tickmarkr fleet`, `tickmarkr init`, `tickmarkr plan` and `tickmarkr doctor`
commands for those workflows.

`?` opens the shortcut sheet; Tab/Shift-Tab move focus through visible regions, Enter opens
selection, and Esc closes the deepest overlay. `q` quits; text-entry mode keeps `q1?`
literal. Run shows every task in the matching graph, its recorded attempt/path/pane/alarm,
and current-attempt gate evidence. `o` requests focus of the recorded owned pane when the
driver supports it; unavailable panes leave an evidence diagnostic. Evidence keeps original
journal `#L` identities, full verdict paging, and a stable selection with Follow off.

```bash
tickmarkr status <runId>        # preserved printed engagement state
tickmarkr status <runId> --oneline # compact snapshot, then exit
tickmarkr status <runId> --watch # TTY: Run cockpit; non-TTY: line output
tickmarkr status <runId> --watch --plain # preserved line/ANSI fallback, including on a TTY
tickmarkr resume <runId>       # continue an engagement from the local execution log
tickmarkr approve <runId> <taskId> --park <line>@<ts>   # decide the park status printed; see below
tickmarkr report <runId>       # cost/quality report
tickmarkr report <runId> --md > feature.record.md # explicit file write beside your spec
tickmarkr profile              # show the learned routing profile
tickmarkr profile --explain <shape> <channel>  # why a channel ranks where it does for a shape
```

For machines, `tickmarkr status <runId> --watch --events` replays and follows projected
decision events as one JSON document per stdout line. `--jsonl` and `--decision-events`
are aliases; keep stderr keepalives separate (never `2>&1`). This projection is distinct
from raw `journal.jsonl`. Webhook delivery remains opt-in via `--webhook <url>`.
Preserved printed twins also include separate `fleet --print` and `fleet --why` outputs,
`plan`, `doctor`, `report --compare <baseline-runId>`, `report --bundle <path>` (an explicit
proof-bundle write), and `stats` (all runs, no run ID). Report retains its learning preview
and comparison warnings; absent metering stays “not measurable,” never an invented $0.

A manual cockpit keeps its final receipt at run-end and follows a later resume of that run.
By default, the daemon-owned board requests graceful shutdown at run-end and closes only its owned pane
after checking its watch presence stood down; unconfirmed cleanup is reported. The existing
`visibility.keepPanes: forever` debug override preserves panes. Herdr keeps
task/gate grouping, short titles, and the board beside its caller without taking focus.
Quitting or orderly signals restore raw mode, pointer tracking, title and alternate screen,
and release only that observer's presence. Green tasks land on `tickmarkr/<runId>`;
merge to your mainline is always your call.

### Escalation and consults

When gates or tasks stall, tickmarkr escalates to a frontier-model consult for a structured verdict.
The consult can recommend rerouting (exclude a failed channel/adapter and try the next ranked option)
or human approval if deadlock persists. Exclusions persist across resume — a task that escalated
away from a failing adapter will never retry it in subsequent `tickmarkr resume` calls.

### Approving tasks

The recorded partial-human-park case has **1/3 merged**, human T2, blocked T3, and a
passed tip verify. It is **PARTIAL**, not green: T2's `humanGate: true` parks it **before
dispatch**. In Run (`4`, or `tickmarkr ui --setup <runId>`), select T2, press `a` for
Actions, choose Approve with Enter, and review the confirmation: run/task, original park
`#L`, actor/reason, exact `tickmarkr approve` argv, append-only consequence and enactor.
Only `y` confirms; `n`/Esc cancel, and Enter never confirms.

Read the receipt's newly appended `task-approved` line, actor/reason and disposition back
from the journal. Approval records permission; it does not dispatch work, pass a gate or
mark the task done. With no live owner the receipt says **approved; resume required**.
Exit the observer and run `tickmarkr resume <runId>` explicitly. A matching live daemon
can enact the release at its next task boundary; a different live run must end before this
one resumes. Keep any resume refusal and its remediation visible, including a deny/prefer
config conflict; repair the source/config as directed, never edit the compiled graph to
force success. After resume, CURRENT TIP is PENDING until fresh evidence arrives. Completion
requires the latest run-end, a nonfailed known tip result, empty `failed`, `human`,
`blocked` and `pending` buckets, and owed checks outstanding empty AND known in CURRENT
`tickmarkr status <runId>` (`outstanding 0`); the completed case has 3/3 recorded merges.
Empty buckets alone are not completion (D-660): 3/3 merged with every bucket empty and the
tip passed, after the operator waived T2's review, leaves one accepted-risk review check owed.
`run`/`resume` exit 0 on execution alone, their final line says
`execution complete; outstanding 1 (T2 review)` rather than `verified`, and status reads
`outstanding 1`. That run completes only when `tickmarkr verify --record <runId>` discharges
the check and CURRENT status reads `outstanding 0` — a discharge after run-end counts, while the
run-end record keeps its old count; `outstanding unknown` never completes. An unrelated
graph says “not comparable” and supplies no borrowed denominator. Historical GATES RAN
does not establish current completion.

To reseat an owed review, use a clean checkout at the owed head and run
`tickmarkr verify --record <runId> --task <T> --base <owed-base> --reviewer <adapter:model>`.
The nominated seat must be installed and authenticated in doctor, have a matching vendor in the
owed check's frozen declarations, meet the review floor, pass the global review deny check, and
be independent of every recorded patch author. An approving verdict can discharge the original
check without editing routing.

A waived check whose defect is fixed later closes by supersede, never by the waive itself or an
unverified fix (queue row 339; D-2181). Create a branch at the owed head with
`git switch -c <branch> <owed head>`; commit the in-scope fix there; run
`tickmarkr verify --record <runId> --task <T> --base <owed base> --supersede <check> --author <who wrote the fix>`
on that branch; then merge that branch into the integration branch. `--author` is required on
this path and names who wrote the fix. Add `--reviewer <adapter:model>` to nominate a reviewer
under the same rules as reseating an owed review, even if the seat is outside the repository's
review pool. The nominee must also be independent of `--author`. If the nomination is refused,
the supersede stops before running the gates. The fixing HEAD must contain the owed range, and the task's
recorded criteria and file scope plus a green independent battery (its reviewer outside both the
original and the fixing authors) still gate it. A fix made above other tasks' later integration
merges carries their files and is scope-red by design; the owed-head branch keeps the verified
diff to the owed task. Closure is that fixing HEAD plus CURRENT status reading `outstanding 0`,
with the check shown as superseded rather than discharged. A broader or non-containing hand fix,
a red battery or unknown debt closes nothing: verify refuses and appends nothing, and the check
stays outstanding or unknown — never widen the task's files to admit it.

The CLI twin for the same decision is
`tickmarkr approve <runId> T2 --park <line>@<ts> --by operator --reason 'ready to proceed'`,
followed by the receipt check and explicit resume above. Every decision is bound to one park:
status, the park notice and the Run confirmation print its `<line>@<ts>` token (the park row's
physical journal line and timestamp), and `--park` names it — without `--park` the park open
when the command starts is bound. A waive is also bound to that park's failed gate, named
explicitly with `--gate` (`tickmarkr approve <runId> T2 --waive --park <line>@<ts> --gate review`).
A program that decides for someone can also pass `--definition <id>`, the task's `definition` from
`status --json`: the decision is refused if the task was compiled into another one since, also when
that happens after the decision and before the run resumes.
A decision queued behind another approval is revalidated under serialization, and the daemon
revalidates it again before enactment: once a newer park opens, a stale token, an unbound row or a
mismatched gate is refused (the daemon journals `approval-refused`) and never waives the newer gate.
A failed task's recheck keeps working with its own bound token: status prints
`failed — T3 — failure <line>@<ts>`, and
`tickmarkr approve <runId> T3 --recheck --park <line>@<ts>` re-gates its landed commits with no
worker. Other parks have different permitted decisions:

| Park | Decision and effect |
|---|---|
| Human gate / other non-gate park | Plain approve records permission to dispatch. |
| Attempt cap | Plain approve grants a fresh attempt budget; prior routing exclusions remain. |
| Infrastructure | Plain approve or `--recheck`; recheck reruns the declared battery and satisfies no gate. A park left by a review with no verdict also admits `--waive --gate review` when its executed full test and every other enabled gate passed on the parked commit (row 418, D-2187 add.84): it merges and owes the review — status reads `outstanding 1` until `tickmarkr verify --record <runId>` discharges that owed check. |
| Stall with a recorded `reapFailure` (the worker's process census was unreadable or had survivors) | `--recheck` bound to that park's token re-verifies the parked attempt's owned census: only an explicitly recorded empty survivors array (`[]`) releases its harvested commits to the declared battery, with no worker; a missing, unreadable or surviving census re-parks the stall (new token, still approve/recheck). Plain approve dispatches a worker. |
| Ordinary stall (no `reapFailure`) | Plain approve only — it dispatches a worker; `--recheck` refuses. |
| Failed review gate | `--waive` satisfies only that identified gate; `--uphold` funds one fixed attempt carrying findings; `--recheck` reruns the battery. |
| Other failed gate | `--waive` or `--recheck`; plain approve refuses. |
| Tombstone / gate failure without identifying evidence | Diagnostic only; no invented decision. |

Decisions are append-only and cannot be undone. Unknown tasks, duplicate decisions and
changed parks refuse; no success receipt is claimed without reading back the append.

### Help and recovery

`tickmarkr ui --help`, `tickmarkr eval --help`, `tickmarkr unlock --help` and
`tickmarkr profile reset --help` print guidance without opening a UI, seeding fixtures,
unlocking or resetting history. Help flags are recognized before `--`; arguments after
it are literal data. Help examples describe operations; printing them never executes them.

For a run on another machine, name it explicitly and bound the wait with `--timeout`.
The local process list cannot establish whether that daemon stopped. Exit 5 can also
mean the run was replaced. Check `cause` in `wait --json`. When it is `superseded`,
inspect `snapshot.supersededBy` with `tickmarkr status` before taking further action.
A superseded run cannot resume.

`tickmarkr unlock <runId>` targets a matching, provably dead run lock.
A host-bound lock requires a verified local owner before removal. Check an unknown
or remote lock on its owning host. If that daemon has stopped, for example because a
Linux machine or container restarted and took its host identity with it, run
`tickmarkr unlock <runId> --owner-stopped`. It asks you to confirm, refuses a lock
refreshed within the last minute, and releases that run's repository claim too. A PID by itself is only evidence for older
locks that carry neither host nor engagement metadata.
`tickmarkr unlock --garbage` handles malformed run lock bytes.
`tickmarkr unlock --runner-lease` previews a dead or released holder's repository runner lease
and lists any protected processes by PID, executable and working directory. After confirmation,
it checks the lease and processes again, sends TERM to proved processes, and sends KILL
only if they still have the same birth identity after a short wait. Once the protected
processes have exited, it moves the lease aside and preserves its bytes. If a protected
process is unproved, unreadable, changed or still running, end it and rerun the command.
Recovery requires confirmation and `--yes` for non-interactive use. The runner lease form
refuses live or unreadable holders and malformed or changed leases. Use it on its own,
without a run ID or `--garbage`.
`doctor --cached` reads cached diagnostics; `doctor --probe-preflight` discloses probe
counts/files; `doctor --fix-only` repairs locally without model probes or catalog refresh.
Default doctor and `--fix` still probe. `doctor --refresh-catalog` refreshes only the catalog.
`scope <intent-file> --preview` is a local, non-writing preview; authoring requires TTY
confirmation or `--yes` and can make model calls.

If resume reports a surviving integration ref lock, check for Git writers in every
linked checkout. Leave an active writer alone. Only after confirming that the lock is
abandoned, move it somewhere safe and retry resume. It will check the recorded tip
again before suggesting a repair. For damaged `collateral.json`, preserve the file
and restore this run's original copy from backup. Start a new run if you have no
backup. Rebuilding predictions from already edited files changes the scope evidence.

## Choosing your fleet: `tickmarkr fleet`

Run **`tkr fleet`** in your project (terminal: 80×20 or larger). Use `↑↓` to choose,
`Enter` to open and `Esc` to go back. Browsing makes no model calls.

- **First time?** Sign in to your coding tools. **Check model access** previews the checks
  suggested by `tkr fleet sync`. Running them can use quota or incur charges.
- **Want a suggestion?** Choose **Recommend a team → Balanced**. Review each job.
  **Not now** keeps your team unchanged. Saving applies to new work here.
- **Prefer to pick?** Open **Choose who does each job**. Review or undo the draft.
  Check the file shown before saving; it can affect other projects.
- **Share a team:** choose **Team across projects → Make this my default team**.
  Project choices still win. **Use my defaults here** previews which jobs can follow
  future changes. [How saves work](FLEET.md#where-a-fleet-save-lands).
- **See new models** compares versions. Select a Claude Code release and **Check access**
  to preview one call. The default is **Not now**. **Try** previews a separate coding test
  that can use quota. Neither check replaces your current model.

Use `tickmarkr fleet scan` for local discovery. `tickmarkr fleet sync` previews suggested
`tickmarkr doctor` checks. For reports use `--plain` or `--json`. Check `tkr fleet policy`
and `tickmarkr plan` before `tickmarkr run`. **Advanced** (`tkr fleet --advanced`) opens
Overview, Models, Team, Updates and Settings. Press `?` on Overview for shortcuts.

The advanced browser (`tickmarkr fleet --edit`) has **All models**, **Shapes** and **Steering**.
`Space` allows/denies, `Enter` opens the candidate picker, `m` shows presets and `w` reviews the diff.
A membership edit goes to the layer that holds it. A worker-only deny on a partially excluded
adapter takes two presses: out · all seats, then out · workers.

For routing-mode semantics and steering, see
**[FLEET.md](https://github.com/alzahrani-khalid/tickmarkr/blob/main/FLEET.md)** (advanced reference).

## Steering

The fleet browser's (`tickmarkr fleet --edit`) **Steering** view sets `review.prefer` and
`consult.prefer`; routing modes (`risk-based`, `partner-led`, `staff-led`) are applied from the
presets overlay (`m`). Full
grammar — including when review
prefer may name a **bare adapter** versus `adapter:model`, and why consult prefer entries
require **`adapter:model`** form — plus `tickmarkr run --supersedes` rerun control, is in
**[FLEET.md](https://github.com/alzahrani-khalid/tickmarkr/blob/main/FLEET.md)**.

## Model scoping and auth detection

An advertised model is not automatically eligible for routing. `tickmarkr fleet scan` uses local
information where available, including the Codex model cache. Model IDs with provider prefixes
(such as `zai/glm-5.2`) can denote different channels from an unscoped name. Classify the exact
IDs you intend to use under `tiers` and review their permissions and billing.

`tickmarkr doctor` probes routing candidates and configured role preferences by default, not
every advertised model. Probes can make real model calls. Use `--probe-preflight` to inspect
the scope first, `--model adapter:model` for a specific configured model, `--adapter id` for
one adapter, or `--all` for every configured model. `--cached` reads prior diagnostics only.
`tickmarkr plan` explains exclusions; a task with no eligible model at its required capability
level cannot be dispatched. The command exits 1 while such a task is left.

**When to re-run doctor**:
- After classifying new scoped models into tiers (e.g., onboarding a new vendor or aggregator CLI)
- Before a run, if credentials may have changed (API key rotation, quota reset, subscription renewal)

**Operator model control — deny.models**:
You can bench a classified model without removing it from tiers:
```yaml
routing:
  deny:
    models:
      - pi:zai/glm-5.2            # stays in tiers, never routes (key is adapter:model)
      - cursor-agent:composer-2.5 # reason in git commit
```
`tickmarkr plan` lints denied models identically to unauthed ones. Re-enable by deleting one line.

## Run output and local execution log

When you execute `tickmarkr run`, the daemon records every event in an append-only local journal:
task dispatch, gate verdicts, worker status, and merges. Narration streams to stdout; you can also
`--watch` or tail the journal directly. If interrupted, `tickmarkr resume <runId>` replays the journal
and continues from the last stable state — deterministic, not ephemeral.

### Choose how many tasks run at once

tickmarkr works on 3 tasks at once, or on the number you set as `concurrency` in the config or pass as `--concurrency`.
`tickmarkr plan` shows whether that suits the work and your machine:

```text
concurrency: 1 (config) · this machine carries 4 (12 cores)
  8 to do: 8 waves at 1 slot, 3 waves at 3 slots · full test runs go one at a time
  ! concurrency 1 leaves tasks waiting: 8 waves, and 3 is the fewest possible (with 3 slots). auto would pick 3
```

A wave is a set of tasks that can be worked on together. `auto` takes the fewest slots that reach the fewest waves, up to what
your machine carries: its cores divided by 3, the processes one test fork can hold. It is decided when a run starts and again
when it resumes, over the tasks that are left. A number you write is never changed, only warned about.

Change a live run from another terminal:

```bash
tickmarkr run --set concurrency=1
```

Tasks already running go on; the run only starts no new one until the number allows it. A resume keeps the number the run was
last given. `tickmarkr resume <run-id> --concurrency <N|auto>` replaces it. The number divides your machine between the
workers: each may use its share of test forks. An exported `VITEST_MAX_FORKS` can lower that share and never raises it. The
checks still use your export, because only one full test run goes at a time. For Vitest 4 and later tickmarkr hands the same
limit on as `VITEST_MAX_WORKERS`; a lower one that you export stays.

### Test the exact merged result before it lands

By default each task is tested on its own branch, merged, and the combined branch is tested once at the end.
Two tasks can each pass alone and still break each other, which you then learn at the end of the run.
Turn on candidate proof to test every task's exact merged commit before the integration branch moves:

```yaml
gates:
  test: npm test
  stack: { candidateProof: true }
```

When a merged result fails, the branch stays as it was. The task goes back for repair, or waits for your
decision when the failure is outside its files. If another task lands meanwhile, the same work gets one new
run on the new result. The final check reuses the last merged task's run when nothing changed in between, and
says which task supplied it. Otherwise, or when the run was restarted in between, it runs again. A separate
`gates.tipTest` suite is never answered this way. With this on, the merged-commit runs and the final check
use `bash -c` without your shell startup files, so put the tools they need on `PATH`. Full tests run one
task at a time, so a project with a very short suite and several parallel tasks can finish later. It needs a
test command, configured or detected: without one, no task can merge. Approving a task, including
`--waive`, never skips this test.

### Recover space safely

Preview abandoned checkouts with `tickmarkr clean`. Use `tickmarkr clean --run <run-id>` to narrow the list.
Review the decisions and sizes, then repeat with `--apply` to remove eligible checkouts. The command
keeps live, foreign and uncertain owners, branches, recovery refs, journals and reports.
Staged work needs `--archive-staged` to save the index separately. To preview compression of eligible
successful worker logs older than 30 days, use `tickmarkr clean --logs-older-than 30`.

Claude Code keeps the session files of every folder it worked in under `~/.claude/projects`, by default for 30 days.
`tickmarkr clean --sessions-older-than 7` lists those of this repository's ended runs whose checkouts are gone, and
`--apply` deletes them. Your own sessions stay.

The default free-space reserve is 512 MiB. Set `TICKMARKR_MIN_FREE_MIB` to change it.
A mid-run `disk-space-pause` wakes `wait` with exit 5. Free space on the named volume, check
`tickmarkr doctor --cached` and resume the same run. See [recovery after an interruption](docs/codebase/RECOVERY.md)
for preflight refusals, staged work and recovery commands.

## Usage and cost

Every engagement record includes a **Usage & efficiency** section showing token/window consumption, cost estimates,
and first-attempt success rate. Cost reporting follows strict honesty rules and never infers absent data:

### Cost model — two channel economics

**API channels** (real marginal cost):
- Formula: `tokens × price`
- Pricing data sourced from [LiteLLM model prices](https://github.com/BerriAI/litellm/blob/main/litellm/model_prices_and_context_window.json)
- Each estimate carries its basis: input tokens, output tokens, cache reads (if applicable), rate per Mtok, and rate date

**Subscription channels** (flat monthly, no marginal token cost):
- Two metrics reported when computable:
  - **Amortized window cost**: `plan monthly cost ÷ usable windows per month` — a range accounting for time-varying quotas
  - **API-equivalent counterfactual**: `metered tokens × API price of the same/nearest model` — e.g., a $100/month Claude Max user
    who consumes tokens worth $500 API-equivalent has paid $500 API-equivalent for flat $100
- Both metrics appear in the report alongside their sample count and range bounds

### Honesty rules (no guessing allowed)

- **Ranges, never single numbers**: quota multipliers and monthly-window variation make subscription costs a range, not a point estimate
- **"Not measurable" never becomes $0**: if a channel lacks pricing or metering data, the report explicitly states "not measurable"
- **Basis always shown**: every cost figure prints the token count, rate used, and date so estimates can be audited
- **No network calls**: pricing config is operator-maintained locally, seeded with dated
  comments and LiteLLM's JSON file named as the copy-from source; tickmarkr never calls home to fetch rates
- **Attribution from journal**: token counts come from tickmarkr's own telemetry spans in the local journal, never from provider invoices or dashboards

## Visibility: optional supervised workspace

When running under [herdr](https://herdr.dev), tickmarkr creates a labeled pane-and-tab workspace
for real-time visibility (optional — omit `--driver herdr` or run headless if preferred).

### Pi Roam

From an existing Pi Roam session use `tickmarkr-pi-roam doctor --cached`. Replace `doctor --cached`
with any normal tickmarkr command. The companion sets `TICKMARKR_PI_ROAM=1` only for that invocation.
For a fresh Pi Roam process on macOS, launch the app executable with the marker already set.

```sh
tickmarkr-pi-roam --launch "/Applications/Pi Roam.app/Contents/MacOS/Pi Roam"
```

An already running app may reuse its original environment. Check the reported host in your session.
Herdr, the Herdr app, Orca and Rex retain precedence over the marker. On its own Pi Roam uses
the subprocess driver in `auto` mode. Watch with `tickmarkr status <run-id> --watch --events`.
The Pi coding-agent CLI is a separate worker adapter.

**Watch and answer runs in a pane.** tickmarkr ships a plugin for Pi Roam 1.12 or later:

```sh
pi-roam plugin install "$(tickmarkr-pi-roam --plugin)"
```

Open a session that works in a repository with tickmarkr runs and pick **tickmarkr** among its side views. The pane shows what
waits for you, every task with its checks, and the run's report. You can approve, waive, send back or re-check a waiting task
there, or from a request in your Inbox once you turn on "Tell me when a task needs me". Run `pi-roam apply` after you update tickmarkr.
[What it reads, sends and stores](hooks/pi-roam/panel/README.md).

### The Herdr app: hc terminals in task tabs

The Herdr app runs tickmarkr's workers as visible `hc` terminals, one task tab each, with the run
board beside the terminal that launched the run (ORCH). `auto` resolves herdr first when
`HERDR_ENV=1`, then the Herdr app when both `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` are set
(nonblank), then Orca, then Rex, then subprocess; either HC variable alone selects nothing. Selection reads the
environment only. Outside a Herdr app terminal, select it with `--driver herdr-app`. A config
`driver: herdr-app` (like `driver: herdr`, `driver: orca` or `driver: rex`) is host-specific: it holds only where
that host's markers are present, and on any other host `run` and `resume` refuse it before any hc
call, naming the config line, the detected host and the `--driver` remedy. Once selected, `run` and
`resume` admit it with one `hc server status --json` against the launcher's core before any run
state exists: hc missing from this process's PATH (doctor, admission and the driver share that one lookup, never a
login profile), a timeout, a signal, a nonzero exit or a malformed reply refuses the run
and nothing else is substituted. A reachable core without an open app
window still runs; only task tabs and the board are unavailable. `tickmarkr doctor` probes the core
only where herdr-app is selected (that probe can start a core); elsewhere an installed hc reads
`hc installed — not probed (probing starts a core)` and an absent one
`hc not installed — herdr-app not selected here`. One resolution — the config driver, then `auto` by that
host order, as `run` resolves it — decides every doctor host row: a row says `auto selects`/`auto picks` only for
the host auto really picks, and a host whose markers are present but lose says so (`Orca markers present, not
selected: herdr-app takes precedence`, or `… not selected: config driver: subprocess`) with no auto claim.

Workers, judges, reviewers, consults and every headless agent CLI run without the launcher's
`HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` and `HC_SCOPE`, so none can type into ORCH or join its
terminal; each new hc terminal keeps only its own fresh scope. This is not isolation: any process
of the same user can still reach the default core. A daemon started from an hc terminal deletes the
inherited `HC_SCOPE` before it starts any child, which protects the children only. The daemon's own
scope was fixed when it started, so it still ends with that terminal, and it says so once on stderr
and once in the journal: `this daemon carries its launching terminal's scope and ends with it;
detach with env -u HC_SCOPE`. To detach a run from that terminal, launch it with `HC_SCOPE` removed
and the ORCH terminal's address and socket kept as the core anchor:

```bash
cd <repo> && env -u HC_SCOPE HC_TERMINAL_ID="<ORCH terminal>" HC_TERMINAL_SOCKET="$HC_TERMINAL_SOCKET" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr run >> <state-dir>/daemon.log 2>&1 < /dev/null
cd <repo> && env -u HC_SCOPE HC_TERMINAL_ID="<ORCH terminal>" HC_TERMINAL_SOCKET="$HC_TERMINAL_SOCKET" node -e "require('child_process').spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'inherit' }).unref()" tickmarkr resume <runId> >> <state-dir>/daemon.log 2>&1 < /dev/null
```

### Orca: a detected-or-named execution surface

[Orca](https://onorca.dev) is another execution surface. `auto` resolves herdr first when
`HERDR_ENV=1`, then the Herdr app when `HC_TERMINAL_ID` and `HC_TERMINAL_SOCKET` are both set,
then Orca only when both Orca-authored markers `TERM_PROGRAM=Orca` and
`ORCA_TERMINAL_HANDLE` are present, then Rex, then subprocess. This environment-only choice executes no
binary or runtime probe. Outside an Orca terminal, name it explicitly with `--driver orca`; a
config `driver: orca` holds only inside an Orca terminal and is refused elsewhere. Once selected, an unreachable Orca stays a loud Orca driver
failure and is never silently replaced by a hidden subprocess worker.

What Orca supplies is terminals. What tickmarkr keeps is everything that decides whether work
ships: **it creates and owns the git worktree** for every task (Orca is told which checkout to bind
its terminal to, and never makes one), **it runs the full gate battery** — build, test, lint,
evidence, scope, acceptance, review — against the commits that land there, and **it holds merge
authority**, consolidating only green tasks onto the run's `tickmarkr/<runId>` integration branch.
Orca is given no say over any of the three. Merging that branch to your mainline remains your call,
exactly as with every other driver.

### Rex: a tab for each seat

Inside a Rex terminal pane, `auto` picks Rex after herdr, the Herdr app and Orca. Each worker gets its own tab, titled with
its task and opened without taking your focus. With `visibility.llm: pane` in the config, judges, reviews and consults get one
too. The run board opens beside the pane that launched the run. A tab goes away when its command ends. Its output is already in
the run folder. If you close a worker's tab yourself, its task stops, keeps its work and waits for your decision. For a judge or a
reviewer, another one is asked.

Rex 1.0.1 is the tested version. When Rex is too old or does not answer, a run that only used `auto` continues headless. The run
says why when it starts, and so do `tickmarkr plan`, the journal and `tickmarkr doctor`. `--driver rex` refuses instead. tickmarkr never starts a Rex
server, and it closes only the panes it opened.

tickmarkr borrows audit-firm vocabulary for its roles: **you** are the *Partner* (final sign-off),
workers are the *field team*, the acceptance judge is the *EQR* (engagement quality reviewer), and
the frontier-model consult is the *National Office*. The terms below use that vocabulary:

### Tab vocabulary

- **`<taskId>`**: one tab per TASK. A task's worker pane and every gate pane it earns — judge, review,
  consult — live together in that task's tab, so everything happening to one task is in one place. The
  tab header shows the task token plus one state glyph:
  - ↻ — the member is a retry attempt (attempt > 0)
  - ✋ — the driver detected the member is blocked
  - (bare token) — member is running normally
- **cleanup · <taskId>**: overflow/teardown generation tabs. When a new generation starts (on retry escalation), a new cleanup tab
  opens labeled with the newest live member's task ID; it auto-closes when the generation completes
- **watch**: a single owned pane running `tickmarkr ui <runId> --view run` — the same Run cockpit opened by TTY `status --watch`

### Pane naming (when visibility.llm = pane)

- **judge · <taskId>**: the EQR evaluating acceptance criteria
- **review · <taskId>**: the cross-vendor code review gate
- **consult · <taskId>**: National Office escalation on deadlock (gates or worker stall)

### Notification tiers

Only operator-decision events notify (with sound):

- ✓ Gate failure escalations (move to next channel, human approval needed)
- ✓ National Office verdicts (deadlock resolved or escalation recommended)
- ✓ Human gates (task parked, awaiting `tickmarkr approve`)
- ✓ Quota failover (channel exhausted, routed to next)
- ✓ Engagement end (unqualified or qualified opinion)

Routine events do NOT notify:
- ✗ Task dispatch (tab already shows progress)
- ✗ Task done (tab state updated, already visible)

This keeps the Partner focused on decisions that require attention, not noise.

### Reconciliation model: level-triggered pane lifecycle

tickmarkr closes exactly what it owns and no longer needs, no matter how any process died.

Tabs use short human labels (at most 20 characters); panes carry durable ownership names:
- `<taskId>` — the task's tab, holding its worker and its judge/review/consult panes
- `cleanup · <taskId>` — teardown generation tab for overflow attempts
- `tickmarkr:watch:run:0:<runId>` — daemon-owned Run board
- `tickmarkr:<role>:<taskId>:<attempt>:<runId>` — durable judge, review, consult and worker pane names; display titles may be shorter

Reconciliation stays within the run's workspace. It can retire another run's panes only
when this repository's journal evidence proves that run ended; live or unknown runs and
other workspaces remain protected. Pane names outside the ownership contract are **foreign**.
Board replacement additionally checks repository/run ownership and its acknowledged watch
presence; matching a short tab label is never sufficient.

**Desired-state reconciliation**: A pure function computes the exact set of panes that should exist from the local journal at any moment:
- Worker panes for all in-flight task attempts
- Gate panes for unread judge/review/consult verdicts
- The watch pane (if running)
- Empty set (after engagement end)

The daemon reconciles at every safe point:
1. **Run start** — reconcile this run and older runs proven ended in this repository
2. **Resume** — reconcile the restarted journal state and close panes for superseded attempts
3. **After terminal events** (task done, failed, human gate) — close the corresponding worker/gate pane and its emptied tab
4. **At engagement end** — close remaining owned panes and tabs, with graceful board shutdown

`visibility.keepPanes: forever` disables this sweep. Reconciliation failures (herdr
unavailable, a pane vanished mid-sweep) do not replace gate verdicts; unconfirmed board
cleanup is journaled and reported.

### Worktree lifecycle

Queue row 240 (D-2138): at run end, every journaled task checkout is removed once its
recovery ref is recorded, including parked and failed tasks. Clean merged checkouts
are removed silently. Dirty work is preserved under `refs/tickmarkr/preserved/`;
unmerged clean heads are pinned there too. The journal records the recovery ref and
removed checkout, and resume rebuilds from that work. Task branches and refs remain.

A crash or SIGTERM leaves checkouts until the next daemon start in the same checkout.
After its lifecycle row and reconciliation, that start sweeps other runs in this
checkout's runs directory only when their newest lifecycle row names a verified
local daemon whose PID is proven dead, regardless of how they ended. Recovery and removal rows go into the owning run's
journal and name the sweeping run; outstanding checks and measured wall windows stay unchanged.
Only journaled task checkouts are touched: there is no worktree directory listing or
in-use check. Live or unrecorded pids, this run's checkouts, verification checkouts,
hand-made directories and sibling linked checkouts remain untouched; a refused start
sweeps nothing. `visibility.keepPanes: forever` disables both removal boundaries.

Staged bytes missing from the recovery tree, preservation failures and deletion failures
keep the checkout and journal a run-level removal failure in the current run. Cleanup
never changes the run's outcome or adds another run end.

### Workspace trust

tickmarkr creates fresh git worktrees for change isolation. That is separate from each CLI's own
workspace-trust behavior:

- `tickmarkr doctor` invokes each installed adapter's trust hook where supported and seeds trust where possible
- Some CLIs show a "Workspace Trust" dialog; tickmarkr auto-answers only a recognized fingerprint once per slot
- Other blocked dialogs page you for manual approval

## Spec formats

tickmarkr compiles several formats into its internal task graph. The most common:

| Format | Example |
|---|---|
| **tickmarkr native** (default) | `tickmarkr init` template with native spec marker |
| **Markdown PRD** | Any `.md` file with task sections and `acceptance[]` criteria |
| **Spec Kit** | A [Spec Kit](https://github.com/github/spec-kit) spec directory |
| **GSD** | A GSD `.planning/` phase plan |

Compile fails loudly if it cannot recognize the format or if `acceptance[]` is missing. Use
`--type native|prd|speckit|gsd` to force a specific format.

## Acceptance criteria (assertions)

Every task requires explicit `acceptance[]` criteria; compile fails without them. Three oracle types:

- **`command: <cmd>`** — pass if exit code 0; most reliable
- **`test: <name>`** — run one test of your suite by its full title. Works with Vitest, Jest, Mocha and `node --test`;
  for another runner, use `command:`. A test titled `test: <name>` counts as well. The test command has to end with the runner: `tsc && vitest run` works, `vitest run && eslint .`
  does not. In a spec, `test: <name> | suite: src/price.test.ts` also names the test's file.
  That is faster, and with Vitest named tests of one file, listed together, share one launch
- **`judge: <rubric>`** — LLM verdict against your rubric; fail-closed, never overrides failed command/test

At runtime, the **scope gate** derives `git diff --name-only` from the task base and compares it with
the spec-declared files. Out-of-scope edits fail unless the operator config explicitly allowlists
them; worker-declared deviations are recorded as notes, not authority.

## Claude Code and Claude Desktop

The optional tickmarkr plugin adds the `/tickmarkr-board` pane and a session-start waiter:

- **Claude Code:** `claude plugin install tickmarkr --marketplace alzahrani-khalid/tickmarkr`.
- **Claude Desktop:** Plugins → Add marketplace (`alzahrani-khalid/tickmarkr`) → Add plugin (`tickmarkr`).

Enabling the plugin runs `tickmarkr wait --timeout 23h` as a background task at every session start
and resume and loads the board module (`hooks/board/register.tsx`); both execute with the user's
permissions. The waiter wakes the session when the run ends, parks, a task fails or the daemon dies.
The board shows the current run's status and decisions.

The board opens itself beside the chat only when the session's own folder holds tickmarkr state (a `.tickmarkr`
directory) and the run has not ended. An ended run does not open automatically, even when it still owes checks;
`/tickmarkr-board` still opens it. A terminal narrower than 144 columns may keep the automatic pane closed until
`/tickmarkr-board`. The board polls `tickmarkr board --json` every five seconds. By default it reads the
run's folders without writing to them. Its harness marks are plain glyphs by default. The `marks` setting
for Devicons logos needs Claude Code 2.1.271 or later.

Set `remoteBoard` (**Remote board source**) to a shell command such as
`ssh <host> 'cd <repo> && tickmarkr board --json'`. Its stdout must be exactly one
`tickmarkr board --json` line. The board shows the remote run when one is reported.
A valid empty JSON answer shows this machine's run if it has one. Blank stdout, a failed command,
a timeout or malformed output shows an error. Local process listings show the command, so keep
credentials in your SSH config or agent. A remote-only setup never opens the board by itself.
Use `/tickmarkr-board` to open it.

The plugin and `tickmarkr init --agent` use the same skills:

- **[/tickmarkr-loop](skills/tickmarkr-loop/SKILL.md)** — compile a spec, review the routing plan, run the engagement, and commit the Markdown record
- **[/tickmarkr-auto](skills/tickmarkr-auto/SKILL.md)** — autonomous multi-phase runs (GSD milestones, etc.)

These are optional — the CLI works standalone. Skills are repo-scoped and ship in the npm tarball for agents working in projects that have run `tickmarkr init --agent`.
`skills/` stays the single source for the plugin and installed skills; this repository's `.claude/skills/` links
resolve there. The [overseer skill](skills/tickmarkr-overseer/SKILL.md) links to the same
loop walkthrough for cockpit and decision guidance; skill names remain unchanged.

## `tickmarkr acp`

`tickmarkr acp` is an ACP v1 agent that an editor launches over stdio. It runs no model
and accepts only console commands:

| Command | Behavior |
|---|---|
| `/attach [run]` | Watch the named run, or the current/default run. |
| `/status [run]` | Read the named run's current status, or the current/default run. |
| `/compile <spec>` | Run `tickmarkr version --check` first; compile only if it succeeds. |
| `/plan` | Run `tickmarkr version --check` first; plan only if it succeeds. |
| `/run` | Launch `tickmarkr run --driver subprocess` as a detached daemon, then watch it. |
| `/resume <run id>` | Launch `tickmarkr resume <runId> --driver subprocess` as a detached daemon, then watch it. |

Journalled runs appear as sessions. Both launch commands also check the version before
launching; they accept no driver override or other flags.

A park shows its exact `tickmarkr approve` commands, who enacts each decision, and the
approval window's close time when a window is open. The live daemon enacts a release at
its next task boundary; without a live owner, run the printed `tickmarkr resume` command
after approving. If another run holds the repository lock, wait for it to end before
resuming. Window expiry is a lapse: approvals are swept again before final close, and
the daemon owns the run until it exits. A park with no permitted decision shows its reason.
ACP never decides: no ACP answer or client setting releases a park. Run a printed approval
command explicitly in a terminal.

Closing the editor or a session stops only the watch; nothing is signalled to the daemon
or workers. ACP never stops a run.

Dock-launched editors may lack your shell's `PATH`. Use absolute paths to both Node and
the tickmarkr script. Replace both example paths below with your installed paths: find
Node with `node -p 'process.execPath'`, then run `npm root -g` and append
`/tickmarkr/dist/cli/index.js` to find the global script (or use your checkout's `dist/cli/index.js`).

For [Zed](https://zed.dev/docs/ai/external-agents), merge this entry into `settings.json`
under `agent_servers`:

```json
{
  "agent_servers": {
    "tickmarkr": {
      "type": "custom",
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/lib/node_modules/tickmarkr/dist/cli/index.js", "acp"],
      "env": {}
    }
  }
}
```

For [JetBrains](https://www.jetbrains.com/help/ai-assistant/acp.html), add this entry to
`~/.jetbrains/acp.json`:

```json
{
  "agent_servers": {
    "tickmarkr": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/opt/homebrew/lib/node_modules/tickmarkr/dist/cli/index.js", "acp"],
      "env": {}
    }
  }
}
```

Other ACP clients use the same command and arguments. tickmarkr is not in the ACP registry;
configure it as a custom agent.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, the green bar (build/test/lint), and
design invariants. Pull requests welcome; non-trivial changes should include test coverage.

**Boundaries:** this repo is a squashed export of private development — each release is a verified
snapshot, not a live mirror of every commit. Check [CHANGELOG.md](CHANGELOG.md) before upgrading.
Support is best effort for the latest version only;
accepted contributions are credited via `Co-authored-by:` on the release commit. Details in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Installation](#installation) · [Usage](#usage) · [Troubleshooting](#troubleshooting)
- [CI checks](#ci-require-a-verdict) · [Approvals](#approving-tasks) · [Recovery](#help-and-recovery)
- [Architecture](docs/codebase/ARCHITECTURE.md) · [Integrations](docs/codebase/INTEGRATIONS.md)

- **[FLEET.md](https://github.com/alzahrani-khalid/tickmarkr/blob/main/FLEET.md)** — routing modes, steering syntax, tier provenance, and run flags (advanced reference)
- **[LICENSE](LICENSE)** — MIT license
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — development setup and contribution guidelines
- **[SECURITY.md](SECURITY.md)** — security policy and private vulnerability reporting
- **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** — Contributor Covenant
