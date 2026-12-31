```
       ▄▖
     ▄█▀
▗▄ ▄█▀             tickmarkr
 ▝█▛               checks the commit, not the agent's claim.
```

# tickmarkr

**Checks the commit, not the agent's claim.** Your coding agent says that the work is done. tickmarkr looks
at what it committed, in a session that did not write it: do the tests run and pass, does the code do what you
asked for, and did it stay in the files you allowed. No login and no model needed. You decide what to merge.

[Install](#installation) · [Try it](#try-it-without-a-login) · [Your own change](#use-your-own-change) · [For your agent](#for-your-coding-agent-tickmarkr-init) · [CI](#ci-require-a-verdict) · [Coming from 2.x](#coming-from-2x) · [Releases](https://github.com/alzahrani-khalid/tickmarkr/releases)

```sh
tickmarkr verify --local --base main --files 'src/shipping/**' --criteria criteria.txt
```

| Answer | Exit code | Meaning |
| --- | --- | --- |
| **GREEN** | 0 | Every check that was asked for ran and passed. |
| **RED** | 2 | A check failed. |
| **INCOMPLETE** | 3 | Nothing failed, but a check did not run, for example because no test command is known, it ran no test, or it hides a failure. The commit is not checked. |
| none | 1 | It could not start, for example because of uncommitted files. |

## Installation

Use macOS or Linux with Bash, Git, Node.js **20.3+** and npm. The demo uses `mktemp` and Git
2.28+. Native Windows isn't supported.

```sh
npm install -g tickmarkr@latest
tkr version
tkr doctor
```

`tickmarkr` and `tkr` run the same CLI. `doctor` says what a check needs in this project; it asks
no model and writes nothing. In a project that is set up for [runs](docs/runs.md) it also looks at the agent
programs and models, as before; `doctor --local` leaves them out. Repeat the install command to upgrade.

**No global install?** Try `npx --yes --package=tickmarkr@latest -- tkr verify --help` or
jump straight to the [self-contained demo](#try-it-without-a-login).

## Usage

| What do you want to do? | Start here | What happens |
| --- | --- | --- |
| Check a commit | [`tkr verify --local`](#verify-a-branch) | Compare what was committed with the base, the allowed files and your criteria. |
| Have your agent check its own commits | [`tkr init`](#for-your-coding-agent-tickmarkr-init) | Install one skill that tells it when to check, and how to read the answer. |
| Stop a pull request that was not checked | [`--require`](#ci-require-a-verdict) | In CI, a check that did not run fails the step. |
| Have agents do the work, too | [`tkr start`](#have-agents-do-the-work) | Draft a spec, review the plan, then start a run whose tasks are checked the same way. |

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
  check() { tkr verify --local --base main --criteria criteria.txt --files shipping.cjs; }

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
tkr verify --local --base main --files shipping.cjs --criteria criteria.txt
```

- The comparison is `merge-base(base, HEAD)..HEAD`, not your uncommitted changes. You can use
  `--base origin/main` if that ref is available. `--files` takes a path, a folder or a
  quoted glob; repeat it for more, or put commas between them.
- Write one `command:` (it must end with exit code 0) or `test:` (a test with that title) per line.
  Plain text and `judge:` lines need a model, so `--local` refuses them.
- The tests run with the `test` script of your package.json. For another project, name the command:
  `--test 'pytest -q'`. To keep it, set `gates.test` in `.tickmarkr/config.yaml`. If no command is known, or
  the commit itself replaced it by one that does nothing, the answer is INCOMPLETE, never GREEN. So it is when the command ends with 0
  and its runner says that no test ran, for example because all are skipped, and when the command hides how the tests ended, such as
  `node --test | tee log` or `jest || true`. A command that waits for changes, such as `jest --watch`, is not started, and the answer
  names one that runs the tests once. A project that has no tests can say so with
  `gates.noTests: true`; a commit cannot say it for itself.
- Without `--files` nothing checks which files changed, and without `--criteria` nothing checks what you asked for.
  The output names both. A test that failed in the same way before the change counts as an old failure.
- **Tests that the commit changed** run once more as they were before, on the new code. One that passed before and fails now is
  named under `Old tests:`, with what it said and whether the commit edited, skipped or removed it. That fails nothing, since a
  change can mean it, but somebody should look: this is how a mistake and a test that agrees with it get through together. It works with Vitest, Jest,
  Mocha and `node --test`. A commit that edits the test command is named there too. To stop on it, add `--require old-tests`.

### Add an independent reviewer

A second agent can read the change. Leave `--local` out, and name who **actually wrote** it. tickmarkr then asks a
model of another vendor through its CLI on this machine, if you are logged in there (`tkr doctor --probe` asks them and shows that). If
none can be asked, the answer is INCOMPLETE. For example, only if `codex:gpt-5` wrote it:

```sh
tkr verify --base main --files shipping.cjs --criteria criteria.txt --author codex:gpt-5
```

Use an installed, doctor-listed or configured `adapter:model` identity. Use `--author human`
only for human work. Without `--author` tickmarkr reads the commits: a line such as `Co-Authored-By: Claude …` names the agent,
and no model of its maker reviews then. If they name nobody, the answer says that the reviewer can be of the same maker. The reviewer must be authenticated, allowed, capable enough and independent of
the writer's vendor and provider. A second CLI alone isn't enough. `--no-review` asks nobody, and
the output says that nobody was asked.

### Coming from 2.x

What 3.0.0 changes for you:

- **`verify` can answer INCOMPLETE (exit code 3).** Before, a check that did not run counted as passed: a project without
  a test command was GREEN. A script that reads only 0 and 2 has to treat 3 as "not checked". In JSON, `green` is false then,
  `verdict` holds the word and `notRun` the reasons.
- **`.env` files are not copied into worktrees any more** unless `.worktreeinclude` names them. See
  [Files that Git does not have](docs/runs.md#files-that-git-does-not-have).
- **`tickmarkr init` installs one skill, `tickmarkr-verify`,** and asks nothing. The guided setup for runs is `tickmarkr init --runs`, with
  `--agent` also for the skills that drive them. **`tickmarkr doctor`** asks no model; `--probe` does. In a project that has runs already both
  commands do what they did.
- **Your old setup:** run `tickmarkr clean --setup` in the project. It shows what it would replace and changes nothing. With
  `--apply` it does that, keeps all that you edited, and puts the originals into `.tickmarkr/old-setup`.
- **Runs, fleet and their settings work as before.** Leaving in 4.0.0: `tickmarkr acp`, `tickmarkr eval`, the Pi Roam panel, and specs
  in PRD, Spec Kit or GSD form. Write [native specs](docs/runs.md#spec-formats) instead.

## For your coding agent: `tickmarkr init`

```bash
tickmarkr init            # installs the checking skill, offers a short text for CLAUDE.md/AGENTS.md
tickmarkr init --docs     # adds that text without asking
```

It installs `tickmarkr-verify` for the coding agents that this project uses (`.agents/skills`, and `.claude/skills` for Claude
Code). The skill tells your agent to check each commit before it calls work done, what the three answers mean, and what it
may never do for a GREEN: weaken a test, a criterion or a setting. It changes nothing that is there already, needs no settings and asks no model.
At the end it names what the first check would miss, such as a test command. In a project that has runs, add `--agent` for only this.

**From an earlier version?** `tickmarkr clean --setup` shows what would replace the old skills and texts, and changes nothing.
With `--apply` it moves only what equals a release byte for byte, and keeps the originals in `.tickmarkr/old-setup`. If the
project has the skills that drive runs, say `--keep-runs` or `--remove-runs`.

## CI: require a verdict

Use these as separate shell steps. Pin a trusted CLI and trusted checks, use a clean checkout with
history (including the target ref and a HEAD reflog), and keep diagnostics on stderr. Never use
`2>&1` here.

**A commit or pull request.** `--require` names the checks that have to run and pass, by themselves and on this commit. If one of
them did not run, or passed only because its old failures were forgiven, the answer is INCOMPLETE and the step fails.
Add `old-tests` to stop also when the commit changed or removed a test that passed before, and its old version fails on the new code or
cannot run there.
It doesn't require build, lint or review, prove that the tests are good enough, or merge anything. Keep the criteria on the base branch
or outside the candidate, and adapt the files to your project.

```sh
# CI: standalone
tickmarkr verify --local --base main --criteria criteria.txt --files shipping.cjs --require evidence,scope,acceptance,test --json || exit 1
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

## Acceptance criteria (assertions)

One criterion per line of the file that `--criteria` names. In a spec every task needs some; compile fails without them. Three kinds:

- **`command: <cmd>`** — pass if exit code 0; most reliable
- **`test: <name>`** — run one test of your suite by its full title. Works with Vitest, Jest, Mocha and `node --test`;
  for another runner, use `command:`. A test titled `test: <name>` counts as well. The test command has to end with the runner: `tsc && vitest run` works, `vitest run && eslint .`
  does not. In a spec, `test: <name> | suite: src/price.test.ts` also names the test's file.
  That is faster, and with Vitest named tests of one file, listed together, share one launch
- **`judge: <rubric>`** — LLM verdict against your rubric; fail-closed, never overrides failed command/test

At runtime, the **scope gate** derives `git diff --name-only` from the task base and compares it with
the spec-declared files. Out-of-scope edits fail unless the operator config explicitly allowlists
them; worker-declared deviations are recorded as notes, not authority.

## Have agents do the work

tickmarkr can also start the agents: it splits a spec into tasks, gives each one a worktree and a model, checks every commit as above, and
puts together only what passed, never on your main branch. That needs agent programs that are logged in, and it spends their quota.

```sh
tkr init --runs
tkr start "Say what one feature should do"
tkr run
tkr status
```

[Runs](docs/runs.md) holds the rest: [one feature](docs/runs.md#run-one-feature), [your team of models](docs/runs.md#choosing-your-fleet-tickmarkr-fleet), [approvals](docs/runs.md#approving-tasks),
[recovery](docs/runs.md#help-and-recovery), [cost](docs/runs.md#usage-and-cost) and [terminals](docs/runs.md#visibility-optional-supervised-workspace).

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

The plugin and `tickmarkr init` use the same skills. The first one is for everybody; the others drive runs:

- **[/tickmarkr-verify](skills/tickmarkr-verify/SKILL.md)** — check a commit before calling the work done
- **[/tickmarkr-loop](skills/tickmarkr-loop/SKILL.md)** — compile a spec, review the routing plan, run the engagement, and commit the Markdown record
- **[/tickmarkr-auto](skills/tickmarkr-auto/SKILL.md)** — autonomous multi-phase runs (GSD milestones, etc.)

These are optional — the CLI works standalone. Skills are repo-scoped and ship in the npm tarball for agents working in projects that have run `tickmarkr init` (`--agent --runs` for those that drive runs).
`skills/` stays the single source for the plugin and installed skills; this repository's `.claude/skills/` links
resolve there. The [overseer skill](skills/tickmarkr-overseer/SKILL.md) links to the same
loop walkthrough for cockpit and decision guidance; skill names remain unchanged.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, the green bar (build/test/lint), and
design invariants. Pull requests welcome; non-trivial changes should include test coverage.

**Boundaries:** this repo is a squashed export of private development — each release is a verified
snapshot, not a live mirror of every commit. Check [CHANGELOG.md](CHANGELOG.md) before upgrading.
Support is best effort for the latest version only;
accepted contributions are credited via `Co-authored-by:` on the release commit. Details in
[CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Installation](#installation) · [Usage](#usage) · [CI checks](#ci-require-a-verdict)
- [Runs](docs/runs.md): [troubleshooting](docs/runs.md#troubleshooting) · [approvals](docs/runs.md#approving-tasks) · [recovery](docs/runs.md#help-and-recovery)
- [Architecture](docs/codebase/ARCHITECTURE.md) · [Integrations](docs/codebase/INTEGRATIONS.md)

- **[FLEET.md](https://github.com/alzahrani-khalid/tickmarkr/blob/main/FLEET.md)** — routing modes, steering syntax, tier provenance, and run flags (advanced reference)
- **[LICENSE](LICENSE)** — MIT license
- **[CONTRIBUTING.md](CONTRIBUTING.md)** — development setup and contribution guidelines
- **[SECURITY.md](SECURITY.md)** — security policy and private vulnerability reporting
- **[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)** — Contributor Covenant
