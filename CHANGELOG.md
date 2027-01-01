# Changelog

This changelog documents breaking changes and major releases. **For per-release details, see [GitHub Releases](https://github.com/alzahrani-khalid/tickmarkr/releases).**

## v3.1.4 — nobody asked, nobody tested

- **Behavior change: the run board opens only when you ask for it, with `/tickmarkr-board`.** Until now the plugin opened it by itself in each session of a folder with an unfinished run, also when that run had stopped weeks ago, and asked for decisions that nobody needed. At the start of a session it reads no run any more.
- **Behavior change: a change in a package whose tests the test command leaves out is INCOMPLETE, exit code 3, and no longer GREEN.** In a repository with an app in the root and another package in `admin/`, `npm test` often runs the tests of the app alone. The answer names the command that runs the others, for example `tickmarkr verify --test 'cd admin && npm test'`. That is so only when tickmarkr can read the command (Vitest, Jest, Mocha or `node --test`), all changed files lie in such packages, and each of them has tests and a test script. Documents do not count, and a command that you name with `--test` is taken as it is. To check both each time, set `gates.test` in `.tickmarkr/config.yaml` to a command that runs both, such as `npm test && cd admin && npm test`.
- **Better: the old version of a changed test also runs behind the script of another folder:** `cd admin && npm test`, `npm --prefix admin test`, `pnpm -C admin test` and the like. Until now the answer was only that the old tests did not run.

## v3.1.3 — tests that never end

- **Fixed: `tickmarkr verify` could wait for hours when the test script of a project waits for changes.** That is so in every Create React App project (`react-scripts test` without `CI=true`), in Angular projects that test with Karma (`ng test`), and with scripts such as `jest --watch` and `vitest --watch`. Such a command is not started any more. The answer is INCOMPLETE, exit code 3, within seconds, and it names the command that runs the same tests once, for example `--test 'CI=true npm test'`. It knows Vitest, Jest, react-scripts, `node --test`, Bun, Deno, Mocha, AVA and `ng test`, also behind other scripts.
- A commit that repairs such a script is checked with the new one. The old script is not started for the comparison either.
- **Fixed: with Playwright up to 1.56 and its HTML report, `verify` waited in the same way whenever a test failed.** Playwright serves that report until somebody presses Ctrl+C. It is told not to now, so the answer is RED and names the failed test.
- `tickmarkr doctor` names a test command that waits for changes before the first check. `tickmarkr do` and a run say it before they start an agent.
- An install in front of the tests, such as `npm install -g chomp; chomp test`, no longer counts as something that hides a failed test.
- **Better: when the test command does not end, `tickmarkr verify` shows what it printed last and how long it took before the commit.** Tests that pass and leave a server or a connection open run into the time limit. Until now the answer only said that the command was killed.
- **Fixed: a password with an escaped character in a script, such as `DB_PASS="Tr33\$Blossom"`, was not taken out of the shown output.**

## v3.1.2 — a hidden failure

3.1.1 was not published on its own. This version has its changes too; they are described below.

- **Behavior change: a test command that hides a failure is INCOMPLETE, exit code 3, and no longer GREEN.** `node --test | tee out.log`, `jest || true` and `npm test; exit 0` end with 0 when a test fails. `tickmarkr verify` now reads the last summary of the runner behind such a command, and quotes it. When the command ends with 0 whatever the tests do and its output says nothing that tickmarkr can read, such as `mvn test | tee log`, the answer is INCOMPLETE too. Let the exit code of the tests decide: `set -o pipefail` in Bash, or no `|| true`.
- A command that passes the failure on is judged as before, and so is each one whose tests pass.
- `tickmarkr do` names the reason when its check is incomplete. It said "Failed" above a list of checks that all had passed.
- **A commit that edits the test command is told.** From `node --test` to `node --test one.test.js`, or another `testMatch` of Jest: `verify` shows the command before and now under "Old tests". It fails nothing by itself; `--require old-tests` makes it INCOMPLETE. With Vitest the files themselves were compared already.
- With a short `GIT_AUTHOR_NAME` in the environment, `verify` showed `[REDACTED]` inside ordinary words. The name of an author is no secret any more.

## v3.1.1 — no test ran

- **Behavior change: a test command that ran no test is INCOMPLETE, exit code 3, and no longer GREEN.** A commit that skips every test, or a pattern that finds no file, ends with 0 in most runners. `tickmarkr verify` now reads the runner's own count when it is zero and quotes it: `node --test`, Jest, mocha, Bun, Deno, Cargo, pytest, unittest, Go, RSpec, Minitest and test-unit. With Vitest this was red already. A test script that only prints a text, such as `echo no tests yet`, gets the same answer.
- One test that runs is enough, in any part of the command. When another part of the command is a script of your own, nothing changes either, since nobody can know what it looks at. The output of a tool that tickmarkr does not know is judged by its exit code, as before.
- A project that has no tests says so once with `gates.noTests: true` in `.tickmarkr/config.yaml`, and names no test command.

## v3.1.0 — old tests on new code

3.0.0 and 3.0.1 were not published on their own. This version has their changes too; they are described below.

- **`tickmarkr verify` notices when a commit makes a test agree with a mistake.** The tests that the commit changed, skipped or removed run once more as they were before, on the new code. Each one that passed before and fails now is named, with what it said and what the commit did to it. Snapshots count as part of their test. It works with Vitest, Jest, Mocha and `node --test`.
- That fails nothing by itself, because a change can mean it: in tickmarkr's own history 24 of 60 honest commits that edit tests have such a test. `--require old-tests` makes the answer INCOMPLETE until somebody has looked.
- **Behavior change: a commit does not empty its own test command.** When `npm test` started a test runner before the change and only prints or does nothing after it, the answer is INCOMPLETE. Name the command with `--test` if the new one is right. If tickmarkr cannot see which tests a new command runs, it says so.
- With Vitest, `verify` also names test files that are still there and that a changed configuration or script does not run any more.
- In `--json` all of this is in `oldTests` and `takenOut`.
- **A run that is stopped leaves no lock of Git behind.** Git got no time to take its `.lock` file away, and after Ctrl-C at the wrong moment `resume` could stop at a branch that it could not move.
- With Node 22 the details of a red `node --test` now have what the failed test said, not its name alone. So they also say when a file that it misses is only in the main checkout.
- **`--files src` covers the files in that folder,** and `--files src,tests` names two. Until now both were read as the name of one file, and each change was out of scope.
- **Fixed:** a secret of several lines, such as a private key, is also taken out of kept output where a program printed it with its line breaks written out, or line by line.
- **Fixed:** on a busy machine, `verify` could end with an error about `ps` after every check had passed.

## v3.0.1 — the smaller front

- **`tickmarkr init` asks nothing.** It installs the skill that checks commits and names what the first check would miss, such as a test command. No model, no settings, no spec. The guided setup for runs is `tickmarkr init --runs`.
- **`tickmarkr doctor` asks no model and writes nothing.** It says what a check needs in this project. `--probe` asks the agent programs and models, for a review or a run.
- In a project that has runs already (their settings, a compiled spec or their skills) both commands do what they did.
- **A model does not review the work of its own maker unnoticed.** Without `--author`, `verify` reads who wrote the commits from their `Co-Authored-By` lines, and takes no reviewer of that maker. If no other is logged in, the answer is INCOMPLETE. If the commits name nobody, the answer says that the reviewer can be of the same maker.
- The README is about checking a commit. Everything about runs is in [docs/runs.md](docs/runs.md).

## v3.0.0 — the honest verdict

tickmarkr is now, before anything else, a check from outside on what a coding agent committed. Runs, the fleet and their settings go on working as before.
2.59.0 and 2.60.0 were not published on their own. This version has their changes too; they are described below.

- **Behavior change: `tickmarkr verify` has a third answer, INCOMPLETE, with exit code 3.** Nothing failed, but a check that was asked for did not run, so the commit is not checked. Before, a project without a known test command was GREEN, also in Python, Go, Rust and every other language where no command was set. `green` in the JSON is true only when everything that was asked for ran and passed; `verdict` has the word, and `notRun` names each check and the reason.
- `tickmarkr verify --local` asks no model and needs no login. `--test '<command>'` names the test command for this check. `--require evidence,scope,acceptance,test` is for CI: the answer is INCOMPLETE unless each of them ran and passed.
- When no reviewer is logged in, the other checks still run, and the answer is INCOMPLETE. Before, nothing ran.
- The empty test script of `npm init` is no test command any more. A commit cannot say for itself that the project has no tests.
- **New: `tickmarkr doctor --local`** says what a check needs in this project: a base, a test command, current packages. It asks no model and writes nothing.
- **Behavior change: `tickmarkr init --agent` installs one skill, `tickmarkr-verify`**, which tells a coding agent to check its commits and how to read the answer. It needs no settings, and changes nothing that is there already. The skills that drive runs come with `--runs`.
- **New: `tickmarkr clean --setup`** shows what would replace the skills and texts that an earlier version put into your project, and changes nothing. With `--apply` it does so: only what equals a release byte for byte, with the originals in `.tickmarkr/old-setup`. What you edited stays.
- `tickmarkr version --check` accepts the skills and texts of earlier releases, so an agent in the middle of a run is not sent to replace its own instructions.
- **Fixed:** `npm ci` in the setup of a run emptied the `node_modules` of your main checkout, and `pnpm update` in a worktree changed links in it.
- **Leaving in 4.0.0:** `tickmarkr acp`, `tickmarkr eval`, the Pi Roam panel, and specs in PRD, Spec Kit or GSD form. All of them still work in 3.x.

## v2.60.0 — your files, and tickmarkr's own

- **Each worktree of a run now gets what your tests need and Git does not have:** the files that `.worktreeinclude` names, such as a `.env`, and the content of submodules. Before, such tests failed for every task. Nothing is copied that this file does not name.
- **Fixed:** `tickmarkr verify` could say GREEN when a change broke a test that needs such a file. The test failed without it before the change too, so the failure counted as an old one. Now the merge-base gets the same files. Where one is still missing there, no failure is forgiven, and the result names it.
- A commit that holds the values of your `.env` is refused before a reviewer sees it, and its secrets are taken out of what tickmarkr keeps of a test's output.
- **Fixed:** a run in a project with submodules could not check its final state, and left its worktrees behind.
- **Fixed:** on a busy Mac, a command that ran out of time could go on running.
- **Fixed:** `tickmarkr verify` was red because Prettier, Biome, ESLint, markdownlint-cli2 or Flake8 complained of files in `.tickmarkr/`, which tickmarkr had written itself. Now that is no failure. The result says so, and names the line that keeps the linter out of the folder when you run it yourself.
- **Fixed:** in a project with Vitest, `tickmarkr verify` also ran the tests in the worktrees of a run.
- `tickmarkr doctor` names each linter in your project that would read `.tickmarkr/`, and the line to add.
- A new finding of Biome is shown with its file. Before, you saw only what was wrong.

## v2.59.0 — a new failure is new, whatever prints it

- **Fixed:** in a project that already had one failure, a new one could pass as "only pre-existing failures". This was so for tests with RSpec, Minitest, Swift, PHPUnit, Karma and Jasmine, and for Ruff, Flake8, Black, Prettier, RuboCop, mypy, Clippy and `cargo fmt`. Now a new failure is red, and its name or its line is shown.
- **Fixed:** repairing one of two old ESLint or Stylelint findings was refused as a new failure.
- **Fixed:** a run in a project with an old finding of Ruff, Prettier, Black, mypy, RuboCop or Clippy was always red at its end. It is green now where nothing new was found.
- With a tool that tickmarkr does not know, it compares what the tool says of failures with what it said before your change.
- **Fixed:** a new test that ends the whole program, such as `os.Exit` in Go or an abort in Rust, passed when another test of the same package had failed before.
- **Fixed:** when the old failures were gone and the command failed for another reason, that passed too.
- If your tests already fail in a way that tickmarkr cannot read, or do not run at all, it says so before the first task starts.

## v2.58.0 — long prompts

- **Fixed:** on Linux, a task or a review with a prompt of more than about 120 KB ended with "Argument list too long", before the agent started. This was so with cursor-agent, grok, kimi, opencode, pi, agy, prime-agent and with CLIs that you declared yourself, and when a Claude session was resumed. Now the agent is told which file to read, and opencode gets the prompt through its input. A shorter prompt is given as before.
- **Fixed:** on a very busy computer, finished work could wait for you with "worker group … cleanup unknown", because the computer did not answer in time. tickmarkr now looks up to three times before it asks you.

## v2.57.0 — old packages

2.55.0 and 2.56.0 were not published on their own. This version has their changes too; they are described below.

- **Fixed:** after a pull without `npm install`, `tickmarkr verify` could be GREEN while the build and the tests failed. The base failed in the same way, so each failure was called an old one. Now the result is red, and a line says which package is old and what to run.
- A run in such a checkout says the same, and goes on with the right packages in a folder of tickmarkr's own. Your main checkout stays as it is.
- This works with npm, pnpm, Yarn and Bun. You do not have to change anything. The first `tickmarkr verify` after the update measures the base once more.

## v2.56.0 — a task may add a package

- **Fixed:** a task that adds, upgrades or removes a package had `npm install` run in your main checkout, also in a project with pnpm, Yarn or Bun. Now its packages are installed in a folder of tickmarkr's own, with your package manager, and your main checkout stays as it is. You do not have to change anything.
- Two tasks can need different versions of a package, and a task that removes one no longer finds it.
- **Behavior change:** after a run that changed packages, run your package manager's install once. The end of the run says so, and names a lockfile that the work did not bring up to date.
- A package that cannot be installed goes back to the worker, with the words of the package manager. Without a network, the task waits for you instead.
- **Fixed:** `tickmarkr verify` measured the base with the packages of your change. A failure that an upgrade causes was called an old one.
- **Fixed:** after Ctrl-C, a check that a run had started went on in the background. Now it ends with the run.

## v2.55.0 — monorepos

- **Fixed:** in a monorepo with npm or Yarn workspaces, every check ended with "refusing verification: dependency links resolve outside the worktree". With pnpm and Bun, tests in a run said "Cannot find module". Each worktree now has links of its own: installed packages come from your main checkout, and the packages of your project from the worktree. You do not have to change anything.
- An installed package that uses one of your packages gets the one of the worktree too, and so do programs in `node_modules/.bin`.
- **Fixed:** a folder with its own `package.json` and `node_modules`, such as `frontend`, had no installed packages in a worktree.
- **Fixed:** with pnpm 11 and later, each `pnpm test` in a worktree installed into your main checkout first. It no longer does.
- **Fixed:** a package that is linked from another project, for example with `npm link` or `file:../shared`, stopped every check. It no longer does.

## v2.54.0 — adding a package is no longer too large

- **Fixed:** a change that adds a package was refused as too large to review, because every line of the lockfile counted: `npm i -D jest` alone changes 137 KB of `package-lock.json`. tickmarkr now reads the lockfile, and the reviewer gets what it installs: 7 KB. This works for npm, pnpm, Yarn, Bun, uv, Poetry, PDM, Pipenv and Cargo.
- The reviewer is told what stands out in a lockfile: a known version with another checksum, a package that does not come from its registry, one without a checksum, and one that runs a script when it is installed. A lockfile with anything in it that tickmarkr does not know is shown in full, as before.
- A change that is too large is refused with the names and sizes of its three largest files.
- A new version of a workspace package no longer makes `tickmarkr verify` measure the base again.

## v2.53.0 — every part of a command is checked

- **Fixed:** a script such as `eslint . && tsc` stops at its first failed part. One old ESLint error was enough, and a type error in a new change passed, because `tsc` never ran. Where the base fails, every part runs now, at the base and in each check. This also holds for scripts that start other scripts with npm, pnpm or Yarn 1, for `run-s` and `run-p`, and for a command in `.tickmarkr/config.yaml`. You do not have to change anything.
- **Behavior change:** a part that passed before the work began and fails now is a new failure, even when its output does not look like one. Before, a new Prettier warning beside an old type error passed.
- **Behavior change:** behind a failed part, only known checks, tests and builds and the project's own files run. Nothing publishes, deploys, installs or starts containers there, and nothing runs behind a failed condition such as `test -f file`. Where a check was left out for that reason, the result is red and names it. With Bun and with Yarn 2 or later, the parts of a script cannot be told apart. The check then says so.
- **Fixed:** in a run with parallel tasks, a task could stop and wait for you with "git probe … failed", because another task's worktree was being made at that moment. tickmarkr now asks Git again.

## v2.52.0 — what did not run is no longer passed over

This release also brings everything listed below under v2.51.0, which was not published on its own.

- **Fixed:** in a Python project installed with `pip install -e .`, the tests of a worker and of every check could import the code of your main checkout instead of the worktree. A broken change passed, because it was never tested. Tests now use the code of the worktree they run in, with pytest, unittest or any other runner. You do not have to change anything. The first check after the update measures again.
- **Behavior change:** a test, build or lint command that stopped at an old failure no longer passes. Before, a new failure in the part that never ran passed with it. Cargo, `pnpm -r`, Lerna and Turborepo stop at the first failure by themselves, pytest stops when a file does not load, and many runners stop with `--bail`. The check names the option that lets the command run to its end, such as `--no-fail-fast`. A run says it as soon as it has measured its base. Nobody's work is sent back for it.
- **Fixed:** a task that only adds or changes binary files, such as an icon, could never pass the acceptance check. The judge now gets the file's type, its size and the dimensions of a picture.
- **Fixed:** when the board in Claude Code could not start, nothing told you. The status line now says why, and that `/tickmarkr-board` opens it.

## v2.51.0 — a red test run says what broke, in every Vitest

- **Fixed:** with Vitest, a test file that did not load, for example because of a wrong import, counted as a fault of the machine. The run then waited for you, and the worker never heard of it. Now it is a failed file with its message, and the worker repairs it. A failed `beforeAll` or another hook is named in the same way.
- **Behavior change:** `tickmarkr verify` tells old failures from new ones with Vitest too. When tests fail, it runs their files at the merge-base. What failed there as well is forgiven and counted in the answer. Before, one old failure made every `verify` red. A green suite costs no extra time.
- **Fixed:** with Vitest, a missed limit on test coverage counted as a fault of the machine as well, and passed unseen beside an old failure. It is a failure now, with Vitest's line about it, and the worker gets it as a repair. With Jest and nyc it passed unseen beside an old failure too. A limit that was missed before the run began is an old failure. Repairs that run only some files no longer measure coverage.
- When a red Vitest run cannot be compared with the base, the check says why. This happens with `--bail` and with a `--baseline` that was measured with another number of workers.
- **Fixed:** when a branch updated a package and that broke the build or a test, `tickmarkr verify` could pass it as an old failure, because the merge-base ran with the updated package too. On a branch that replaces or removes packages, every failure counts as new now, and the check says why. A branch that only adds packages is compared as before.
- **Fixed:** with Vitest, an old failed test hid a global teardown that failed after the tests. The run is red now and names the error.
- **Fixed:** the test check did not work at all with Vitest 1 and 2. They stopped because tickmarkr's limit on workers was below their own minimum. They work now, judged by their exit and the failures that they print.
- **Fixed:** Vitest 4 and 5 ignored that limit, so several workers of a run could each use every core. The limit reaches them now. An exported `VITEST_MAX_WORKERS` still lowers it.
- **Fixed:** with Vitest 4 and 5, a run in a project with failing tests did not know them as old failures, because its second look at them did not start.

## v2.50.0 — your tests by name, in the runner you use

This release also brings everything listed below under v2.42.0 to v2.49.0. Those versions were not published on their own.

- `test: <name>` in a criterion now works with Jest, Mocha and `node --test`, not only with Vitest. Before, a test that passed counted as "matched zero tests", and the task could not go on.
- **Fixed:** `tickmarkr compile` refused a task with a named test unless its files had a place under `tests/**/*.test.ts`. Tests beside the code, such as `src/price.test.ts`, or in `__tests__` or `test` work now.
- **Fixed:** `tickmarkr plan` refused every task with a named test in a project without Vitest, and `doctor` showed a failure.
- **Fixed:** the test check refused every change when the script was more than `vitest run`, such as `cross-env TZ=UTC vitest run`, `tsc && vitest run`, or one with `--outputFile`. These work now, and so does a script that starts another npm script, or a shell script of the project that ends with the runner and `"$@"`.
- **Fixed:** in projects of pnpm and Bun, tickmarkr did not see which runner the script starts. Vitest projects now get the same check per file as with npm, and named tests work.
- **Fixed:** with Vitest, `test: delete files` was satisfied by a passing test named "does not delete files". Only a test of that very name counts now, or one titled `test: delete files`. If a criterion of yours relied on the end of a title, write the whole title.
- **Fixed:** in a project where a test already failed, a newly broken one could pass as the old failure. With Jest this happened within one test file, with Mocha, Bun, Deno and Playwright in the whole project. New failures are now told apart by the name of the test. The first `tickmarkr verify` of such a project measures the base again; a run that began with an earlier version keeps its old comparison.
- **Fixed:** with Mocha, a test file that no longer loads could pass in the same way. So could a command that failed without running any test.
- **Fixed:** an old failure whose message had changed counted as a new one with these runners.
- **Fixed:** with Jest, an old failure counted as a new one when its file took more than five seconds.
- **Fixed:** where the packages of a workspace are tested through Turbo, a newly broken test could pass as an old failure too. The packages are now told apart.
- **Fixed:** a limit on test coverage no longer fails a check of one named test, also with nyc, c8 or Node's own limit.
- With Vitest, a named test now runs in the same environment as the test check. That one does not read the start files of your login shell, such as `~/.zprofile`. If a test needs a variable from there, export it before you start tickmarkr.
- The worker is told to write its tests for the runner that your test command uses. Before, it was always told Vitest.
- **Fixed:** `plan` refused the title of one test when the title of another one ended in the same words.
- A mistyped command or option is named, with the one you most likely meant.
- `tickmarkr verify` prints the number of open system ports on a Mac only when it is high enough to matter.
- `tickmarkr verify` says when a folder is not in a Git repository or has no commit yet, and compares with `master` where there is no `main`. `init` names the missing repository as the next step.

## v2.49.0 — a busy machine does not end or repeat work

- **Fixed:** a run stopped and said that Node had changed when a busy machine did not name its Node version within one second. It now asks up to three times and stops only when Node did change.
- **Fixed:** acceptance tests that had passed counted as unverified when a busy machine took more than a second to list its processes. The task could not go on.
- **Fixed:** when npm did not name its settings in time, the run repeated every check until it ended. It now asks again after 5 minutes.
- **Fixed:** a merged task was recorded as failed when the app that shows it did not answer, or its terminal could not be closed. It stays done now, and the tasks that need it go on.
- A run goes on with its other tasks while npm lists its settings, and the list of test files has five minutes instead of one.

## v2.48.0 — less repeated, less left behind

- When a full test run is interrupted, for example because the Mac went to sleep, and tests fail in it, the run first repeats only the files that failed. A test that fails again by itself goes to the repair at once. Before, the whole suite ran a second time first. Files that pass by themselves still get that second full run.
- `tickmarkr clean --sessions-older-than <days>` lists the session files that Claude Code kept in your home for task checkouts that are gone, and deletes them with `--apply`. It is off by default. Your own sessions stay.
- Judges, reviewers and `doctor`'s model checks that use Claude Code no longer leave session files.
- **Fixed:** with `npx vitest run`, `pnpm test` or `yarn test` as the test command, every short test run took as long as the whole suite. The list of files, or the name of the test, was passed in a way that vitest ignores.

## v2.47.0 — what you see is what runs

- **Behavior change:** `tickmarkr plan` exits 1 when a task cannot start, and its last lines name the tasks. It used to exit 0 even when no task could be routed. Without doctor results it tells you to run `tickmarkr doctor`.
- `tickmarkr compile` warns when a task refers to a section that stands before the first task, for example "the table in NOTES". A task carries only its own block, so its worker, judge and reviewer are not shown that text. `--strict` refuses such a spec.
- **Fixed:** after `tickmarkr resume --graph-changed`, the board shows the tasks the run now works on. It used to show the ones the run had started with, so an added task was missing. A task that its spec marks as done is no longer shown as queued, and an approval gate that the new graph took away is no longer asked for.
- **Fixed:** a run that was resumed after another run of the same tasks had finished took over that run's finished tasks as its own, although its branch did not have the work. It now does them itself.
- **Fixed:** a task that you finish yourself and mark as done in the spec stays done when the run resumes. The run used to work on it again if it had begun it, had failed at it or had waited for its approval.

## v2.46.0 — stopping a command stops its work

- Ctrl-C, a `kill` or a closed terminal now ends the agents, tests and shells that `tickmarkr verify`, `do`, `scope`, `start`, `doctor`, `init` and `fleet qualify` started. They used to go on working, and spending, after the command was gone. The command waits until they have ended and removes the checkouts it had made. Press Ctrl-C again to leave at once; it then names the processes that may still run.
- A stopped command records nothing it did not learn. `verify` stores all of its verdicts or none, a stopped `doctor` leaves the last report in place, and a stopped `fleet qualify` counts no failure against a model.
- **Fixed:** `tickmarkr verify` could pass a broken build after an earlier `verify` of the same base was killed in the middle of its base check. That half-finished check was kept and read as a base that was already broken. It is now measured again. A build of your branch that was killed is no longer forgiven either because the base was broken. This also covers results that earlier versions saved.
- **Fixed:** on macOS, a large red `verify --json` report was cut off after 64 KB when it was piped into another program.
- **Behavior change:** Ctrl-C at the hidden question for the Artificial Analysis key stops `doctor` or `init`. It used to count as "skip", and `doctor` went on to ask the models. Enter still skips it.
- **Behavior change:** a command that a signal stopped exits as the shell expects: 130 for Ctrl-C, 143 for SIGTERM, 129 for a closed terminal.

## v2.45.0 — say what stopped a seat

- A reviewer or judge whose account is at its usage limit is now named so, with the time the limit ends when its CLI said it. It used to be recorded as an empty answer. A reviewer at its limit is left out after one such answer instead of two, under every name of its model, and is asked again once the limit has ended.
- A worker is no longer ended in the middle of its work because the result line of its own instructions was on its screen. A result line that cannot be read ends an interactive worker only when its screen has stopped.
- When a judge is replaced because its account is at its usage limit, the journal says so.
- When a run resumes, it stops the processes a worker left behind only if they are that worker's. A program of yours that was given the same process group number is left alone. This holds for workers started by 2.45.0 or later.

## v2.44.0 — choose how many tasks run at once

- `tickmarkr plan` compares the number of tasks worked on at once with the graph and with your machine. It says how many waves the graph takes at that number, the fewest it can take, and what the machine carries, and it warns when tasks are left waiting or the machine is asked for too much. A starting run prints the same warnings, and `tickmarkr doctor` has a row for the machine. Look at another number with `tickmarkr plan --concurrency <N>`.
- Set `concurrency: auto`, or pass `--concurrency auto`, to work on as many tasks as the graph can use and your machine carries. It is decided when a run starts and again when it resumes, over what is left. The default stays 3, and a number you write is never changed. See [the README](docs/runs.md#choose-how-many-tasks-run-at-once).
- `tickmarkr run --set concurrency=<N|auto>` changes the number of a live run. Tasks that are already running go on. `tickmarkr status` shows the number once it was changed, or was given by hand or by `auto`.
- **Behavior change:** a resume keeps the number the run was last given, by `--concurrency` or by `run --set`. It used to go back to the configuration. `tickmarkr resume <run-id> --concurrency <N|auto>` replaces it.
- **Behavior change:** an exported `VITEST_MAX_FORKS` can lower the test forks a worker may use, and no longer raises them above the worker's share of the machine. It used to reach every worker whole, however many ran at once. The checks still use your export.

## v2.43.0 — watch and answer runs in Pi Roam

- tickmarkr now ships a Pi Roam plugin. It adds a side pane to a session that shows the newest run of the folder the conversation works in: the tasks that wait for you, every task with its seven checks, and the run's report. Install it with `pi-roam plugin install "$(tickmarkr-pi-roam --plugin)"`. It needs Pi Roam 1.12 or later. See [the README](docs/runs.md#pi-roam).
- You can approve, waive, send back or re-check a waiting task from the pane. It offers only the decisions tickmarkr itself offers for that task, asks you to confirm, and records your name and reason. If the task moved on meanwhile, nothing is sent.
- Turn on "Tell me when a task needs me" to get one request in your Pi Roam Inbox for each waiting task, also with no page open. It opens the task as it is now, with the same decisions.
- When the machine goes away, the last look stays on screen with its time, and the pane goes on by itself once the machine is back.
- Only people who may use the machine see its runs. The plugin starts, resumes and stops no run, and gives agents no tools.
- The machine needs tickmarkr 2.43.0 or later. `tickmarkr status --json` and `tickmarkr wait --json` now say in `comparable` whether the project's tasks are still the ones the run worked on. After another `tickmarkr compile` they are not, and the pane then offers no decision. Each entry of `parks` has a `definition` that changes when its task does. `tickmarkr approve --definition <id>` refuses the decision when it has changed, and a later `resume --graph-changed` refuses it when the task changed after it, so a decision never lands on a task other than the one you saw.
- Inside Rex, a task whose earlier worker was killed a moment ago no longer stops with "could not be proven ended".
- **Behavior change:** `tickmarkr approve` refuses an option it does not know, and a second task. Before, a mistyped `--waive` was ignored and recorded as a plain approval.

## v2.42.0 — runs inside Rex are visible

- Start `tickmarkr run` in a Rex pane and every worker gets its own Rex tab, titled with its task and opened without taking your focus. Set `visibility.llm: pane` and judges, reviews and consults get one too. The run board opens beside the pane that started the run. Until now a run inside Rex was headless. See [the README](docs/runs.md#rex-a-tab-for-each-seat).
- A tab goes away when its command ends, and its output stays in the run folder. If you close a worker's tab yourself, its task stops with its work kept and waits for you, and the rest of the run goes on.
- `auto` picks Rex after herdr, the Herdr app and Orca. If Rex is too old or does not answer, the run continues headless. The run says why when it starts, and so do `tickmarkr plan`, the journal and `tickmarkr doctor`. `--driver rex` refuses instead.
- `--driver auto` now names what `auto` found, on every host, instead of only the driver it chose.
- tickmarkr closes only the panes it opened, by Rex's own ids, and it stops a seat's processes before it closes the pane.
- Tested with Rex 1.0.1. **To keep the old behavior,** pass `--driver subprocess` or set `driver: subprocess`.

## v2.41.0 — shorter repair briefs, firmer reviews

- A repair brief lists the files the task has changed and the command that shows them, instead of quoting the whole diff. It says each failure once and names the failing tests. Long output is kept in `gate-output/` in the run folder, with secrets masked, and the brief names the file. On 654 saved briefs the median size falls from 55 KB to 11 KB.
- The review request says what is never a minor finding: an input with a wrong result, a broken goal clause, a test the change makes fail or hang, and a change that keeps a check passing without doing what the check asks. Expect some findings that used to be noted as minor to block. A re-review starts from what changed since the last one, and still gets the full diff and every open finding.
- Every worker is told which attempt it is on, how many review rounds are left, and how large its diff is against the limit.
- A worker can report what stopped it: a problem with the environment or with the spec. The parked task and `tickmarkr status` show the report as the worker's own claim. No gate reads it.
- `tickmarkr status` no longer calls a task "ownerless running" while a resumed run is still starting up.
- The overseer skill is shorter: its rules stay, and the stories of past incidents are gone.

## v2.40.0 — spend less time repeating checks

- `tickmarkr report` accounts for a run's whole time. Reviews and judge attempts that gave no verdict, waits for the test slot, host sleep and time waiting for your decision each have their own line. A review that timed out no longer shows as unattributed time. The report also counts full test runs beside the tasks merged.
- With `gates.stack.candidateProof: true`, the final check reuses the last merged task's full run when the commit, commands and environment are the same, and names that task. A one-task run tests its final commit once instead of twice. If the run was restarted in between, the final check runs.
- **Behavior change:** with `gates.stack.candidateProof: true`, the final check now runs its commands with `bash -c` and no shell startup files, like the merged-commit runs already did. Tools must be on `PATH`. With the setting off, nothing changes.
- With it on, work that failed on the merged result is tested again after another task lands, instead of repeating a failure that task may have fixed.
- With it on, a Vitest project that does not exclude `.tickmarkr/` could stop at every merge with "candidate test is below the recorded file count". The starting count included the workers' copies of the tests. It no longer does.
- With Vitest, acceptance runs neighbouring named tests of one file in one launch. A test passes from a shared launch only on evidence for its exact name. Anything else runs alone, as before. Tests that name no file, command checks, other test runners, and `npm` or `npx` commands in a repository with `workspaces` are unchanged. There, a test command that starts Vitest directly, such as `node_modules/.bin/vitest run`, can share.
- **Behavior change:** a named test that needs an earlier named test of the same file used to fail acceptance, because it ran alone. It now passes, as it does in your full test run. npm hooks such as `posttest` run once per shared launch, not after every named test.

## v2.39.0 — test the exact merged result

- Set `gates.stack.candidateProof: true` to run the full tests, plus your configured build and lint, on each task's exact merged commit before the integration branch moves. Two tasks that pass alone but break each other no longer both land. The second goes back for repair, or waits for your decision when the failure is outside its files. It is off by default, and then runs behave as in 2.38.0. See [the README](docs/runs.md#test-the-exact-merged-result-before-it-lands).
- With it on, approvals, rechecks, `--waive` and resumes go through the same test. A run started with it keeps it on resume. An interrupted publication is finished or left alone, never repeated.
- It needs a test command, configured or detected. Candidates are tested one at a time, so projects with very short suites and several parallel tasks can finish later.

## v2.38.0 — Pi Roam and disk safety

- `tickmarkr-pi-roam` declares the launch environment for one command or a fresh app process. Diagnostics and the journal distinguish Pi Roam from the worker adapter. Existing driver choices take precedence.
- Low space stops new work. Running tasks finish first, then the run pauses. A check or merge that itself needs a checkout pauses the run at once. After freeing space, resume the same run. A volume that does not report its size is never blocked. `doctor --cached` reports reclaimable bytes. `clean` previews its decisions and sizes before you opt into removal, separate index preservation or lossless log compression.
- Run graph, baseline and collateral files publish from synced staging files. The [recovery guide](docs/codebase/RECOVERY.md) covers interrupted startup and recovery after a cut.
- Repair suggestions separate reproduced failures from timing-only observations. Approval still checks the actual grant against the remaining scope budget.

## v2.37.2 — know which run to recover

- A graph lock with a foreign or unverifiable host blocks takeover. `init`, `plan`, the cockpit and `wait` check host evidence before interpreting a PID. For a remote lock, use `tickmarkr wait <run-id> --timeout 5m`. Older locks with neither host nor engagement metadata keep their original PID-only behavior.
- **Behavior change:** on Linux, a restart of the machine or container also changes its host identity, so a run interrupted by one is no longer taken over automatically. Once you know its daemon stopped, run `tickmarkr unlock <run-id> --owner-stopped`, then resume. The refusal prints the command. A lock refreshed within the last minute still refuses.
- `zod` 4.6.7 is now the minimum. The repository lockfile also moves `ws` and `es-toolkit` past published high-severity advisories. A fresh install already resolves fixed versions of those two.
- A superseded run ends `wait` with exit 5 and the distinct cause `superseded`. The status snapshot can name the successor in `supersededBy`. ACP stops offering a resume of the replaced run.
- Cleanup skips checkouts whose latest owner is remote or unverifiable. A crashed worker's pane also requires verified local death before reclamation.
- Resume checks for surviving ref locks and damaged scope predictions before offering a repair. New runs save predictions atomically.
- Scope suggestions recognize tracked dotfiles and names such as `LICENSE` and `Makefile`. Quote unusual extensionless names in diagnostics. Prerelease versions such as `v1.2.3-alpha.beta` no longer suggest a similarly named nested file.

## v2.37.1 — make the next action trustworthy

- `status` and `wait` check which machine a run belongs to before looking for its daemon. A run from another computer reads "on another host" with its liveness unknown, instead of "abandoned". A recorded end still reads finished everywhere.
- **Behavior change:** an unfinished run with no recorded host (journals written before 2.34.0), or one read on a machine that cannot verify its own identity, now reads unknown. `wait` cannot detect a stopped daemon for such a run. It says so on stderr; use `--timeout`.
- Scope suggestions no longer mistake durations, ratios and versions (`0.5s`, `0/1`, `v1.2.3`) for file paths. Files such as `1.2-migration.sql` are still suggested.
- `approve` works when the system user lookup is unavailable: it records `$USER`, then the numeric user id. An explicit `--by` never performs the lookup.
- An ACP client that cancels while a run is launching is no longer attached to that run, and a launch no longer attaches to a process that has already exited.
- The configuration reference documents `judge:` separately from `review:` and `consult:`.

## v2.37.0 — Smarter Fleet, safer automation

- `tkr fleet` opens on your team. Compare recommendations, review changes before saving and see which jobs use a model. Saved choices stay visible when access checks go stale. Browse inventory and edit individual roles in **Advanced** (`tkr fleet --advanced`).
- **Team across projects** lets you share saved job choices, see local exceptions and decide which projects should follow your defaults. It does not copy credentials or silently overwrite project restrictions.
- **See new models** reads the signed-in Claude Code account's current local catalog. Preview a single version with **Check access** before configuring it. Confirmation can spend subscription quota. Discovery and access checks do not grant routing permission or replace pinned models.
- For a direct seat, `tkr fleet --pick consult --require-current claude-code:opus` checks the actual pick against current provider and identity evidence. It refuses stale evidence and conflicting picks rather than silently changing the team.
- Direct launches from Loop, Auto and Overseer use restricted permissions by default. An explicitly requested bypass needs confirmation for that named launch only. This does not alter daemon or `tkr do` permissions.
- **Behavior change:** the pending-input watcher only alerts; it no longer submits drafts, even when automatic supersession was enabled. Supervisors now check live run ownership, approval tokens, journal endings and terminal delivery more carefully. Handoff limits count UTF-8 bytes.

## v2.36.0 — choose a workflow, approve one action, verify the result

- `verify` now consistently refuses unsupported Git ref stores before running checks, including when reusing a baseline.
- `tkr route` recommends a workflow and eligible model without making a model call. It can also ask for clarification or recommend verifying an existing commit instead of starting a new worker.
- `tkr do` previews one action in a clean, trusted Git repository. Confirm to get an answer, a prose proposal, an independently checked fix on a separate branch, or a draft spec for larger changes. It never starts a full run or merges. Initial model support is restricted to eligible Codex and Claude Code subscription profiles.
- For bounded edits, `do` can suggest a uniquely named tracked file and a tracked root `criteria.txt` or `acceptance.txt`. Review the proposed scope and checks. A saved JSON preview can be confirmed once within 15 minutes if the plan still matches.
- `tkr verify` distinguishes executed, reused, skipped and omitted checks. Local command or test criteria with `--no-review` need no agent login. Plain-text criteria can still use a model. Use `--verbose` for the full evidence.
- Adaptive Fleet separates model discovery, qualification and approval. Start with `tkr fleet scan`, `tkr fleet sync` and `tkr fleet recommend balanced`. Opt in to a policy for future runs, with qualified successors, fallback and rollback. Discovery alone never promotes a model.
- FreeHand is available as a worker, not a judge or reviewer. The board now reports unavailable state roots, version mismatches and stale runs, and offers commands appropriate to each parked task.

## v2.35.0 — pending-decision closure and recovery

- Fixed the known defects from 2.34.0's accepted-risk T7 review. Approval and recheck readers now share the decision fold (T1). A scope grant takes effect when the daemon admits the decision (T2). A recheck without a recoverable worktree keeps the task parked (T4). Run 3948's owed review `5a6958abcbc69361` remains accepted risk pending a separate post-publish discharge (R426).
- For review timeouts like Basair's, status shows the effective limit and its source to make clear when a changed limit will take effect on resume (T7). A late check accounts for proved host sleep and enforces the active-time bound (T8). Review retries reuse valid checks, and status explains which gates were reused or ran again and why (T9, T13).
- `tickmarkr unlock --runner-lease` can recover a runner lease with a dead holder (T6). A stopped acceptance oracle is cleaned up with its process tree, including a bounded wait for surviving children (T5).
- `tickmarkr verify --config-overlay` sets `gates.diffCap` and `review.timeoutMs` for one invocation (T10).
- Baseline tests use explicit barriers for capture and budget timing. A deliberate halt during baseline capture before the first dispatch can be recovered with `resume --retry-failed` (T11).
- The Linux export lane requires Git 2.56.1 or newer. `--allow-untested-git` explicitly permits an older version and records the override in the evidence (T12).

## v2.34.0 — focused verification, owed reviews, and board liveness

- Workers can request focused verification of their own committed candidate. Fresh runs require a runnable test command or an explicit no-tests declaration. A declaration appears as unconfigured test proof, and changed test files use the existing hang ceiling.
- Resume preserves valid scope grants and resets stale retry bans on a proved definition change. Fresh admission refuses stale running state, and repair routing accounts for every patch author when preserving an independent review seat.
- T7 ships with independent review **outstanding** as an operator-accepted risk (R389, check `5a6958abcbc69361`). Repair rounds 1–9 fixed defects found by the T7 review in uphold routing, refusal handling, scope rollback, and refund and charge accounting. Two known findings remain. Closed or superseded upholds and rechecks can reopen on resume and unpark a task without a new approval. A cancelled repair can become pending again when a later fresh worker launch is refunded. These two fixes are queued first for 2.35.0.
- `verify --supersede` accepts `--reviewer` to nominate a reviewer independent of both the original patch authors and the fix author (SUPERSEDE-REVIEWER).
- The T10/T11 seat permission profiles ship recorded and inactive. Opt in per role with `TICKMARKR_SEAT_CONFINEMENT=<roles|all>`. Default activation is planned for 2.35.0 after role-workload probes.
- T12 observes buffered agy review activity through the owned log on the released command. With confinement inactive, the R358 T7 review ran for 22m 26s with the adapter’s owned `--log-file` and returned a valid verdict with two material findings.
- T14–T18 record the daemon’s host identity and quiet beats, probe process liveness only on the local host, and show foreign, quiet or unknown state in the board without labeling it down. The board also labels a completed or locally halted run when it sees its successor spec.
- Export verification isolates the three test groups and checks their combined file set. The private release runbook includes a Linux export check tied to the exact candidate.

## v2.33.0 — candidate verification and recovery

- Candidate verification records the exact invocation and keeps authenticated completion proof outside the run journal. Gate control can defer a full job separately from the gate result and account for a witnessed execution before repair.
- Journal recovery classifies interrupted writes. Git ref transactions and scratch checkout recovery retain ownership evidence, and graph and approval locks stay exclusive during reclaim.
- Resume records immutable spec identity, preserves kept parks and scope approvals across split recovery, and honors durable supersession decisions.
- The stack configuration is in the public schema. A cancelled candidate cannot spawn after its authorization callback returns.
- Stack backend checks now supply a Git identity for temporary commits. Stack candidate commits retain configured identities and fall back to an internal identity when Git has none, so they also work in CI and containers.
- The stack publication recovery fixture now exercises the same failed ref rename on macOS and Linux.
- CI: the single-fork job runs its pooled and single-fork projects in separate invocations.
- CI: size the grader contract test timeout from measured runtimes.
- Fleet model speed now reads the mean output tokens per second from Artificial Analysis `performance_v3`. The speed column was empty before this fix. The nested legacy median remains a fallback until Artificial Analysis retires that field on 2026-12-10.
- T17–T25 are deferred to 2.34.0.
- Both owed T11 reviews were performed by agy (Gemini 4 Neon xhigh) through `tickmarkr verify`. The run journal cannot record those reviews yet and still shows two outstanding checks. OWED-REVIEW-RESEAT is tracked for 2.34.0.

## v2.32.0 — the review seat you rank, deny or readmit is the seat that runs, and every gate verdict stands on independent evidence

- `review.prefer` is now a strict order: listed review seats rank in list order ahead of medians and rotation, and a demoted listed seat ranks after healthy listed seats but before every unlisted one. One review-entry matcher (exact `adapter:model`, then a known adapter id, then an exact model id) decides it everywhere: routing, plan lints and the fleet. With no `review.prefer`, the order is unchanged.
- `routing.deny` takes `review`, `judge` and `consult` lists that remove a seat from that role alone. A judge-only deny draws a replacement judge at every draw stage, and `tickmarkr fleet` keeps every role deny block you did not touch byte for byte and cannot free a role-denied seat.
- Independence holds at every vote: a judgment from a stand-in of the author's own vendor never becomes a durable vote beyond what an independent adjudicator confirmed, an adjudicator sharing the author's vendor never adjudicates, and the adjudicator-independence park settles behind a material review red and names its own cause in plain `status`.
- An author outside a role pool still supplies its identity to the resolver and the gates, an absent author draws no seat, and plan, the fleet screens and `verify` stop reporting a false review gap.
- A resume that readmits a review seat clears the no-verdict strikes that retired it.
- agy review seats declare that their pane buffers output until the verdict, so the first liveness beat no longer closes them.
- Compile warns when a later task declares a source that overlaps an earlier task without owning that task's suite. A repository can declare follower paths, and compile refuses a task that can touch a follower glob without owning them.
- A gate-fail park outside a task's scope records its failing files as a repair hint the operator can grant with `approve --files`.
- A baseline capture killed at the floor ceiling recaptures exactly once, at the ceiling its own kill measured.
- Release tooling: the export proof is refused unless a read-only check certifies the shipped skill provenance in the checkout.
- Three tests that failed only under full-suite load now use deterministic fixtures and a load-independent cost measure.

## v2.31.0 — the board shows a run on another host, and a stopped run as stopped

- `tickmarkr board --json --remote=<command>` reads one board line from a command you configure (for example over ssh). The command runs bounded and quiet: a 10 s deadline, a 4 MiB output cap, fixed refusal reasons that never echo the command, and this machine's run shown only when the remote host reports none.
- The Claude Code board plugin gains a "Remote board source" setting. A remote snapshot is display-only (no copy controls), and the pane keeps its state per source and run id.
- A run whose daemon stopped is drawn as stopped: the board records the last journal event and the halt cause, freezes work times, and offers resume only for a local run.
- One shared wire validator checks board snapshots in the CLI and in the pane.

## v2.30.0 — clearer test and resume evidence, with Rex supervision guidance

- A resume at a different Vitest fork cap reports the mismatch and captures evidence at the current capacity before using it.
- The test gate records when a rerun is admitted, and `tickmarkr status` shows why it was admitted while the result is pending. Per-module baseline status keeps skipped files out of the test-cost median.
- The loop, auto and overseer skills document Rex block addressing, unfocused tab ownership, and bounded watcher wakes. Shared tab guidance applies across supported hosts.
- The export excludes the private `.trail` directory. Repository checks also cover child-process census flags and use larger test-local deadlines for two Herdr fixtures that failed only in full-suite jobs.

## v2.29.0 — a run survives its own halts, removals, cap trips and host faults; repairs rerun what failed first; the suite is cheaper to run

**v2.29.0** also carries 2.28.0, which was never published. It ships the merged tasks of nine spec runs, every one of which
passed build, lint, evidence and scope, its acceptance criteria and a review by a model from another vendor before it
merged. The last run, run-20261128-220132-0000000000010248 (slice C, run integrity), merged all 23 of its tasks; its tip
verify passed and it owes nothing.

- **A run survives its own interruptions** (rows 572, 581, 584, 586, 573). A deliberate halt never charges a dispatch that
  launched no worker. `resume --graph-changed` can remove a task: by a closed table, before any row is written; a removed
  task loses every pending decision and old token, and `status`, `wait` and `report` name it once and count it in no
  bucket. A diff-cap park names the gate that tripped it, `approve` refuses at command time what it already knows, and a
  red class outside the funding table parks with a disposition that names it. A host fault (a dead driver runtime, a
  test red that is mostly one host fault) parks infrastructure instead of failing the task, and a lease held by a dead
  owner's orphan fails its waiter within a fixed bound.
- **A red is never forgiven or reused on weak evidence** (rows 570, 587, 486, 508). A red baseline capture reruns its
  failed and unreported files once, serially, and forgives only what survives; an inconclusive capture forgives
  nothing, and a degraded capture is journaled with its figures and shown by `status`. A test red measured under host
  load or ended by a kill is never stored as a reusable verdict, and a repair funded by an operator decision measures
  its unchanged tree once more. A red outside the task, on wall-clock bounds only, or at extreme load is re-run alone
  before anything is charged.
- **Repairs rerun what failed first** (rows 561, 566, 560). A repair reruns its known failing files first, whatever
  their cost, before the covering screen; the screen prices a file the task added instead of refusing it. A test gate
  records the fork cap it ran at, a task's test budget is a native field with a reason, and the test gate reports each
  suspect file's cost change (report-only).
- **Reviews keep a lawful, timely seat** (rows 488, 491, 512, 513, 557, 562, 565, 575). A reviewer is never below the
  task's floor; a review killed at its limit says so and names the key that gives it room; each seat's review time is
  recorded, shown by `fleet` and `doctor`, and the fastest lawful reviewer is preferred; a seatless review park says
  what would seat one. A review repair round returns to the seat that raised the findings, every pick journals its
  reason, an exact-commit green acceptance and review are reused when only the test gate re-runs, a delivered review
  red is never classed infrastructure by words in its findings, and the review brief names each data fixture with its
  size.
- **Startup and host reads are checked, not believed** (rows 460, 571, 576). An empty or cut-short host-CLI read is read
  again before it is believed; a startup banner counts only in its closed per-adapter form, and a banner-matched startup
  failure is a finite, uncharged failover for that task alone. A diff-cap recheck adopts the cap the config holds now.
- **The report tells the truth about a resumed run** (row 595): it names the integration branch, counts a resumed run
  from its journal and never prints a stale tip verdict as current.
- **The test suite costs less and asserts behaviour, not host speed** (rows 478, 493, 495, 508, 524, 542, 567; scope-2290
  A1-A9). Slow tests are measured and carry ten times their time; tickmarkr's own git skips needless re-probes and runs
  as a direct argv where a closed grammar proves it equal to bash; the suite starts its longest files first, shares a
  Node compile cache, and an opt-in census records each file's cost.
- **Carried to later releases:** row 517 (verify's review seats in a disposable copy) and rows 559 and 489 (C), with
  slices G2, G1, D, E and F of the 2.29.0 plan.

## v2.27.0 — work goes out by complexity, and the fleet says what a save writes

**v2.27.0** ships two runs. run-20261115-180142-0000000000005858 merged all 16 tasks of its spec; its tip verify passed.
Three of its checks stayed owed: the reviews of T11 and T14 found a new edge of the same screens on every round, and
T8's test gate was waived on measured evidence. A follow-up run, run-20261119-201930-0000000000006853, put the fixes for
those reviews (queue rows 515, 518) and a prototype-pollution fix (row 522) through the gates as six tasks; all six
merged, its tip verify passed and it owes nothing. Every task of both runs passed build, lint, evidence and scope, its
acceptance criteria and a review by a model from another vendor before it merged.

- **A line can give its tasks out by complexity** (rows 501, 502). A pool gains a third mode, `complexity`, beside `any`
  and `ordered`: the hardest tasks go to the strongest models, and models with similar scores share the rest. Two new
  keys under `routing`: `hardFrom` (2 to 10, default 8) and `similarWithin` (0 to 100, default 5); a bad value is a
  config error naming the key. A line saved as `any` or `ordered` routes exactly as in 2.26.1.
  - Wherever the router chooses again on such a line (a retry, a failover), it chooses the task's own group or a
    stronger one.
  - `plan` and the first dispatch of a run name the same model for a task: every caller that holds the graph passes it.
  - The probe records each model's score, list price and speed, and `plan` says each task's group and why.
- **`tickmarkr fleet` is one screen.** Workers are drawn in two columns, models kept out are listed with their
  reasons, and what is not saved is said before the save. One list to move over; Enter opens what the cursor is on.
  - A shape's line shows how it gives out its tasks (by complexity or in my order), its table, why, and a cost note,
    and its keys change the choice, remove a model, set what counts as very complex and the bar.
  - Allowing a model: the CLIs on the left, that CLI's models with their facts on the right, type to search, and a
    level for it. The header says how the CLI bills its models, both ways when a model override differs.
  - The judge, the review and the consult are drawn as an order; the mode has its own line.
  - The save says what it writes before it writes. An opened item says what a yes removes, from where and why, and
    what it leaves alone. An item answered yes and opened again describes the team with that yes.
  - No item, view or answering command removes a rule you wrote to keep a model out; that rule is changed only from
    its own line. The 2.24.0 editor behind `fleet --edit` is unchanged.
  - Without a terminal: `--plain` prints the one screen, `--yes` and `--set` print the save, and `--set` names how a
    line is given out.
- **A name that is also an Object property is an ordinary name** (rows 515, 522). A CLI or a model named `toString`,
  `valueOf` or `hasOwnProperty` is staged, saved and drawn like any other; `__proto__`, `constructor` and
  `prototype` are refused by name. No edit writes through an object's prototype.
- Beside a pending new model, the models view reads the verdict, the facts and each CLI's mark as the probe recorded
  them; Tab rounds from an answered level; `r` keeps every answer (rows 515, 518).
- **FLEET.md** says what the screen says: how a line gives out its tasks, and that no item removes a kept-out rule.

Known limits:
- `fleet --print --why` explains a complexity line with a sample task, so it can name another group and model than
  `plan` gives a real task (row 520).
- The fleet's other readers (the line and hand views, the lines model) and the router's identity lookup still read a
  supplied name through Object's prototype; the views this version fixed guard their own calls (row 525).
- A setting a run carries only in its uncommitted config (a raised diff cap) does not reach the verify that would pay
  that run's owed check, so a check owed under such a setting cannot be discharged (row 521).

Also known, found while this version was built, and not new in it:
- One daemon test measures a deadline from its stand-in's start rather than from the call, and can fail by a few
  milliseconds on a loaded machine (row 524).

## v2.26.1 — the fleet says what is so

**v2.26.1** ships all 10 of its spec's tasks, merged in run-20261114-084504-0000000000005254. Every task passed
build, lint, evidence and scope, its acceptance criteria, a review by a model from another vendor and the full test suite.
Six of the ten are fixes a second seat wrote and tested against the built 2.26.0 command; this version puts them through
the gates one at a time. The gates changed two of them. Review rounds on the writer slice fixed four alias cases the
original got wrong. And a reviewer found, by running it, that the "question shown to its last word" fix still cut the
question at 80×24; the fix that shipped reserves the selected item's own rows.

- **`tickmarkr fleet` no longer drops an answer.**
  - `fleet --json` beside `--yes`, `--set` or `--save` exits 1 and writes nothing: "--json prints the screen and changes
    nothing — it does not go with --yes, --set or --save". In 2.26.0 it printed the screen, exited 0 and saved nothing
    (queue row 468).
  - `--help` says what a script must do. A repeated `--yes <id> --save` exits 1, because the item is gone after the
    first save; a script reads `--json` first and answers only an id that is listed (row 474; FLEET.md, "From a
    script").
  - `--set` reads a line's name in any case and with spaces around it. A bare model name is answered with the one key
    it can mean; it is still refused, never guessed. An empty `--yes` id is "an id is missing after --yes".
    `--set mode=<the mode it has>` says "mode is already <mode>" (rows 472, 451).
- **The screen says what is so.**
  - A refused save is headed "REFUSED: nothing can be saved", and the reason under it says why. A config that loads is
    no longer told it would not load (row 469).
  - On the home view the selected item's question is shown to its last word, up to three rows at 80 columns, whenever
    the terminal can hold it; where it cannot, the cut is marked " …" (row 467).
  - A config that does not load shows each problem on its own rows with its path beside it: six shown, the rest
    counted. A YAML error keeps its sentence with the line and column (row 470).
  - A config file that is there and cannot be read is named by its path and the cause: "it is a directory, not a file",
    "this user has no permission to read it". `--json` answers `{ ok: false, error, in: [path] }` and exits 1 (row 471).
  - A config file whose root is a list or a single value is refused in words that name the layer: "The user config
    holds a list, not settings: write it as `key: value` lines". The fleet commands and `doctor` say so, from the
    loader they share, where 2.26.0 printed fifteen "received undefined" problems (row 458).
- **The items say what is so.**
  - A CLI that is signed out is one item for the CLI, however many of its models the team names (row 451).
  - A key under `routing.map` or `routing.floors` that names no shape is an item. It says the key does nothing and
    names the nearest shape when one is at most two letters away; otherwise it lists the shapes (row 453).
  - An id its CLI no longer serves is no longer "remove the id … you get +1 frontier vendor". While the CLI still lists
    the id, the item says to probe again. When the CLI does not list it either, the entry joins the tidy item, counted
    apart from the entries that merely do nothing (rows 454, 473).
  - Two keys on one CLI with one name are each shown as their key (row 450).
  - "Last run: … hit its limit and no other model could take over. Add … as fallbacks?" is asked only while the shape's
    pool holds no other working model at the floor. It no longer comes back after its yes each time one more model
    qualifies (row 455).
- **A save keeps the form of the file it found** (row 452). An untouched line keeps its bytes in a file whose lines all
  end CR LF, that starts with a byte-order mark, that has a tab before a comment, a four-space indent, list items at
  their key's indent, padded flow lists, or lines over 80 columns. A `%YAML 1.1` file reads back what was saved. A file
  that is only a document marker, a directive or comments is written to. An alias whose anchor an edit releases is
  written as a copy that keeps the alias's comment. Both writers (the screen and `fleet --edit`) share the one keeper.
  FLEET.md's "What a save keeps" lists every rewrite of an untouched line the writer still makes; none changes what
  the file means or drops a comment's text.
- **After an upgrade, the first probe dates a model the earlier record did not list** (row 461). 2.26.0's first probe
  recorded every model already listed as known, so a model that arrived since your last probe on 2.25.0 was not
  offered as new. From 2.26.1 the first probe compares with the record the earlier version left.
  - A probe run on 2.26.0 already recorded every model as known, and 2.26.1 cannot recover those arrivals. Add such a
    model by hand: `tickmarkr fleet --set <line>=<models> --save`, or `e` on the line.
- **Inside Rex, tickmarkr says it runs headless** (row 391). Rex has no driver yet. Where `run`, `plan`, `doctor` and
  `init` were silent, they now say so: the driver line reads "auto → subprocess (Rex detected, no Rex driver: running
  headless)", and doctor's host row reads "Rex detected, no Rex driver: running headless on the subprocess driver, with
  no daemon board". Detection reads the environment only and changes no behaviour.
- **FLEET.md** states what a save keeps after this version, and how a script answers the fleet.
- Two of the repository's own tests that ran near their time limits are split into their independent parts, with every
  assertion kept and no limit raised (rows 459, 475).

Known limits:
- A save writes one style a file and can still rewrite an untouched line in small ways: the minority indent or flow
  padding, an aligned value, trailing spaces and runs of blank lines, a comment that sits on a key's line, on the `---`
  line or continues under an implicit null, a flow list or map written over several lines, numbers in unusual
  spellings. FLEET.md lists them all, and the review shows every such line before a save. Queue row 452.
- Two of those rewrites deserve a warning. An escape the file used for a character that does not print (`\u200B`,
  `\u202E`, `\x7f`) is written back as the character itself, and a double-quoted value of 40 characters or more that
  holds `\n` is written over several lines. The value is unchanged in both cases (row 494).
- On the home view, when the items shown fill the rows exactly, the "… N more below" line can be missing; in a
  terminal under ten rows a selected item's question can fall off the screen unmarked (row 492).
- `tickmarkr resume` inside Rex does not yet journal the "Rex detected" line (row 481).
- `plan`, `fleet --print` and `fleet --pick` still answer a config that does not load with "invalid overlay" and the
  schema's own words (row 479). A file holding two YAML documents is answered with the YAML library's advice (row 476).
- `doctor` and `plan` are silent about a key that names no shape; only the fleet screen says it (row 477).
- The last-run item can name a shape or a model its yes does not change (row 480).
- In the screen, text that arrives in the terminal all at once (a paste, or a message another program types) is read
  as key presses (row 483). With Caps Lock on, or on a keyboard layout without Latin letters, the keys do nothing and
  the screen does not say why (row 487).

Also known, found while this version was built, and not new in it:
- Stopping a run with SIGTERM can leave its test job and its judge and review seats running; look for them before
  resuming (row 490).
- A task repaired by models of three vendors can be left with no reviewer the rules allow; the park names releases
  that cannot supply one. Add a frontier model of another vendor to the config, then `tickmarkr resume` (row 489).
- A review still working at `review.timeoutMs` (15 minutes by default) is ended and recorded as "truncated". Raise
  `review.timeoutMs` for a slow reviewer; the running daemon reads the config once, so resume after the change (row 491).
- On the Herdr app, one empty answer from its status command can fail a task whose review is running;
  `tickmarkr approve <run> <task> --recheck` re-gates it, and `--driver subprocess` avoids it (row 460).

## v2.26.0 — the fleet is one screen

**v2.26.0** ships all 13 of its spec's tasks, merged in run-20261112-110617-0000000000004419. Every task passed
build, lint, evidence and scope, its acceptance criteria, a review by a model from another vendor and the full test suite.
The spec was amended three times while the run worked; two of the amendments added a task.

- **The Artificial Analysis key now stays out of every agent CLI tickmarkr starts.**
  - **A correction to 2.24.0.** Its notes said the key never reaches an agent child. In 2.24.0 and 2.25.0 that was not
    true for every launch:
    - `doctor` and `init` started each vendor's CLI with the key in its environment, for its version, help and
      model-list probes;
    - so did the probes behind `plan`, `verify` and a strict run when no probe record existed;
    - an agent started in an Orca terminal kept the key;
    - a command typed later into a worker's or seat's terminal kept it too.

    If you set the key in your environment, rotate it.
  - Every launch of a vendor CLI now runs without the key: the version, help and model-list probes, the stated-identity
    turn and the codex sandbox probe; the login-shell resolver; the worker dispatch script and its interactive launch
    line; and the judge, review, scope and consult scripts. The seal
    travels with each command, so it holds in any terminal host, including Orca and an adopted terminal.
  - tickmarkr's own process keeps the key for the catalog refresh. Your build, test and lint commands are unchanged.
- **`tickmarkr fleet` is one screen.**
  - **YOUR TEAM** shows who takes each shape of work, the seven gates in order (the judge for acceptance, a reviewer
    from another vendor), and the consult. Each line ends in `ok` or says what is wrong.
  - **NEEDS YOU** lists what to answer, one item at a time:
    - `y` and `n` answer an item;
    - `n` means "not until something changes";
    - `u` undoes an answer;
    - `d` shows the details;
    - `r` probes again;
    - `e` changes a line by hand: its models in order, the pool's mode, a shape's floor, the routing mode, the deny lists.
  - Every line that reads wrong has an item. The item names the actual cause and what to do about it: the CLI to
    install, the model that did not answer, the deny rule or the allowlist that keeps a model out, a floor, or the
    shapes' own item.
  - Nothing is saved until you see the review. It shows every line the save will change, with its +N −M count, and
    says when the file is your user config, which every repository on the machine reads.
  - A floor set apart from the routing mode is marked ("ok, floor cheap"), and the review says "the floor moved".
  - A new model one benchmark places above cheap is offered at that tier, and the item says it rests on one benchmark
    of two.
  - Without a terminal, `fleet` prints the same screen as text. `--json` lists the team, the items and the lines.
    `--yes <id> --save` and `--set <line>=<models> --save` answer from a script, after the same review.
  - `--pick`, `--print` and `--why` keep their 2.25.0 behaviour. The 2.24.0 model editor is still there as
    `fleet --edit`. `init` now ends on this screen. `doctor`'s output is unchanged.
- **A save proves what it writes, or writes nothing.**
  - Fleet makes a closed set of edits:
    - a shape's pool;
    - the judge;
    - review's and the consult's preference lists;
    - the deny lists and the allowlist;
    - the routing mode;
    - a shape's floor;
    - a model's tier or vendor.

    Anything else is refused by name.
  - A save goes through only when both config files still load and their merged settings change exactly where the
    answers say. Otherwise it is refused, naming the file and the setting, and nothing is written.
  - A YAML merge key (`<<`) on the edited path is refused, with the 2.24.0 editor's own words. So is a list holding an
    alias, a nested item or two equal entries.
  - An edit beneath a `null` in a layer is written to that layer. It no longer replaces a list in your user config that
    the repository masks (queue row 456).
  - A config file that is a symbolic link is written through the link (row 443). A link that points to nothing is
    refused.
  - A config that does not load names the file the error is in: yours, the repository's, the main checkout's in a
    linked worktree, or both. The path is shown whole.
  - The last line after you quit names the file or files that were written, and no other.

Known limits:
- The config writer (shared with the 2.24.0 editor) can rewrite untouched lines in some file forms:
  - CR LF line endings;
  - a byte-order mark;
  - a tab before a comment;
  - four-space indent;
  - values over 80 columns;
  - padded flow lists or maps;
  - list items at their key's indent;
  - an alias (`*name`) of an item in a list that is edited: it is written as a copy, without its comment.

  The review shows every such line before a save. In a file that starts with a `%YAML 1.1` directive, `fleet --edit`
  can save a new setting that reads back as empty; the one screen refuses that edit. Queue row 452.
- If an agent CLI's shell cannot run `env` or `grep`, the key seal refuses to start the agent. The caller then waits
  for its stall or timeout handling and reports a generic reason (row 449), and `doctor` says "not installed" for that
  CLI (row 447). It fails closed: no agent starts with the key.
- Nothing re-checks a model placed on one benchmark when the second benchmark lists it later (row 440).

## v2.25.0 — a run finishes what it starts

**v2.25.0** ships all 19 of its spec's tasks, all merged in run-20261110-182027-0000000000003405. Every task
passed build, lint, evidence and scope, its acceptance criteria, a review by a model from another vendor and the full
test suite. The spec was amended ten times while the run worked. Each
amendment closed a rule that a review had shown to be open, and two added a task: the endpoint line's credential check,
and the rule that keeps a red recheck parked across a restart.

- **A dead review endpoint no longer stalls a run.**
  - A review or judge seat whose stream only reports that it is reconnecting now fails fast as a transport failure. It
    used to sit until the seat timed out.
  - A transport failure counts against the seat for that task's gate round only. It never retires the seat for the
    rest of the run, live or after a resume.
  - `tickmarkr doctor` probes each adapter's configured provider endpoint (the Claude base URL, the codex model
    provider's base URL) with one bounded connect and names a dead one. `run` and `resume` print the same line before
    dispatch, journal it, and still start.
  - The endpoint line never shows a base URL that carries the gateway credential. It prints a withheld line instead.
  - A recheck with review re-probes each retired review seat and readmits one only when its endpoint and its model
    both answer.
  - A codex review or judge seat can run the task's test suite. The seat is granted exactly the test runner's own
    temporary directory, and nothing wider.
- **A park that no reviewer can reach can still be released.**
  - When no review seat could give a verdict, and the candidate already has a passed full test run and every other
    gate green, `tickmarkr approve --waive` merges it and records the review as owed. Without that proof the waive is
    refused and names what is missing. Help, the README and the skills describe it.
    Known limit: in a repository with no build or lint command the waive is refused, because a gate skipped for lack
    of a command is not counted as passed. The plain approve and the recheck still work there.
  - `tickmarkr approve --ruling <text>` records a ruling apart from the reason. It may be repeated. Rulings reach the
    task's later review briefs and a `verify` bound to the run, word for word.
  - Every `verify` carries the spec's out-of-scope list.
- **Changing the spec while a run is parked.**
  - `tickmarkr resume --graph-changed` keeps an open park whose own task definition did not change. The task stays
    parked for your decision and is not dispatched again.
  - A scope grant on a task whose definition or files changed now lapses with one journal row. It used to refuse the
    resume every time.
  - Compile and `approve --files` refuse two unordered tasks whose glob patterns can name the same file, and name it.
  - All of a task's approved scope grants now count as one slot against the acceptance × files bound, whatever their
    number of paths. A two-file grant on a task near the bound is no longer refused.
  - `approve --files` keeps a brace glob whole: `--files 'tests/cli/{doctor,vendor-truth}.test.ts'` is one pattern.
    A value whose braces or commas the glob matcher reads differently is refused, naming the value. A file whose name
    holds a brace or a comma cannot be named exactly; put `?` in its place.
  - A diff-cap park on a task that holds a grant names the one remedy that works: raise `gates.diffCap`, then
    `approve --recheck`.
- **A red recheck waits for you.**
  - A red operator recheck now parks on its first red gate and prints the command that reopens it. It no longer
    spends a repair dispatch you did not ask for. `approve --recheck --on-red repair` asks for the repair.
  - That park holds across a daemon restart and a regate: an interrupted recheck resumes into the same park and
    never dispatches a worker before your next decision.
- **Smaller fixes.**
  - A worker's refusal written in the repair prompt's own form is recognised, and only its path list is read.
  - If posting the run-end message fails after a crash, the failure is printed beside the crash and never replaces it.
  - A stray directory at a task's worktree path is moved aside and the worktree add is retried once. If that fails
    the task parks as an infrastructure park with a recovery command; it is never marked failed.
  - A failed worktree add restores the branch's previous head, and the park names the ref that holds it.
  - Preserving a worktree refuses in a directory that is not a registered worktree.
  - A git check that fails is never read as "no": the task parks as an infrastructure park naming the path and the
    failed check, and nothing in the directory is deleted, moved or recreated. Uncommitted work stays.
  - For maintainers: `scripts/verify-export.sh --onto <mirror>` refuses an unclean mirror before the proof suite
    starts.
  - Tests: two tests that failed only on loaded CI runners are fixed. The repository-tree lint test has an explicit
    timeout, and the dead-worker test checks the park itself instead of counting polls.

## v2.24.0 — picks tell the truth

**v2.24.0** ships 25 of its spec's 31 tasks. Twenty-two merged in run-20261108-153320-0000000000002493, two of them
carried in from run-20261108-125547-0000000000002405, which ended not green on rows 395–397; those rows ship in this
release. Two more were verified by hand with the same gates after their in-run review seat was lost to a local proxy
outage, and one merged in run-20261110-065138-0000000000000043. Every task that ships passed build, lint, evidence and
scope, its acceptance criteria, a review by a model from another vendor and the full test suite. Six tasks do not ship and
move to a later release: the identity probe that admits a discovered proxy model, routing and journaling of admitted models, the
doctor warning for a key in the environment, and the run-end copy of the run folder, which was removed after its review
stayed red.

- **Fleet pick and plan tell you what a run would choose.**
  - One seat resolver now picks the judge, the review seat and the consult seat for both `tickmarkr fleet --pick` and a run.
  - `fleet --pick judge|review` needs `--author <adapter:model>`. Without it the command exits 2 and prints nothing on
    stdout.
  - The pick receipt names every channel it skipped and the doctor cache's age. A stale cache produces a warning, not a
    refusal. Stdout is still exactly one JSON object.
  - `tickmarkr plan` prints the seat pools.
  - A consult reroute that has no other eligible channel is journaled and says so. It never silently reuses the same seat.
  - The overseer skill seats an independent reviewer with `--author` and stops on any refusal.
- **Doctor names the real fault.**
  - A failed model probe records `launch-fault` or `timeout` instead of reading as signed out. A failed Kimi turn no
    longer flips the adapter's sign-in.
  - Doctor and the fleet editor flag a `prefer` entry that names a dead channel.
  - `doctor.json` lists each adapter's model verdicts in the configured model order. Two doctor runs with the same
    results now write the same file; before, the order followed whichever probe finished first.
- **Model proxies behind the Claude base URL.** When `ANTHROPIC_BASE_URL` points at a model proxy, doctor:
  - detects the proxy, lists its models and reports listing failures by type;
  - records each claude-code model under its true vendor.

  pi can carry the proxy's non-Anthropic models through a shipped extension. A model that doctor only discovered on the
  proxy is listed and never routed in this release; admission by identity probe comes in 2.25.0.
- **Benchmark tiers for new models.**
  - Doctor reads Terminal-Bench evidence, where every row needs its measuring agent.
  - A model with no tier gets one from the standing bands on both benchmarks. An existing tier is never touched.
  - A missing or stale score gives a provisional cheap tier that names the missing leg.
- **The Artificial Analysis key.**
  - The key is read from `ARTIFICIAL_ANALYSIS_API_KEY`, then from the macOS Keychain.
  - Interactive `doctor` and `init` ask for a missing key once, with hidden input. A skip is remembered per workspace;
    `doctor --ask-keys` asks again. A yes saves the key to the Keychain and re-reads it to confirm.
  - The key never reaches an agent child, argv or any output. A run drops the key from its own environment at start and
    warns when it was set.
- **The board tells the truth.**
  - It reads only the session's own project.
  - It flags a run older than the newest release, says when no run is live and how long ago a run ended, and names an
    oracles-only judge.
  - It never auto-opens inside a tickmarkr seat or a task worktree. `/tickmarkr-board` still opens it by hand.
  - A run that cannot finish reads "cannot finish" and names its stopped roots, with one needs-you entry per stop.
  - A dependent of a failed or parked task reads blocked, matching the run-end classification.
  - Each run-wide exclusion gets one line, and each failure reason is shown once and whole.
  - The board measures what it draws against the host's four size bounds. Over budget it collapses merged tasks, then
    leaves the last tasks out behind one "more tasks" line, so the largest run still draws.
- **Runs recover instead of failing.**
  - A harvested no-trailer window counts toward demotion unless its gate round ends all green.
  - An exclusion that empties a task's floor pool parks the task with its verbs instead of failing it.
    `tickmarkr resume <runId> --readmit <adapter:model>` readmits the channel.

## v2.23.0 — the run does not deadlock its own seats or re-park a split task

**v2.23.0** was delivered by one tickmarkr run of three tasks (run-20261107-234110-0000000000002209) plus a verified
tests-only hand leg. Every task passed build, lint, evidence and scope, its acceptance criteria, a review by a model from
another vendor and the full test suite before it merged, and the run's tip verify passed.

- **A tickmarkr seat's wait returns at once.** `tickmarkr wait` run inside a seat tickmarkr launched (a judge, a reviewer,
  a consult or a scope draft) exits with code 8 and one plain line, or one JSON object under `--json`, instead of waiting
  on the run that launched it and waking it again. An operator session still waits as before. The scope drafting launch
  now carries the seat marker on its headless and pane paths, as judge and review seats already did; workers stay unmarked.
- **A graph-changed resume releases a parked task whose definition changed.** After you split or amend a parked task and
  recompile, `tickmarkr resume <runId> --graph-changed` ends that park and starts the task as a new engagement with reset
  round counters: a task with committed work is re-gated at its head with no worker, and one with no commits gets a fresh
  worker. Both semantic gates run fresh, whatever older waiver exists. The task's work is read from the repository's own
  refs, so a missing or damaged task checkout never counts as "no work". A human-gate park whose definition still sets the
  gate, and an attempt-cap park, keep their park and say which decision they need; turning a task's human gate off and
  resuming still dispatches it. The output names which stop path you are on, and `tickmarkr resume --help` describes it.
- **Test reliability (hand leg):** the beat-residuals test reads each file once and treats a missing file as absent, and
  the identity-pair test starts its two daemons concurrently.

## v2.22.0 — the run tells the truth about tests and owed checks

**v2.22.0** was delivered by one tickmarkr run of four tasks (run-20261106-053243-0000000000001724) plus a verified fix leg.
Every task passed build, lint, evidence and scope, its acceptance criteria, a review by a model from another vendor and
the full test suite before it merged, and the run's tip verify passed. The fix leg and the run were verified together, as
one tree, before release.

- **An interrupted test red is inconclusive.** When a test run is cut off (a timeout, a kill or a crash mid-suite), its
  red no longer counts as a failure the worker caused. It gets one fresh execution with no worker repair, and it does
  not count toward the repeated-failure limit.
- **A fresh test run, once required, stays required until it actually runs.** A cached result, a replayed journal row,
  an approval or a semantic park can no longer satisfy it. When a task parks, the message says truthfully whether the
  test ran or a result was reused, and from which attempt.
- **`tickmarkr verify --supersede` closes one owed check with a later fix.** When a waived finding was fixed later, a
  green independent verify whose range contains the owed range can close that check. It needs `--record`, `--task`,
  `--base` and `--author`, uses the task's own criteria and scope, and requires a reviewer from a different vendor than
  both the original authors and the fixer. Status shows how the check was closed.
- **Security: `tickmarkr verify --base` no longer passes the ref through a shell unquoted.** A ref containing an
  apostrophe could break out of the quoting and run a command; a valid ref with an apostrophe also failed as unresolvable.
  The value is now quoted, and a test proves six injection payloads never run.
- **Silent workers and consults are no longer killed while they are working.** A headless worker or consult that prints
  nothing until it finishes was treated as stalled at the silence window even with an open connection to its model.
  It is now held while the connection or CPU shows it is alive, and cut only at the hard deadline. A dirty tree left by a
  worker the daemon killed is no longer charged to the worker. A worker that has printed its completion line goes to the
  gates: it is no longer held to the deadline or re-routed because its final output mentions a quota or rate limit.
- **Detached supervision beats survive closing the terminal that started them** on the Herdr app: they no longer inherit
  that terminal's `HC_SCOPE`.
- **The Artificial Analysis catalog works again.** Its old endpoint was retired (HTTP 410); `tickmarkr doctor
  --refresh-catalog` now uses the free V2 endpoint, and a refused or retired response explains itself without printing
  your API key.
- **Herdr app fixes:** omp reviewers in pane mode are no longer dropped as silent; an unreadable or truncated pane read
  is retried and then parks as infrastructure instead of failing the task; the skills' seat recipe uses valid `hc`
  names and labels each tab with `herdr-app do tab.rename`; the overseer skill opens every tab in its own verified
  space, never in the space you are looking at.
- **The skills and the command reference explain closing a waived finding that was fixed later**, with
  `verify --supersede`, alongside the existing discharge guidance.

## v2.21.0 — faster verification, and a run board that tells the truth

**v2.21.0** was delivered by two tickmarkr runs: one task for faster verification (run-20261105-152309-0000000000001499)
and three tasks for the run board (run-20261105-213929-0000000000001601). Every task passed build, lint, evidence and scope, its acceptance
criteria, a review by a model from another vendor and the full test suite before it merged, and each run's tip verify
passed.

- **`tickmarkr verify` no longer runs the merge-base test suite for a Vitest repository.** It used to run the base
  commit's full suite first, to measure a time limit for the candidate's suite; on this repository that cost 30–37
  minutes per verify, green or red. The limit now comes from an earlier measurement on the same machine and runner, or
  a safe default with no measurement, and a candidate killed at its limit raises the limit for the next verify. A
  cached base capture, a supplied `--baseline` and non-Vitest test commands work as before.
- **The run board reads a resumed run as live.** After a run ended and was resumed, `tickmarkr board --json` still
  reported the first end (its parked tasks, end time and elapsed time) while the run was working again, so the
  Claude Code board could show a running task as parked. A resume now reopens the run until its next end.
- **A board that has stopped refreshing says so.** The board reads a new snapshot every 5 seconds. When no new snapshot
  has arrived for 30 seconds, it shows `STALE` with the time of its last read instead of `LIVE`, and its clocks stop,
  instead of advancing old state as if it were current.
- **The board keeps polling, and `/tickmarkr-board` recovers it.** A failed folder check no longer stops polling for
  the rest of the session. A read that never finishes is replaced after a minute. The command starts a fresh read and
  restarts polling if it had stopped. Only the newest read updates the board or its status line.

## v2.20.1 — Codex launches again

**v2.20.1** fixes one defect in 2.20.0. 2.20.0 added Codex's `--no-daemon` option after `exec`, where the Codex CLI does
not accept it (`error: unexpected argument '--no-daemon' found`). Every headless Codex call failed at launch: workers,
acceptance judges, reviews and consults. A run whose cross-vendor reviewer was Codex parked as an infrastructure failure.

- **Codex headless commands put `--no-daemon` before `exec`** (`codex --no-daemon exec …`), where the CLI accepts it;
  the interactive form keeps it as before. Codex still runs without the shared background server on every host.
- **A new check keeps each Codex flag where Codex parses it.** Every flag of each Codex command is checked against the
  captured help text of the Codex command that reads it (`codex --help` before `exec`, `codex exec --help` after), so an
  option in the wrong place fails the test suite instead of a user's run.

The fix passed cross-vendor review and its acceptance criteria, its review ran through the fixed Codex launch itself,
and the full test suite passed on the release tree locally and in public CI on Linux and macOS.

## v2.20.0 — tickmarkr runs inside the Herdr app

**v2.20.0** was delivered by one tickmarkr run of eight tasks (run-20261104-093422-0000000000000814) and a set of hand
fixes verified by `tickmarkr verify`. Every task passed build, lint, evidence and scope, its acceptance criteria and the
full test suite before it merged. Seven tasks were reviewed by a model from another vendor. The eighth, the private
real-core smoke test, had both vendors among its authors after a repair escalation, so no eligible reviewer was left;
that review was waived on executed evidence and stays recorded as an owed check.

Before release, the built CLI ran real two-task runs inside the Herdr app. That live proof found five defects that the
run's tests and fakes could not see, and all are fixed here:
- terminal addresses past `t19` (the core counts `t19`, `t1b`, … `t1z`, `t20`) were refused, so workers failed to start
  once a core had handed out nineteen terminals;
- a history read of a full-screen app, which the Herdr app now answers as `stitched`, was treated as unreadable;
- the run board's close failed at run end, because the window drops a finished terminal's pane before tickmarkr closes it;
- terminals did not get the daemon's `PATH`, so an agent CLI installed in a shell-profile directory was "command not
  found" inside them;
- Grok reviews in visible panes were retired after 30 seconds of silence while Grok was still reasoning (this affected
  every pane host, not only the Herdr app).

The run's own tip verification had also gone red, on a test fake that wrote its state file without an atomic rename;
that fake is fixed too. Public CI then found that the private smoke test read Linux's `lsof` output wrongly; that test is
fixed as well. Every hand fix passed cross-vendor review and its acceptance criteria, and the full test suite passed on the
final release tree, locally and in public CI on Linux and macOS. The final live run went green: both tasks merged on the
first pass, reviewed, with the tip verified and every terminal cleaned up.

- **The Herdr app is a first-class host.** A run launched inside the Herdr app (an `hc` terminal) is detected
  automatically and runs its workers as visible interactive terminals in task tabs, instead of invisible background
  processes.
  - `driver: auto` now picks herdr, then the Herdr app, then Orca, from host markers, else the subprocess driver.
    `driver: herdr-app` selects it explicitly. Classic herdr keeps working as before.
  - Before any run state exists, the run checks that the Herdr app core answers. An unreachable core stops the
    launch; it never falls back to background workers.
  - Workers get their own terminal scope. A scope inherited from the launching terminal is removed for every
    child, and the run writes one warning line (without the token) when it was launched with one. The shipped
    skills show the scope-cleared detached launch.
  - Finished workers are drained from the screen even when their history is incomplete, task tabs keep each
    terminal bound to its checkout across a resume, and teardown closes only terminals the run owns.
- **The run board opens beside the launcher.** In the Herdr app the run board splits to the right of the terminal
  that launched the run, is labelled and verified before use, and closes when the run ends. A resumed run never
  stacks a second board over a surviving one.
- **`doctor` and `init` tell the same truth about the host.** They probe the Herdr app only when it is the selected
  host. An `hc` install you are not using never starts a core and never makes them report the subprocess driver.
- **Codex workers stay contained on every host.** Codex headless and interactive commands now carry `--no-daemon`.
- **Claude Code's workspace-trust prompt is answered with the selected option verified.** tickmarkr reads the
  bottom-anchored selection back before pressing Enter, and a refused check never submits.
- **The Claude Code board opens itself only for a live run.** The plugin's board no longer opens for a run that has
  already ended. It opens once per run in a session, keeps polling while closed, and `/tickmarkr-board` still opens
  it on demand.
- **The overseer, loop and auto skills use `hc` in the Herdr app.** They spawn two visible tiers, confirm every
  delivery, wait on addressed terminals, launch `run` and `resume` with the inherited scope cleared, and tear down only
  what they started. The classic herdr, Orca and plain-host recipes are unchanged.
- **A private real-core smoke test** (`TICKMARKR_E2E=1`) proves the driver against a real Herdr app core in a private
  session, without tokens and without touching your window.
- **`tickmarkr init`'s environment list** no longer repeats the "anywhere" row's sentence.

## v2.19.0 — the run board opens itself beside the chat

**v2.19.0** was delivered by one tickmarkr run of five tasks (run-20261102-100040-0000000000000576) and one hand fix
verified by `tickmarkr verify`. Every task passed build, lint, evidence and scope, its acceptance criteria and the full test suite before it merged, and
the run's tip passed a fresh full verification. Each task was reviewed by a model from another vendor. One review finding
on the summarizer port, a timestamp offset form, was waived during the run. It was then fixed in the hand fix, which
passed its own full verification and cross-vendor review.

- **A run board in the Claude Code plugin.** The plugin's pane is now a full board for the newest run. It shows:
  - each task's attempt history, in the form worker → checks → acceptance and review, with the reason for any red;
  - what each task is doing now, and for how long, against the typical times of the repository's earlier runs;
  - tokens per task;
  - a critical-path ETA for a clean pass and for one repair round per task;
  - a needs-you list whose Copy button copies the exact `tickmarkr approve` command;
  - an optional release card.

  The head names the spec the run is building, for example `v2.19.0-run-board · #576`. Every string from a journal
  or release log is shown with its control characters escaped.
- **It opens itself.** An interactive Claude Code session whose folder holds a `.tickmarkr` directory opens the board
  beside the chat, without taking focus and without delaying your first prompt.
  - It refreshes every five seconds, and stops when the folder's `.tickmarkr` goes away.
  - A terminal narrower than 144 columns may keep the pane closed; the status line then points at `/tickmarkr-board`,
    which opens it anywhere.
- **`tickmarkr board --json`** prints the board snapshot as exactly one JSON line (wire version 1). It reads the
  newest run across the repository's checkouts and git worktrees, plus any `--root` folders, and takes the release
  card from `--release` folders. It reads files only and never runs git or any other process.
- **The ETA is honest about history.** Typical times come from the newest earlier runs across the repository's
  checkouts and worktrees, so a run in a fresh worktree still gets one. With no earlier run anywhere, the board shows
  no ETA rather than a guess.
- **Settings:**
  - `stateRoots` adds run folders to read;
  - `releaseRoots` adds the release card, and is empty by default;
  - `marks` draws harness logos from the Devicons font in place of plain glyphs, and needs Claude Code 2.1.271 or
    later.

## v2.18.0 — `tickmarkr init` tells you whether you are ready

**v2.18.0** was delivered by one tickmarkr run of four tasks (run-20261102-040923-0000000000000427). Every task passed build, lint, evidence and
scope, its acceptance criteria, a cross-vendor review and the full test suite before it merged.

- **init ends with a short readiness card instead of the full doctor report.** Without an interactive terminal, or with
  `--yes`, `init` used to print the whole capability matrix, every attention note and the model-classification overlay.
  In a fresh repository that was close to 300 lines, with the next step at the very end. Now it prints a few lines:
  - `ready:` the agent CLIs that pass doctor's capability check (with how many of the installed ones that is), or
    `not ready:` and why;
  - one `not ready:` row per installed CLI that fails the check, with its recorded reason;
  - an `action:` row for each thing you must do: a CLI that is present but unusable, a trust prompt to accept once, a
    judge or consult model that is not installed or has no passing probe, no authenticated worker model at all, a
    protected folder, pane visibility the host cannot honor, or a package manager that does not resolve;
  - a pointer to `tickmarkr doctor`, which still prints everything;
  - then the next step.
  The card is built from the health doctor records in `doctor.json`, never re-derived. Both the fresh-probe and the
  reuse paths show the same verdicts as `tickmarkr doctor`. The interactive wizard is unchanged.
- **One verdict for adapter health.** `doctor` exports the predicate its capability rows use, and init's card uses the
  same one. Previously, init's cached report could mark an installed but unauthenticated CLI as passing while
  `doctor` failed it.
- **Help text no longer cites internal record ids.** A test now sweeps every command's help, every profile help and
  the root help, so they stay out.

## v2.17.0 — the status board tells you what to do next

**v2.17.0** was delivered by one tickmarkr run of three tasks (run-20261101-231717-0000000000000310). Every task passed build, lint, evidence and
scope, its acceptance criteria, a cross-vendor review and the full test suite before it merged.

- **One next action, in words, at the top of the board.** On a terminal, `tickmarkr status` now prints a single line
  right after the run summary that says what to do next, and only when the run's own records support it:
  - a parked task that needs your decision: `next: <task> needs you — <the recorded next action>`;
  - a run still going: `next: follow it live — tickmarkr status --watch`;
  - a finished run whose every task is done and whose tip verification passed:
    `next: review the work on <branch> and merge it yourself — tickmarkr never merges to main`.
  Nothing is inferred. A failed or unrecorded tip verification, a resume after the last run end, or a run end with no
  recorded branch gives no merge advice.
- **Quiet supervision stays quiet.** The supervision legend appears only when a tier is armed, stale or unreadable, or
  owes a clear. A run with no supervision no longer prints a row of `ABSENT`.
- **Only recorded evidence under each task.** A merged task shows just its row. Under any other task, the evidence row
  lists only what was recorded: phase, last evidence, who is responsible, the blocker, the next action, and
  `needs your decision`. It no longer prints placeholders like `responsible unrecorded` or `human-decision no`.
- **Nothing that parses status changes.** The plain print (non-TTY or `NO_COLOR`), `--oneline`, `--json` and
  `--watch --events` are byte-identical to 2.16.0, so skills, watchers and scripts read what they read before.

## v2.16.0 — `tickmarkr start`: describe what you want in one sentence and get a drafted, compiled and routed plan

**v2.16.0** was delivered by one tickmarkr run of three tasks and one verified fix. Every task passed build, lint, evidence and
scope, its acceptance criteria, a cross-vendor review and the full test suite before it merged. The fix passed the same
battery through `tickmarkr verify`.

- **New command: `tickmarkr start "<what you want built>"`.** It turns one sentence into a plan you can run.
  - It writes the sentence as an intent under `specs/`.
  - It drafts a native spec from that intent through the existing `scope` command, which keeps its disclosed confirmation:
    you are asked at a terminal, or you pass `--yes`.
  - It compiles the spec and routes every task.
  - It ends with a short card instead of the full routing table. The card lists each task by title, the agent that will
    build it, its reviewer, and how many acceptance checks it must pass, then the next step: `tickmarkr run`.
  - A task that cannot route is named with the reason, and the card says the plan is not ready.
  - `tickmarkr plan` still shows the full routing detail.
- **A new repository starts from a sentence.** In a repository with no specs, `tickmarkr init` now ends by pointing at
  `tickmarkr start`. The README Quickstart leads with it too. Editing the scaffolded `tickmarkr.spec.md` and running
  `compile`, `plan` and `run` still works exactly as before.
- **`plan` hands its routing to callers as data.** `plan` accepts an optional per-task callback that gets each task's
  routed worker, judge and reviewer, or the reason the task cannot route. Its printed output is unchanged byte for byte.
  `start` builds its card from this data, never by parsing `plan`'s text.
- **Fix: `scope` drafting through a visible pane works.** When the drafting seat ran through a driver, `scope` read the
  seat's whole terminal transcript, starting at the prompt echoed back in it, and never removed the run's exit trailer.
  As a result, a codex draft could never parse. `scope` now reads the model's final answer. The drafting prompt also
  states the exact task-block format the compiler accepts, with a complete example that is tested against the real
  validator. Three live `start` runs that failed before this fix now each produce a compiled, routed plan in under
  45 seconds.

## v2.15.0 — public CI runs as four duration-balanced shards per OS: about an hour instead of about three

**v2.15.0** is a hand delivery in six commits (queue rows 6, 320 and 321). Every commit is covered by a green
`tickmarkr verify`: build, lint, evidence, scope, its acceptance criteria, a cross-vendor review and the full suite.

- **Public CI is sharded.** Each OS runs the suite as four shards balanced by recorded file durations, plus one single-fork
  job. An aggregate job per OS merges the shard reports and decides the coverage floors. On one commit, the sharded run
  finished in 57 minutes, while the serial run took 2 h 25 min on Linux and more than 3 h on macOS.
- **Merged coverage stays honest.** Vitest and `@vitest/coverage-v8` are pinned at exactly 3.2.7, and V8 coverage is
  remapped through the AST. Default remapping credited phantom branch hits once shard reports merged, so a branch floor
  could pass sharded and fail serial. A serial run and a sharded run of one commit now agree on every file's test verdict,
  every coverable count and every floor percentage. Covered counts in a few timer-driven files still vary by one to four
  between runs, and they vary the same way between two serial runs of the same tree.
- **The overseer's CI grader reads the sharded form.** `skills/tickmarkr-overseer/scripts/grade-ci.sh` grades the twelve
  jobs one by one from each OS's proof groups.
  - It reads RED when a file is in no shard, is in two shards, or is missing from a merge.
  - It reads UNREADABLE when a job is absent.
- **Test-only:** the hang-budget tests land their injected clock jump between two of the gate's clock reads, so a busy runner
  can no longer hide the jump from the gate (queue row 320).

## v2.14.0 — gateway vendor truth: behind a model-remapping gateway, a Claude Code seat reviews or judges only when its vendor is declared or observed

**v2.14.0** comes from one `tickmarkr run`, run-20261031-110921-0000000000000070. Both tasks passed build, lint, evidence, scope,
their acceptance criteria, a cross-vendor review and the full suite.

- **A gateway alias no longer reviews its own vendor's work.** When Claude Code runs through a gateway or proxy that remaps
  model names (`ANTHROPIC_BASE_URL` in the environment or in `~/.claude/settings.json`, any host but `api.anthropic.com`),
  a model called `claude-…` may be served by another vendor's model. tickmarkr used to call every claude-code model
  Anthropic, so such an alias could be seated as the "cross-vendor" reviewer or judge of work its own vendor wrote.
  Behind a gateway, a claude-code model's vendor is now:
  - the vendor you declare in `tiers.claude-code.modelOverrides.<model>.vendor`;
  - else Anthropic, when tickmarkr has observed the model answer as an Anthropic model;
  - else unknown.
  A model of unknown vendor still takes worker tasks, but it never reviews and never judges. Without a gateway nothing changes.
- **`tickmarkr plan` says which seats a gateway benched and how to seat them.** One line names the gateway host and every
  claude-code model of unknown vendor, with the declaration that seats one:
  ```yaml
  tiers:
    claude-code:
      modelOverrides:
        claude-opus-5-5:
          vendor: anthropic
  ```
  A fleet whose only second vendor is unknown is no longer counted as able to review across vendors.

## v2.13.0 — tickmarkr cleans up after its own seats: litter its judge and review left no longer parks a green round

**v2.13.0** comes from one `tickmarkr run`, run-20261030-233732-0000000000000001. Its task passed build, lint, evidence, scope,
its acceptance criteria, a cross-vendor review and the full suite.

- **Seat litter is cleared, not charged.** The acceptance and review stage runs oracles and vendor CLIs inside the task worktree.
  Those can leave untracked files behind, for example a user-scope hook's cache. Before this release, the check before the test gate
  recorded that litter as an ordinary test failure. The worker then spent its repair attempts on files it never wrote and the task
  parked. Now, in a worktree tickmarkr created, untracked files outside the committed diff are handled this way:
  - saved on a recovery ref (`refs/tickmarkr/preserved/…`), so nothing is lost;
  - removed one by one;
  - re-checked clean;
  - named in a `worktree-litter-cleared` journal row.
  The test gate then runs the exact committed subject. On a terminal, the run rail shows the row as **litter cleared**.
- **The guard stays fail-closed.** The worktree is still refused as before when any of these holds:
  - a tracked file was modified;
  - an untracked path is in the committed diff;
  - an entry is a directory;
  - the recovery ref cannot be written;
  - the tree is not clean afterwards.
  `tickmarkr verify`, which gates your own checkout, never clears anything.

## v2.12.0 — fleet and doctor tell the truth: honest marks, an editor that reaches what you need, a readable write review, probes you ask for, gateway model lists, real explanations, and the ruled tier band

**v2.12.0** fixes the 21 defects an operator hit narrowing a fleet to five adapters with `tickmarkr fleet` and `tickmarkr doctor`. Its
work comes from one `tickmarkr run`, run-20261030-034241-0000000000004721. Each of its seven tasks passed build, lint, evidence, scope,
its acceptance criteria, a cross-vendor review and the full suite.

- **The fleet editor never shows a channel healthier than its adapter.**
  - A model with no verdict of its own takes its adapter's signed-out state: before, every model of a signed-out adapter showed ✓.
  - The rail mark follows the adapter's computed reach (in, partial, out, signed out), with a one-line legend.
  - An adapter with any channel still in can be set out; only an adapter already out everywhere refuses.
  - Reach messages name the edit as written, for example "added agy to routing.allow.adapters".
- **The fleet editor reaches what you need.**
  - The pane follows the rail cursor, and → focuses it.
  - Enter on Shapes opens the Shapes list, in `fleet` and in `init`'s editor alike; the mode chooser moved to `m`.
  - Enter on a shape edits its pool, and `[` and `]` move the selected member up and down.
  - A model whose probe failed can now be set out, with a warning naming the failed verdict. It still cannot be admitted.
- **The fleet write review is readable, and the write leaves the config consistent.**
  - The review diff shows real hunks: line ranges, up to three context lines, and the YAML path of each hunk.
  - A write removes from each pool every member the same edit disallowed, and the review lists each removal. A pool's last member
    stays, and the review names that shape as exhausted and unroutable.
  - An entry both allowed and denied is named in the review: deny wins, and the allow entry you wrote is kept.
- **A probe is asked for, not sprung.**
  - With a stale cache, `tickmarkr fleet` in a terminal asks first: probe now (with the model count), open with the cached verdicts,
    or quit. A non-interactive run still refuses, as before, and the help says so.
  - `tickmarkr doctor --adapter <id>` and `--model <adapter:model>` probe just that selection (repeatable, even where routing denies
    it) and merge the verdicts into the cache, keeping every other verdict.
  - A plain `doctor` probes only the channels routing can reach plus every review, consult and judge preference; `--all` probes every
    configured model. Kimi's separate check runs only when its model is in scope.
  - The cache age `fleet --pick` and `init` read is the age of the oldest verdict in that scope.
- **Gateway CLIs report their models.**
  - agy's model list is read (`agy models`, tab-separated rows; a 45 s listing budget, every other adapter keeps 15 s), so the
    "no model-list surface" warning is gone for agy.
  - A probe reply naming an unknown model is recorded as such, and doctor prints "<model> is not served by <adapter>".
  - For every adapter whose listing succeeded, doctor prints the configured ids the CLI does not offer and the offered ids not
    configured. A missing binary or a failed listing infers nothing and says the listing was unavailable.
- **The reports explain instead of dumping.**
  - The "routing preference active" line in `doctor` and `plan` groups exclusions by reason ("denied adapter omp: 12", "not in
    routing.allow: 17"); the full list moved under `--models`.
  - Each catalog row in `doctor --models` names its adapter.
  - `tickmarkr fleet --print --why` now explains each shape: the pool or preference source, each member admitted or skipped with
    its reason, the pick, and the rule that chose it.
- **Tier suggestions follow the ruled band.** A model within 10% of the fleet's top score is frontier and within 25% is mid, on the
  Artificial Analysis Intelligence Index first (LiveBench when a model has no AA score). Fewer than three scored models gives no
  benchmark band, and the price-derived fallback applies as before. `doctor --models` flags every configured tier that differs from
  its suggestion; the config is never written.

## v2.11.1 — contained fixes: acp hardening and a launch preflight, a whole-line /compile path, a verify baseline ceiling that scales with the suite, a lock pin npm would keep, Orca's seat-marker clear, and stale text

**v2.11.1** fixes what 2.11.0's pre-release checks and the queue held back (queue rows 297, 298, 300, 290, 293, 294 and 276(g)). Its
work comes from one `tickmarkr run`, run-20261029-090318-0000000000004412. Each of its eight tasks passed build, lint, evidence, scope, its acceptance
criteria, a cross-vendor review and the full suite.

- **`tickmarkr acp` hardening (queue row 297).**
  - The peer caps an incoming frame at 64 MiB, answers an error and carries on, and searches only new text for a line end.
  - An unreadable old journal no longer blocks every launch: only the run being resumed must be readable.
  - Each approval window is announced exactly once.
  - Choosing the default run reads no run graph.
  - A bad runs folder is answered inside /status and /attach.
- **A launch checks first (queue row 297).** `/run` needs a compiled graph, and `/resume` needs the run's journal, before acp creates
  any state or spawns anything. A refused launch in a folder that is not a tickmarkr repository leaves nothing behind.
- **`/compile` takes a spec path with spaces (queue row 298).** The rest of the line is the one path, with one pair of matching quotes
  removed. It is passed as a single argument with no shell; a leading dash or a control character is still refused.
- **Standalone `tickmarkr verify` learns how long the suite takes (queue row 300).**
  - Before, a test baseline capture always stopped at a fixed 30 minutes, so a suite near that length never got a baseline, and each
    retry stopped again.
  - The ceiling now scales from the last recorded run of the same command, never below 30 minutes or above 4 hours.
  - A killed capture keeps its measurement, and verify and the daemon both read it back.
  - A malformed earlier record counts as no measurement.
- **Re-provisioning pins a locked version only when npm itself would keep it (queue row 290).** Before, a manifest range bump without a
  lockfile update quietly installed the old major. A vendored range check, matching semver on every tested pair, decides. Dist-tags keep
  the lock as npm does, and anything outside the supported grammar installs the manifest spec. No new dependency.
- **An Orca worker terminal clears `TICKMARKR_SEAT` (queue row 293),** as herdr's pane seal already does, so an interactive-seed worker
  never inherits a review marker. The adapter's launch line is unchanged.
- **Stale text (queue row 294):** the buffering-reviewer comment no longer names claude-code, and the three run skills drop a dangling
  journal-and-pid line.
- **The admission test checks which tasks start before the first finishes, not their journal order (queue row 276(g)),** which
  concurrency does not guarantee.

- **A lock released while it is being read no longer reads as a live lock (queue row 305).** tickmarkr checked a run lock in two
  steps, stat and then read. When the holder released the lock between them, the read found nothing and the lock was taken as
  unreadable, which tickmarkr treats as live with an unknown owner: a launch could be refused by a lock that had just gone, and
  a run start could ask you to `tickmarkr unlock --garbage` a lock that no longer existed. One open file now answers both steps.
  A lock that exists but cannot be read still refuses, as before. The launch test's stand-in daemon also writes its lock
  atomically, as the real daemon does, and two tests lost timing assumptions a slow macOS CI runner broke.

Post-run checks on the run's tip: the spec's own probe kit, all eight tasks green (two probe instruments corrected, the product
untouched), every acceptance title present exactly once in its owned suite, and the Claude plugin installing from a marketplace.

Declared, still open:
- 2.11.2: every way a review seat ends records and reaps its descendants (queue rows 289, 295 and 301); the host-starved rerun note
  moves out of failure details (291); torn journal tails are separated before an append (297 d); a typed full-suite lease (288); and a
  killed test run's late pool worker no longer holds the runner lease, with every shell group signal rechecking its target's identity
  (303, 306).
- Queue row 302 (a double-forked seat tool), a design row.
- Queue row 299 (compile's multi-line review notes).
- Queue row 296 (board marks), which needs the operator's eye.

## v2.11.0 — `tickmarkr acp`: an Agent Client Protocol agent, so editors such as Zed and JetBrains IDEs can watch tickmarkr runs as a plan and tool calls, list and resume them, compile, plan and launch a detached run, and see every park with its exact approve commands, while acp itself never decides and never stops a run

**v2.11.0** adds `tickmarkr acp` (queue rows 268–272). It is an ACP v1 agent that an editor launches over stdio, and it runs no model.
Its work comes from one `tickmarkr run`, run-20261028-024709-…4099. Each of its six tasks passed build, lint, evidence, scope, its
acceptance criteria, a cross-vendor review and the full suite.

- **A hand-rolled ACP v1 peer on stdio (queue row 268).**
  - It answers `initialize` (protocol version 1, no authentication), `session/new`, `session/prompt` and `session/cancel`.
  - Newline-delimited JSON-RPC 2.0 only. Stdout carries nothing but complete protocol lines, and stray writers go to stderr.
  - A malformed line answers a parse error, and the connection carries on.
  - No new dependency. The tests validate every message against a vendored, pinned copy of the v1 schema.
- **`/attach` shows a run as a plan with one tool call per task (queue row 269).**
  - A task completes only when it merges. A failure marks its tool call failed and never ends the turn.
  - The run's end ends the turn with the same verdict the loop skill's green rule gives, and unknown owed checks never read green.
  - A daemon that dies silently ends the turn not green, naming resume.
  - Cancelling or closing stops only the watch.
- **Parks are commands-only (queue row 270).**
  - Each open park shows exactly the `tickmarkr approve` commands the run's own status admits, who enacts each, and when the approval
    window closes.
  - acp never asks the editor for permission, never runs approve, never writes the journal and never releases a park.
- **Runs are sessions (queue row 271).**
  - `session/list` lists the repository's journalled runs. `session/resume` binds a run, answers first, then replays its plan.
  - `/status` reads one run. `/compile` and `/plan` run after `tickmarkr version --check`, as children of acp's own node and entry script.
  - Closing or cancelling a session detaches it and nothing else.
- **`/run` and `/resume` launch the daemon detached through one product helper (queue row 272, part one).**
  - The helper refuses before spawning on a failed version check or a live lock.
  - It scrubs any environment it is handed by exact name and starts the subprocess driver in its own process group, with stdin closed and
    output appended to the state log.
  - It binds the session only after its own child's new lifecycle row, with the lock rechecked.
  - It never signals anything, so closing the editor, which kills acp's whole process group, leaves the run going.
- **The README gains a `tickmarkr acp` section (queue row 272, part two).**
  - It gives Zed and JetBrains launch entries with absolute node and script paths; editors started from the Dock may lack the shell's
    PATH.
  - It covers the commands and the version check, states that acp never decides and never stops a run, and notes that acp is not in the
    ACP registry.

A pre-release check found more defects after the run. Their fixes passed `tickmarkr verify` against the run's tip: build, lint, evidence,
scope, its acceptance criteria, a cross-vendor review and the full suite.
- **Resuming a session acp itself created no longer answers "Session not found".**
  - acp advertises resume, but `session/resume` accepted run ids only, so an editor restoring a thread by the id it was given got an error.
    The official ACP test kit's ACP-RESUME-001 caught it.
  - Such a session now resumes idle in the given folder. Run ids still resume bound and replayed, and any other id is still not found.
  - The official ACP test kit (acp-tck) now reports CONFORMANT.
- **acp's messages no longer run together in the editor.** ACP clients join a turn's message chunks into one message, so one park
  alert's last line ran into the next alert's task id, and a launch line ran into the run's verdict. Every chunk now ends with a blank line.
- **`/compile` and `/plan` output keeps its layout.** It is shown as preformatted text with its spacing kept, so plan's routing table
  keeps its columns. Control characters are still shown as visible escapes.
- **A park's enactment sentence can no longer start a command line of its own.** The sentence names the run that holds the repository
  lock, and a lock's run id is any string. It is now folded onto one line, so the only `tickmarkr approve` lines are the run's admitted
  commands.
- **`/attach` with a mistyped run id (`/attach 4099`) says "Not a run id"** instead of a NOT GREEN "unreadable journal" verdict.

Declared, still open:
- acp accepts the editor's MCP server list and ignores it: acp runs no model.
- Orca's native chat needs an upstream launch spec (queue row 273), so the README promises nothing for Orca.
- A hands-on Zed session has not been run on the release machine. A simulation of Zed's launch and of its process-group kill on thread
  close passed.
- `/compile` cannot take a spec path that contains a space (queue row 298).
- compile prints earlier review notes verbatim, multi-line included (queue row 299).
- Hardening for edge cases no user hits today: an unbounded incoming line, launch state written before validation, one unreadable old
  journal blocking launches, a resume after a torn journal tail, and default-run selection outside its error boundary (queue row 297).
- After 2.11.0: queue rows 285–296 (2.10.2), then the rest of the review programme.

## v2.10.1 — review seats that work are never counted dead: dependency re-provisioning keeps the lockfile, claude judge and review seats stream their turn, a seat's close reaps what its tools detached, seats carry a marker that bounds this repository's runner-lease wait, a runner listing never queues behind another task's suite, standalone verify names its author assumption, and status reads never fetch over the network

**v2.10.1** fixes what the 2.10.0 run exposed in tickmarkr's own review seats and dependency handling (queue rows 279, 267, 274, 277, 286
and 287). Its work comes from one `tickmarkr run` engagement, run-20261027-131920-…3742. Each of its nine tasks passed build, lint,
evidence, scope, its acceptance criteria, a cross-vendor review and the full suite.

- **Dependency re-provisioning keeps the lockfile (queue row 279).**
  - An attempt that changes only a manifest's `files` list, scripts or version, or only reorders a dependency group, no longer runs an
    install.
  - A real dependency change installs each registry dependency at the version the attempt's lockfile records, and npm reads the repository
    lockfile instead of re-resolving every range in the shared module tree.
  - An unreadable lockfile fails the attempt before its gates, naming the file.
- **Claude Code judge and review seats stream their turn (queue row 267).**
  - These seats run `--output-format stream-json --verbose`. The verdict is the final `result` event's text alone, and seat bytes count only
    from the stream's `init` event, so a working seat is never labelled silent.
  - A seat killed at its ceiling after starting reads `truncated` (and still takes a strike). A seat that never starts is still caught by
    the first-liveness beat.
  - Workers and consults keep text output. The persisted raw capture starts at `init`, so the user's own hook output is never stored.
- **A judge, review or consult seat's close also ends what its tools detached (queue row 274).**
  - Covered: a headless seat (the subprocess driver, as in Claude Desktop) killed at its ceiling, and a pane seat closed by its caller.
  - A census of the seat's descendants (pid and birth time) is taken before the kill.
  - Each process's identity is checked again immediately before every signal, the group signal and its fallback included, so a recycled
    pid is never signalled.
  - The daemon's own gate processes and other worktrees' processes are never touched.
- **Seats carry a `TICKMARKR_SEAT` marker, and the review brief says a test run may queue behind a gate suite (queue row 267).** In
  tickmarkr's own repository, a judge or review seat's runner-lease wait ends after 60 seconds, naming the holder, so the seat reviews from
  the diff instead of timing out.
- **A runner listing no longer queues behind another task's full suite (queue row 277, its listing half).**
- **Standalone `tickmarkr verify` says when it treats the diff as human-written (queue row 286).**
  - With review enabled and neither `--author` nor recorded authors, it prints one stderr line naming the assumption and the flag.
  - The loop, auto and overseer skills' verify lines now pass `--author`.
- **`tickmarkr status`'s owed-check re-proof never fetches over the network (queue row 287).**
  - In a partial clone, a missing object no longer lazily fetches from the remote (and so never runs its ssh or credential helper).
  - The read fails closed instead: the check stays outstanding or unknown, never green.
- **A host-starved test rerun no longer splits one failure into two fingerprints (queue row 291, found during this run).**
  - Under load, a slow test timeout earns an in-round rerun whose failure details carried a "host-starved rerun" prefix, so the same red
    counted twice.
  - The published details of such a red now drop that prefix. The rerun's facts stay in the gate row's structured data, and the operator
    report and the repair brief still name the rerun and its wait.
- **This repository's load-sensitive daemon tests were hardened, and the run board gained a render test (queue rows 275, 276 and 285).**

A pre-release review found more defects after the run. Their fixes passed `tickmarkr verify` against the run's tip: build, lint, evidence,
scope, their acceptance criteria, a cross-vendor review and the full suite.
- **A Claude seat stream that ends with a malformed or truncated row after its result no longer keeps that result's verdict.** Only a later
  complete success restores one, so an incomplete stream is a no-verdict, never a pass.
- **A hook row arriving after `init` counts as seat output and is kept in the capture.**
- **A seat shell's own timeout, fallback and post-exit signals recheck the leader's spawn identity first**, like the seat reaper.
- **An inherited `TICKMARKR_SEAT` no longer reaches a worker, a scope draft or the daemon's own children** through spawned environments,
  the herdr shell seal or the pane scripts. Only judge, review and consult launches set it.

Declared, still open:
- Queue row 288, row 277's oracle half: a green task's post-suite answer still waits behind another task's whole suite.
- Queue row 289: a seat that exits normally after detaching a child leaves that child.
- Queue row 292: a pane seat killed at its ceiling, whose tool's detached group was reparented before the census, leaves that group.
- Queue row 293: an interactive-seed worker launch can still inherit a seat marker (read only by this repository's runner lease).
- Queue row 290: a lock entry whose version no longer satisfies a bumped manifest range is still pinned.
- Queue row 291's structural fix: the rerun note moves out of the failure details at its source.
- Queue rows 276(g): the admission test asserts a journal order that concurrent dispatches do not guarantee.
- After 2.10.1: `tickmarkr acp` (2.11.0), then the rest of the review programme.

## v2.10.0 — Claude Desktop first-class: exact approval commands everywhere, a versioned status snapshot, a blocking wait, Claude Code skills from init, macOS notifications, a recoverable folder-permission loss, a keep-awake daemon, a configurable approval window, and the Claude Code plugin with its run board

**v2.10.0** makes tickmarkr work end-to-end in Claude Desktop's Code tab (queue rows 260–265). Its work comes from one `tickmarkr run`
engagement, run-20261026-150241-…3259, resumed twice. Each of its eleven tasks passed build, lint, evidence, scope, its acceptance criteria,
a cross-vendor review and the full suite, and the final tip verified fresh.

- **Every surface prints the exact approve command a park admits (queue row 261).**
  - One helper returns the full command for each verb the park admits, with `--gate` where it is needed.
  - The status event stream, the daemon's park notice and the operator summary all print it.
  - A gate-fail park no longer advertises a plain approve that it refuses.
- **`tickmarkr status <run> --json` prints one versioned snapshot (queue row 265).**
  - Its green verdict is the same fold that status and report use, so outstanding-unknown is never green.
  - It carries per-task rows and the open parks with their commands.
  - Its JSON Schema ships as `schema/status.schema.json`.
- **`tickmarkr wait [<run>]` blocks until a run needs someone, then exits once (queue row 262).**
  - Each cause has its own exit code: run-end 0, park 3, failed task 4, daemon death 5, timeout 6, no live run 7.
  - It prints the run's green-rule fields and the admitted commands.
  - Its `--json` snapshot is status's own projection: on the same journal bytes it equals `status --json`, `observedAt` aside.
  - A park whose row was half-written when wait started still wakes it.
  - Journal text it prints passes through the terminal-control filter.
- **`init --agent` installs the Claude Code skills when the host is Claude Code (`CLAUDE_CODE_ENTRYPOINT` set) or `claude` is on the search
  path (queue row 260).** The footer names each host that received skills, and why.
- **On macOS the subprocess driver posts a system notification for each park, and exactly one for each run-end it appends (queue row 263).**
  - The run-end notification states the verdict: GREEN, NOT GREEN with its buckets and debt, or verdict unknown.
  - A post is argv-only, with no shell. One that fails or hangs is killed at ten seconds and journaled; it is never fatal.
- **A folder-permission denial during tip-verify cleanup now ends the run resumable instead of fatal (queue row 264).** `doctor` and the run
  preflight warn when the repository sits under ~/Desktop, ~/Documents or ~/Downloads on macOS.
- **`run` and `resume` print doctor's locale warning (queue row 265).**
- **On macOS the daemon keeps the machine awake for its own lifetime with `caffeinate`, best effort and journaled (queue row 265).** The
  approval window becomes the config value `approvalWindowSeconds`: an integer from 30 to 86400, default 120.
- **The Claude Code plugin (queue row 265).**
  - The npm package now carries a plugin manifest and an npm-sourced marketplace entry. Its skills are the package's own `skills/`, with no
    second copy.
  - **What it runs:** when a Claude Code session starts or resumes, the plugin's hook runs `tickmarkr wait --timeout 23h` in the
    background in the session's directory. It ends at once when no run is live there. Otherwise it wakes the session when the run parks,
    fails a task, ends or loses its daemon. It reads the run journal only.
- **The run board ships in the plugin as a mod (queue row 265).**
  - The `tickmarkr-board` command opens a pane fed only by `tickmarkr status --json`. It is green only by that snapshot's verdict, and an
    unreadable read shows as unreadable.
  - Cards follow graph order, with tries "in all", a needs-you lane, the approval countdown and an ETA.
  - Copy buttons copy only the admitted commands; the board never runs them.
- **The plain-host skills wait with `tickmarkr wait` as a background task and name the plugin (queue rows 262, 265).** The README gains a
  Claude Desktop section.
- **A suite-wait ceiling shorter than one host-probe batch no longer clips the first host observation into an unreadable, degraded host (queue
  row 275).**

A pre-release review found five more defects after the run. Their fixes passed `tickmarkr verify` against the run's tip: build, lint, evidence,
scope, their acceptance criteria and a cross-vendor review. The full suite passed on the release tree.
- **The run board polls only once it is opened (queue row 280).** Before this, it polled from the start of every Claude Code session.
- **`tickmarkr status`'s re-proof of an integration merge runs no configured merge driver, clean filter or signature program (queue rows
  280, 284).**
  - When a merge driver is configured under any name, the empty name included, the re-proof stays outstanding.
  - Its git reads turn off renormalization and signature display.
- **The board shows every terminal control in journal text as visible text (queue row 281).**
- **The run-end notification reads "verdict unknown", never GREEN, when the journal holds an unreadable line (queue row 282).**
- **A resumed tip verify no longer crashes when it is denied permission to remove a stale checkout (queue row 283).**

Declared, still open:
- Next, 2.10.1 (D-2167):
  - Queue row 279: when an attempt changes package.json, dependency re-provisioning re-resolves ranges instead of honouring the lockfile.
  - Queue row 267: a working headless `claude -p` review seat that reaches the review ceiling is labelled silent and struck.
  - Queue row 274: a timed-out claude seat's background shell commands outlive it.
  - Queue row 277: a green task's post-suite answer waits behind another task's whole suite.
  - Queue rows 275 and 276: load-sensitive tests in this repository.
- Queue row 266: an `init --agent` install beside the plugin shows each skill twice.
- Queue row 278: wait and status still build their snapshots in two places, though they agree byte for byte today.
- Queue row 280's residual: a merge driver configured globally (not by this repository) also keeps those re-proofs outstanding.
- After 2.10.1: `tickmarkr acp` (2.11.0, D-2166), then the rest of the review programme.

## v2.9.1 — review convergence: malformed verdict rows are a protocol failure, findings keep distinct identities, the first material finding carries the class-repair contract and the reviewer's reproducer, judged and post-waive reds earn repairs, one verb table, and a review park's hinted files are granted exactly

**v2.9.1** makes the review loop converge instead of spending rounds (queue rows 42, 38, 39, 232, 187; riders 251, 252, 256,
255). Its work comes from one `tickmarkr run` engagement (run-20261025-153549-…2850, resumed once after a spec fix), in which
eleven tasks each passed build, lint, evidence, scope, their acceptance criteria, a cross-vendor review and the full suite. One fix followed, checked by `tickmarkr verify`: the shipped-skill-files provenance now also records the
skill snapshots of the 36 release tags that exist only in the public repository npm ships from, so a pristine install
from one of those releases (v2.1.7, for example) is recognised as shipped (queue row 259).

- **A malformed review verdict is a protocol failure, not a charged round (queue row 42).**
  - A verdict whose rows leave nothing valid and blocking is asked for once more, on the same seat and subject.
  - A seat whose verdict and its re-emission are both malformed is retired for the run.
  - A launch failure still never strikes a seat. Two real no-verdicts (closure mismatch included) still retire one.
- **A new material finding never inherits a resolved chain's identity (queue row 42).** A finding whose natural fingerprint
  was already resolved on the task gets a distinct one. Its carried rows and the anchors bound to it follow that new
  spelling, so it never inherits the old chain's re-raises.
- **The first material review finding carries the class-repair contract (queue row 38).**
  - The repair brief states the six-clause contract and the standing rulings first.
  - Deterministic test, lint and oracle repairs keep "fix only".
  - The contract is journaled, so a resumed run renders the same brief.
- **The reviewer's reproducer rides its finding into the repair brief (queue row 38),** quoted verbatim and capped at 4 KB.
- **A judged acceptance red earns a repair, not a fresh worker (queue row 39).**
  - An acceptance red together with a review red funds one repair that carries both.
  - An uphold after the repair budget is spent funds a repair.
- **A worker red after a waive gets the ordinary repair, and a recheck keeps the waivers it should (queue row 232).**
  - A recheck on the same subject carries the newest scope, evidence, acceptance and review waivers.
  - Build, test and lint are always re-measured.
- **One decision table names every review-seat park's release verbs (queue row 187).**
  - A park prints only the verbs it admits, each command naming its own run and task.
  - An unprobed pool names `tickmarkr doctor` instead of a dead `--waive`.
- **A review park that names a files[] repair hint can be released with exactly those paths (queue row 251).**
  - `--uphold` or `--recheck` with `--files` grants the hinted paths, journaled as a scope amendment.
  - Only paths the files matcher treats literally are granted. A path with a pattern character or a leading `:` is refused
    by name.
- **A refused plain resume names `--graph-changed` (queue row 252).** The spec template tells authors to number tasks T1..Tn in
  order (queue row 256). Public CI checks out the full history with tags, so the tag-reading tests run there too (queue row 255).

Declared, still open:
- Queue row 253: four minor edges of the 2.9.0 skill check.
- Queue row 254: after a crashed run is resumed to a passing tip verify, the status header still shows the old crash.
- Queue row 258: files[] entries reach git as pathspecs without literal-pathspec protection (2.9.1 refuses a leading `:` only
  for hinted paths).
- Queue row 257: candidates from the 2.9.0 atlas refresh, awaiting triage.
- The rest of the review programme: 2.9.2 (seats, caps and liveness: rows 40, 41, 44, 45, 46, 47, 48) and 2.9.3 (attempt
  telemetry and the design checkpoint: rows 43, 44, 45, 47).

## v2.9.0 — skills and guidance diet: a 1.2 KB managed block, a lean overseer core with on-demand references, the GSD section retired, the tkr wrapper knowledge in the CLI, and an init that removes only the skill content tickmarkr provably shipped

**v2.9.0** cuts what every consumer repository loads in every session (queue rows 241–244). It is a minor release because it
restructures what `init` installs and what each agent reads. Its work comes from one `tickmarkr run` engagement
(run-20261024-124447-…2369, resumed three times), in which twelve tasks each passed build, lint, evidence, scope, their
acceptance criteria, a cross-vendor review and the full suite. One test-only fix followed, checked by `tickmarkr verify`: the four tests that read released skill
files from git tags now skip by name in a tagless checkout (the public export and CI) instead of failing (queue row 255).

- **The managed agent block shrinks from about 10 KB to about 1.2 KB (queue row 241).** The block `init --agent` writes into
  CLAUDE.md and AGENTS.md now keeps only the rules an agent must obey without opening a skill:
  - never run two runs in one repository;
  - never merge to main;
  - run `tickmarkr version --check` before compile or run;
  - drive runs through the loop and auto skills;
  - a one-line green rule.

  The procedures moved into the loop and auto skills, which gained each one before the block dropped it.
- **The overseer skill is a lean core plus references read on demand (queue row 242).**
  - SKILL.md drops from about 210 KB to about 94 KB.
  - Pane mechanics, watchers, the specialist pipeline, the security briefing, evidence discipline, the release proof and
    context supervision move byte-for-byte into `references/*.md`. The core names each reference and when to read it.
  - The retired GSD section is gone; its still-binding seat rules were rescued verbatim.
  - The loop cockpit moves to a reference too.
  - A per-file size cap keeps every skill file from regrowing silently.
- **The tkr wrapper knowledge lives in the CLI (queue row 243).**
  - `init`'s footer no longer claims to install `/tkr` skills.
  - A non-interactive `init` prints how to finish.
  - `doctor` notes that a probe timeout on a large repository may be a false negative, beside the rows it explains. The
    stale note about a retired auto-prefer mechanism is gone.
- **`init` removes only the skill content tickmarkr provably shipped (queue row 244).**
  - Packaged skills carry an `installed-by: tickmarkr` marker.
  - A generated table records every file any release shipped, by version, path and content.
  - `init --agent` and `--remove` delete a skill directory only when it equals one shipped release's complete tree byte
    for byte. They sweep a single retired file only when its bytes were shipped at that path.
  - Anything modified, unknown, partial or mixed is kept and reported by `version --check`. The marker alone never proves
    ownership.
  - Nothing is ever copied, written or deleted through a symbolic link. A dangling link at a skill path used to crash
    `init` with a native abort; it no longer does.

Declared, still open:
- Queue row 251: a review park whose only remedy is a files[] extension has no verb that grants it.
- Queue row 252: after a `resume --graph-changed`, a later plain `resume` is refused without naming the flag that releases it.
- Queue row 254: after a crashed run is resumed to a passing tip verify, the status header still shows the old crash.
- Queue row 253: four minor edges of the new skill check (a mirrored skills root, an unreadable file in a reserved skill, two note wordings).
- Queue rows 247, 248, 249, 139 and 250, and rows 236, 237, 238, 232(a, b), 187(b) and 246.
- Follow-ons from this release's scope: overseer core Option B (about 60 KB), and shared references for the teardown,
  daemon and role sections the three skills duplicate.

## v2.8.9 — cleanup: a missing task checkout is rebuilt from its recorded work, task worktrees never outlive their run, seats are closed by the mission that opened them, and hand-made checkouts get a home, a ledger and a removal step

**v2.8.9** makes cleanup automatic (queue row 240). Its work comes from one `tickmarkr run` engagement
(run-20261024-041840-…2176), in which four tasks each passed build, lint, evidence, scope, their acceptance criteria, a
cross-vendor review and the full suite.

- **A resume rebuilds a missing task checkout from its recorded work, never from nothing.**
  - A parked task whose checkout is gone is rebuilt from the newest recorded removal or preservation ref, or else from a task branch that descends from its journaled base. Its committed work reaches the next attempt.
  - Before, a missing checkout could reset the branch to base, a silent loss of work.
  - A waived-gate replay, an interrupted attempt's harvest and a parked task's recheck all gate the rebuilt work.
- **Task worktrees never outlive their run.**
  - Run end removes every task checkout of the run, not only the merged ones. Before removing one, it preserves the bytes under a recovery ref and journals the removal.
  - A run start sweeps the leftover checkouts of other runs whose daemon is dead and whose engagement ended.
  - A checkout holding staged bytes its preservation missed, or whose preservation fails, is kept and journaled, never deleted.
  - Gate-command litter refused as dirt is never carried into a later attempt.
  - `visibility.keepPanes: forever` keeps everything, as before.
- **The mission that opened a seat closes it, with the exact command on Orca and on herdr.**
  - The shipped skills name each seat's teardown.
  - The artifact watcher closes a delivered seat only once its stand-down for the current mission is read back and its live title and checkout match its spawn record. On Orca it then proves the handle and its owned tab are gone.
  - It never closes on a timeout, a recycled handle, a title-only match or its own launching terminal.
- **Hand-made checkouts get a home, a ledger and a mission-end removal step.** The overseer skill names where a seat's own checkouts live on each host, appends one ledger line per checkout, and removes clean ones at mission end. A dirty checkout, or one with a keep reason, is kept.

Declared, still open:
- Queue row 247: a task whose full suite has passed can wait a whole other task's suite before it records the pass.
- Queue rows 248, 249 and 139: load- and timing-dependent test races in gate-fingerprint, fleet-reach and test-manifest.
- Queue row 250: a global upgrade during a live run swaps the harness that run spawns.
- Queue rows 236, 237, 238, 232(a, b), 187(b) and 246.

## v2.8.8 — gate integrity: every oracle in one red, repair hints from structured fields only, a carried tip green bound to its environment, compile that reads every file, durable discharges, an independent acceptance judge, and a record that states only what was proven

**v2.8.8** closes the gate-integrity P1s. Its work comes from one `tickmarkr run` engagement
(run-20261023-204319-…1926), in which six tasks each passed build, lint, evidence, scope, their acceptance criteria, a
cross-vendor review and the full suite.

- **Every deterministic oracle reports in one red (queue row 234(b)).** The acceptance gate used to stop at the first failing
  command or test oracle, so a worker that misplaced several oracles learned about one per round.
  - Every deterministic oracle now runs in declaration order, and one red lists each failing oracle with its own output.
  - Any unverified oracle makes the red infra.
- **A repair hint never comes from the criterion text (queue row 235).** The repair-disposition lexer used to read paths from
  free text, including a criterion title, and a title naming `package.json` parked a task as a false authoring defect.
  - Hints now come from structured fields only: an oracle's landing, its readable output, and the judge's unmet evidence paths.
- **A carried tip green needs the same runner and environment (queue row 24).** The tip-verify cycle carried the last green
  whenever the tip, command and capacity matched, even after a Node or tickmarkr upgrade, a changed `PATH`, `NODE_OPTIONS` or
  `TZ`, or an npm link.
  - Every tip-verify row now carries an environment stamp, and a green carries only under the same stamp.
  - A missing, malformed or unknown-lifecycle stamp re-verifies once.
  - A dependency folder that cannot be inventoried is refused as infra, never a crash.
- **Compile walks every code file, reads large files, and fails loud on what it cannot read (queue row 27).**
  - The collateral walk no longer stops at 400 files per root and no longer skips files over 512 KiB.
  - The blocking source-scope check refuses on an unreadable source file.
  - A test-corpus read that git cannot finish refuses the compile, where it used to cache an empty corpus in silence.
- **A recorded discharge's proof lives in its run directory (queue row 31).** `verify --record` used to point its discharge at a
  temporary file, so a reboot or the macOS temp sweep turned a green run's `outstanding 0` into `outstanding unknown`.
  - The proof is now copied into the run directory, recorded by a relative path, and hash-checked on every read.
  - Legacy absolute paths read as before.
- **The acceptance judge is never an author's vendor when an independent seat exists (queue row 34(a)).** The configured judge
  used to grade work its own model wrote.
  - The primary judge, its retry and the adjudicator now skip every lifetime author's vendor while another seat remains.
  - A verdict from a non-independent seat is recorded as `judgeIndependent: false`, and `tickmarkr status` names it.
- **The record states only what was proven (queue row 35).**
  - A selected-test screen that passed without its full suite reads held, never a pass, in the Markdown report, the plain
    report's tickmark rate, the proof bundle and the run comparison.
  - Partly metered prices print as floors.
  - A run resumed under a different environment compares as mixed sessions.
  - The record's lead line reads mixed for a tip proof of fresh and reused gates.
  - The proof bundle moves to schema version 3.
  - An acceptance row without an independent judge prints that independence was not established.

Declared, still open:
- Queue row 24's residual: `node_modules` content drift under an equal lockfile and equal links still carries, as per-gate
  reuse does.
- Queue row 247: a task whose full suite has passed can wait a whole other task's suite before it records the pass.
- Queue rows 236 (liveness readers ignore the repository claim), 237 (the ownership lint misses source-text tests),
  238 (a waived scope debt on a never-merged head cannot be discharged), 232(a, b), 187(b) and 246.

## v2.8.7 — consumer repositories: honest jest reading, a pinned repair that runs, serialized worktree admin, grok's trust modal, consumer guidance, a harvest that waits for a live worker, print-mode progress past the read window, and briefs that name each oracle's suite

**v2.8.7** closes the consumer-repository P1s and two defects found while building it. Its work comes from two `tickmarkr run`
engagements plus one change gated by `tickmarkr verify`:
- run-20261023-030344-…1588 merged two tasks;
- the pinned-repair change was verified after that run parked it on the very defect it fixes;
- run-20261023-064933-…1709 merged the rest.

Each change passed build, lint, evidence, scope, its acceptance criteria, a cross-vendor review and the full suite.

- **Jest's recovered Watchman warning is never failure evidence (queue rows 211, 224(a)).** jest-haste-map's crawl-retry block is a
  warning jest recovers from.
  - One closed signature is now excluded from fingerprints, classification and headlines; a FAILED retry stays red.
  - The test gate headlines jest's own failure identities, each with its first message line.
- **A pinned task's funded repair runs on its pin (queue row 224(b)).** A pinned task's second owned red that funded a repair used to
  park "pin held" in the same instant, so the repair never ran.
  - The funded repair now runs on the pinned channel.
  - The first owned red after it that funds nothing parks pin held, so a pinned task is never escalated off its pin.
  - The repair scope hint reads tsc's `path(line,col):` form as the path (queue row 230).
- **Worktree admin is serialized (queue row 223).** Every add, remove and prune of git's worktree admin directory in the daemon runs
  behind one lock. A sibling-admin race is retried a bounded number of times and then parks as infra, never task-failed.
- **grok's trust modal is answered on every driver (queue row 215).** The recorded Grok Build modal is declared and answered with Enter,
  including when the driver reports an unknown status.
- **Consumer guidance names consumer facts (queue rows 210, 221, 217).**
  - The version preflight is one command, `tickmarkr version --check`. It compares the binary with package.json only in the
    tickmarkr source repository, and with the installed guidance everywhere else.
  - The scaffolded block gains a Seat-hygiene section.
  - Seat labels name the mission or run.
- **The worker harvest never concludes a headless worker still waiting on its provider (queue row 231).**
  - A print-mode worker that holds an established provider connection is held, never concluded.
  - An unreadable reading is never concluded.
- **A print-mode worker that keeps streaming is progress (queue row 233).** Past 500 lines of output the daemon used to read a
  streaming worker as silent; it then harvested it on any CPU lull and stall-killed it while it still streamed.
  - Progress now reads a monotonic received-output measure from the driver, on both stdout and stderr.
  - Print mode gains the interactive loop's hard deadline.
- **The worker brief names each test oracle's required suite (queue row 234(a)).** Every test oracle with a declared suite shows that
  suite beside its title, in the first brief and in every repair brief. The judge and reviewer keep the shared criterion text.

Declared, still open:
- Queue row 234(b): the acceptance gate reports one failing oracle per round (2.8.8).
- Queue row 235: the repair-disposition lexer reads paths from free text (2.8.8).
- Queue row 232(a, b): a post-approval red offers no repair verb, and a recheck forgets an earlier waive.
- Queue row 237: compile's ownership lint does not see tests that read a source file's text.
- Queue row 187(b): a missing doctor record reads as "no reviewer".
- Queue row 236: liveness readers ignore the repository claim.
- Queue row 238: a waived scope gate's owed check can never be discharged once the task later fixes the cause. This release's second run records one such debt, on a T3 commit that never merged. Every shipped change passed its full battery, but that run reads not green on record.

## v2.8.6 — the P0 batch: a proven base, decidable re-parks, protected operator git and a Codex grant that trusts only tickmarkr

**v2.8.6** closes the four defects queued as SHIP P0. Its work comes from one `tickmarkr run`, plus two changes gated afterwards by
`tickmarkr verify`:
- run-20261022-173430-…1419 merged two tasks;
- the operator-git change was verified after that run parked it;
- the Codex grant was verified after a second run parked it on suite placement alone.

Each passed build, lint, evidence, scope, its acceptance criteria, a cross-vendor review and the full suite.

- **A spec's declared `base:` is proven before a run or a resume writes anything (queue row 220).** Compile parsed `base:` but nothing
  enforced it, so a run silently started from whatever the checkout held.
  - `run` and `resume` now prove the declared base against the run's starting commit (a resume against its recorded start, never
    the current HEAD). A run that proceeds records the base and the proof method (ancestry or patch-id) on its start row.
  - A drifted base is refused with every missing commit's id, subject and paths. An unresolvable one is refused with git's own
    words. Either refusal leaves no journal row, worktree, branch or lock behind.
- **A resumed run no longer turns an undecided review-cap park into one no decision can release (queue row 225).** A resume re-parked
  the task with nothing in between, and the newer park lost its failed gate, so `approve --uphold`, `--waive` and `--recheck` were all
  refused.
  - A newer gate-fail park now inherits its predecessor's failed gate when nothing happened in between: no dispatch, no gate result
    and no approval, except one that a refusal voided. Only a gate-fail predecessor passes its gate on.
  - `status`, `approve` and the cockpit offer and bind the same verbs. A restore row and `status` announce upheld feedback only when
    a newer approval actually funds the attempt.
- **Every git process an operator command starts runs through the protected path (queue row 2, D-1042).**
  - `init`, `approve`, `compile` (native and GSD), `plan`'s model lints and `doctor`'s Codex commit probe ran raw git under the
    operator's own config. A worker-planted `core.fsmonitor`, a per-worktree config file, an included config or a hook could
    therefore run as the operator.
  - They now run git with `core.fsmonitor=false` and `core.hooksPath=/dev/null` applied last, and with the trust check (pinned in a
    linked checkout) on the directory git actually targets.
  - A trust refusal now surfaces as the command's error instead of an empty answer.
- **The Codex worker grant is computed by tickmarkr from the trusted git authority (queue row 2).**
  - Before: the launch shell ran git in the task worktree. A worker could rewrite the worktree's `commondir` or gitfile to widen the
    next attempt's writable roots into another repository, or re-point HEAD to a slashless branch to gain every branch.
  - Now: the grant comes from the trusted common directory and the branch tickmarkr checked out, and is passed as literal,
    shell-quoted roots, so the launch shell runs no git. Any refusal or foreign pointer grants nothing, and doctor's probe uses the
    same renderer.
  - The gate state directory and the gate-evidence subject read the trusted authority too.

Declared, still open:
- Queue row 2's item (c), the D-1046 reap test.
- Its residuals: a `config.worktree` planted after the trust check, git older than 2.54 running unpinned with a warning, and the
  daemon's object reads in a worker checkout.
- Queue row 231: the worker-harvest rule can reap a live print-mode Claude worker mid model turn once the attempt has commits. It was
  found in this release's own run and is scoped for 2.8.7.
- Queue row 232: a gate red that follows an operator waive offers no repair verb.
- Queue row 200: an attempt chain that spans two vendors can leave no frontier reviewer.
- Queue row 224(b): a pinned task's funded repair is parked on its pin. It is scoped for 2.8.7.

## v2.8.5 — tickmarkr on a plain agent-session host: the Claude Desktop Code tab, linked session worktrees and seats that no longer inherit their launcher's session

**v2.8.5** makes tickmarkr work from a host with neither herdr nor Orca, such as the Claude Desktop Code tab, and closes the defects a
full assessment of that host found. Its work comes from one `tickmarkr run` (run-20261017-122301-…1394), which merged two tasks, plus
four changes gated afterwards by `tickmarkr verify`; each passed build, lint, evidence, scope, its acceptance criteria, a cross-vendor
review and the full suite.

- **Seats never inherit the launching agent session's host variables (queue row 193).** A daemon started from an agent session (the
  Claude Desktop Code tab, or a claude CLI seat on Orca or herdr) passed that session's variables to every worker, reviewer, judge and
  probe, so a `claude -p` seat gained the host's Artifact and ListAgents tools and its effort, and every vendor CLI received the host's
  messaging token. A closed list of thirty-one host-session names is now removed at every launch path (the shell seam, the subprocess
  driver, the herdr seed and the Orca terminal command, and each adapter probe); user auth and provider variables pass through unchanged.
- **One live run per repository across its main checkout and its linked worktrees (queue row 194).** The run lock lived in each checkout,
  so two session worktrees of one repository could run at once. `run` and `resume` now also take a repository-wide claim at the common
  git directory (a dead holder is reclaimed); `compile` keeps its per-checkout lock. Run ids are unique across checkouts, and the refs
  preflight removes only empty directories, so another run's ref is never deleted.
- **A linked worktree without its own tickmarkr config reads its main checkout's (queue row 195).** `.tickmarkr/` is gitignored, so a
  fresh session worktree silently ran on defaults. Every reader of the repository layer now falls back to the main checkout's
  `config.yaml` when the worktree has none (a local file wins; a checkout that git trust refuses keeps its own path); writers stay local.
  `verify` names each state file it read and each path it writes instead of calling them read-only.
- **doctor names the host and the locale, and checks a repository-wide test runner's session-worktree ignore (queue rows 196 and 197).** A host
  row says when seats run headless on the subprocess driver with no board (naming Claude Desktop under its entry point) and warns that
  `visibility.llm: pane` cannot be honored there; a locale row warns when no locale is set (or it is C/POSIX). The runner-ignore row reports
  whether a repository-wide Jest or Vitest config's own ignore list carries the anchored `.claude/worktrees` entry — it does not prove what
  the runner collects — and warns, naming the entry and the file, otherwise; `doctor --fix` adds the entry (or the ignore property). Declared: when it adds
  a missing Vitest `exclude`, it writes Vitest 3.2.7's default exclude list before the two entries, so a
  project on another Vitest version should compare that list with its own defaults. Also declared: doctor reads a Jest ignore entry only
  when it is a plain path (led by `<rootDir>`, or literal), so an entry holding other regex syntax (`\.d\.ts$`, `/(fixtures|__mocks__)/`),
  a `rootDir` other than the config's own directory, a JSON config that does not parse, or a JavaScript or TypeScript config that runs
  code (doctor reads only plain data exported directly or through the runner's own `defineConfig`, so `plugins: [react()]`, a
  `path.join` helper or a `process.env` ternary count as code) makes the row warn that doctor could not read it, even beside the
  canonical entry; on Node older than 22.13 every TypeScript config reads that way (row 208).
- **The shipped skills have a plain-host path (queue row 192).** On a host with neither herdr nor Orca, `/tickmarkr-overseer`,
  `/tickmarkr-loop` and `/tickmarkr-auto` run the mission single-tier: the daemon launches detached with an anchor-free line, run-end and
  parks are watched through the host's background wait, `tickmarkr status <runId>` and `status --watch --plain` are the operator's view,
  and sessions hand off through the host's cross-session messages. The agent-docs block and `init`'s footer state the same.
- **A kimi 2.2.0 worker's folder-trust modal is answered again (queue row 198).** kimi 2.2.0 renamed the modal's selected option to
  "Trust and continue", so the declared fingerprint never matched and a fresh-worktree seat waited out its readiness budget. The 2.2.0
  capture is recorded and approved, and kimi's declaration follows it.

Declared: public CI stays serial (the sharded re-land, rows 6 and 172, stays held). Also open: a seed that never reaches readiness waits
silently until the task timeout (row 199), repair escalation can exhaust a task's independent reviewers (row 200), the failure consult can
reroute to the same channel (row 201), and rows 202–208.

## v2.8.4 — an acceptance test criterion can only be satisfied by its own suite file, kimi workers launch in Never Ask mode, claude pane reviewers are no longer killed at the first liveness beat, and test teardowns signal only processes they own

**v2.8.4** is the stable point before a development pause. Its work comes from one `tickmarkr run` (run-20261016-144707-…1297),
which merged one task, plus three changes gated afterwards by `tickmarkr verify`; each passed build, lint, evidence, its acceptance
criteria, a cross-vendor review and the full suite.

- **An acceptance `test:` criterion is satisfied only by its declared suite file (queue row 179).** The oracle ran
  `<testCmd> -t <title>` over the whole suite, so a same-titled test in any other file could satisfy a criterion the worker never
  wrote. It now runs the criterion's `suite:` file and reads that file's own per-file report: the file absent, a directory, a
  title found only in another file or a containing path, or a run without a per-file report fails the criterion as work (never a
  pass, never a skipped zero-test run), and the test command does not start for an absent or non-regular file. A non-Vitest runner
  receives the suite file as its argument. A criterion with no `suite:` keeps the whole-suite selection.
- **kimi workers launch in Never Ask mode where the installed kimi defines it (queue row 178).** kimi 2.x redefined `-y` as "Ask
  When Needed", so an unattended worker could stop on a question nobody answers. Each launch reads `kimi --help` (bounded at 10 s)
  and uses `--auto` when it defines "Start in Never Ask mode"; any other or unreadable help keeps `-y`. The pane driver runs both
  launch forms as commands.
- **A claude-code pane reviewer is no longer killed at the first liveness beat (queue row 184).** The pane review runs
  `claude -p … --output-format text`, which prints nothing until the turn ends, so since 2.8.3 every working claude reviewer on a
  pane driver (`visibility.llm: pane`) read zero seat bytes at 30 s and was re-routed, then retired. An adapter now declares that
  its pane review output is buffered; the beat does not arm for it and the review ceiling bounds it. Other adapters keep the beat,
  so a banner-only seat is still re-routed at 30 s.
- **Test teardowns signal only processes they own (queue rows 177 and 183, repository-only).** Under a full suite the pid space
  wraps within a minute, so teardowns that killed remembered pids could hit an unrelated process. They now signal a child only
  while it is unreaped and a recorded non-child pid only when its start time still matches; the test helpers' git failures report
  the command, exit status, signal and stderr.

Declared: public CI stays serial. The sharded-CI re-land (queue rows 6 and 172) was built and gated but its full suites failed on
a different timing test each time, consistent with its own in-suite Vitest runs adding load; it is held for after the pause.
Also open: the kimi ask-prompt stall classification, codex exec's header rows as seat bytes (row 176), a dead claude pane seat
waiting out its review ceiling (the bound row 184 restores), and the test suite's temp-directory leak (row 186).

## v2.8.3 — a review seat that printed only its launch preamble reads silent, a scope grant is not refused by a sibling already merged into the requester's branch, and the last two seamless test ceilings derive from their window

**v2.8.3** comes from one `tickmarkr run` of one spec (run-20261016-020933-…1248, three tasks). Each passed build, lint, evidence,
scope, the acceptance judge, a cross-vendor review and the full suite.

- **A review seat that printed only its launch preamble measures zero seat bytes (queue row 135(a)).** On an orca pane a dead seat's
  capture holds the checkout frame, the launch echo, the banner and the identity row, and qwen 0.25.1 adds a SAFE MODE row and a
  reworded yolo warning. The seat-byte measure (`reviewSeatOutput`, `src/gates/llm.ts`) counted those rows as the seat's own output, so
  the seat never read silent: no first-strike demotion, and each dead seat held its review until the 900 s ceiling. The preamble walk
  now accepts orca's checkout frame exactly as `checkoutProofLine` writes it (or a still-painting prefix of it on the last row) and the
  launch echo directly above it, and qwen declares its SAFE MODE row and both recorded yolo wordings (0.21.15 and 0.25.1) as harness
  rows, in render order, each at most once. Such a seat is re-routed at the first liveness beat as `launch-never-started` and demoted
  at its first strike. Anything that only resembles the preamble — another checkout, a malformed or impossible frame, a repeated or
  out-of-order row, a third yolo wording — still counts in full.
- **A scope-request grant is not refused by a sibling done and merged into the requester's branch (queue row 169).** `tickmarkr approve
  <run> <task> --files …` refused any path another unordered task also writes, even when that task had finished and its merge was
  already in the requester's task branch. It now exempts exactly that sibling — done in the run's current replayed status, with its
  newest journaled merge a full lowercase commit id the repository has and an ancestor of the requester's branch (read from the run's
  recorded branch) — and checks only the requester's own pairs. A running, never-dispatched, parked, failed, re-dispatched or
  pending-release sibling, a sibling with no merge, an abbreviated, uppercase or symbolic merge value, or a newer merge outside the
  branch still refuses, with the graph and journal unchanged.
- **The last two seamless test ceilings derive from their window (queue row 168).** The shell close case asserts its settlement under
  fake timers instead of a 2000 ms wall bound, and the Vitest lease close hook reads its deadline from
  `TICKMARKR_VITEST_CLOSE_DEADLINE_MS` (a positive safe integer; anything else is the 10 s default) while its test bounds the release by
  half the deadline it set.

Also in this release (test- and repo-only): the lock-table test compares words rather than the status header's wrap, which moves with
host load and the clock (it failed the run's tip verify, D-2030); a test capture uses a synthetic checkout path; and `scripts/ci/cli.ts`
release checks read `git status` without optional locks and time out a hung read (queue row 171).

Declared: the qwen launch still prints its yolo warning (queue row 175), codex exec's header rows still count as seat bytes (row 176), an
acceptance oracle is still selected by test title across the whole suite (row 179), and public CI stays serial (row 6, row 172).

## v2.8.2 — every release verdict reads a machine record of its exact commit, the release steps check each other, and timing ceilings stop failing under load

**v2.8.2** comes from two `tickmarkr run`s of one spec. Run-20261014-213701-…1198 merged the test-ceiling task and was halted when that
task's own rewritten beat test timed out under full-suite load; the guard was raised and the second run (run-20261015-011134-…1223)
delivered the other seven tasks. Each passed build, lint, evidence, scope, the acceptance judge, a cross-vendor review and the full
suite. The work follows an assessment of every place a release verdict was produced or read (ANL-022): verdicts were read from log
text and hand-derived counts, a grade named no commit, and an export could be built and left unpushed.

- **`tickmarkr report` stays linear on long runs.** The wall budget copied each owner's wait list on every close, so a run with `n`
  queued waits cost O(n²) (`src/run/wall-budget.ts`); it now appends in place and every budget value is unchanged.
- **The overseer skill's CI grader reads records, not logs (queue rows 148 and 165).** `skills/tickmarkr-overseer/scripts/grade-ci.sh
  <run-id> <expected-sha> <repo> <tag>` is bound to the commit it is given: a run of any other commit, or one not yet at run-end, reads
  `UNREADABLE` (exit 2) before anything is downloaded. It reads each job's step outcomes and conclusions from `gh run view --json`,
  downloads the job's proof group and recomputes it — the Vitest records CLEAN or RPC-only at that commit, every tracked test file
  recorded exactly once, the coverage floors GREEN. No log text is read and no count is derived by hand, so a log GitHub labels
  `UNKNOWN STEP` or a test that prints timeout text cannot move the grade. It needs an authenticated `gh`. The classifier script that
  read logs is removed.
- **Every Vitest invocation of a release proof is decided from its own record (queue rows 148 and 149).** The CI record (schema 2)
  carries the run's reason, every unhandled error's name, message and type, and one entry per test case. The worker RPC-timeout
  exception is a rule over that structured field; a release leaf counts only when it is recorded `passed`, so a skipped leaf or a `-t`
  filter that matched nothing reads RED instead of exiting 0.
- **The release steps check each other (D-1960).** `verify:export` writes an export proof naming the commit and the exported tree only
  on a zero exit; `scripts/export-public.sh --onto` refuses without that proof and prints the mirror commit it made; the Release
  workflow publishes only a commit whose one completed `CI (public)` push run grades GREEN; and the steps after the grade are machine
  checks (`scripts/ci/cli.ts release subject|tag-absent|trees-equal|prune-safe|installed-version`) that `RELEASING.md` calls.
- **Timing ceilings stop failing under load (queue rows 162, 163 and the row-164 class).** Twenty-three wall-clock upper bounds in the
  tests are replaced by the witness that already rejects the slow path, a scaled alternative, or a bound relative to the same run; the
  beat tests wait on the loop's own exit event and refuse to signal the Vitest worker.

Declared: public CI stays serial. Sharding (queue row 6) was built and graded GREEN job by job, but its parity gate — one sharded and
one serial public run at one commit — read RED: the sharded merged coverage reports different branch totals and higher branch coverage
than the serial run, so its coverage verdict is not the serial one's. It is reverted and stays open. Also unchanged: two timing bounds
with no seam (queue row 168) and LaunchServices check-ins (queue row 156).

## v2.8.1 — the run keeps its own integration identity: merges publish by compare-and-swap, the integration checkout is gone, and run end verifies what it published

**v2.8.1** comes from one `tickmarkr run` (run-20261013-092304-…1173). All five of its tasks ship. Each passed build, lint, evidence,
scope, the executed acceptance judge, a cross-vendor review and the full suite, and the run's tip verify passed. The work follows an
assessment of every place tickmarkr read or wrote the integration branch (ANL-023): every decision read whatever the integration
checkout's HEAD resolved to at that moment, so a moved, detached or retargeted checkout was taken as the run's own state.

- **A merge is published only by compare-and-swap from the stored tip (queue rows 17, 154 and 157).** The daemon now keeps the tip it
  last published and builds each merge off every worktree (`git merge-tree --write-tree`, then `git commit-tree`), publishing it with
  `git update-ref --no-deref <ref> <merge> <tip>`. The run no longer creates an integration checkout. A checkout whose HEAD was
  retargeted to `main` can no longer take a merge onto `main`, and a detached checkout can no longer take a merge the branch never sees.
  A moved, symbolic, missing or unreadable integration ref parks the merge as infrastructure, names what it found, and prints a repair
  that first preserves the found commit and then restores the ref by compare-and-swap; nothing is published. A fresh run refuses an
  integration branch that already exists. A gated commit already in the published history is done only through its own recorded
  merge; otherwise it parks. To look at a live run, use a detached snapshot (`git worktree add --detach <dir> tickmarkr/<runId>`) and
  check the branch out attached only with the daemon stopped. Requires git 2.38 or later; an older git parks the merge.
- **Run end verifies a fresh checkout of the tip and closes on an identity check after its last wait (queue rows 154 and 17).** The tip
  battery runs in a fresh detached checkout of the published tip, created with HEAD logging on. After the battery, that checkout's HEAD,
  its reflog and its tracked files must be unchanged, and the integration ref is read again after approvals settle, just before the
  run-end record. Any difference fails the close with one integration failure naming what moved, and no verdict is stored. Declared:
  the build verdict is tied to the checkout it ran in, so every non-cached close builds cold.
- **Resume and approve read the run's journaled identity (queue row 152).** A run started by 2.8.1 marks its start row. Resuming it
  requires the integration ref to be a regular ref at the commit of its newest merge (or at its base when nothing merged); otherwise the
  resume is refused, naming what it found and printing a repair, and nothing is journaled. For such a run, `approve --recheck` and
  `--waive` take the branch from its start row and count against that same anchor. A run started by an earlier version resumes from
  its integration ref only when that is a regular ref (a missing ref with nothing merged is created at the run's base); a symbolic or
  unreadable ref, or a missing one once merges are recorded, is refused with a repair instruction (a command when a symbolic ref
  resolves to a commit). It then publishes by compare-and-swap like any 2.8.1 run; approve treats it as before.
- **An adjudicated judgment names the commit it judged (queue row 153).** When a second seat settles a disputed criterion, tickmarkr
  validates the subject's HEAD reflog (and its branch's, when attached) before that seat runs and reads it again after; a move, a move
  and restore, or a subject it cannot witness parks the task as infrastructure and stamps no judgment. Declared: an adjudication in a
  checkout with no valid HEAD reflog parks.
- **`tickmarkr verify` reads HEAD's reflog through git (queue row 159).** It used to read `logs/HEAD` as a file and compare empty with
  empty when the file was missing. It now refuses before any baseline capture, exiting non-zero with no verdict, when HEAD's reflog is
  absent, unreadable on a detached checkout, or does not end at HEAD. Declared: verify refuses in such a checkout until HEAD moves are
  recorded there.

Declared, unchanged: a codex worker can still write its own run's integration ref inside its granted directory (queue row 151); 2.8.1
detects that as a parked merge and never publishes through it. tickmarkr still refuses reftable repositories.

## v2.8.0 — acceptance cites what changed, a killed job is never forgiven, a codex worker writes only its branch directory, and doctor watches launchservicesd

**v2.8.0** comes from one `tickmarkr run` (run-20261012-165954-…1148). All five of its tasks ship. Each passed build, lint,
evidence, scope, the executed acceptance judge, a cross-vendor review and the full suite, and the run's tip verify passed. The
integration-branch guard planned beside them (queue rows 17 and 154) moves to 2.8.1, which starts with an inventory of every place
tickmarkr reads the integration branch.

- **Acceptance evidence is a citation of a changed line (queue row 23).** The judge's evidence for a criterion must now be a
  structured `{path, line}` citation of a line inside a changed hunk, or line 0 of a recorded operation fact. A quoted string, even
  a verbatim changed line, is a malformed verdict. The gate gives the judge a nonce-framed JSON-lines index of every citable line,
  and a judge that answers malformed twice (the primary and its one failover retry) parks the task as infrastructure instead of
  charging the worker a failed attempt. Declared: a diff made only of ordinary deletions or binary adds and modifications has
  nothing citable, so its acceptance gate parks.
- **A pure rename, an empty new file and a mode-only change are citable (queue row 142).** These diffs have no changed hunk.
  tickmarkr now reads them as typed facts from `git diff --raw -z -M` output, captured as bytes and parsed by a closed record
  grammar, never from the patch text. A file name that is not valid UTF-8 records no fact. Copies, renames below 100% similarity,
  type changes and binary adds and modifications record none either.
- **A killed test job is never forgiven (queue row 19).** When a test gate's non-zero exit matches the baseline but the output also
  holds a kill line (a SIGKILL or SIGTERM, signal 9 or 15, or exit code 137 or 143 line outside the runner's own echo blocks), the
  gate is an infrastructure red, never cached green. A line npm or pnpm prints before running a script (`> …`) is not kill text. A
  cached forgiven green written by an earlier version, which never read kill text, is refused and the job runs again; tip verify
  applies the same rule.
- **A codex worker's git write access is narrowed to its own branch directory (queue rows 17 and 18).** The writable roots
  tickmarkr hands codex were the whole of the common `refs/` and `logs/`, so a worker could move `main`, tags or any branch. They
  are now the worktree's git directory, the common objects, and the ref and reflog directory of the worker's own branch. A detached
  HEAD gets no ref root, and a repository path holding a control character, DEL, a double quote or a backslash gets no git write
  root at all, so every root is a valid TOML string. Declared until 2.8.1: other branches in the same directory, including the
  run's integration branch under the default prefix, stay writable by a codex worker.
- **`tickmarkr doctor` and `tickmarkr verify` read launchservicesd's Mach port count (queue row 101).** launchservicesd crashes
  when its port space fills (about 268,000 ports), and every GUI app started before the respawn stops taking input. On macOS,
  doctor now prints the count and flags it at 100,000 or more; a standalone `tickmarkr verify` prints the count and refuses to run
  at 200,000 or more, naming the log-out remedy. A count it cannot read is reported as unknown and never stops anything.

## v2.7.9 — gate evidence keeps its meaning: no redacted digits, no forgiven look-alikes, and Fleet edits that take effect

**v2.7.9** comes from one `tickmarkr run` (run-20261012-004108-…1123). Three of its five tasks ship. Each passed build, lint,
evidence, scope, the executed acceptance judge, a cross-vendor review and the full suite, and the run's tip verify passed. The other
two (acceptance citations, queue row 23; kill text beside a forgiven exit, queue row 19) move to 2.8.0, where the citation rule
ships together with typed rename and empty-file facts.

- **Gate evidence no longer redacts every "1" (queue row 100).** Redaction treated the value of any secret-NAMED environment
  variable as a secret, however short. Claude Code sets `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH=1`, so under it every `1` in
  diagnostics, receipts and nonce text became `[REDACTED]` (`1 failed | 10 passed` read `[REDACTED] failed | [REDACTED]0 passed`).
  Flag values (`0`, `1`, `true`, `false`, `on`, `off`, …) and short all-digit values are no longer treated as secrets. An inline
  command assignment keeps its variable name, so a short inline secret such as `API_TOKEN=ab12` is still withheld.
- **Baseline forgiveness no longer forgives a new failure that looks like an old one (queue row 22).** A pre-existing failure
  now forgives at most as many occurrences as the baseline recorded; digits inside identifiers are kept (`TestParse2` is not
  `TestParse1`); a linter error is attributed to the file whose header it sits under, so the same rule in a new file is fresh;
  a command with no baseline entry, or an unreadable one, forgives nothing and says why. Gate-battery diagnostics (and
  `tickmarkr verify`) keep the original runner lines beside the comparison keys; tip verification names a missing or unreadable
  baseline entry beside its exit code. Baselines captured by earlier versions are compared exactly as before.
- **A Fleet Steering, judge or mode edit lands where it takes effect (queue row 134).** `tickmarkr fleet` saved these edits to the
  user overlay even when the repository overlay held the same key, and the repository layer wins, so the edit silently did nothing.
  An edit now lands in the overlay that holds the key; clearing a repository-held review or consult preference writes an empty list
  there, so the clear takes effect. A control beneath an aliased parent key, or one that a YAML merge key supplies, is refused
  with its line named, and nothing is written; a merge source that YAML's first-wins rule shadows does not hold the control, so
  that edit goes to the user overlay. An alias used as the control's own key is edited at the alias line, which can leave a
  duplicate key in that mapping (queue row 146).

## v2.7.8 — public CI can no longer pass a missing job, a stray verdict line or an empty coverage floor

**v2.7.8** comes from one `tickmarkr run` of six tasks (run-20261011-134758-…1074). Every task passed build, lint, evidence,
scope, the executed acceptance judge, a cross-vendor review and the full suite, and the run's tip verify passed. The sixth
task, the switch to sharded public CI, was reverted before this release (below). The only change to what npm ships is the
overseer skill's CI grader; no `src/` file changed.

- **The overseer skill's CI grader grades every job it expects, and reads each verdict only where it belongs (affected:
  `skills/tickmarkr-overseer/scripts/grade-ci.sh`, 2.4.1 – 2.7.7).** It used to grade two named jobs and skip any other,
  so an extra failing job graded GREEN, and it took the LAST count-oracle line anywhere in a job log, so a later line printed
  by a test or another step could decide the grade. It now grades one closed inventory (serial `test` + `test-macos`, or
  the twelve jobs of the sharded form): a missing, duplicated or unknown job reads UNREADABLE, and each verdict line is read
  only from its own step, exactly once. A serial job also needs a GREEN coverage-floors line, so grading a CI run made by an
  older workflow (which has no floors step) now reads UNREADABLE instead of GREEN. Exit codes are unchanged: 0 GREEN, 1 RED,
  2 UNREADABLE, 3 INFRA_KILLED.
- **Coverage floors fail closed (repository CI, queue row 118).** A per-folder floor whose glob matched no file, or only
  files with no executable code, read 100 % and passed (istanbul scores 0 of 0 as 100). Both public CI jobs now recheck
  every floor over their coverage summary, and such a floor is RED.
- **Sharded public CI is built but not switched on (repository CI, queue row 6).** The repository carries the tooling for
  four duration-balanced shards per OS: a shard planner over a committed duration table, a CI wrapper that holds each shard
  to its planned file list as a set, a per-OS set oracle, and a command that compares a serial and a sharded run of one
  commit. The parity run that gates the switch was not green: one macOS shard failed a timing-sensitive test that is
  unchanged since 2.7.7. So the workflow switch was reverted before this release, and public CI stays serial until that test
  is fixed and a parity run is green.

## v2.7.7 — an invisible line break can no longer hide code from the gates

**v2.7.7** ships four product fixes for one class of defect. They were made by hand and proven by their own `tickmarkr verify`:
build, lint, evidence, scope, executed acceptance, cross-vendor review and the full suite. No `tickmarkr run` was used.
JavaScript treats the Unicode characters LINE SEPARATOR (U+2028) and PARAGRAPH SEPARATOR (U+2029) as line breaks in some
patterns and not in others, and a worker, a file name or a pasted spec can carry them invisibly.

- **A diff can no longer hide a file's code from the judge and the reviewer (affected: 1.74 – 2.7.6).** An added line
  holding U+2028 followed by `deleted file mode` made the reviewable diff replace that file's whole section with
  `deleted file: <path>`, so the acceptance judge, the cross-vendor reviewer and the diff cap never saw its code. A forged
  capture receipt or section header worked the same way. Diff text is now split into lines at newlines only.
- **A deleted file's name can no longer make an untouched file citable (affected: 1.74 – 2.7.6).** Deleting a file whose
  name held a newline and a forged `+++`/`@@` block let a judge cite a line of a file the task never changed. A name that
  tickmarkr writes back into the diff is now quoted the way git quotes it.
- **A worker whose prompt holds U+2028 no longer parks every task as a stall (affected: 2.6.1 – 2.7.6).** The claude
  worker passes its prompt as an argument, and one process-list row holding U+2028 made the cleanup census unreadable, so
  every reap read "cleanup unknown" until that worker exited. Every process-list parser now reads such a row.
- **A spec line holding U+2028 no longer loses or retypes its criterion (affected: every release through 2.7.6).** In a
  native spec, an acceptance item holding one was glued onto the item before it as one plain judge criterion, so two
  `test:` oracles compiled to a single LLM-judged line. In a PRD or Spec Kit file the item was dropped, and a heading
  holding one refused the spec. Each item now compiles as written.

## v2.7.6 — a crashed run never reads as complete

**v2.7.6** ships one product fix, made through `tickmarkr run` from a "gates fail closed" spec. The fix passed all
seven gates, including cross-vendor review and the full suite, and the integration tip verify. Its defect was confirmed by an executed probe that
failed on 2.7.5 before any fix was written. The spec's other three fixes (baseline forgiveness, judge evidence, kill text beside
a forgiven failure) did not close in this run and are carried to the next version.

- **A crashed run never reads as complete (affected: 2.5.8 – 2.7.5).** A fatal run-end used to leave a task that was running
  or in its gates in no bucket, so an empty-looking record could pass the green rule. Every unfinished task is now recorded as
  the pending task a resume will make it (pending, or blocked behind a parked dependency). `tickmarkr status` (default and
  `--oneline`) and `tickmarkr report` (text and `--md`) lead with the crash phase and error, and fold the owed checks as
  `outstanding unknown` until the run is resumed, never `outstanding 0`. A crash error's terminal control characters (C0, DEL,
  C1) print as visible escapes, so error text cannot rewrite the terminal. The overseer skill's journal watcher prints NOT GREEN
  for a fatal run-end, and its launch watcher waits past a lock whose holder has died. The green rule that `tickmarkr init`
  writes now says the run-end must not be fatal.

## v2.7.5 — a lease wait kept alive by a killed run's leftover process names that process

**v2.7.5** ships one product fix. It was made by hand and proven by its own `tickmarkr verify`: build, lint, evidence,
scope, executed acceptance, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the
full suite. No `tickmarkr run` was used.

- **A runner-lease wait kept alive by a leftover process names it (affected: 2.6.7 – 2.7.4).** Since 2.6.7 a lease is
  never reclaimed while a process its run started still carries the lease token, which is right. But the wait named
  only the run that took the lease (`verify: waiting for the repository's runner lease held by pid P in C`), and that
  run had often already exited, so the next `tickmarkr verify` could wait silently behind a process nobody named. The
  wait now names every such process by pid, executable and working directory. It prints none of a process's arguments
  and none of its environment, because a command line can carry a token whose end no redaction can find. It names them
  again if that set changes, a second wait queued in the same process names them too, and the message says they keep
  the lease until they exit. A wait behind a live run reads as before.

## v2.7.4 — a version bump keeps `tickmarkr verify`'s cached test baseline

**v2.7.4** ships one product fix. It was made by hand and proven by its own `tickmarkr verify`: build, lint, evidence,
scope, executed acceptance, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the
full suite. No `tickmarkr run` was used.

- **A version-only bump keeps `tickmarkr verify`'s cached test baseline (affected: 2.3.0 – 2.7.3).** The standalone
  verify caches the baseline it captures at the merge-base, keyed in part on the lockfile, and the gate verdict cache
  keys on the lockfile too. Both hashed the lockfile's raw bytes. So releasing a version, which rewrites
  `package-lock.json`'s own `version` and `packages[""].version` and nothing a dependency resolves from, invalidated a
  baseline that was still exact, and the next verify ran a full extra suite at the base before the candidate's. For an
  npm lockfile (lockfileVersion 2 or 3, `package-lock.json` or `npm-shrinkwrap.json`), those two fields now leave the
  key. Every dependency's version, `resolved` URL and integrity still key, as does each `name`. A v1 or unversioned
  npm lockfile, any other package manager's lockfile, and an unparseable one still key on their raw bytes, so they can
  only miss, never falsely hit. Upgrading to 2.7.4 changes the key format once, so the first verify after the upgrade
  captures one fresh baseline.

## v2.7.3 — process-table reads stop running git on the daemon's event loop

**v2.7.3** ships one product fix. It was made by hand and proven by its own `tickmarkr verify`: build, lint, evidence,
scope, executed acceptance, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the
full suite. No `tickmarkr run` was used.

- **Process-table reads no longer run git synchronously on the run daemon's event loop (affected: 2.6.8 – 2.7.2).**
  The daemon reads the process table often: the per-worker CPU sampler about every 100 ms, a worker's process-tree
  check, the live-suite census and a process-group reap. These `ps` reads went through tickmarkr's own-git shell
  entry, and since 2.6.8 that entry, in a linked checkout (which every task worktree is), first runs two SYNCHRONOUS
  git probes to pin the ref store. So each `ps` paid two blocking git spawns. In one daemon test, measured twice each
  way, those were about 140 of the test's ~285 blocking git spawns, and the event loop sat blocked a median of 250–270
  ms per worker slice; with the fix, about 65 ms (the daemon's own git commands keep their probes). The `ps` reads,
  and the sampler's one-time Linux `getconf CLK_TCK`, now use the plain shell entry. That entry still runs the same
  pre-spawn trust check and refuses the same hostile linked checkouts, by name, before any `ps` runs. The sampler also
  takes one process snapshot per sample, where it took two when the worker's process group was recorded.

## v2.7.2 — a test baseline is captured with the runner the test gate uses

**v2.7.2** ships one product fix. It was made by hand and proven by its own `tickmarkr verify`: build, lint, evidence,
scope, executed acceptance, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the
full suite. No `tickmarkr run` was used.

- **A test baseline is captured with the same runner environment the test gate uses (affected: ≤ 2.7.1).** The test gate
  ran a manifested test command with the worktree's `node_modules/.bin` first on `PATH`; the baseline capture ran the
  same command with the inherited `PATH`. A test command that names a repo-local runner bare (`vitest run`, not
  `npm test`) therefore resolved in the gate but was missing in the capture whenever tickmarkr itself was started
  without `node_modules/.bin` on its `PATH`. The baseline came out unmeasured: tests that already failed on the base
  were billed to the task as regressions instead of being forgiven, and the single diagnostic run a test-red repair may
  get before the full suite was never admitted. The capture of a manifested test command, and of the tip-verify test
  command, now uses the test gate's own runner environment, built on the environment the caller supplies, so supplied
  evidence variables still reach it. Build, lint and commands that are not manifested keep the inherited environment.
- **Internal, no behavior change.** Two checks inside the run daemon are now exported unchanged, so their case tables
  run in-process: whether a red lies outside the task's scope, and what one isolated rerun of a timeout-shaped red says.
  `doctor`'s tests no longer reach the developer's own Orca or installed `tickmarkr`.

## v2.7.1 — probes, paths and the dead-worker check stop misreading what they cannot see

**v2.7.1** ships seven product fixes. Each was made by hand and proven by its own `tickmarkr verify`: build, lint,
evidence, scope, executed acceptance with one test per row of its closed case table, cross-vendor review
(`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the full suite. No `tickmarkr run` was used. 2.7.1 was
first cut with two of these fixes; its public CI went red when the dead-worker check parked a test worker (the check is
hardened below), so it was never published, and it ships now with all seven.

- **A model probe no longer reads a bare number as an auth failure (affected: ≤ 2.7.0).** Doctor's per-model probe
  failed any output holding a bare number from 400 to 499, so qwen's healthy telemetry `"totalGenerationDurationMs":438`
  marked a working model unauthorized and dropped its channel. A 4xx now counts only where the output labels it as a
  status: `HTTP 401`, `HTTP/1.1 403`, `status 401`, `status code 401`, `"statusCode":401`, `"httpStatus":401`,
  `httpStatusCode: 403`, `errorCode: 401`, `code: 403`, `Error: 401`. A label counts only as a whole word — `unicode`,
  `zipCode` or `éstatus` before a number is no label — and the auth-word checks (`unauthorized`, `forbidden`, …) are
  unchanged. The probe's quota reading drops the bare `429` the same way. The change only narrows: no probe output that
  2.7.0 read as healthy fails now (checked over about 487 000 generated outputs), with one declared exception — a "Too
  Many Requests" sentence fails as a quota error even without a number. Contract change: a probe that prints a bare
  `401` and exits 0 is no longer a failure.
- **A bare 429 no longer fails a task over to another model (affected: ≤ 2.7.0).** The daemon's quota-banner and stall
  readers read any bare `429` as a quota signal, so a worker whose final output held line numbers (`427 428 429 430`) or
  a diff listing (`429:`) was switched to another model for a quota it never hit. A quota signal is now a quota phrase
  or a `429` the output labels as a status (`HTTP 429`, `status code 429`, `"statusCode":429`, `Error: 429`); the
  leftmost one wins, and the quota-banner record names the pattern that matched. The model probe and the daemon now
  share one phrase list and one label grammar. Declared: "too many requests" is a quota phrase in the daemon too, with
  or without a number.
- **A worker that has just finished is no longer parked as dead (affected: ≤ 2.7.0).** The dead-worker check parked a
  worker when its pane, its process tree and its worktree all showed nothing — but a subprocess exits before its output
  stream closes, so a worker that had just finished could look gone while its result was still in flight. A worker is
  now parked as dead only when its transport confirms the stream is closed and a read taken after that is still empty;
  each driver answers for itself, and the herdr and orca panes, whose closure is the pane being gone, behave exactly as
  before. The park records the transport's state, so a worker that really was killed shows its signal.
- **Non-ASCII, tab- or space-holding file names are matched and read verbatim (affected: ≤ 2.7.0).** The scope gate read
  `git diff --name-only` without `-z`, so git's quoted form of an accented or Arabic file name (`"docs/caf\303\251.md"`)
  could never match `files[]` — the gate failed it on every attempt, whatever the spec declared — and compile warned
  that a tracked non-ASCII context file was missing from the worker's checkout. Path listings that feed a match now use
  `-z`. Patch text is decoded once, correctly: the acceptance judge's citable changed lines and the artifact manifest
  share one decoder for git's quoting (octal bytes decoded as UTF-8, git's tab after a space-holding name dropped
  exactly, a `diff --git` header read only the way git itself reads it), so a judge citing `docs/café.md` matches the
  changed file; before, the manifest decoded such a name with literal backslashes and the judge's list held the quoted
  form.
- **A git that never answered the ref-store pin probe is no longer taken for an old git (affected: ≤ 2.7.0).** Before
  tickmarkr runs its own git in a linked checkout, it probes whether the git on PATH honours `GIT_REFERENCE_BACKEND`
  (git ≥ 2.54); one that does not runs under a weaker guard, with a warning naming git 2.54. Every failure of that probe
  was read as "too old", so a spawn error (`EAGAIN`, `EMFILE`) or a timeout under load silently weakened tickmarkr's own
  git and blamed the git version. Now only a git that ran to completion and whose answer was read counts as too old — a
  pre-2.54 git exits non-zero and keeps the weaker guard and its warning. A probe that timed out, was killed, could not
  start or overflowed its output buffer is asked once more, and a second non-answer refuses own git by name ("could not
  tell whether this git honours the ref-store pin: the probe (git symbolic-ref refs/tickmarkr/ref-pin-probe) did not
  complete twice (<cause>)") instead of running it without the pin; the cause names an error code before a signal, so an
  overflow Node killed reads "failed with ENOBUFS".

## v2.7.0 — the run daemon stops freezing while it counts live test suites

**v2.7.0** ships one product fix and two test-suite repairs. Each was made by hand and proven by its own `tickmarkr
verify`: build, lint, evidence, scope, executed acceptance, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing
Claude-authored work) and the full suite. The product fix's acceptance runs one test per row of its closed case table.
No `tickmarkr run` was used and no speed improvement is claimed.

- **The run daemon no longer blocks its event loop while it counts live test suites (affected: ≤ 2.6.9).** Before each
  gate command, and when a run resumes or starts without a host timing reference, the daemon waits while another test
  suite is live in the repository. To find one it asked every runner-looking process outside its own tree for its
  working directory and its inherited `TICKMARKR_SUITE_PARENT` marker, one synchronous `lsof` and one synchronous `ps`
  per process. On a busy host those calls chained into one continuous block that held the daemon's event loop: 44 s
  measured in a test that runs the production daemon in-process, near vitest's 60 s worker RPC bound. The census now
  reads `/proc` where it exists, else asks every process at once: one asynchronous `lsof` and one `ps` per snapshot,
  plus one `lsof` for suite parents not already asked. Per process it answers what the per-process probes answered,
  failures included: a probe that times out, is killed or cannot start answers nothing even if it printed rows first,
  and a process id `lsof` or `ps` cannot take never joins the shared list, so it cannot erase the other processes'
  answers. Two bounded residuals remain: a process whose working directory sits on a hung network mount can time out the
  whole probe, and a `ps` output above 16 MiB answers nothing. Both undercount, which only lets two suites overlap;
  every gate still runs and fails closed.
- **Suite health (tests only; nothing the package ships changes).**
  - Full suites were losing their single-fork projects to vitest's "Timeout calling onTaskUpdate", so test gates paid a
    single-fork retry (all 8 in the 2.6.8 runs). The cause was `tests/gates/obs55-oracle.test.ts`, which listed a whole
    repository's tests with a synchronous child and held its worker 70.5 s, past the 60 s worker RPC bound. Its vitest
    children are asynchronous now: the proving verify's full suite passed on its first invocation with no single-fork
    retry, and two instrumented full runs showed zero worker RPC timeouts.
  - The `tests/setup.ts` containment for an installed ≤ 2.6.7 harness is gone: it removed that harness's
    verification-job token and its forced git config from the suite's environment. From 2.6.8 that config reaches only
    tickmarkr's own git children and a nested job ignores a foreign token, so the suite no longer needs it.

## v2.6.9 — three hand fixes ahead of a retirement date

**v2.6.9** is a patch of three small fixes, released before codex retires `gpt-5.5` on 2026-10-14T19:00Z. Each was
made by hand and proven by its own `tickmarkr verify`: build, lint, evidence, scope, executed acceptance with one test
per row of its closed case table, cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work,
approved all three) and the full suite. No `tickmarkr run` was used and no speed improvement is claimed. The queue
that was planned as 2.6.9 moves to 2.7.0 unchanged (the operator set the next version to 2.7.0 after this entry was cut).

- **Doctor reads codex's retirement notice for a model the CLI hides, and routing honours the hide (affected:
  ≤ 2.6.8).** Codex hides a model before it retires it, and the cache reader dropped hidden rows before reading their
  notice, so a configured `gpt-5.5` got only "CLI no longer reports it" — no date, no successor. A dated notice is now
  read from hidden rows too, and doctor prints "retires <date> per the CLI's notice (the CLI no longer lists it);
  successor <id>" (or "retired …" after the date) in place of that line, also when the cache lists nothing at all. A
  hidden row is never listed and never recorded as known clean; an undated, malformed or missing notice records
  nothing. **Routing:** tickmarkr already stopped routing a configured model the CLI does not list, but only while the
  CLI listed at least one other configured model. Doctor now also records which models the CLI explicitly hides, and
  routing leaves a hidden configured model out even when no configured model is listed. A model with no such evidence —
  including every model in a doctor record written before 2.6.9, until the next `tickmarkr doctor` — keeps the old
  behaviour. This exclusion has no Fleet override yet (retirement-date routing and its override are planned work).
  `gpt-5.5` leaves the default codex seed and its context window, and the comments no longer name a fixed successor.
  Without `gpt-5.5` the default frontier pool is one model smaller. **Visible effect:** with the shipped defaults, an
  unpinned frontier pick (such as a `migration` task) is spread by a task-keyed rotation over one fewer channel, so a
  given task can land on a different frontier model than under 2.6.8 — the repository's own fixed-task case moved from
  `cursor-agent:claude-fable-5-1` to `codex:gpt-6-sol`. Pin the shape in your overlay if you need a fixed pick. If your
  own overlay classifies `gpt-5.5`, tombstone it (`gpt-5.5: null`).
- **Fleet: Space picks in every single-select picker (affected: ≤ 2.6.8).** In the presets, classify (channel and
  tier steps), assign, pool-mode, reach and judge pickers, Space now picks exactly as Enter does. Multi-select pickers
  (candidates, prefer) still toggle on Space, the add-model and classify-note fields still type it, and a lift still
  confirms only on Enter. On the review screen `q` with staged edits now asks a second time before discarding them, as
  `q` does on every other screen; `n` stays the explicit discard.
- **A bad models.dev payload no longer makes the catalog cache unreadable (affected: ≤ 2.6.8).** `tickmarkr doctor
  --refresh-catalog` (and the seven-day refresh guard) kept the fetched models.dev payload before checking it. When
  that payload was invalid and another leg (Artificial Analysis or LiveBench) updated in the same refresh, the cache was
  written with it, every later read fell back to the vendored catalog, and the refresh still reported the other leg
  updated. The payload is now checked first: the cached models.dev data stays byte-identical, the other leg still
  merges, and models.dev is reported failed.

## v2.6.8 — promises kept

**v2.6.8** scopes git hardening and proof ownership to tickmarkr's own work, fixes test budgets and review launches, repairs beat recovery, and makes review briefs and skills truthful. It answers the seven 2.6.7 promises below; **P6 is not delivered**, and P5 has a changed promise. Both runs used the **installed 2.6.7 engine at concurrency 2**. Run `run-20261006-034217-0000000000000290`: **2 of 8 merged (T3, T6), closed partial, 7.46 h**; its run-end tip test failed, then a fresh deterministic verify passed the same tree and the failure was classified as a non-reproduced flake. Run `run-20261006-151757-0000000000000311`: **5 of 6 merged (T1, T2, T5, T7, T8), T4 parked, closed partial, 9 h 19 m** (559 m 48 s), with **31 recorded worker dispatches** (T1 7, T2 4, T4 12, T5 5, T7 2, T8 1). Tip build/test/lint passed fresh on `e574c7c14001`; outstanding checks were known and 0. **Neither run was green; no runtime improvement is claimed.** No task was waived in either run. Distinct cross-vendor reviewers returning verdicts: three in run 1 — `codex:gpt-6-astra` and `codex:gpt-6.1-sol` (OpenAI) reviewed Claude-authored T1–T5; `claude-code:fable` (Anthropic) reviewed Grok-authored T6. Run 2 had two (`codex:gpt-6-astra`, `codex:gpt-6.1-sol`, both OpenAI reviewing Anthropic-authored work). `qwen:qwen3.8-max` returned no verdict.

- **T1 — a review launch failure never retires a reviewer (affected: ≤ 2.6.7).** A failed launch gets one bounded retry of the same reviewer on the same candidate before another eligible reviewer is picked; if none can launch, the task parks with missing review proof. Launch failures never count toward retirement, including after resume or in `plan`. Two genuine non-launch no-verdicts still retire a reviewer for the run, and each pick reads the live retirement state. Checkout proof considers every row read: an earlier matching frame cannot hide conflicting or malformed evidence, and a read cut off at its ceiling reports a checkout-proof timeout.
- **T2 — P1, forced git settings; P2, inherited verification tokens; P3, live git-metadata redirection (affected: ≤ 2.6.7).** Hooks and fsmonitor are disabled only for tickmarkr's own git children, so build, test and acceptance commands can run their fixture hooks. A nested tickmarkr ignores a foreign `TICKMARKR_VERIFICATION_JOB_TOKEN` and owns its own proof; the outer owner still reaps its recorded descendants. Users under a 2.6.8 engine no longer need the 2.6.7 suite-side environment scrub. P3 uses a **default ref-store pin** and trusted gitdir/common/worktree paths for covered own-git children in linked checkouts, with a declared **worktree capability** at creating callers. **The ref-store pin needs git 2.54 or newer** (the release that lets a reference backend name its directory). With an older git, tickmarkr's own git still runs — with the trusted paths and the post-exit `commondir` recheck only, the 2.6.7 guard — and says so once. A changed `commondir` refuses the result; a refused add rolls back the checkout, registration and created or moved branch. Named residuals: see Security.
- **T3 — P4, untimed tests get the finite battery ceiling (affected: ≤ 2.6.7; merged in run 1).** A new or baseline-red file is no longer killed merely for exceeding both 10 seconds and three times the suite's slowest file. Measured-green files retain bounded slack; a held file still becomes a named infrastructure hang at its active budget and its process group is joined. Darwin overdue polls credit independently recorded kernel sleep before the kill decision; unreadable evidence credits zero and the command ceiling still applies. Only the most recent sleep segment is visible, so multiple sleeps or maintenance DarkWakes during a long lid-close can still under-credit and cause a hang.
- **T4 — P6, temporary-path false regressions, is NOT delivered.** A baseline failure containing a child run's random temporary paths still reads as a new regression, **exactly as in 2.6.7**. T4 never merged and moves to 2.6.9 after **17 review rounds: five in run 1, twelve in run 2**. Review found the candidate could fuse consecutive quoted-string failures: fixing the later failure made an unchanged earlier one look new. That candidate regression does not ship. The final review still found changed later values hidden by custom printers resembling built-in values, and false rejection around escaped-newline whitespace. The re-spec must bound readings at the next complete failure and cover custom printers and the two-failure control.
- **T5 — P5, beat teardown identity and recovery, ships with a CHANGED promise (affected: ≤ 2.6.7).** Linux's briefly unreadable exiting-process command line is unknown until a complete read or confirmed death decides; changed identity still refuses. An unowned legacy arm's refusal prints its migration command and names a live writer to stop first. The next ordinary start, stop or legacy write recovers a proven-dead claim or killed compliant recovery taker's leftovers with a notice, without manual file removal. Live or unknown holders remain protected; `status` writes nothing and names the recovery command. **An arbitrary external filesystem writer editing, replacing or deleting claim, lock or record files outside the protocol is a declared residual**, beyond existing identity-mismatch refusals. (include legacy-arm refusal and killed-taker recovery).
- **T6 — P7, the unidentified 240-second fixture-ordering wait, gets diagnostics (merged in run 1).** All eight ordering/conflict scenarios run in owned children. A 60-second watchdog prints the run/scenario, task journal tails and both barrier states before expiry fails. Expiry freezes, kills and joins owned children before repository cleanup; survivors or unreadable process censuses retain named failed outcomes. **Diagnostics and owned fixture cleanup shipped; a product cure for the unidentified wait did not.**
- **T7 — review briefs keep independent judgement (affected: ≤ 2.6.7).** Approval reasons reach repair workers but no longer prime reviewers to regard a previous finding as resolved. Finite nested brace alternatives authorize every deduplicated owned suite; unsafe or unbounded expansion grants none. Standalone verification with no carried findings keeps a valid material-red verdict even when the reviewer volunteers closure ids. Real carried findings still require valid closure; unrelated closure remains refused.
- **T8 — the shipped skills use the lifecycle they describe.** Orca and Herdr run/resume recipes launch one detached daemon with an advancing log that survives the launcher session, without a daemon pane or extra narration split. Both journal watchers say **EXECUTION COMPLETE** and require current status for outstanding checks; historical run-end cannot certify green. Waive guidance requires executed evidence and distinguishes static reads. Beat guidance uses the shipped migration and recovery commands; status observes and never recovers.

**Fixes landed beside the run.**

B0 and B-KEYS were verified one at a time, each with its own green `tickmarkr verify --base` verdict: build, lint, evidence, scope, executed acceptance, a cross-vendor review (`codex:gpt-6-astra`, OpenAI, reviewing Claude-authored work) and the full suite.

- **B0 — configured Vitest releases its lease once owned forks finish (affected: ≤ 2.6.7).** The close hook no longer waits out its 10-second deadline on the runner's tooling child. A single pre-fork snapshot keeps live test forks out of the tooling set; nested runners hold the lease until exit. Measured `tests/config/vitest-cache.test.ts` duration went from about 110 seconds to 22 seconds; this is a fixture measurement. (`530662a9`), with its repair (`14778ea0`).
- **B-KEYS — Fleet cursor moves reuse unchanged rows (affected: ≤ 2.6.7).** Cursor moves no longer recompute every row's reach and setting holder. Staged edits refresh the rows. The repair also refreshes them when either overlay changes during the session, so outside routing edits appear on the next frame while unchanged cursor moves retain the saving. (`db285540`), with its repair (`194a363b`).

**Known limitations and the 2.6.9 queue.** P6's temporary-path false reds, operator/raw read-only git coverage and the broader descendant-reap proof carry forward. P7's diagnostics do not establish a cure. Darwin's last-sleep-only credit and T5's arbitrary external filesystem writer remain declared limits.

**Deferred to 2.6.9 — B-DEAD.** Doctor's dead-channel marking and Fleet's one-action removal do not ship in 2.6.8: they were held back after six review rounds, each finding a new false positive or gap in reference checks. The Grok default `grok-composer-2.5-fast`, which the Grok CLI does not offer, also stays unchanged until then.

**Deferred to 2.6.9 — B-POOL.** The opt-in reviewer backstop (`review.backstop`) does not ship in 2.6.8: its review found a pick-path gap after a primary returned no verdict, and its repair did not pass verification before the release. No RF-1 exception ships; reviewer selection keeps its 2.6.7 rules.

**Deferred to 2.6.9 — B1 and B2.** The set-based CI proof and four-shard public CI were held back after three review rounds and do not ship in 2.6.8. Public CI keeps its 2.6.7 two-job form.

**Security.**

- **P3 — a live worker or surviving descendant could redirect tickmarkr's own git between check and use (affected: ≤ 2.6.7).** Covered own-git children now pin the trusted gitdir/common/worktree paths **and ref store by default**; worktree creation requires a declared capability. Trust is checked afresh, and a changed `commondir` refuses the result. A missing or redirected `commondir`, or a present `config.worktree` under enabled worktree config, refuses before git starts. **Named residuals:** with **git older than 2.54** there is no ref-store pin, so refs still resolve through the `commondir` file and a rewrite between the check and the child's exit can reach another store before the recheck refuses the result (upgrade git to close it); a `config.worktree` planted **after** the check when `extensions.worktreeConfig` is already enabled can still be read; **your own git** still follows planted metadata; **operator raw git** (`init`, `approve`, `compile`, model lints) and **remaining raw read-only lookups** are outside this release and queued for 2.6.9. The pin does not retire the earlier repository-inspection advice.

## v2.6.7 — one proof per candidate

**v2.6.7** pays for one full proof per merge candidate instead of a selected screen plus a full run, runs that proof as one owned verification job, makes one review report a whole class of defect, refuses redirected git in seat-run checkouts, lets Fleet act on every real member of a grouped row, and ships `tickmarkr beat start|stop|status`. It answers all three 2.6.6 promises (git redirection, grouped Fleet rows, H). Run `run-20261003-201820-0000000000000269`: **6 of 6 tasks merged** over eight laps, green at run-end (done 6; failed, human, blocked and pending empty; owed checks known and 0; tip test fresh on a7e23916, 403 test files present and 401 executed, build and lint reused on the same tree; no task waived). No runtime improvement is claimed from this run, which was built on the installed 2.6.6 engine; concurrency stays 2 until a comparable run on 2.6.7.

- **T1 — the gate order spends the test budget last.** The cheap gates run first; a fresh or semantic-repair candidate then runs acceptance and review together before any test payload, and a decisive semantic red ends the round with no test run. Only an attributed behavioural test-red repair may buy one diagnostic first, and only when it is cheap (ratio ≤ 0.15 and ≤ 60 s estimated); otherwise ONE full verification job follows. Nothing merges until the full suite has passed on the exact merge-candidate commit.
- **T2 — the proof is one owned verification job.** Discovery, the first pass and one exact stranded continuation are one job under the repository lease; concurrent jobs are isolated by capability, a dead holder's lease is reclaimed, the lease is released before an unrelated infrastructure retry, and the manifest report records each job's timings and parent links.
- **T3 — one review reports the whole class.** The reviewer is asked for the violated rule, every in-scope counterexample it found, the boundary it searched and what remains uncertain, so a same-class defect is not dripped out one round at a time.
- **T4 — tickmarkr's own git refuses a redirected checkout** (see Security). Only Codex workers get the git-metadata grant; Codex judge, review and consult seats launch with no write grant.
- **T5 — Fleet membership acts on every grouped member's real id.** Reach, classification, admission and membership edits on a collapsed-variant row or a catalog fold apply to every real member; a row whose members disagree reads `partial` and names each one. Same-session admission of such a row works again (the 2.6.6 guard is retired). FLEET.md documents it.
- **T6 — H shipped: `tickmarkr beat start|stop|status`.** `start` launches one detached `--loop` beat per tier and exits 0 only after reading back that child's own advancing beat; `stop` retires only the recorded generation and reads back DISARMED; `status` writes nothing and exits nonzero for STALE, MISMATCH or UNREADABLE. The auto, loop and overseer skills now use these verbs instead of a hand-rolled setsid/nohup recipe. `beat <tier> --status` remains as the legacy spelling.

**Fixes landed beside the run (each with its own `tickmarkr verify --base` verdict and a cross-vendor review).** T1's and T6's final in-run reviews were static, so an out-of-band executed review of both diffs ran before release. It found two defects:
- **A full green is never certified from a test listing that changed the set of collectable tests (affected: ≤ 2.6.6).** A listing whose own run created a new test file (for example an ignored, generated test) could certify a green on the smaller set while the current set held a red test. The re-proof now lists again and requires the same set; an unstable set is never a full green. (`aed0ed9e`)
- **Legacy `beat` writers re-check the complete owned arm generation** (found in T6 before release; never shipped). A tick, `--new-arm` or `--stand-down` after the owner's arm epoch was replaced is refused by name and writes nothing, and a superseded loop exits. (`1abdfaa3`)
- **A test file that failed in the baseline is no longer killed as a hang once it passes (affected: ≤ 2.6.6; found by the release's own standalone verify).** Each file's hang budget came from its baseline duration even when that file had failed there and stopped early, so a task that fixed a slow failing test could see the passing file killed as an infrastructure hang, every retry alike; 2.6.7's diagnostic screen also costed such a file by its failed run. A file that was red in the baseline is now budgeted as untimed and never buys a diagnostic, and a failing baseline captured by an older version (including a cached one) is read the same way. (`1f7f8840`)
- **A fast test suite's millisecond timings no longer shrink a file's hang budget to milliseconds (affected: ≤ 2.6.6; found by the release's public CI).** Each file's hang budget came from its baseline timing, so in a suite whose files take a few milliseconds a new or slightly slower test file, or a brief scheduling delay, got a budget of a few milliseconds and was killed as an infrastructure hang. A file's budget is now at least 10 seconds, unless the whole battery's ceiling is lower. A new test file that runs longer than both 10 seconds and three times the suite's slowest file can still be stopped as a hang (queued for 2.6.8). (`d367881f`)
- **`tickmarkr beat stop` on Linux no longer refuses its own exiting beat** (found by the release's public CI before release; never shipped). Linux frees an exiting process's command line before the process is gone, so the stop could read the beat it had just signalled as a changed process, exit 1 and keep the owner record; a failed start's rollback had the same wait. Both now keep waiting through that read, and a different start time still refuses. (`2123a5b6`)
- **A worker child that exits during cleanup no longer parks the task (affected: ≤ 2.6.6; found by the release's public CI).** When tickmarkr reaped a worker (a stall, a dead channel, a hard timeout) at the moment one of its short-lived child processes was exiting, that child could read as still running with no readable working directory, so the reap reported "cleanup unknown" and parked the task for a human instead of failing it over automatically. The reap now checks a fresh process listing and spares a child that has finished; a child still running with an unreadable working directory still stops the reap. (`0be5a770`)
- **A finished worker whose cleanup cannot be checked parks the task instead of failing it silently (affected: ≤ 2.6.6; found by the release's public CI).** When a worker exited normally but tickmarkr could not read its process listing to confirm nothing it started was still running, the task was marked failed with no notice, even though its work was committed, and with kept panes its pane was left open. It now gets the same recheck-able park as a reap before harvest ("worker could not be reaped before harvest"; `tickmarkr approve <runId> <taskId> --recheck`), its gates never start on an unchecked tree, and a kept pane still closes at run end. A process that is still exiting gets up to three fresh listings, 100 ms apart, before it counts as still running. (`9ff5f93f`)
- **Claude workers no longer join Remote Control (affected: ≤ 2.6.6; found before release).** With the Claude Code setting `remoteControlAtStartup: true`, every interactive or resumed Claude worker registered as a Remote Control session and as a peer of your other local Claude sessions, so a message sent to it there reached the worker without tickmarkr recording it. The gates still verified every result, so no unverified work could merge. Both launches now turn Remote Control off for the worker; headless workers never registered. (`2bbb45bd`)
- **`docs/codebase/TESTING.md`** describes the new lease, gate order and repair selection. (`1d9c62f5`)

**Known limitation (queued for 2.6.8).** Every shell tickmarkr runs, test commands included, now carries `core.hooksPath=/dev/null` and `core.fsmonitor=false` in `GIT_CONFIG_PARAMETERS`, and child processes inherit it. If your test suite expects real git hooks to fire in the repositories it creates, those tests fail inside tickmarkr gates and the baseline forgives the failure. Clear `GIT_CONFIG_PARAMETERS` for that suite's own git until 2.6.8 scopes the setting to tickmarkr's own git. Likewise, every shell a verification job runs carries `TICKMARKR_VERIFICATION_JOB_TOKEN`, so a tickmarkr started from inside a gate (for example a test suite that itself runs tickmarkr) adopts the outer job as its own; clear that variable in such a suite until 2.6.8 ignores an inherited token.

**Security.**
- **A seat could redirect the git that tickmarkr runs in its checkout (affected: ≤ 2.6.6; the residual named in the 2.6.6 notes).** A worker's grant makes its linked git directory writable, so a seat could point `commondir` elsewhere, or plant a `config.worktree` program. 2.6.7 re-checks every covered git call tickmarkr makes in a seat-run checkout, with no cached verdict: the expected common directory comes from the seat-denied gitfile and the ordinary `<common>/worktrees/<name>` layout, never from `commondir`. A missing or redirected `commondir`, or a `config.worktree` when `extensions.worktreeConfig` is on, is refused by name before git starts. Those git calls also run with hooks and fsmonitor disabled, and owed `diff`/`show`/`log` add `--no-ext-diff --no-textconv`. `npm test` proves this with real git in temporary repositories: hostile `commondir` and `config.worktree` are refused, and witness hooks never run. It does not prove a real Codex seat writing the redirect. **Not closed in 2.6.7 (queued for 2.6.8):** a live Codex worker can still change its own worktree metadata between a check and the daemon's next observation, and surviving sandboxed descendants may keep that access. Git you or tickmarkr's operator commands run outside seat-run checkouts (`init`, `approve`, `compile`, model lints) is not covered. tickmarkr never protects your own git against metadata that was already planted, so the 2.6.6 inspection advice still applies.

## v2.6.6 — survive interruptions, grade honestly

**v2.6.6** lets a run survive its own interrupted baseline capture, gives both gate loops one bounded settlement path, and keeps recovery, proof readers and release graders honest about what they measured. Run `run-20261002-121146-0000000000000248`: **9 of 10 tasks merged; H was cut** (below). Run-end: done 9; failed, blocked and pending empty; human = [T8] (H, cut by operator ruling); tip build/test/lint fresh on 46b50af5. **Not green by the full rule:** T10's review was waived in-run, and its owed review, run after the run, came back red (see "Fixes landed beside the run"). `tickmarkr status` for this run keeps reading `outstanding 1 (T10 review)` by design, because 2.6.6 cannot discharge an owed check whose review was red and whose fix landed on top.

- **T1 — one settlement path after gate results.** The daemon's two post-result ladders are one closure with the same order (no eligible reviewer → infra → diff cap → adjudication → outside scope → disposition).
- **T2 — a resume survives an interrupted baseline capture.** A missing baseline is recaptured on the recorded base ref in a detached pristine worktree and published atomically before any gate; a moved HEAD never becomes the baseline, and changed gate commands refuse by name.
- **T3 — a behavioural test timeout with runner diagnostics is re-measured once.** The exact selection reruns after the host calms; both receipts are kept and the second measurement is authoritative.
- **T4 — the park watcher sees every complete park after the last acknowledgment,** including a park released later, and never advances past a torn journal tail.
- **T5 — killed and partial proofs never grade green.** The shipped classifier and CI grader add `INFRA_KILLED` (exit 3) for a runner shutdown or cancel with no failed test, and a short or never-started proof grades `RED reason=partial`; `verify:export` checks one summary per log section.
- **T6 — a proof page counts as absent only when it was read completely.** A truncated, blind or unreadable checkout page stays unread, so two ordinary read failures strike a seat and two genuine absences do not.
- **T7 — `verify --author` resolves any installed, doctor-listed identity,** including a model outside the routable review pool, without widening who may review.
- **T9 — Codex seats get a minimal git-metadata grant** (see Security), and `tickmarkr doctor` executes the grant in a linked fixture: a real commit must succeed and writes to hooks or the shared config must be denied, with a blocking `escape` verdict when they are not.
- **T10 — Fleet edits reach the layer that actually holds the setting.** Fleet shows where each allow/deny entry lives (path, line, scope) and writes the repository or user overlay that makes the edit effective; one review names the destination, and mixed destinations refuse with a reason. A newly classified model can be admitted in the same session.

**Cut from this release.**
- **H (T8) — Darwin beat lifecycle** (D-879/OBS-788) did **not** ship. The canonical recipes keep the 2.6.5 placeholder. A fail-closed shell recipe could not be made safe against every process race within the skills (attempt cap reached), so H moves to 2.6.7 on a shipped `tickmarkr beat` owner with an atomic lock. The spec's "all ten survive" does not hold for 2.6.6.

**Fixes landed beside the run (each with its own `tickmarkr verify --base` verdict and a cross-vendor review).**
- **Fleet no longer claims a collapsed variant row is admitted when it is not.** A row that groups effort variants (for example a cursor-agent model shown without its `-max` suffix) could read "in" after a same-session classify-and-admit while production still excluded the real model. 2.6.6 does not offer same-session admission for such a row: classify it, save, then admit it in the next session. (`448a3592`)
- **Fleet leaves an unchanged anchored list and its aliases byte-identical.** Admitting a model no longer rewrites an untouched `&anchor` list's `*alias` elsewhere in the file. (`311a7655`)
- **The placement audit no longer tolerates an unacknowledged board close** (C-16): the keep-forever case tears down with a direct close again. (`63dabf7a`)

**Known limitation (fixed in 2.6.7).** Fleet's membership edits on a grouped row (collapsed effort variants, or several gateway ids folded into one catalog model) act on the row's representative model only. An "out workers" pick on such a row can leave another member, or the real variant model, routable to workers, and a deny on a non-representative member does not change the row's reach. Until 2.6.7, deny or admit such a model by its full id (for example `cursor-agent:gpt-5.6-sol-max`) in your config.

**Security.**
- **Codex seats could write the shared git hooks and config (affected: ≤ 2.6.5).** Codex launched with the whole git directory writable, so any Codex seat (worker, judge, reviewer or consultant) could write `<common>/hooks` or `<common>/config`, which tickmarkr's own git and your git later run. 2.6.6 grants only the worktree's own git dir (when it differs from the common dir), `objects`, `refs` and `logs`; `tickmarkr doctor` proves a real commit and denies hook and config writes. **Inspect** any repository where Codex ran under ≤ 2.6.5: `.git/hooks` (only `*.sample` expected), and `git config --local --list` for `core.hooksPath`, `core.fsmonitor`, `filter.*` or `diff.external` you did not set. **Residual, not closed in 2.6.6:** a linked worktree's `<gitdir>/commondir` (and `config.worktree` when `extensions.worktreeConfig` is on) stays writable, so a seat could redirect later git operations; daemon-side git hardening is the 2.6.7 fix. `npm test` cannot prove the real Codex CLI honours the grant; it was proven live on codex-cli 0.160.0.

## v2.6.5 — no dead ends, and no wasted rounds

**v2.6.5** gives every stuck state a lawful exit and stops paying twice for the same round. A failed review round always ends in a recorded exit with a bounded recovery path; a refused scope expansion can be released with its standing reason; a semantic repair is reviewed before its test battery is paid for; and finished cells settle instead of spinning forever. Seat launches get a fair proof window, the run's completion headline requires a known-empty current debt, and doctor reports what actually blocks a Codex commit, a drifted alias or a LaunchServices restart. Run `run-20260930-225704-0000000000000223`: 13/13 merged in one lap, green at run-end (done 13; failed, human, blocked and pending empty; owed checks known and 0; tip build/test/lint fresh on cff74234, 389 test files; no task waived).

- **T1 — listing fixtures survive a slow runner.** Test discovery separates its listing and setup allowance from hang detection, and the repository scanner catches excluded archive children joined to `specs`.
- **T2 — native process-title churn is prevented at the shell boundary (Darwin).** Every child shell gets one quoted preload in its effective `NODE_OPTIONS` (opt out with `TICKMARKR_NATIVE_PROCESS_TITLE=1`); npm's secret hiding is kept. **Upgrade note: on macOS, cached gate verdicts and verify baselines recapture once after upgrading**, because the effective preload identity is part of the runner identity.
- **T3 — doctor reports the real Codex linked-worktree commit restriction.** A zero-token linked-worktree `index.lock` probe with an ordinary-file positive control replaces the guess.
- **T4 — review seats get a fair checkout-proof window** (10 s injected, 20 s ceiling), and the typed launch cause is retained through the gate.
- **T5 — every failed review round has a lawful exit and a bounded recovery path.** Held rows are published and pending parallel work is cleared at both round boundaries and before a thrown round fails the task.
- **T6 — a semantic repair is reviewed before its test battery.** Carried material findings run the cheap gates, then acceptance with review, then the test screen, then the unchanged merge-candidate battery; a full suite's green stands only for the identity it measured.
- **T7 — each prior finding gets its own heading,** so closure maps to the right material.
- **T8 — Fleet saves Auto as a lower-layer pin mask** and previews the staged metadata it will write.
- **T9 — discovery coverage and alias drift resolve from sourced identities.** Doctor refreshes coverage at most once after discovery; plan's single-seat advisory counts exactly only for never-dispatched tasks and says unknown otherwise.
- **T10 — doctor and standalone verify detect a LaunchServices restart** (Darwin) as a best-effort advisory that never changes verify's verdict, JSON or exit code, and never refreshes doctor's auth freshness.
- **T11 — unfinished gate cells settle at terminal boundaries** to unknown when their task parks, fails or blocks, or when execution ends.
- **T12 — every completion headline requires a known-empty current debt.**
- **T13 — a refused scope expansion can be released with its standing reason** (`approve --reason` on the open scope-request park).

**Fixes landed beside the run (each with its own `tickmarkr verify --base` verdict).**
- **The skills keep the daemon and its board in the orchestrator's tab.** `tickmarkr run` and `resume` launch as a host-owned split of the orchestrator's own pane (Orca and herdr forms; an overseer fallback targets the recorded orchestrator handle, never its own terminal), and seat beats run detached and invisible, one per seat, with an idempotent start/stop and a run-end stop.
- **The daemon's board keeps its rails, gives stacked titles room, and gains a Log view.** The board a run places beside its terminal now shows the same side rails as the manual cockpit; in the stacked (narrow) band the task title uses the rest of the line; and a fourth view, **7 Log**, shows the run journal through the daemon's own narration formatter, following the tail by default, with paging that survives a journal append between refreshes.
- **`tickmarkr verify` re-captures its baseline when the runner changes.** The cached standalone baseline is keyed on the effective runner inputs (the same identity the daemon uses), so a changed preload, `NODE_OPTIONS` or native-title mode recaptures once instead of reusing a baseline measured under another runner.

## v2.6.4 — honest state, and a faster run

**v2.6.4** makes what tickmarkr reports match what is still owed, and trims repeated work. A waive now records the check it leaves owed, and a matching verify discharges it; status, report and the run's green rails read that current debt. Standalone verify finishes its semantic gates before it leases the test suite. Codex retirement and window knowledge, user-layer model choices, alias-aware exclusions and live board reads are corrected. Run `run-20260929-184142-0000000000000204`: 13/13 merged over six laps, green at run-end (done 13; failed, human, blocked and pending empty; tip build/test/lint fresh on 61068fde, 385 test files).

- **T1 — the keys ledger repeats less runner work.** Setup, child runs and assertion bodies are profiled separately; the ledger stays an independent mutation oracle.
- **T2 — doctor carries Codex retirement knowledge.** A listed model's retirement date and successor persist in health and render in lints; known-empty retirement metadata is distinguished from an absent legacy record.
- **T3 — the seven ruled Codex models are seeded together.** gpt-6-astra, gpt-6-sol and gpt-6-luna join the retained models, and all seven windows are 272 000 tokens in both the seeds and the window table.
- **T4 — Fleet and init save machine model choices to the user layer.** Membership, classifications, effort, routing maps, mode and reviewer/consult/judge choices are previewed and committed to the user overlay; repo-shadowed keys are reported and repo bytes preserved.
- **T5 — standalone verify runs its semantic gates before it leases the suite.** Cheap gates, then judge and review concurrently, then the repository lease for the baseline and candidate suites; one accumulated verdict.
- **T6 — a waive records an immutable owed check.** The obligation rides the waive row, survives restart and merge, and is discharged only by validated matching proof.
- **T7 — status and report lead with current facts.** Finished work, wall accounting and what is outstanding come first; first pass is derived from the journal's dispatch, park, approval and merge lineage, and missing lineage is shown as unknown.
- **T8 — run rails and the generated green rule are debt-aware.** Green or verified is claimed only when current outstanding debt is empty and known; exit codes stay execution-based.
- **T9 — compile refuses a single-item brace group** in `files[]`, naming the pattern and the literal-path repair, and explains symlinked scope paths.
- **T10 — tried identities are excluded across aliases** when both channels carry the same probed identity; a missing identity is neutral.
- **T11 — a waived task's unobserved gates still run.** After a scope or evidence waive, build and lint without a prior-round row run as declared gates; assignment restoration honours the alias-aware exclusions.
- **T12 — the live board stays readable while the journal grows.** A same-inode append between stat and fstat is retried; exhaustion keeps the last good snapshot as pending.
- **T13 — cockpit tests wait for final frames** instead of fixed sleeps, and the short-HOME receipt case is restored.

**Known limitations (two review waivers; each task's tip build ✓ and lint ✓).**
- Compile's single-item brace refusal does not see exotic backslash runs before a comma or brace inside a group; such a group compiles as it did in 2.6.3. Queued for 2.6.5.
- Fleet's routing previews (Shapes, mode, candidate picker) reflect the last reviewed classifications and efforts; an edit shows in the previews only after `w` (review). The review screen and the saved configuration are correct. Queued for 2.6.5.

## v2.6.3 — the run spends its time on the work

**v2.6.3** cuts repeated verification and repair laps without weakening a gate. Trusted repair selection and pooled suites reduce duplicate test screens. Infrastructure-shaped reds are adjudicated before a worker is charged. Semantic disagreement is resolved without an unfounded charge. Recovery finds finished work, and test capacity is accounted through leases and active time. Run `run-20260927-122129-0000000000000171`: 15/15 merged over two laps, green at run-end (done 15; failed, human, blocked and pending empty; tip build/test/lint fresh on e9f444a5, 385 test files).

- **T1 — qualified sync-heavy suites run pooled (OBS-634).**
- **T2 — the walkthrough cites stable symbols (OBS-1192).**
- **T3 — the Orca trust modal is read through the production driver (OBS-1205).**
- **T4 — trusted repair selection is on by default, and duplicate screens are skipped (OBS-635, OBS-1199).** A qualified green of the complete suite on the exact identity is reused before a screen is bought. A screen priced at 75 % or more of the full suite runs the full suite instead.
- **T5 — infrastructure-shaped reds are adjudicated before a repair is charged (OBS-1106, OBS-1072).**
- **T6 — repair briefs cover the declared class, and current findings render once (OBS-1019, OBS-1195).**
- **T7 — semantic delivery and judge disagreement resolve without an unfounded worker charge (OBS-1168, OBS-1196, OBS-1151).**
- **T8 — runtime routing stays inside its pool and its observed identity (OBS-1185, OBS-1186, OBS-1187).**
- **T9 — finished work is recovered through bound rechecks and owned-pane adoption (OBS-1202, OBS-1203, OBS-1204).**
- **T10 — test capacity is accounted through leases and active time (OBS-953, OBS-1190, OBS-880, OBS-1071).**
  - Per-file hang budgets count active time. A detected wall-clock jump is subtracted, and an ambiguous gap is recorded but not subtracted.
  - Host observations are journaled on a change of state.
  - Every runner in this repository shares one suite lease.
- **T11 — evidence redaction and quota expiry are explicit (OBS-1139, OBS-1140).** Overlapping redaction spans are resolved by precedence: token, then assignment, then secret environment value, then benign `$HOME`/`$TMPDIR`. A secret whose value equals or overlaps `$HOME` is withheld whole.
- **T12 — Fleet effort edits use the current lower-layer state (OBS-1188).**
- **T13 — reports show disjoint wall accounting and measured suite telemetry (OBS-1201, OBS-634).**
- **T14 — the Run projection's height follows its content (OBS-1193, OBS-1197).**
- **T15 — recovery fixtures are deterministic (OBS-1189, OBS-1200).**
- **Close fixes (overseer, each verified by `tickmarkr verify`).**
  - The review rubric again counts a regression the diff introduces as material on its own (T6 had narrowed it).
  - The daemon excludes a reviewer only on a malformed verdict. It no longer excludes one whose valid finding happens to contain the word "unparseable".
  - The TESTING.md section T10 could not land in-run is added.
  - A fresh judgment is compared with the newest prior ruling on identical code, so a FAIL that reverses an earlier PASS on the same code is confirmed by a second judge before it charges a repair. The adjudicating judge gets its own pane name, distinct from the judge-retry pane.
  - The repository's test lease kills every paused test process on cancellation, even when a later process listing fails.
  - Evidence redaction treats nested or identical `$HOME`/`$TMPDIR` values as one benign location, instead of withholding them as a secret.
  - The CI log classifier behind `grade-ci.sh` and the public CI wrapper counts only Vitest's own timeout message, not a test that prints a timeout fingerprint, so a clean suite is no longer graded red.

**Measured, and not met.** T1's pooling did not shorten the suite's serial tail. It stayed at about 225 s (target about 60 s), and the stranded single-fork retry still fired on 11 of 25 post-T1 full suites (2.6.2: 5 of 12). The tail moved into the retry rather than disappearing.

**Known and queued for v2.6.4.** The default codex model catalog still seeds a retired model (`gpt-5.6-sol`). Model choices will come from each machine's init/doctor/fleet probes.

## v2.6.2 — the run keeps honest books

**v2.6.2** makes the run's accounts match what happened: failed infrastructure is not billed as worker repair, an approval acts only on the park it was written for, forgiven failures name their baseline, and effort, routing and review context are carried to the invocation that uses them. Run `run-20260925-234935-0000000000000149`: 23/23 merged over five laps, green at run-end (done 23; failed, human, blocked and pending empty; tip build, test and lint fresh on 2e38361d, 380 test files). Every review ran against another vendor than the task's authors. For T6, T8 and T9, whose commits carried both Anthropic and OpenAI authors, no such reviewer existed, so each got an out-of-band third-vendor review before its review gate was waived.

- **T1 — public CI follows the grader (OBS-1184).** The public CI Vitest steps and `grade-ci.sh` share one strict log classifier. Only a proven RPC-timeout-only exit is forgiven; coverage errors, truncated logs, signals and unknown exits stay red.
- **T2–T5 — Fleet and routing (OBS-1143, OBS-1144, OBS-1145, OBS-1052(3)).**
  - Deny checks use the same probed identity as the router.
  - Routing takes the admitted remainder of a pool and refuses an empty one.
  - The Fleet editor shows and removes an inadmissible carried entry.
  - Review no-verdict history is shown as an advisory without changing routing.
- **T6/T7 — effort as channel metadata (OBS-1182).** `modelOverrides.<model>.effort` (low, medium or high) for claude-code and codex is edited in Fleet, carried in the assignment, passed to every worker, judge, review and consult invocation (`--effort`; `-c model_reasoning_effort=`), and journaled with each dispatch.
- **T8 — an approval binds to its park (OBS-1178).** Each decision binds to the park it answers, and each waive to its failed gate, at command time (`--park`, `--gate`). It is revalidated before enactment.
- **T9–T13 — infrastructure is not billed as repair.**
  - Bootstrap failures and parsed capacity verdicts are kept in their own accounts (OBS-1169, OBS-1175).
  - An empty carry is distinguished from lost changes (OBS-1107).
  - A resume harvests an interrupted attempt that already finished (OBS-1109).
  - Unreadable contacts and reused Orca handles are bounded (OBS-1108).
  - Board ownership is reconciled before a reopen (OBS-1110, OBS-1131, OBS-1172).
- **T14/T15 — the record carries its reasons.**
  - Standing operator rulings reach later workers and review briefs as context only, never as criteria (OBS-1150, OBS-1052(2)).
  - Forgiven fingerprints name the baseline capture that justified them, in run-end and both report renderings (OBS-1123).
- **T16 — deterministic catalog fallbacks (OBS-1147, OBS-1148, OBS-1149, OBS-1082).**
- **T17 — a chained Claude context sidecar for overseer seats (OBS-1122).**
- **T18 — a selected test result is journaled before acceptance and review start (OBS-1176, OBS-1070).** The full suite then speaks on its own row, and the merge still requires it.
- **T19–T21 — test recovery and proofs.**
  - A stranded test recovery works through a symlinked worktree root (OBS-1180).
  - Fixture subprocess teardown is bounded, including when discovery fails (OBS-1167).
  - The reused-red single-charge proof is restored (OBS-1174).
- **T22/T23 — the board and help.**
  - Board areas and undispatched projections are informative (OBS-1103, OBS-1104).
  - `approve --help` states that `--review-rounds` binds only this approval (OBS-1112).
- **Fixed in the run, beside the tasks (verified with the release).** `tests/run/worktree-evidence.test.ts`'s rearm case runs a 1200 ms window, so its ceiling has real slack (OBS-1198).
- **Known gap (queued for 2.6.3, not shipped).** On the Orca driver, a kimi worker's "Trust this folder?" dialog is never auto-answered: the launch wait reads the terminal stream, where the cursor-drawn dialog has no text, so the launch waits out the task timeout (OBS-1205). OBS-414's hands-free launch is therefore still unproven.

## v2.6.1 — the suite stays honest under load

**v2.6.1** removes false work signals from a loaded host: fixtures order by events rather than sleeps, a degraded host waits instead of spending a gate, and capacity errors fail over instead of paging. Run `run-20260925-022253-0000000000000127`: 15/15 merged. Every review was cross-vendor or ruled. Tip verify ran fresh (376 test files present; 374 executed).

- **T1 — fixtures order by events (OBS-1163, OBS-1162).** The fake-worker race fixtures release on recorded events, not sleeps, and the quota fixtures write to their own isolated paths. An opt-in stress matrix (`TICKMARKR_TEST_STRESS`) proves the order under load.
- **T2 — stranded-phase recovery on demand (OBS-1164).** An opt-in forced-stall fixture drives a real RPC-stranded serial file through the production tip verifier, which recovers it with one serial retry.
- **T3/T4 — suite hygiene (OBS-1155, OBS-1159).**
  - Cleanup reclaims only recorded test temporaries and every manifest listing directory.
  - Gate and worker worktrees get their own Vitest cache.
- **T5 — the executed keys ledger (OBS-1141).** The ledger runs serially, with its budget and mutations intact.
- **T6 — host health (OBS-1160).** A degraded host keeps a gate in suite-wait instead of spending it.
- **T7 — the worker reap (OBS-1146).** Detached children a worker leaves in its worktree are reaped before harvest, and the result is reported.
- **T8 — build outputs (OBS-1094 add.2).** A recreated worktree rebuilds instead of borrowing a cached build verdict it has no outputs for.
- **T9 — capacity (OBS-1161).** A transient provider-capacity error waits briefly, then fails over within the capability floor.
- **T10/T11 — rechecks (OBS-1158, OBS-1106).**
  - Plan and daemon give an approved recheck the same bounded priority.
  - An infrastructure recheck re-parks without buying a repair.
  - T10 also fixed a harvest race: a reap candidate that exits mid-sweep is gone, not unknown (OBS-1173).
- **T12/T13 — the board and the record (OBS-1152, OBS-1154, OBS-1153).**
  - Large valid graphs are retained.
  - The board shows the real gate queue and phase transitions.
  - The record names merged authors and credits preserved work to the attempt that produced it.
- **T14/T15 — Fleet picks (OBS-1165).** Role preference selection is shared with production routing. `tickmarkr fleet --pick <role>` resolves a review or consult preference as JSON, and the overseer skill opens those seats through it.
- **Fixed beside the run (own cross-vendor review and standalone verify).**
  - The Linux worker reap no longer kills a same-session process that is not a descendant of the dispatch (OBS-1170).
  - A timed-out or signalled process probe counts as unknown, not gone, so a live process is never spared (OBS-1173).
  - The Orca launch command never types the checkout-proof frame verbatim, so a repainted echo can no longer fail a correct launch (OBS-1168).
  - The 30 s first-liveness check applies only to pane drivers, so a buffering headless reviewer on the subprocess driver keeps its full timeout (OBS-1177).
  - A stalled SELECTED suite now recovers: the one serial retry is built from the un-narrowed test command, so it lists exactly the stranded files (OBS-1166).
- **Known gaps (queued, not shipped).**
  - An approval acts on whatever park is open when it lands, not the one it was written for (OBS-1178).
  - A selected-test pass that starts judge and review is not journaled (OBS-1176).
  - The stress harness's deadline can leave fixture children behind (OBS-1167).
  - A reap TOCTOU window between the last identity check and the signal (OBS-1171).

## v2.6.0 — the suite finishes and the gate tests the task's own tree

**v2.6.0** makes a full test suite finish without a human, and makes the gate refuse to test a tree other than the task's own. Run `run-20260924-034515-0000000000000105`: 16/16 merged. Every review was cross-vendor or ruled. Tip verify ran fresh (366 test files present; 364 executed).

- **T1 — the stranded serial phase (OBS-1111, P0).** The test gate re-runs a stranded single-fork phase once, and only when the reporter's recorded scheduling proves every parallel file finished before a worker RPC timeout stranded it. Every other shape stays fail-closed.
- **T2/T3 — the gate tests the task's own tree (OBS-1118; merges OBS-1121).**
  - A battery refuses a worktree whose workspace dependency resolves into another tree, before any command runs.
  - The verdict key carries the dependency resolution.
  - A verdict write replaces its file by rename.
- **T4 — worker launch (OBS-1117, OBS-1105).**
  - A worker launch enters its own worktree.
  - An Orca launch proves it before the worker counts.
  - An Orca worker inherits the run's fork cap.
- **T5 — review excludes every author's vendor (OBS-1125, P1).**
  - Review excludes the vendor of every commit author on the subject, not only the latest one.
  - When no reviewer is eligible, a failed review gate parks, and the operator can waive it.
- **T6/T7/T17 — the out-of-scope list (OBS-1126, OBS-1127).**
  - A spec task declares an out-of-scope list. It compiles onto the graph task and into its content identity.
  - The review brief and the worker and repair prompts carry that list.
  - The spec template teaches it, together with the pin sweep by callers of reshaped types and end-to-end criteria.
- **T8 — waivers (OBS-1133).** A review waiver survives a recheck of the same subject, and never carries over to a new one.
- **T9 — tip provenance (OBS-1130; merges OBS-1137).**
  - The tip proof and the record header say which tip gates ran fresh and which were carried.
  - A reused task-gate row keeps its receipt.
- **T10 — resume facts (OBS-1120).** A worker resume journals requested, launched and identity-confirmed as three separate facts, read through the adapter's own transcript reader.
- **T12 — the live board (OBS-1132).** The board renders on change and spends no frames while idle. The 2.5.9 board it replaces burned 53–84 % CPU for the whole of this run.
- **T13 — one deny set (OBS-1129).** The exclusion collector ranges over the schema-derived deny scopes, so the router and Fleet read the same set.
- **T14 — test fixtures (OBS-1128; merges OBS-1095).** The two `retry.test.ts` conflict fixtures order their workers the way their hardened sibling does.
- **T15 — Verified handoffs (OBS-1119).** The scaffolded rule never sends its retry Enter onto an active prompt.
- **T16 — overseer skill hygiene and the tip receipt root (OBS-1134, OBS-1135, OBS-1136).**
  - Codex one-shots close stdin.
  - Seats own their background work.
  - The tip receipt root comes from the gate's own evidence setup.
- **Known gaps (queued, not shipped).**
  - The live board drops the graph once `graph.json` passes 1 MB (OBS-1152).
  - The board's channel column names the latest dispatch, not the channel that wrote the merged code (OBS-1153).
  - A re-running gate keeps showing its previous ✖ (OBS-1154).
  - A worker that prints a provider-capacity error pages the operator instead of failing over.
  - Suites start with no host-health probe, so a slow host turns into hang parks.
  - An approved recheck queues behind deeper fresh work.
  - The repository's own tests leak temp directories into TMPDIR.

## v2.5.9 — Fleet owns every deny; every red is reopenable

**v2.5.9** — a deny the config accepts can now be seen, named and lifted in `tickmarkr fleet`, never only in YAML; and a red gate carries a bounded, redacted receipt of what its runner actually produced, so it can be reopened from its own record. Run `run-20260922-140654-0000000000000087`: 17/17 merged, every review cross-vendor or ruled, tip verify fresh (360 test files executed).

- **T1/T2/T3 — Fleet owns every deny (OBS-1099, OBS-1065).** A row's reach is set through a picker that changes one reason per act on model and adapter rows alike, never cycled through a full deny; a covered alias row names the entry that covers it, and the shape picker shows denied channels with an inline lift; every DENY scope the config schema accepts has a Fleet edit path, proved by a test that enumerates the scopes from the schema.
- **T4 — `approve` (OBS-1083, OBS-1084).** `approve --files` keeps its review-round ceiling; an authoring park whose red is a runner report admits `--recheck`.
- **T5 — restored worktrees (OBS-1094; merges OBS-1049, OBS-1069).** Every restore that gates a recreated worktree without running build provisions it first.
- **T6 — approval reason to the reviewer (OBS-1091).** The operator's approval reason reaches the reviewer as context, bound to the attempt it releases.
- **T7/T15 — review findings (OBS-1100).** Every blocking review row carries verdict-derived findings, a pathless finding takes the verdict's single anchored path (fail-closed on ambiguity), and a finding chain is linked across a path change only by positive lineage.
- **T8/T9/T16/T17 — evidence receipts (OBS-1101; merges OBS-1051).** An executed build, test or lint gate returns a bounded, redacted, invocation-bound receipt; it reaches daemon gate rows, tip verify and standalone verify; the cockpit Evidence view resolves it safely; a reused projection keeps its original receipt and mints nothing.
- **T10 — qwen event stream (OBS-1085).** The clipped stream that parsed as unparseable now parses.
- **T11 — compile (OBS-1086).** Compile refuses a graph whose task shape maps to a pool every channel of which the config denies.
- **T12/T14 — beats and the overseer skill (OBS-1088, OBS-1087, OBS-1102, OBS-1050).** A beat arms under a durable arm identity, runs its own loop, and a stand-down dominates every later tick of that arm; the overseer skill keys Orca liveness on status running and arms the beat through its loop verb.
- **T13 — dispatch ordinal (OBS-1089).** Dispatch rows carry a lifetime worker-dispatch ordinal beside the budget attempt.
- **Fix leg landed after run-end, gated standalone and cross-vendor reviewed (D-265).** The overseer skill's pre-arm beat sweep matches the legacy wrapper loop again (no `--loop` qualifier), so a re-arm no longer leaves the old wrapper ticking.
- **Known gaps (queued, not shipped).** A full suite can end at the parallel→serial handoff after a worker RPC timeout, leaving the serial projects never started (infra; re-run). An Orca worker whose shell startup prints an interactive prompt can lose the driver's leading `cd` and commit in the operator's checkout (OBS-1117). A tip verify that reused build and lint but ran the test fresh is labelled "cached" in the run record header.

## v2.5.8 — a run that does not lap

**v2.5.8** — the laps v2.5.7 bought (park → close → resume, a full suite each) are removed where a harness or plan defect caused them: pending approvals fold once, a repair disposition is pure and bounded, declared pins and landing suites survive compile, and a run refuses the checkouts and hosts it cannot supervise. Run `run-20260921-164444-0000000000000044`: 15/15 merged, every review cross-vendor, tip verify uncached on the shipped commit.

- **T1 — manifest evidence.** The manifest reporter carries bounded assertion evidence without minting a new failure identity.
- **T2/T3 — one fold of pending approvals (OBS-1075, OBS-1069).** Startup and the live sweep consume a single typed fold; an explicit rerun bypasses a cached red at both cache reads.
- **T4/T5/T6 — repair disposition (OBS-1077, OBS-1074, OBS-1072).** A pure disposition and scope-hint resolver, wired into the ordinary and restored outcome paths with bounded repair; the hint fallback resolves against the task inventory, and run-end names a fresh, reused or failed verification cycle.
- **T7/T14 — pin sweep (agreement C2).** A typed declaration of retired-literal and fixture pins survives compile, validation and reload; a declared pin is scanned completely and an uncovered obligation refuses the seal.
- **T8/T15 — declared landing suites (OBS-1064).** A test criterion's declared landing suite survives native compile, validation and reload; a declared landing in an owned suite plans as pending authorship, every other unmatched oracle stays a refusal.
- **T9 — overseer skill (OBS-1078).** Names the broken-harness rescue, ancestry evidence, the merged release subject and scope-only seals.
- **T10 — resumed sweep failures (the D-64 class).** A resumed engagement's sweep failure records its own fatal outcome.
- **T11 — `approve --files` (agreement C4).** Refuses an over-bound amendment before the authority append.
- **T12 — Orca checkouts (OBS-1061).** A run whose resolved driver is orca refuses an unmanaged checkout before any dispatch.
- **T13 — Home view (OBS-1081).** Keys act on the selection the operator made, not on the render the handler captured.
- **Known gaps (queued, not shipped).** A restored attempt replays a green build verdict onto a recreated worktree that was never built, so dist-dependent suites red until a fresh attempt (the green-side sibling of OBS-1069; 2.5.9 P1). `--review-rounds` is dropped on a scope-request decision.

## v2.5.7 — a battery you can trust, then truthful progress

**v2.5.7** — the test battery reports what actually ran, the daemon journals build receipts it can prove, and every operator surface (status, cockpit board, run view, evidence view) reads one shared projection of recorded evidence instead of predicting what a gate is doing.

- **T1 — battery hygiene.** Temp fixtures are namespaced per runner and reaped by record; the evidence export oracle stops counting the tree.
- **T2 — verify truth.** A green-report exit-1 red is classifiable from the record; a partial local state directory is reported and its present files preferred.
- **T3/T4 — build-command receipts.** The shell seam emits confirmed-start and terminal receipts with invocation identity; run-gates journals them, ordinary and resumed, so a build gate-result without its receipt pair is a protocol issue.
- **T5/T6 — truthful activity and blocker projection.** Task activity is projected from recorded receipts only; the blocker projection takes the production decision table from the caller, so every park kind shows exactly the verbs it admits and never invents a next action.
- **T7 — status.** `tickmarkr status` renders the shared projection and retires the predictive cells (no "gate running" or "merging" inferred from all-green).
- **T8/T9 — cockpit.** Derive, board and decisions read the shared projection; a stalled harvest is marked; the Run view shows the projection per agent with source references and honest pane locators.
- **T10/T11 — evidence.** Operator-page groups consume the suppressed counts and the Evidence view shows them beside the complete raw journal; `docs/operator-progress.md` walks the phases and build states and distinguishes a human decision from an automatic wait.
- **T12 — daemon riders.** An Orca transport timeout is a held probe, an ambiguous dispatch is reconciled not repeated, exhaustion parks with the commits kept.
- **T13 — review brief.** The review brief forbids running suites in the task worktree and names the task's own test files as the only suites the reviewer may run.
- **Fix legs landed mid-run, each gated standalone and cross-vendor reviewed.** OBS-1068: `matchClosureId` strips the brief's `Fingerprint:` label so a faithful copy of the brief closes its finding. OBS-1067: fixture repos switch off git auto-maintenance at init (one seam for every fixture) — the ENOENT-under-`.git` "authoring" parks are gone. OBS-1073: `--graph-changed` releases the scope-amendment replay's whole-graph identity while a per-task definition fingerprint keeps the amended task pinned; the release belongs to the engagement (journaled on `run-resume`) and is honoured by the in-run approval sweep and the approve CLI. OBS-1074: a plain approval, scope grant or recheck keeps the parked attempt's failed gate rows in the fresh attempt's brief and carries the operator's reason; only a waive clears.
- **Caught by this release's own public CI (OBS-1080).** The Evidence view's key handler acted on the selection it captured at its last render: in the moment between a drawn frame and the handler's re-subscription, Enter opened the row next to the highlighted one and a second fast arrow lost its step — reachable by hand on a loaded host. The handler now reads the live selection; a no-render regression test pins it. The same defect in the Home view (OBS-1081) is queued for v2.5.8.
- **Known gaps (queued, not shipped).** OBS-1070: judge ‖ review may start while the test gate is still in suite-wait (spend order, fail-closed intact). OBS-1071: a worker's own full suite runs beside the daemon's gate suite. OBS-1072: the scope-request path extractor prints prose-mangled paths in `approveCommand`. OBS-1075: an approval journaled in an engagement that died without run-end is not honoured as a fresh dispatch on resume. OBS-1069: the restore/release path re-gates an unprovisioned worktree.

## v2.5.6 — no wasted turn

**v2.5.6** — a run spends no turn it cannot use: ready tasks are admitted by critical path, a live worker is never reaped, a review round that produced nothing buys no worker, rechecks re-gate committed work without a dispatch, dirt and cap trips are typed at the gate, the standalone battery reads the runner's manifest under one repository lease, the harvest reads a live Orca terminal's screen when its stream looks exited, and one Space press edits one deny reason. Eight tasks from `specs/v2.5.6-no-wasted-turn.spec.md`, delivered by run 20260918-091659-…0001 (8/8, tip 4f1543cd, 17.1 h across four boundary halts) plus one Leg-2 fix leg, assembled as 4238994e.

- **P7 (OBS-1018) — ready tasks are admitted by critical path, and `plan` shows the order (T1).**
- **P1 (OBS-1011 add.1, OBS-1016, OBS-1009) — harvest truth on Orca: an exited-shaped stream on a live terminal falls back to the screen, a nudge is proven by its receipt, a consult is harvested like a judge (T2).** Riders: casBoard lock staleness and crash recovery, the claim wait on injected time, an unclaimed or malformed receipt keeps a tombstone, `classifyHost` rejects a blank handle.
- **P2 (OBS-1023 add.2–4, OBS-1021, OBS-1016 add.1) — a live worker is never reaped: a quota verdict needs banner text, saturation and cpu hold the legs past the window, a reap kills only its own process group, a same-seat reap loop parks (T3).**
- **P3 (OBS-1013 add.3, OBS-1039, OBS-1025 add.2, OBS-1033, OBS-1020) — a review round that produced nothing spends no worker (T4).** A closure mismatch is a no-verdict, an exhausted round is a typed infra result that keeps the carried findings, a silent pane seat is demoted at the first beat, findings carry bounded fingerprints, and a seat with two no-verdicts in one run leaves the rotation.
- **P4 (OBS-1022, OBS-1028, OBS-1034, OBS-1010, OBS-1006, OBS-1007 add.4/5, OBS-1045, OBS-1030, OBS-1013) — zero-spend verbs, honest counters (T5).** `approve --recheck` re-gates committed or littered work with no worker, counters survive a recheck, a pinned task hosts its own review-fix repair, demotions survive resume by role, operator pages stop repeating, cap and prose parks are typed, and an exhausted review round parks infra with no attempt charged.
- **P5 (OBS-1030, OBS-932, OBS-1007) — dirt and cap trips tell the truth at the gate (T6).** Tracked and entry dirt are preserved to a recoverable ref and fail closed; the diff cap is enforced typed, before any judge or reviewer is spent.
- **P6 (OBS-1044, OBS-1042, OBS-1045, CI grader) — the standalone battery reads the manifest, standalone verifies share one repository lease, the classifier is exact, the grader reads unhandled errors (T7).**
- **P9 (OBS-1046) — one Space press edits one reason, and an untouched scope keeps its bytes (T8).**
- **Leg-2 fix confirmed cross-vendor (OBS-1052).** The daemon threads its run-scoped no-verdict tally into every gate round, so the two-strike retirement T4 shipped is live: a seat that answers in prose twice is absent from the next round (fable-authored, codex-reviewed, `verify --base 4f1543cd --author claude-code:fable`).
- **CI fix leg (OBS-1057, OBS-1058), caught by the public CI of this release.** The repository-lease reservation identity was device+inode, which Linux reuses across unlink/recreate, so a stale reclaim could delete another verify's fresh reservation; identity is now device, inode, size and mtime. The CI grader no longer reds a hosted runner's own `[vitest-worker]: Timeout calling` noise (reported as `runner_rpc_timeouts`); any other unhandled error stays RED.
- **Known gaps (v2.5.7).** The vendor-authored review exclusion (`carriedAuthors`, OBS-1033) ships inert by ruling: wiring it parks every carried cross-vendor failover in a two-vendor fleet (OBS-1033 add.1; patch preserved). Two runner fixes are authored but unmerged after four batteries each red on a different flaky file outside the fix: a replayed build provisions the recreated worktree (OBS-1049) and a recheck discards cached red verdicts while a pinned repair stays on the pin (OBS-1055). Measured test defects: a temp fixture sweeper inside the battery (OBS-1054 add.1), the evidence-view export line count (OBS-1056), and `tickmarkr verify` replaying a cached red (OBS-1056). No kill-and-resume test covers the seeded two-strike path (OBS-1052 add.1).

## v2.5.5 — board, fleet, ledger

**v2.5.5** — the cockpit draws the approved board, a deny reaches every alias and every scope is visible and toggleable, the test gate trusts the runner's own report, command leases replace the suite window, a scope request parks typed, a verdict is reused by identity, a driver is refused when its host is absent, and `init --remove` undoes a workspace. Ten tasks from `specs/v2.5.5-board-fleet-ledger.spec.md`, delivered by run 20260912-215149-…0007 (10/10, tip 653524b9, 43.7 h) plus seven Leg-2 fix legs (tip b88f9a9f), assembled as 6c908055.

- **BD-1 (OBS-965 add.2, RULING-231-19 §2, rider OBS-1002) — the Run body draws the approved task board, rail-less when the daemon places it (T1).** The prototype frame, seven cells, the effort bar and the four-bucket green ship in the cockpit; the owner token mounts the board at three widths and the manual rail is retained; combined Actions/confirm key chunks are split as keys.
- **ID-1 (OBS-972, RULING-231-19 §3) — a deny by explicit model id covers the floating alias that serves it (T2).** Routing exclusion resolves an alias to the identity it serves, so a denied model cannot be reached through its alias.
- **FL-1 (OBS-994, RULING-231-19 §3) — every deny scope is visible with its reach and toggleable in the fleet browser, and the writer round-trips the workers scope (T3).** Reach and per-channel reasons come from the exclusion collector over the staged policy; the preview loads the candidate bytes; a Space press edits one entry; untouched scopes keep their bytes.
- **RT-1 (OBS-995, RULING-231-19 §4) — pool `any` rotates across vendors within the equal-cost run and honours the task floor (T4).**
- **VL-1 (QUEUE §H VL-1, OBS-985 lineage) — the test gate's completion is the runner's own report, never a stdout count (T5).** The manifest gate reads the runner's file report; a deficit is a suite-incomplete verdict, not a guess from summary lines.
- **SW-1 (OBS-997, OBS-1000, QUEUE §H VL-4 per RULING-232-01 §2) — command leases replace the suite window, and a startup reap reads the seat's own rows (T6).** One lease at the shell seam serializes every runner and oracle command; a reaped seat is judged by its own journal rows.
- **SA-1 (OBS-989, QUEUE §H VL-5) — a worker's scope request parks typed, and an approval with files amends the task in place (T7).**
- **VC-1 (QUEUE §H VL-2) — a verdict is reused by verification identity, and a reused verdict says so (T8).** Tool-gate verdicts keyed by base, lockfile and command hashes are reused across resume and tip verify, and every reused row names its origin.
- **HD-1 (OBS-1003, RULING-232-01 add.3) — host-driver truth: a configured driver whose host is absent is refused before run-start, the Orca narrator places the board as a split, and the overseer skill is host-neutral (T9).**
- **UN-1 (OBS-1029) — `tickmarkr init --remove` returns a workspace to its pre-init state and refuses while a run is live (T10).** Skills, marker-bounded guidance blocks, the scaffold spec and registered worktrees are removed exactly; a live lock, a git error or an unverified unregistration refuses before anything is deleted.
- **Leg-2 fix legs confirmed cross-vendor.** Seven fixes from the Leg-2 review (astra reviews claude/gemini-authored work, fable reviews codex-authored work; the fix is authored by the other vendor and re-verdicted by the same reviewer): T9 — a lost board is retired only after the live observer's acknowledged stop, and the recovery of a retired board keeps its tombstone; T8 — a signal-only infra result is never stored or reused as a battery red; T6 — every package-manager test spelling takes the command lease, and a nested runner joins its parent's lease instead of waiting; T7 — an approval with files re-checks separability on the amended graph; T1 — the effort bar apportions its 46 cells instead of rounding each segment, and a plain chunk starting with `[` splits as keys; T10 — `init --remove` refuses on any git state it cannot verify, and every git call on the remove path runs through one helper that strips `GIT_DIR`, `GIT_WORK_TREE` and `GIT_COMMON_DIR` under `LC_ALL=C`; T3 — collector-backed reach and reasons, a loader-backed preview, a one-entry Space and untouched deny scopes, with authored reasons carried through the membership funnel and a reachable per-channel ledger.
- **Known gaps (v2.5.6).** T3 residual (OBS-1046): a Space press on a channel that carries both a flat deny and an independent allow exclusion removes both; the universe-bearing writer rewrites an untouched empty flat deny list as a null tombstone; comment-spacing and key-line-comment preservation in the writer. Deferred minors from the reviewers: casBoard's mkdir lock has no staleness recovery and waits on the daemon thread; the board claim wait is a fixed 5 s; reconcile pages every owned-title leaf's scrollback per sweep; the lease classifier `test[\w:.-]*` also matches a script named `test-lint`; a daemon launched under a leased ancestor inherits the lease token; `classifySignalOnlyTest` is duplicated between the daemon and the gate runner; the Orca seat-spawn examples in the overseer skill lack the vendor flags the herdr branch mandates; `classifyHost` accepts a whitespace-only `ORCA_TERMINAL_HANDLE`; an unclaimed or malformed split receipt keeps its reservation with no operator-facing retire path.

## v2.5.4 — ladder truth

**v2.5.4** — the run refuses a repository whose refs it cannot write, the router climbs a tier and says so, the daemon climbs by itself and every dispatch row names the assignment that ran, the reviewer is at least as capable as the author every round, plan advises from climb telemetry and shows every collateral path, the overseer skill carries the restart and read-back laws, the daemon notices a dead cockpit and reopens it, and a broad glob that owns the daemon owns its oracles. Eight tasks from `specs/v2.5.4-ladder-truth.spec.md`, delivered by run 20260912-062109-…0001 (8/8, tip 6eed19b3, three files[] amendments mid-run) plus a Leg-2 fix branch (`fix/v2.5.4-leg2-all`, tip 79aa634f): four re-review materials fixed and cross-vendor confirmed, the deaf daemon board fixed (OBS-965), and a pre-existing multi-key Parks test defect repaired (OBS-1001).

- **RP-1 (OBS-983/984) — the run refuses before run-start when the repository's refs are not writable (T1).** Before `tickmarkr run` or `resume` starts the daemon, one probe in `git.ts` creates and deletes a real ref under `refs/tickmarkr/preflight/` through git itself, resolving a linked worktree to the main repository's git dir; a refusal names the refs path and the remedy and leaves no run directory, no `run-start` and no `run-resume` row.
- **ES-1 (OBS-986) — the router climbs one tier on request and says whether it did (T2).** `climbChannel` returns the cheapest untried live channel strictly above the current tier flagged `climbed: true`, or `nextChannel`'s same-or-higher pick flagged `climbed: false` with the reason; `routing.escalateTier: on | off` (default on) enters the schema, defaults and template.
- **ES-2 (OBS-986/929/987/928) — the daemon climbs by itself below the ownership check, and every dispatch row names the assignment that ran (T3).** A fingerprint cap, repair exhaustion or a second worker-attributed gate-fail climbs once per engagement and journals `tier-escalated`; a refused unowned path or a red naming only unowned paths parks as `authoring` with the files[] hint and never climbs; a pinned task parks naming the held pin; every `task-dispatch` row's provenance names the dispatched channel, the abandoned pin and the skipped channels, and a resume whose graph pins a channel the record did not journals `restore-rerouted`.
- **RF-1 (OBS-922 add.2/3) — the reviewer is at least as capable as the author, every round (T4).** `review.floor` (`worker` or a tier) enters the config; the reviewer floor is the maximum of the author's tier, the task floor, the configured tier and this task's prior reviewers (their journaled dispatch tiers, restored on resume from review and no-verdict rows alike); the row's meta names `reviewerFloor` and `reviewerFloorCause`; a retry never drops a tier.
- **LN-1 (RULING-231-09, OBS-971) — plan advises from climb telemetry and shows every collateral path (T5).** Under routing lints, one advisory per shape that climbed in the prior-run window, with the two tiers, the weighted run count and `consider routing.floors.<shape>: <tier>` — writing nothing; each run's climb is resolved against that run's own graph snapshot. The scope lint's collateral list is uncapped, direct importers first, with the total.
- **SK-1 (OBS-982/984) — the overseer skill carries the restart, read-back, sandbox and seat laws (T6).** On any restart the overseer re-reads its pane id and re-announces it; briefs take the address from the handoff; after `agent start` the seat waits for the banner, delivers with `pane run` and reads the brief's first words back before any deadline; a sandbox that denies `.git` writes reports and stops so the overseer launches the daemon.
- **WB-1 (OBS-988) — the daemon notices a dead cockpit and reopens it (T7).** A stale watch beat, a missing presence or a dead owner pid journals `watch-board-lost` once per loss; the daemon retires the ghost through the driver, reopens through the narrator (a cached same-pane answer is a failed reopen, journaled `watch-board-reopen-failed`), journals `watch-board-reopened` naming the new pane, and stops after three reopens with `boardless: true`.
- **OL-2 (OBS-990/989) — a broad glob that owns the daemon owns its oracles; an owned test names its unowned source (T8).** A files[] glob that matches a shape-oracle source existing in the compiled repository owns its five oracles; a task owning a dedicated test that imports a source no task owns yields `unowned-source-of-owned-test`, advisory, never aborting.
- **Leg-2 (OBS-965) — the daemon-placed board hears keys again.** The cockpit's stdin proxy drained one chunk and returned null on a pointer-only report, which stopped Ink's drain loop and left the tty handle stopped for the life of the process — every later key queued in the kernel. It now drains until empty; every cockpit test mounts on a tty-faithful stdin fake (highWaterMark 0), and a real-pty end-to-end test proves a pointer report followed by Down moves the selection (red on the old code, green now).
- **Leg-2 fixes confirmed cross-vendor.** The diagnostic authoring park no longer charges a metered attempt it declared unchargeable (OBS-547 regression); plan's climb advisory resolves a task id against its own run's graph, never the current spec's; a resumed round restores prior-reviewer tiers from no-verdict rows too; a reopen never names the pane that just died.

## v2.5.3 — parser, resume and seat truth

**v2.5.3** — the reviewer's closure survives whitespace, the resumed run knows its own graph, a dead seat is named
by its banner, the ownership lint knows the shape oracles, and a selected-subset test run is never a suite deficit.
Eight tasks from `specs/v2.5.3-parser-resume-seat-truth.spec.md`, delivered by run 20260911-150716-…0002 (8/8, tip
9ca25dc2) plus a Leg-2 fix (`fix/v2.5.3-leg2`: an anchored shape-oracle glob must also match the source).

- **PT-1 (OBS-976, Leg-2 rider) — a review closure id matches modulo whitespace; the wrap-join capture joins the corpus (T1).** One function decides whether a reviewer's `resolved` or `reraised` id names a carried fingerprint, comparing both sides with every whitespace run removed, and every closure check in the review gate — membership, duplication, coverage of every prior id — routes through it; the passing row's meta records each normalised match beside the verbatim id. The verdict corpus gains the kimi wrap-join capture, reconstructed fro.
- **RT-1 (OBS-978) — the recorded graph hash is the last audited rehash (T2).** `recordedGraphDefinitionHash` returns the `to` of the LAST `graph-rehash` row when one exists and the run-start hash otherwise, so status, plan, the operator fold and the resume guard read one answer through the one comparator; the operator fold drops its own rehash special case and reads the comparator. A plain resume after an audited rehash is accepted on the rehashed graph and refused on any other, and a second `-.
- **RT-2 (OBS-979) — an unchanged tree replays its red; the worker's refusal is a files[] hint (T3).** A repair attempt whose gate subject digest equals the digest on the previous attempt's red gate-result row journals a `gate-replayed` row naming that attempt and each replayed gate, runs no gate command, and takes the same disposition the prior red took; an attempt on a different digest runs the battery as today, and a replayed red still counts toward the fingerprint cap. When a worker's result is not ok and its summ.
- **ST-1 (OBS-980) — an adapter's banner is harness; a seat that authored nothing at the ceiling is silent, demoted, and named by doctor (T4).** The seat-byte grammar accepts an adapter-declared closed list of harness rows at its banner stage, so a capture holding only the dispatch echo, an adapter's launch banner and the identity line measures zero seat-authored bytes; a review seat that reaches the ceiling with zero such bytes is classified `silent`, demoted at that first silence exactly as a launch-never-started seat is, and never re-seated in the run. The.
- **RT-3 (OBS-981, RULING-230-01 Q3, Leg-2 rider) — the daemon never closes over a dispatchable task; the approval window is the ruled floor (T5).** Before the close loop ends, the daemon audits its end condition: a pending task whose dependencies are all done while a slot is free is dispatched, not closed over, and a close attempted over one journals an `end-condition-held` row naming the task and continues the loop; the run-end summary's pending bucket holds only tasks behind a park or a failed dependency. A task released by an approval, a dependency's merge or.
- **OL-1 (§G spec law) — the ownership lint knows the five shape oracles (T6).** A closed table in the ownership checker maps the daemon and the narrator label map to the five shape oracles — run narration, brand surfaces, notify identity, outcome projections, cockpit setup — and a task whose files[] touch a mapped source without owning an oracle yields an `unowned-shape-oracle` finding per missing oracle, naming the source and the oracle; the finding blocks compile exactly as a corroborated unow.
- **SK-1 (OBS-977, §G HERDR) — supervision skills mandate a blocking journal consumer (T7).** The three shipped supervision skills state, in their run-watch guidance, that a gate watch which ends the seat's turn is no watch: the seat keeps a blocking journal consumer — the shipped watcher or a foreground `until grep` on the run's terminal events — re-armed at most every twenty minutes, and never relies on a `Monitor`-only wake. The overseer skill's seat-spawn and Leg-2 recipes carry the HERDR notes: a mission.
- **VT-4 (OBS-985) — a selected-subset test run is never a suite deficit (T8).** The test gate's non-final round runs only the tests covering the diff; `compareToBaseline` today applies `fileCountDeficit` to that selected run against the FULL-suite baseline count, so every first test gate of every task parks INFRA with "runner reported N test files, below baseline 309" where N is exactly the selection size (run-20260911-150716 T1 131, T2 221). The deficit guard applies only to a run of the whole .

## v2.5.2 — occupancy-honest verify truth

**v2.5.2** — the verifier budgets by real suite occupancy and tells infrastructure from regression on every
reader. Seven tasks from `specs/v2.5.2-occupancy-honest-verify-truth.spec.md`, delivered by run
20260910-084657 (7/7, tip e7cff039) plus a Leg-2 fix (`fix/v2.5.2-leg2`, standalone `verify` GREEN 6/6 with a
cross-vendor approval).

- **Verification budget by suite occupancy (T1, SB-1).** Gate batteries, the baseline capture and the tip verify
  draw a verification budget derived from live full-suite occupancy — one while the suite window serializes —
  capped at cores over the spawn fan-out; `suite-budget` is journaled with the count and both caps.
- **Runner infrastructure is infra on both readers (T2, VT-1).** One runner classifier names a vitest-worker RPC
  death (the `onTaskUpdate` timeout beside the unhandled-errors banner, no failing test named) INFRA for the
  baseline capture and the gate alike; a runner-infra red waits for a calm window and re-runs once with
  provenance, and a file-count deficit against the baseline is an infra tell, never a forgiveness.
- **Task test and tip test are the suite project (T3, VT-2).** Optional `gates.tipTest` names what the tip
  verify runs; when it differs from `gates.test` the baseline captures it as its own entry and the tip verify
  forgives and counts files against that entry. The run-start row records both commands; a tip verify whose
  command was not named there fails closed, and (Leg-2 fix) the baseline entry is selected by the RECORDED
  identity, never the live config, so a post-resume config edit cannot flip a tip red into a forgiven one.
- **Baseline captured beside the first dispatch (T4, SB-2).** A fresh run journals `baseline-start`, starts the
  capture, journals `run-start` and dispatches workers while it runs; a task reaching its first gate before the
  capture completes waits on a journaled `baseline-wait`; a ceiling-killed capture records infra and forgives
  nothing.
- **Approval window before tip verify; an approval cancels a running tip verify (T5, AW-1).** When the dispatch
  loop drains only because parked tasks block the rest, the daemon holds a bounded approval window before tip
  verify; an approval landing during a tip verify cancels it and re-enters dispatch; one landing after run-end
  stays outstanding, and the live-owner approve sentence names both paths.
- **Every review raw persisted (T6, VT-3).** An approving review persists its raw bytes beside the run's review
  artifacts and names the path in the row's meta exactly as a no-verdict round does; `verify`'s results file
  carries it; a timed-out seat with zero authored bytes is `silent` and demoted; `keep` spares the judge.
- **Test-budget law in the template (T7, HL-1).** The spec template states that a millisecond ceiling in a test
  is a budget for the slowest runner and that any sub-second ceiling carries a slowest-runner note; a hygiene
  test sweeps `tests/run` for unnoted ones.

Fixes shipped alongside: OBS-964 add.6 (the context watcher reads a self-labelled `ctx N%` statusline row);
OBS-975 (verified handoffs read back the target composer and press Enter once if the text sits unsubmitted).
Filed for 2.5.3: OBS-976 (whitespace-insensitive closure match), OBS-978 (resume after an audited rehash),
OBS-979 (identical-digest battery replay), OBS-980 (silent-seat demotion), the unowned-oracle ownership lint.

## v2.5.1 — review-seat integrity

**v2.5.1** — the review seat stops paying for its own infrastructure. Six tasks from
`specs/v2.5.1-review-seat-integrity.spec.md`, delivered by run 20260908-174515 (6/6, tip bb549824) plus a
Leg-2 fix branch (`fix/v2.5.1-leg2`, seven commits, standalone `verify` GREEN with a cross-vendor approval).

- **Provider-true reviewer pick (T1).** `pickReviewer` applies the resolved-provider guard on the initial pick as
  well as on failover, so an aggregator channel stamped `mixed` never seats the author's own provider; `plan`
  renders the rotation from the run's own review history instead of a fresh simulation.
- **A review without a verdict is infrastructure (T2).** No parseable verdict is never a rejection: the cause is
  classified (`launch-never-started`, `silent`, `truncated`, `malformed-verdict`, `empty-output`), the harness
  preamble is excluded from the seat-authored byte count by a single stated row grammar, a seat with no bytes of
  its own is re-routed at the first-liveness beat, and a ceiling-killed round's raw and brief are persisted under the run dir.
- **The re-review closes the carried materials or it is no verdict (T3).** Carried `review:material` findings
  are listed verbatim with fingerprints; the trailer's `resolved[]`/`reraised[]` must account for each one.
- **A trailer counts only on a settled frame (T4).** Adapters declare busy-frame markers; an interactive
  harvest that sees the trailer while a busy marker is painted keeps waiting.
- **`init` defaults the driver to `auto` (T5)** and writes a host literal only when the operator picks one.
- **No false quota failover (T6).** The print branch reads the output tail exactly as the interactive branch
  reads the banner rows, every `quota-failover` row journals the matched bytes, and a pinned task is never failed
  over on a quota match without a channel error.
- Overseer skill: `watch-context.sh` reads the codex footer's context percentage correctly (OBS-964).
- Every printed twin is unchanged; `npm test` stays zero-token.

## v2.5.0 — one cockpit

**v2.5.0** — Home, Run and Evidence on one frame with one palette, one key model and one memory-safe live loop.
Release A of the screen consolidation (`.planning/FINAL-screen-consolidation.md` C1–C11), delivered by run 3522
(11/11, tip 40dda45a) plus the four Leg-2 fixes a frontier re-review of the merged tasks demanded
(`specs/v2.5.0-leg2-fixes.spec.md`, four tasks, all merged).

- **One shell (C1).** A single consolidated mount renders Home, Run and Evidence inside one frame contract
  (120x40: `1+15+1+79+1+22+1`, seven chrome rows; 80x24 folds the side columns) with committed row geometry that
  pointer and keyboard both resolve against. Old public entries stay compatible.
- **Shared observable state (C2).** One bounded live store feeds every view; a committed reproducible harness under
  the operator-state fixtures pins the live loop under a **64 MiB** fixed-fixture ceiling measured from the C2
  spike, and the ordinary-environment heap result is now retained as a capture at a printed stable path that
  survives the test's own cleanup (Leg-2 F4).
- **Home (C3).** Needs-you and Activity with a selection kept apart from the page window: arrows move it across
  every row, paging carries it, Enter opens the selected row's original evidence, Needs-you cycles every park
  and diagnostic, and both selections reconcile by stable identity when the live model shrinks or prepends;
  the shell's pointer targets follow the same selection (Leg-2 F2).
- **Run and validated decisions (C4).** Parks are decided where they are shown: Run exports a decision boundary
  that invokes the authoritative approve path and reads back its own journal append, including infra recheck
  from the mounted view against matching, foreign and absent lock owners. Legacy Setup callers stay compatible.
- **Evidence and export (C5).** Evidence rows carry the tracked journal rows' own line identities (a blank or
  malformed line no longer shifts every later `#L`) and list a `review-leg2` row's recorded artifact as its
  durable artifact; export serializes the displayed run's full record and lands it by temp-file rename with
  exclusive create; `report --md` and `stats` render per-channel worker/review/consult counts from the shared
  operator record, counting standalone `review-leg2` rows (Leg-2 F3).
- **Entries, narrator and watch lifecycle (C6).** The public entries and the daemon's narrator use the
  consolidated mount; the daemon-owned board closes gracefully at run-end. Proven by two four-hour production
  soaks (static and growing journal) with complete RSS/post-GC series.
- **Inert discoverable help (C7).** Help is uniformly discoverable from the authoritative command registry and
  parser options, and inert: no handler executes to render it.
- **Safe lock recovery (C8).** `unlock` previews before it commits; the commit's identity now includes the
  previewed pid and the payload bytes, capture-and-remove is one atomic rename bound to the validated entry,
  ENOENT is never a removal receipt, and `--garbage` confirms by a sha256 digest of the observed bytes beside
  the inode (Leg-2 F1).
- **Probe boundary and repair-only (C9).** Cached diagnostics are exposed separately from live model probes,
  and safe runner repair is an explicit repair-only path.
- **Scope preview boundary (C10).** Local scope preview is separated from explicitly confirmed model authoring,
  disclosing candidate state, destination and call budget before any model call.
- **Shipped documentation (C11).** The shipped guidance matches the views and the gate truth.
- Every printed twin is unchanged; `npm test` stays zero-token.

## v2.4.2 — codex workers get their screen back

**v2.4.2** — a one-fix patch shipped on the operator's word during the 2.5.0 run. Every codex worker had been launched
headless (`codex exec` reading its prompt from stdin) inside its visible Herdr pane, so the operator watching a task
saw a raw stream of tool output and whole diffs instead of an agent; commit 8428bd18 had only made that fallback
explicit and journaled it as `worker-mode-fallback`. Codex's TUI takes its prompt as a positional and nothing else,
and the argv hazard that once forbade that (OBS-889: the suite counter matched runner words deep inside a worker's
prompt) is closed on the counter side, which reads only the first four argv tokens — the launch shape the claude
adapter has used all along.

- **A real codex TUI launch.** `interactiveCommand` now opens the Codex TUI with the same sandbox and MCP suppression
  as the headless form, the prompt as the last positional and every flag value followed by a flag. The headless form
  stays for non-interactive drivers, and adapters that still return no interactive command keep journaling the
  fallback. (OBS-930)
- **An input box the driver can read.** The codex adapter declares its composer (`› Ask Codex to do anything`,
  anchored by the `<model> <effort> · <cwd>` footer) from verbatim pane captures of codex 0.153.4 — never a
  fingerprint typed from memory; an unknown placeholder reads as occupied and a submit onto it fails closed by name.
  (OBS-136, OBS-140)
- **The suite counter's OBS-889 test now includes a codex TUI argv** carrying a prompt that names the runner, and
  counts it as zero live suites.
- Proven by targeted tests, `npm run build`, `npm run lint`, one live smoke of the exact rendered command in a scratch
  repository, and the release proof on the exported tree.

## v2.4.1 — the records tell the truth

**v2.4.1** — a patch release with no new adapter, driver or design row: the rows the daemon writes say what the
adapter decoded and the stream it decoded is on disk, the drivers name what they close, the CLI's diagnostics name
the lock and the seats, a refused compile cannot be run on hope, the gates tell a starved host from a red through one
classifier on both sides, the fleet says what each catalog leg did, a qwen worker turn costs what the worker needs,
and the laws the previous release paid for are installed in the overseer skill with its grader shipped beside them.
Delivered by one gated run (9/9 green at width 1; halted and resumed seven times — two contention parks, one
config-drift stop, three `files[]` amendments and one review-ceiling halt, each a recorded ruling) with a
cross-provider review on every task, followed by a post-run frontier re-review of the three tasks whose only
approval had come from a Gemini seat: it found four material defects behind two of those approvals, and they were
corrected on a fix branch gated round by round (`verify --base <previous tip>`, non-Gemini review) before the merge.

- **The worker-result row says what the adapter decoded.** The cause comes from the adapter's own parse
  (`startup-failure` is a cause), a trailer decoded from a JSON envelope reads `finished: true`, the decoded stream is
  persisted under the run's `prompts/` and named by the row's `stream` field, a stall-timeout harvest terminates the
  worker's process group before it reads the tree, and a superseded attempt's pane is reconciled. (T1)
- **Drivers name what they close and bound what they hold.** A worker close journals `pane-close` with the slot and
  the pane or tab it held; an Orca projection older than the pending grace is dropped and journaled `project-unplaced`;
  `describe`'s type names the absence it can return. (T2)
- **CLI diagnostics name the lock, the seats and the reason.** `doctor` reports a qwen failure by the adapter's decoded
  API error, not the tail of its event stream; `plan` prints the judge and review seats each task will spend on and
  bills them in the footer; `init` and `status` derive "active run" from the lock, so an abandoned run with no run-end
  row no longer reads live; the status stream's exit sequence is flushed before the process ends. (T3)
- **A refused compile cannot be run on hope.** A refused compile leaves no runnable graph behind and `run`/`plan`
  compare the graph's recorded spec-and-config hash with the tree; authoring lints are structured rather than
  reverse-parsed from their own prose; a malformed `config.yaml` fails the overlay gate closed; the fence lint reads
  the checkout once. (T4)
- **The gates know a starved host from a red.** One classifier serves the daemon and `verify`; a test verdict whose
  fresh failures are all timeout-class at twice the baseline's duration waits for a calm window and reruns once before
  any repair is charged; a tail-birpc-only exit 1 is infrastructure on both sides; reap errors surface. (T5)
- **Fleet truth: what each catalog leg did.** Each leg persists on its own success with one stated retry policy;
  `doctor` and `fleet` print the leg line on every refresh; `fleet` forwards its fetcher and clock so a failed refresh
  is not retried inside the same command; a repo with no cache file auto-refreshes. The post-run re-review corrected
  four defects here: the vendored snapshot is never written to the cache as fetched (models.dev is the spine), a keyless
  Artificial Analysis leg no longer pins the catalog stale forever, an all-legs-failed refresh reports itself, and a leg
  fetched then discarded is reported as discarded, never as updated. (T6 + Leg-2)
- **A qwen worker turn costs what the worker needs.** The headless form runs under `--safe-mode` — 17.8k input tokens
  for a one-word prompt against 59.5k with the operator's global configuration, the same sixty-four tools — the
  API-error marker is found inside any text block, and the replay fixtures ship with the package. (T7)
- **Routing, consult and version hygiene.** One provider-identity function serves routing and review; consult's
  excluded provider comes from the task's own dispatch; the codex adapter passes the prompt on stdin, not in argv;
  `version` prints the build identity beside the semver so a patched local build cannot pass for the published one; the
  export-boundary tests pin their pair structurally. (T8)
- **The laws are installed, and the grader ships.** The overseer skill's checklists carry the release laws that were
  only rulings before; `watch-context.sh` acts only on an idle target with an empty or dim-only prompt line, verifies
  the clear before the re-brief, and (post-run fix) compares the receipt banner-to-banner so a misconfigured window
  cannot fire it early; `grade-ci.sh` ships under the skill's scripts with its two controls as a test; the release
  guide's proof includes lint, grades CI from job logs and re-reads the registry. (T10)

## v2.4 — seen, scored and truthful

**v2.4.0** — the fleet is seen and scored from live catalogs instead of a stamped seed table, the qwen CLI
joins it as a native drive, routing names the blast radius of every deny and prefer entry and scopes bans and
reroutes by the provider that actually served a model, the gate's children are reaped and every gate row says
what it measured, and the release instruments run under the daemon's own rules. Delivered by one gated run
(10/10 green at width 1; halted and resumed five times — once for a classifier fix, four times for `files[]` amendments, each a recorded ruling)
with a cross-provider review on every task.

- **The board and the journal say what the daemon did.** A `task-dispatch` row carries the exclusion set the
  router honoured, a `resume-restore` counts as an enactment, and the status board renders a `prior graph`
  marker on tasks whose gates ran before an audited `--graph-changed` rehash. (T1)
- **The orca driver's capabilities are real and the board projects onto Orca.** `sendKey` maps enter and
  ctrl+c onto the CLI's own verbs and refuses anything else loudly; `nudge` proves idle, submits and reads its
  echo back; the narrator opens a watch terminal and `project` sets the workspace status on the task's own
  checkout; a receipt with no capture is validated by envelope and says so. (T2)
- **Routing truth: blast radius, identity scoping, a ceiling key, seeds.** `plan` prints the seats every
  deny or allow entry reaches, an inert prefer entry per role pool, the review pool's provider breadth, and a
  refusal when a flat deny leaves the judge seat channel-less; fingerprint bans and tried-lists key on the
  provider/model identity so an alias or gateway cannot evade them; `review.timeoutMs` (default 900000) is the
  review ceiling; worker reroute and the stall-consult exclusion are provider-scoped; the seed table gains
  GLM 5.3, Gemini 3.8 Flash, Qwen 3.8 Max and Fable 5.1 with dated sources and window entries. (T3)
- **Authoring lints catch the criteria that cannot be graded.** A preservation-worded criterion citing a
  symbol absent from the task's files, a `mode:` disagreeing with the repo overlay, and an out-of-scope
  implication without a `scope-waiver:` fail compile; `--strict` promotes every lint to an error. (T4)
- **The status surface is stream-clean.** The event stream writes one JSON document per event to stdout and
  its keepalive to stderr, the board's liveness line carries `load1`, and an unbounded watch uses the
  alternate screen while a bounded render never does. (T5)
- **The gate's children are reaped.** A process group still alive two seconds after its shell exited is
  reaped and the shell result carries `reapedGroup: true`. (T6)
- **Every gate row says what it measured.** Gate rows carry `load1Max` and `load1Mean` sampled through the
  gate's duration and `reapedGroup` when the shell result does; the review ceiling reads `review.timeoutMs`
  and its kill row names the configured value; the reviewer picker rotates least-recently-used among eligible
  cross-provider channels and the row names the seat it took; the placement audit asserts the sealed-launch
  property structurally. (T8)
- **Fleet truth: seen, scored, seeded, refreshed.** The evidence join keys on the fleet id's own bare
  suffix, variants collapse to one row per base model, unclassified rows sort by suggestion and fold gateway
  duplicates with a count, and `doctor` and `fleet` refresh the keyless models.dev and LiveBench legs when the
  cache is older than seven days — ten-second timeout, fail-open with one reason line — while `plan`,
  `compile` and `run` never fetch. (T9)
- **The qwen CLI joins the fleet, and every worker launches clean.** A native `qwen` drive delivers the
  prompt file on stdin, passes the approval mode and JSON output, and parses the decoded envelope fail-closed
  (an API error inside an exit-0 stream is a startup failure, never a success); `claude-code` headless
  delivers its prompt on stdin and declares every hardcoded flag; the worker prompt states that no background
  process may outlive the worker and no suite may run beside another; the fable stamp reads
  `claude-fable-5-1`. (T10)
- **The release instruments run where the daemon's rules run.** `verify-export.sh` caps the candidate's
  suite at the daemon's fork cap, the exporter declares its allowlist as data the manifest test reads, and a
  repo test scans every test file for reads of export-excluded roots and demands a named skip guard or an
  allowlisted reason. (T11)
- **Compile lists its lint corpus once.** The fence lint resolves each task's `files[]` from one `git ls-files` per
  compile instead of walking the whole checkout per task (dot-directories included), and the ownership pass indexes
  `src/` once per pass — the committed-spec corpus compiles in under 4 s where the merged run took 35 s. Found by the
  release's own merged-main suite; the run's worktree-hosted gates could not see it. (OBS-898, post-run fix)
- **The qwen drive reads the stream the daemon actually hands it.** The parser locates the JSON event array inside
  the captured worker stream (the launch banner before it, the driver's interleaved stderr, the exit marker after it)
  instead of assuming the bare array, and a no-auth `error_during_execution` result names its `error.message` as the
  startup-failure cause. Found by the release's live qwen probe: a real completion had read as unparseable and merged
  only through the harvest path. (OBS-903, post-run fix)
- **A qwen worker never carries its prompt in argv.** The drive has no interactive form: under every driver the
  headless command runs (prompt on stdin, JSON events out) in the worker's pane, like omp's, so the same parser reads
  every transcript. The pane shows the launch and the final event stream rather than a live TUI. Found by the live
  probe under the herdr driver. (OBS-905, post-run fix)

## v2.3 — orca, detected and complete

**v2.3.0** — tickmarkr detects the Orca terminal and drives it end to end, the daemon's escalation ladder
charges only what ran, and every instrument that speaks for a run — doctor, init, plan, compile, verify, the
visible consult and the supervision scripts — says what actually happened. Delivered by one gated run
(10/10 green; halted and resumed once at width 1, no spec amendment) with a cross-provider review on every task.

- **`auto` resolves herdr, then orca, then subprocess.** Inside an Orca-spawned PTY (`TERM_PROGRAM=Orca` with
  `ORCA_TERMINAL_HANDLE`) the driver is orca; the sealed worker env carries neither the herdr nor the Orca handle,
  so a worker can never inherit host identity. (T1)
- **The orca driver's lifecycle matches the installed Orca.** A fresh checkout is adopted before a terminal is
  bound, the read leg uses the screen rather than the fragmenting stream, and a `screen-unavailable` read answers
  `unknown` instead of guessing; the fake-orca fixture replays the refused-then-adopted and screen-unavailable
  sequences. (T2)
- **The ladder charges what ran.** A recheck of any park kind runs the whole declared battery on the parked
  commit before a worker is bought, and the daemon's five riders are journaled. (T3)
- **Doctor names hook coverage and the lever, renders a probe error, and beat resolves the root.** The orca row
  says which adapters Orca has status hooks for and names the install lever, a probe-error row renders its
  errno, and `beat` resolves the repository root from any worktree. (T4)
- **The reviewer is shown the task, and a killed or flaked reviewer says so.** A ceiling-killed or startup-dead
  reviewer is classified as such rather than as a malformed verdict, the review gate grades the task's own range,
  and the retry pool excludes what actually failed. (T5)
- **`init` tells the truth and never reverts source.** `init --force` refuses to overwrite tracked source inside
  the tickmarkr repository, the environments footer matches `auto`, and the shipped agent-docs block no longer
  carries this repository's development law into consumers. (T6)
- **The supervision skill's instruments read what they claim.** `seat-send.sh` probes the prompt line before it
  sends and defers on a human draft, the context watcher reads the banner below the input rule for every seat
  kind, and both skill trees are byte-identical by test. (T7)
- **The visible consult is visible.** With `visibility.llm: pane` the consult runs the adapter's interactive form
  in its labelled pane and the verdict is still harvested through the nonce trailer; headless output is
  byte-identical. (T8)
- **`plan` and `compile` tell the truth about a fresh spec.** A fresh `test:` criterion no longer renders as a
  pre-dispatch refusal that hides routing, and the collateral sweep no longer flags a path a task legitimately
  adds. (T9)
- **`verify` tells the truth from any worktree.** State is read from the git common dir, `--task` warns when the
  range carries another task's merge, an exit-127 head fails closed, a verdictless baseline is never cached,
  artifacts are persisted, and `--author` fails over across providers. (T10)

## v2.2.1 — record truth

**v2.2.1** — the run record, the review row, the approval, the baseline and the vendor stamp each say what
actually happened, and the release ritual proves the exported tree before a tag exists. Delivered by one
gated run (7/8) resumed once after a plan amendment (8/8), with a true cross-provider verify on the one task
whose in-run review resolved to the same provider.

- **A channel's vendor is its model's.** The pi adapter no longer stamps one vendor on every channel, so the
  review picker's diversity filter excludes the provider it means to exclude (T2).
- **The review gate says what happened.** A reviewer that returned nothing, timed out, or was failed over to
  another model is recorded as such in the gate row, never as a silent approve (T1).
- **The run record keeps what it knows.** `run-start` carries the driver, dist fingerprint and channel map;
  prompts written over a prior engagement's brief are preserved beside it; `report` reads them back (T3).
- **`approve` tells the truth about who enacts.** The approval record names the seat and the disposition
  the daemon will act on (T5).
- **The baseline tells the truth.** A baseline capture that could not produce a verdict is recorded as
  infra and the gate grades the head absolutely instead of forgiving against nothing (T6).
- **A dead probe is not an unauthed channel.** A model probe that dies on EMFILE or a spawn error keeps the
  channel's last known auth verdict and records the errno; a real 403 still marks it unauthed (T8).
- **Orca on the installed version.** The Orca driver pins fixture 1.4.195 and accepts both elapsed-wait
  transport shapes (T4).
- **The spec template's laws and the release ritual's proofs.** The template states the surface-ownership
  law and the semicolon rule; maintainers run the suite inside the export candidate before a push, from the
  private repo (that tooling is not part of this package); `watch-context.sh` clears only supervising
  roles (T7).

## v2.2 — what a revived worker is told

**v2.2.0** — a released, revived, or re-dispatched task is told the truth about its own state, and the
daemon acts on approvals while it is alive. Delivered by one gated run (6/6) plus true cross-vendor
verifies on the tasks whose in-run reviews turned out to be same-vendor; one of those verifies rejected
and its fix went through the standalone battery before anything reached `main`.

- **`approve` states its disposition before acting.** A plain approve of a gate-fail park refuses instead
  of silently marking the failed gate satisfied; the closed verb set (`approve`, `--waive`, `--uphold`,
  `--recheck`) maps to one disposition each, printed before the record is appended, and the setup cockpit
  offers only the verbs that apply to the park it shows.
- **The live daemon consumes approvals at task boundaries.** An approval accepted while the run is live
  dispatches the released task at the next boundary instead of waiting hours for a resume; run-end records
  `approvalDisposition` (`complete`, or `outstanding` naming the tasks) so an accepted-but-never-dispatched
  approval can no longer hide. The approve command and the cockpit say so — a live run is never told to
  resume; the `deferred-live` status token is unchanged for scripts that parse it.
- **An uphold funds what it claims and a waiver never rides forward** — the replayed satisfied-gate fold is
  pinned at the daemon level: a funded fixed attempt carries the findings; a waived gate does not survive
  into the next attempt.
- **A revived worker is told what the consult prescribed.** A consult verdict that parks a task journals
  its guidance, and the next dispatch of that task carries it in the brief instead of starting blind.
- **A promised context path exists where the worker reads it.** Context entries committed after the base
  are materialized into the run state before dispatch, byte-identical to their committed blobs; an entry
  that resolves to nothing, a traversal segment anywhere in the path, a symlink, or an unreadable ancestor
  is omitted with a journaled `context-missing` rather than aborting dispatch; literal paths containing
  `[`, `]`, `{` or `}` are files, not patterns.
- **Compile lint expands braces before naming directories**, so a `files[]` entry like
  `tests/{run,cli}/x.test.ts` no longer warns about a new top-level directory named `{run,cli}`.

## v2.1 — the orca driver

**v2.1.9** — the record keeps what it knows. The theme is that supervision surfaces stop asserting things
the product cannot know, and a sweep records what it did.

- **A pane sweep records what it closed, what it failed to close, and refuses to close a live seat.**
  Reconcile now journals one event per pane close, each carrying that pane's own id, the owned name parsed
  from its label, and the runId it received; a close that fails is journaled against the pane it was
  attempting, so the path records the action or its failure and never neither. A pane whose label an armed
  supervision beat names is left alone.
- **The spike-scoping rule ships where spec-authoring law already lives** — in the spec template `init`
  writes, rather than only in operator notes.
- **The overseer skill ships the journal watcher it already prescribed.** The bundled watcher now covers
  all four events it told you to watch (`run-end`, `task-human`, `task-failed`, `consult-verdict`) instead
  of prescribing them and shipping none.
- **The context watcher reads context FILL from the session record, not the rendered screen** — and names
  the mechanism: fill and cumulative spend differ by a factor that grows with session length, so a
  cumulative figure read as a percentage misreports a fresh session as nearly full.
- **Void conditions on pre-commitments, a two-reads liveness test for process probes, and a
  rename-replace rule** for editing a watcher script while watchers are armed (a bash script read by byte
  offset is corrupted by an in-place edit, comment-only included).

**v2.1.7** — one answer, everywhere: nine gated tasks on one run, closed green 9/9 with tip verify
passed and every bucket empty. The theme is that the supervision surfaces stopped disagreeing with each
other — one accessor decides what a gate outcome means, every reader routes through it, and the records
a supervisor reads stop asserting things the product cannot know.

- **A task that cannot pass is refused before a worker starts.** Compile now reports cross-task ownership
  collisions — a source file whose dedicated test no task owns, and multi-owned files that are not
  dependency-ordered. It found an unowned test on its first run that two reviewers had missed by hand.
- **One accessor decides what a gate outcome means, and every surface routes through it.** The journal,
  the statistics, the narration and the board derived the same row independently and could drift apart;
  a held selected-test screen now reads as a screen everywhere rather than sharing the word `passed`
  with a full-suite green.
- **A supervision record cannot manufacture a death.** The beat record's process id read dead on a live
  tier essentially always — a one-shot write cannot complete unless the process it names is exiting — so
  liveness is read from beat freshness, and the field says what it is.
- **The watch tier tells the truth about itself**, and a crashed run's own panes are reclaimed again
  without ever reaching another run's: reclamation is authorised by a repository-scoped snapshot of runs
  proven ended, so a cosmetic sweep still cannot close a live worker's pane.
- **The context watcher refuses to guess.** A watcher that cannot read a percentage reports unreadable
  and says so, instead of borrowing a number from scrollback or a fleet counter. It also stopped being
  blind on every real seat: its banner selector required a vendor id at line start and a lowercase name,
  while the rendered line begins with a glyph and reads `Opus`.
- **A teardown RPC timeout is infrastructure, not a regression.** `[vitest-worker]: Timeout calling …`
  is the same fixed-window birpc death the classifier already forgave one layer down. The release gate
  had forgiven this fingerprint since 2026-08-11 while the classifier charged it, so the product billed
  a worker for the failure the release workflow was written to excuse.
  ⚠ Historical journal rows written before the infra stamp existed carry that evidence only in their
  text, and now count as real reds rather than infra reds — a deliberate trade for cross-reader
  agreement, not an oversight.

**v2.1.6** — the harness tells you what it already knows: four gated tasks on one run, closed green
4/4 with tip verify passed and every bucket empty. The theme is that the daemon already held the facts
its operator was guessing at, and now says them out loud.

- **A test-gate red that is infrastructure alone costs the worker no attempt.** Fresh infra failures are
  classified rather than charged, so a machine that ran out of file descriptors no longer spends a
  task's repair budget. Infrastructure signatures now enter the fingerprint diff too, so a signature
  like birpc's assertion-free RPC death cannot collapse to a content-free marker before the fresh-failure
  path can ask the same classifier.
- **An unambiguously dead worker is parked for a human, not waited out.** A dead pane observation is
  confirmed and its process tree reconfirmed before the daemon acts, and the park names the command that
  releases it — replacing a silent stall-timeout with a decision the operator can act on.
- **The preserved ref and the upheld feedback are surfaced where a reader already looks.** Recovery facts
  reach the journal and the status board instead of living only in a worktree nobody opens, and preserved
  diff revisions are quoted so a ref with shell-significant characters survives the round trip.
- **`tickmarkr stats` answers which channel delivers, across every run.** Routing history stops being a
  per-run anecdote.

**v2.1.5** — review-channel parity: the reviewer is shown what the task declared, a reviewer that
says nothing costs nothing, and every suite verdict carries the capacity it was measured under. Seven
tasks, one gated run, cross-vendor throughout; two reached the review cap on real findings and merged
on upheld attempts.

- **The reviewer is shown the scope the task declared.** The review prompt was built without it, so a
  reviewer graded a diff against a boundary it could not see.
- **A review that passes does not drop what it deferred.** A pass carried its material findings and
  discarded its deferrals, which is where "documented limitation" quietly became "closed".
- **A silent reviewer costs no attempt, is named, and cannot grade below the task's floor.** A reviewer
  that returned nothing had been charged to the worker as a failed attempt.
- **The scope lints read the read dependencies a task declared**, so a task that only reads a file is
  no longer told to declare write authority over it.
- **A baseline captured while the machine was starved forgives nothing.** A baseline taken under load
  recorded pre-existing failures that were not pre-existing, and forgave real ones thereafter.
- **A bare run of the suite gets the fork budget every lane already pins**, so an unpinned invocation
  no longer competes with itself for cores.
- **A gate verdict carries the capacity it was measured under, and no reuse crosses a changed one.**
  Two greens from different fork caps were indistinguishable in the evidence, and a cached verdict
  could be reused across a capacity change.

Alongside the run, the supervision skill's own instruments: the mutual-clear protocol gains a return
leg — a returning seat announces itself with its watcher inventory, and a clear order carries an
expected-return deadline, because until now a cleared seat and a dead one produced the same silence.
Its context watcher no longer refuses auxiliary seats, and alarms when it goes blind instead of ageing
quietly.

**v2.1.4** — the suite tells the truth, the release proves it before the tag, and nothing destroys work
it is holding. Eight tasks across two gated runs, cross-vendor throughout; three of them reached the
review cap on real findings and merged on upheld attempts.

- **Timing assertions assert the property that was measured.** Three exact-zero process-CPU assertions
  and one read-the-frame-too-early assertion had made the full suite non-deterministic under its own
  parallel load — the same assertions that turned public CI red on six consecutive releases.
- **The built-CLI suite rebuilds when its entry is stale**, not only when it is missing, so new
  assertions are never graded against yesterday's binary.
- **A live-board test survives the width at which its header wraps.** The one CI-only red 2.1.3 shipped
  was deterministic: a six-digit process id wrapped the board's fact column into the brand lockup.
- **The release proves the suite before the irreversible act.** The runbook now pushes the mirror, waits
  for the full-suite `CI (public)` run to be green on that exact commit, and only then tags; the
  artifact-scoped publish gate says what it does and does not prove.
- **Work the engine is holding is preserved before the engine destroys it.** A worker that dies with
  uncommitted changes leaves a durable ref — via a temporary index outside the repository, because
  `git stash create -u` silently omits untracked files — journaled before the worktree is recreated.
- **An unresolved review finding travels on every later dispatch**, not only on a funded repair inside
  the repair budget, and it retires when a later review passes.
- **The live board reports on its own supervision tier, in both directions**: armed while it lives,
  armed-then-lost when it dies, never-armed when nothing beat it.
- **One writer per supervision tier.** The run daemon no longer arms the orchestrator tier itself; a
  seatless record on a supervising tier reads unreadable, never armed.

**v2.1.3** — a milestone about supervision telling the truth about itself. Eight tasks, all gated green,
cross-vendor throughout.

- The **context tier names the seat it is watching**, beats only what it actually read, and stands down
  when it leaves. A beat that outlived its session used to hold a tier `ARMED` with nobody home; a
  supervising tier can now tell *armed* from *armed-and-seatless*.
- **`status` never reports a phase the daemon is not alive to be in.** It previously contradicted itself
  — narrating a live phase from a journal whose daemon had died.
- **Every lane that runs the suite divides the machine the same way.** Three workflows invoked the test
  runner with three different fork budgets; the odd one out was `release.yml`, which is the one the
  public export ships.
- **The daemon suite splits without losing a test.** `tests/run/daemon.test.ts` was 4,641 lines; it is now
  four focused files (`retry`, `harvest`, `fleet-and-gates`, `stall`) with the same assertions.
- **The baseline records what it measured and classifies what it read**, so a gate can tell a pre-existing
  failure from one the diff introduced, and an infrastructure red from a real one.
- **A spawn the machine refused is retried**, and where it still lands it is named rather than reported as
  a worker defect.
- **An adapter reports the model it was actually served.** A session whose served model differs from the
  pinned one now says so — and the advisory survives a `--list-models` that times out or exits nonzero,
  which is exactly when an operator most needs it. A malformed advisory record no longer aborts `doctor`.
- **The release path refuses a mirror whose identity guard is not installed**, closing the personal
  address that reached tag author and committer fields.


**v2.1.2** — a patch about the distance between what a record claims and what it checked. `verify
--criteria` no longer prints a green `scope` row for an allowlist it never applied — it omits the gate
rather than crediting one that gated nothing. The scaffolded version preflight now checks *this*
repository's own run lock instead of requiring a machine-wide process pattern to be empty (a lawful run
in another repository, or the probing shell's own argv, both matched it), and it compares the **entire**
version rather than `major.minor`, so a binary one patch behind is a stop. And the overseer guidance
gains the rule that an inherited watcher claim is a claim, not a watcher: a handoff records the arming,
while the process died with the seat that armed it.

**v2.1.1** — a patch that fixes what was making this repository's own gates unreliable, plus two
operator-facing cockpit corrections.

- The run board is placed to the RIGHT of the orchestrator pane instead of stacked above it, and the
  effort bars draw one uniform glyph so rows cannot render at different heights. Both are visible
  changes to the live board.
- `captureBaseline` gets its own thirty-minute ceiling. It previously inherited the 600s shell
  default while every consumer of its result sized its own ceiling separately, so on any repository
  whose suite runs longer than ten minutes the capture was killed every time, recorded no
  fingerprints, and left every gate forgiving nothing. It now also says so when it is killed.
- The `VITEST_MAX_FORKS` budget the daemon writes into every child is finally read, and the cap is
  derived from processes rather than forks — one fork can hold a daemon and that daemon's git child,
  so counting forks under-counted what the fork table sees. Cap scales with the machine.
- `seat-send.sh` no longer reports a delivered message as unsent when the receiving TUI echoes it.

tickmarkr can drive [Orca](https://orca.computer) worktrees the way it drives herdr panes: a second
execution surface behind the same driver contract, chosen explicitly rather than inferred. Session
and read integrity, terminal placement and reconcile ownership, driver selection with the doctor
row, a real-orca smoke, and guided-init discovery all ship. Nothing on the herdr path changes
shape, and the run/merge contract is untouched.

The run board is also fixed: it read the swap-confirmation flag at `result.changed` while herdr
answers `result.swap.changed`, so every successful board placement was judged failed and the split
was discarded — the board died at birth on every run, journal-silent. The test fixture had
hand-written that same invented shape, so the suite validated the defect instead of catching it;
the fixture is now a verbatim capture and carries the pre-fix expression as a falsification control.

**Known in this release, fixed in 2.1.1:**

- **Live worker liveness under the orca driver is not wired.** Orca is selectable and runs work, but
  `tickmarkr status --watch` shows no worker liveness for orca runs — the shipped path cannot yet
  resolve an orca worker through its journaled locator. Runs, gates and merges are unaffected.
- **Under herdr 0.8.0, a healthy interactive worker can be falsely concluded.** Alt-screen panes
  read empty through the scrollback sources, so the daemon's output high-water never advances; the
  silence nudge fires and the stall timeout concludes "no trailer" on a worker that is still
  committing. **Workaround: set `driver: subprocess` in `.tickmarkr/config.yaml`** — worker panes
  become invisible, gates and merges are unaffected. Do not pin herdr back; the fix belongs here.
- **Long or verbose workers can exit without their machine trailer.** This is fail-closed, not a
  correctness break: a missing trailer is treated as an untrusted claim and the engine runs every
  gate itself. It surfaces as `clean-exit-no-trailer` in the journal.

## v2.0 — evidence consulted, watch quieted, velocity measured

Three unpublished milestones ship together as the 2.0 marker release; nothing here breaks the CLI
surface or the on-disk run contract.

**v1.98 — evidence loop.** The harness already recorded the evidence and did not consult it; now it
does. Review findings survive their journal and are carried forward to the next attempt, gate
failures get a cause taxonomy before anything is retried, collateral predictions outlive plan time,
and the CPU accountant is read by the kill path that runs beside it.

**v1.99 — quiet live watch.** The run board redraws at 500ms with a nonblocking single-flight
scrape, always shows the running version directly below the brand, and adopts the operator's exact
five-color live palette with attention states distinguished by glyph (█/▒/▓), never by color alone.
The raw journal wall is replaced by a compact styled event rail that launches below the board in a
72/28 full-width vertical stack; TTY narration suppresses contact/status noise while piped output
stays byte-identical.

**v2.0 — velocity.** Dead review and judge channels are concluded by a measured 12-minute
inactivity policy (window derived from 96 journaled healthy invocations, p95 + 1m; stated
false-kill exposure at most 4.2% on the output leg, and only a live channel's CPU can extend the
wait) instead of burning the full 15-minute ceiling — a dead reviewer pair now costs 24 minutes,
not 30, with recalibration driven by data the same release starts collecting: every gate-result row
carries duration, start/end load, capacity, and per-invocation review/judge spans. Invocation
clocks bracket only the adapter dispatch, so the new telemetry cannot be poisoned by gate overhead.

## v1.97 — the approved task board

The daemon-owned run board now renders the operator-approved task table instead of the evolved
two-line cards: one themed-green `tickmarkr` chip; explicit area, dependency, task, seven-gate,
channel, attempt, and note columns; and the existing typed WHERE THE EFFORT WENT fold. Dependencies
are structural for every task rather than appearing only as a waiting note, while unfinished reverse
dependents remain named in the note column. Narrow terminals stack the same facts instead of dropping
them, and every fit still goes through the cockpit's grapheme-cell width authority.

This is a clean watch-surface cutover. The old four-row banner and card frame no longer wrap
`status` on a TTY; non-TTY status bytes remain the machine-readable form. The daemon lifecycle is
unchanged and now pinned explicitly by a test at the boundary: the run-id-bound board opens only
after `run-start` is in the journal, before the first worker, and the run-end reconciliation remains
the owner of its pane. No manual `tickmarkr ui` pane stands in for the run board. No breaking changes.

## v1.96 — dispatch truth

This release is about the gap between what the harness claims and what it measured. `beatSupervision` and `SUPERVISION_BEAT_MS` had shipped with no caller, so `status` printed `orchestrator ARMED / overseer ABSENT / watch ABSENT` through an entire trial run while a real overseer worked it — two thirds of a supervision claim were constants dressed as measurements. `tickmarkr beat <tier>` now calls the shipped seam, the overseer skill's watcher loop calls the verb, and a tier's row renders armed, stale past the staleness ceiling of six beat intervals, or stood down — with the staleness boundary read off the shipped constant rather than asserted by the spec that described it.

`tickmarkr verify` stops paying for its refusals. It had refused the same candidate twice — a dirty worktree, then a missing authed review channel — each time *after* a full ~10-minute baseline capture (602s, then 590s), because `captureBaseline` ran before either precondition was evaluated. Every precondition knowable from cheap local state is now validated in one phase ahead of the capture, with the existing messages and fail-closed semantics unchanged, and the cleanliness check enumerates every offending path (including untracked ones, which `git status --porcelain` hides when the operator's config sets `status.showUntrackedFiles=no`).

Infra classification now reads execution rather than prose: whether a failure is infrastructure is decided by an oracle's own execution evidence, never by a judge's description of it. The gsd compiler refuses unreachable context references exactly as the native compiler already did — a parity gap, not a missing mechanism — and the authoring law now states, per driver, which side of a run inherits the operator's environment, so a spec author can no longer discover the asymmetry from a failing worker.

One task was descoped in place rather than shipped: an `envFile` credential seam came back with a secret-disclosure regression — values, credentials included, interpolated into a multiplexer's `pane run` argv and therefore into the pane transcript — plus a hand-rolled dotenv parser that silently corrupted values it could not parse. A credential channel is a design with a threat model, not a config key, and it does not get designed at the end of a milestone. The authoring law that the original incident actually needed shipped instead, for the price of a paragraph.

Known and filed, not fixed here: the dead-channel fast-kill concludes without consulting the CPU accountant the same loop already builds (a worker was declared dead while its own process tree held 219s of CPU running the suite the harness told it to budget), an undeliverable liveness nudge lifts that kill's hold, a signal-killed acceptance oracle is still reported as a content failure, and a merge still does not make a task done. No breaking changes.

## v1.95 — verifier parity

The verifier could not verify this repository, and had not been able to for four consecutive runs. `verifyIntegrationTip` ran the integration tip's battery with no ceiling argument — inheriting the flat 600s shell default — while holding the very baseline whose entry carried the derived `ceilingMs` of 1,800,021ms, and it never read the ceiling-kill result that `compareToBaseline` had always read. So every per-task gate passed while the tip was SIGKILLed at 601.7s, 601.6s, 601.9s and 601.7s, each time fingerprinted as `<unrecognized failure output>`. The suite genuinely needs about 712s under load: the flat ceiling was mathematically incapable of passing, and the fix was proven by the run it repaired — the same commands on the same machine ran 712.7s to completion with the tip verified, then verified twice more.

A ceiling-killed baseline capture is now recorded as infrastructure rather than a red, keeping its duration so the derived ceiling still scales with the machine it measured, and an infra baseline forgives nothing — a suite that never finished cannot license a later failure. A third task was descoped on measured evidence: its refusal classifier called five of eight realistic judge refusals infrastructure, including an evaluated product defect, which would have taught the run to forgive real defects. No breaking changes.

## v1.94 — the approved board

This approved-board release finishes the tasks-redesign port at the shipped surface instead of replacing the operator-ratified two-line card with its prototype. The WHERE THE EFFORT WENT panel now closes the board with the four tasks carrying the most combined dispatch, review, and park work, folded from typed journal events and fitted through the cockpit's display-cell width authority. Task cards answer dependency truth in both directions: the blockers a waiting task needs and the unfinished dependents this task will unblock, with completed dependents falling away and the existing detail priority deciding what narrower frames shed.

The watch pane is self-placing and run-bound. The daemon measures the supervising seat, funds the board's clean width first and places it beside that seat when the terminal can carry both, falling back to a full-width pane below rather than squeezing it; the command pins the board to the run id that spawned it instead of following whichever journal is newest. The shipped pane is now the surface the overseer looks for, so no hand-placed or hand-rolled overlay stands in for the product. No breaking changes.

## v1.93 — steering truth

A skills-only release, and the first one authored by watching the supervision stack fail in production twice in one night. Every law in it was paid for by a measured incident in a live two-tier milestone run, then shipped into the trees the package actually carries — closing the gap the release is named for: lessons recorded in operator memory that never reached the shipped skill, re-earned at full price by every fresh hierarchy.

The engine is now the overseer skill's declared default executor. A mission that names a milestone, phase, or spec runs `compile → plan → run → report` with the journal as the record; the supervised `/gsd:*` flow is the exception requiring a recorded operator order with its costs named. The drift this closes was real and unruled: a repository's milestones silently left the engine between two briefs, the bypass propagated six phases through adopt-time precedent, and the question "which model ran each task" — one `jq` line against a journal — became session-file archaeology over twelve seats running eleven-twelfths on one model. When the exception is genuinely ordered, every seat spawn now appends one JSON line (seat, pane, adapter, model, role, brief) to a `seats.jsonl` ledger that stands in for the journal's assignment records, with the engine as its stated removal condition.

Delivery truth: a content probe — token, tail, or full text — cannot verify delivery at all, because `herdr pane read` includes the input box and an unsubmitted message renders identically to a submitted one. A freeze hold was "verified delivered" by three independent content methods while sitting unsubmitted; the receiving seat stopped nineteen minutes later without ever reading it. The new `seat-send.sh` verifies submission on the only state that discriminates — the prompt line — refuses oversize payloads (PTY front-truncation), refuses to stomp a foreign draft (with SGR-dim ghost discrimination), retries a swallowed Enter exactly once, never auto-resends, and delivers freeze-class directives through a bounded verified interrupt, because a message to a working seat is a queued message, the queue drains only at turn boundaries, and a queued hold is not a hold.

Visibility: the five-tab operator canon ships in the skill (ORCH tab is the orchestrator, watch board, and journal feed — never a work seat); GSD's in-process teammates trap is named as the mechanism that makes a seat unwatchable and unsteerable at once (measured: ≈855k tokens of invisible subagent burn in one planning leg); auxiliary seats run as interactive TUIs, never headless `-p`; and seat diversity is bought from the live doctor capability matrix at every dispatch, verifier first. Watchers tightened to match: artifact watchers print an unfinished file's actual last line (a seat reporting the wrong marker for its own artifact left a watcher hanging on a complete file), the pending-input watcher's cap line carries one final unsustained read with styled bytes, auto-supersede injections name their author, and heartbeat files are swept at stand-down so a stale beat can't read as coverage.

No engine changes; no breaking changes.

## v1.92 — the fleet browser

The six-step fleet wizard is gone. `tickmarkr fleet` (and init's act 3) now opens one full-screen two-pane browser on the alternate screen: a left rail with the three views (All models, Shapes, Steering) and every installed agent CLI with its auth glyph and model count; a right pane with a search box and a model table whose columns finally render the evidence the assembler always had — tier band, context window, $/Mtok (or `sub`), and doctor's probe latency. Space allows/denies, Enter classifies an unclassified model or pins a classified one to a shape, `m` applies a routing preset (with the same mix/floor preview), `w` shows the unified overlay diff, and `y` writes through the unchanged guarded funnel. Search is an explicit mode so letters and hotkeys never collide: `/` enters it (every printable then belongs to the query — searching "kimi" can't move the cursor, "mid" can't open presets), Enter commits the filter with all hotkeys live on the narrowed list, Esc cancels. The shape candidate picker multi-selects: Space builds an ordered prefer chain from the ranked rows — economy failover that routes down the chain and falls back to normal cost/tier ranking — while Enter alone still pins one channel, and an applied chain evicts the pin it would otherwise be dead under. Every preview — the candidate picker, the routed-under shape rows, the preset mix line — ranks under the SESSION'S staged deny state, not the on-disk one: a model denied this session leaves the picker immediately, an un-denied one reappears without a relaunch, and the picker can no longer offer a channel whose selection would compile into a deny∩pin contradiction. Enter on a denied model row refuses with the remedy named instead of staging that contradiction. The wizard's semantics all survived the move — first-touch vendor/channel provenance, required benchmark notes, catalog-suggested bulk staging, retired-model hiding, the reload guard bounce — but they are overlays on one surface instead of a fixed walk, so nothing asks the same question twice and Esc never discards staged work inside init. Init's act 1 wears the same frame, doctor compresses its trust n/a roster to one line, groups advisory lints under a counted `attention` header, prints compact context windows plus per-model probe latency, and replaces twenty scrolling probe lines with one rewriting counter. Scrollback stays clean: the browser restores the primary screen on exit, leaving only the command and its one-line result.

Shapes gain pools: a map entry's `pool` declares the shape's own candidate set, where `any` runs the economy engine inside your selection (cost, then tier) and `ordered` is strict failover — first live entry wins — and an exhausted pool fails loud at plan, exactly like a pin. Fleet scoping is now membership: Space toggles models in or out of the fleet, and the editor writes the minimal `routing.allow` form (presence activates fail-closed), tombstoning the deny scopes it replaces. The browser opens on fleet scoping — the models view — and the routing-presets overlay raises on your first entry into Shapes instead of at launch.

The browser shipped through a dual independent review (two frontier agents driving the live TUI) and a hardening pass of sixteen recorded findings (OBS-517..532). The serious one: a denied model whose auth probe failed was silently un-denied by the next membership write — deny entries the probe universe cannot express are now preserved verbatim through both write legs, with their operator rationale comments intact, and deny still beats the adapter-level allow on reload. The review diff scrolls (it used to hide its tail on the one surface that asks for approval), the editor re-renders live on terminal resize, quitting with staged edits warns before discarding, the header counts staged work, an unauthed model renders its failed probe verdict instead of a healthy row, pools round-trip through the picker (reopening seeds the staged chain; `a` reverts the whole declaration), and the candidate picker attributes every channel it cannot offer — staged out, denied, unauthed, or unclassified — instead of omitting them silently. A stale probe cache no longer refuses the editor: `tickmarkr fleet` runs doctor itself when the cache is old, and `--fresh` forces the probe; a write that classifies never-probed models names that step. Flow-sequence formatting churn is gone from untouched config lines, and writes after a classification tell you when `fleet --fresh` is the missing step to make them routable.

## v1.91 — evidence tiering

Tier suggestions stop wearing a costume. Before this release every "intelligence" tier suggestion in a keyless install was price inference in disguise — the Artificial Analysis leg only fetched behind an API key nobody was told to set (D-1), and even with the key, the absolute `index >= 65 → frontier` cut was unreachable after AA's v4 rescale left the #1 model on the whole leaderboard at 63 (D-2): no model in existence could be suggested frontier.

The catalog gains a keyless LiveBench leg as the default evidence path: the pinned `table_<date>.csv` and `categories_<date>.json` fetched from `livebench.ai` (never the stale GitHub mirror), aggregates derived from the published categories file rather than a hardcoded column list, fleet ids matched by boundary-respecting prefix with the highest-effort row winning, and a failed or zero-row fetch preserved as a failed probe instead of an empty fleet. Evidence rows now carry `agenticCodingScore`, `codingScore`, the table date, AA's coding index — and `catalogId`, the matched catalog record's own `provider/id` identity, so rankings can never inherit scores through a caller's spelling, a stripped namespace, or a broad model family.

Tier suggestions are now fleet-relative: models rank against the fleet's own same-basis evidence (LiveBench agentic coding first, then the AA index with its version recorded in the provenance note, then the unchanged price fallback), top third frontier, middle mid, bottom cheap — immune to the next vendor rescale by construction. A basis needs at least three evidenced members before it bands anything, the vendored fallback catalog is refused as suggestion evidence outright, and suggestions remain strictly advisory: the review-diff consent gate is untouched. Doctor lints the pinned LiveBench table once it ages past 90 days, the release ritual checks upstream for a newer table, and `ARTIFICIAL_ANALYSIS_API_KEY` is finally documented where operators actually look. No breaking changes.

## v1.90 — external truth

The first release shaped by real external use instead of self-hardening: a two-week trial running tickmarkr as the executor on a production Expo app surfaced, in its first nineteen minutes, defect classes forty releases of dogfooding could never see — and this release ships their fixes plus the command that makes the verifier usable without the run loop.

`tickmarkr verify` runs the full seven-gate battery standalone against `merge-base(--base, HEAD)..HEAD`: build/test/lint against a captured (and cached) merge-base baseline, then evidence, scope, and the acceptance judge alongside cross-vendor review — no daemon, no worktree lifecycle, no retries, no resumable state; one invocation, one immutable candidate, one fail-closed machine-readable verdict. Verify keeps all of its state outside the repo it gates, criteria come from a compiled task or a plain criteria file, and human-authored diffs get a review seat via the human-author sentinel while `--author` gives true cross-vendor exclusion.

Three trial-found classes are fixed. Scope and every other files[] consumer now match through one shared matcher in which parens are literal path characters, so Expo Router and Next.js group directories like `(app)` — which previously compiled to a regex capture group and made their paths unmatchable by construction — scope correctly. Tip verification forgives failure fingerprints recorded in the run's own baseline using the battery's exact forgiveness math, so a repo whose main carries a pre-existing red can still earn a green terminus — while infrastructure-only output, fresh fingerprints, unreadable output, and forgiven-cycle cache reuse all still fail closed. And doctor gains a test-runner row that warns, with the exact config line to add, when a repo-wide-collecting jest or vitest would scan tickmarkr's own run worktrees — the duplicate-suite interference that falsely reddened the trial's first run. No breaking changes.

## v1.89 — verification honesty, the foundation

This release makes the harness stop lying to itself about what its own records mean, and it folds in the v1.87 and v1.88 lines. One typed outcome vocabulary — passed, failed, skipped, declined, held, unavailable, infra, each non-verdict carrying its reason — now governs every read of gate truth: legacy journal rows are normalized read-side before any surface counts them, so a skip can never again be tallied as a pass and 333 historical misread rows count honestly. Decision events validate against closed schemas on append and on load, failing closed before writers migrate, so unknown history stays opaque instead of deciding anything. Every spec source format crosses one canonical plan with a typed base seam; a task's declared base containment is measured from git evidence rather than worker claims; captured artifacts carry manifest provenance under their own cap. The watch board's claims are derived from the run's own record — graph-hash comparability, tip state, pane locators only for panes that can still exist — and a compact one-line status form lets external statuslines call the product instead of re-implementing journal reads. Native compile fails loudly on task-shaped headings it once silently absorbed, the criterion-law block in the scaffolded template now states the top-level-test law and the evidence-discipline rules reviewers enforce, and the supervision heartbeat instrument distinguishes armed, stale, disarmed, and unreadable from disk. No breaking changes to the CLI surface; journals written by earlier versions are read, normalized, and never rewritten. **One breaking change to the spec surface (OBS-488):** the native compiler now refuses any line inside a task block that no parse rule consumes, instead of silently dropping it — wrapped acceptance criteria that previously compiled to first-line stubs now compile whole, and directives misplaced below a task heading (such as a `mode:` line, the OBS-394 silent-override class) fail compile loudly instead of being ignored. Specs that relied on the compiler discarding unrecognized task-block lines must move that text into a field, a list item, or above the first task heading.

## v1.88 — the leak that ships

A short line between milestones: the temp-directory leak was re-scoped beyond the four call sites its first spec named and fixed with its test-removals as one atomic change, and the collateral-detection truncation defects found in the v1.87 close were repaired. No breaking changes.

## v1.87 — policy truth

Fleet lints that go silent when the fleet is broken now speak; channel pools are role-scoped with every configured seat checked; resume stops refusing on shapes the graph never uses; and a gateway's `--json` model list became readable. Shipped to npm as 1.87.0. No breaking changes.

## v1.86 — silence is the problem

This release is about mechanisms whose zero cannot be told from an absence — a gate that returned no findings, a gate that never ran, and a gate that does not exist all look identical from the outside, and this milestone makes them distinguishable one surface at a time. The review gate stops reporting a silent verdict as agreement. Classified causes are trusted at parse boundaries instead of being re-derived locally, a malformed worker cause survives to the consumer that routes on it, and the fake adapter authors nonce verdicts so a fixture can no longer pass by resembling one. The GSD compile path fails closed on truths: a typed truth that validates minus a key was coerced rather than accepted and is now rejected, a present-empty truths list is recognized as legitimate producer output rather than a fault, dropped own-properties are detected, and the renderer survives a recursive alias. The repeat-failure detector stops erasing what distinguishes two failures — base-moved runner tallies are masked by provenance and summary-line shape together, never by digit class, so exit statuses, appended codes and differing failed counts stay identity-bearing and a legitimate retry is no longer banned by a false cap.

The fleet learns to say where routing came from and to stop guessing: a declarative CLI catalog and a cited model-window catalog replace inferred capability, per-model vendor overrides are declarable, context windows are validated only where seeded and enforced where declared, first-touch model classification asks instead of assuming, models are discovered without tier seeds, and effective routing sources are explained rather than implied. Fleet writes preserve what the operator wrote — deny tombstone comments, overlay routing metadata, and first-touch entries all survive a rewrite. Map-pin floor lints tell the truth, doctor exposes cache-only catalog evidence, and the status board renders task titles.

Cockpit capture equality no longer depends on the release version: active golden and machine-surface comparisons canonicalize only the exact first-line version token on both sides, while committed fixtures remain verbatim captures; retired rendered frames, declared-retired anchors, and colour evidence remain outside equality, and every other byte still rejects drift. Retired TUI suites are proven silent before being removed, so a deleted suite cannot be mistaken for a passing one, and documentation truth is decoupled from per-directory test counts. Lint closes the chainable-modifier grammar, resolves bindings lexically, and shuts the todo and suite-root evasions. Launch intent is carried through pane dispatch so a launch is no longer misclassified as an interactive turn, a scrolled pane self-heals on any geometry change, `init` reports an installed skill as current only when it is byte-current rather than merely present, and herdr opens one tab per task holding that task's worker alongside its judge, review and consult panes.

**Scope note.** The compile-time ownership and symbol-coupling detectors this milestone's thesis calls for did not ship. They are deferred to v1.87 together with their dependents, after a pre-release review found several of their acceptance criteria unsatisfiable as written. The behaviour they were to enforce is documented but not yet mechanically checked.

## v1.85 — speed and truth

This release makes the run loop fast where it was ceremonial and honest where it was silent, without loosening a single gate. The gate pipeline stops paying for order: evidence and scope screen before any battery command runs, the battery short-circuits at its first red, judge and review run as parallel siblings that construct and publish their verdicts independently, a selected-test round may screen non-final rounds while the merge-candidate round always re-earns the full suite, and an unmoved verified tip skips re-verification only for an identical SHA and command hash whose last cycle was completely green. Transport now delivers or retries itself: shell and bootstrap dispatches go through atomic pane-run with a per-dispatch START nonce, the durable acknowledgment gates the launch it acknowledges so an ack miss can never double-launch, a fresh pane takes a wedged slot's name only after the close postcondition is proven, and the positional-transcript success inference is gone — no delivery is acknowledged by inference where a causal acknowledgment exists. Finished work is harvested, never redone; a dead or silent worker is noticed in minutes through progress-keyed stall detection; retries repair with the reviewer's findings in hand and two normalized-identical failures of one gate force a consult with the identical retry banned. The review gate's skip branch now says skipped — with a policy id, journaled, treated by merge as non-failure rather than a green pass — and participation is keyed on what the diff actually touches, promoting to full review the moment a docs-leaf diff exits its closed class, while claude-code's declared input box makes the merged liveness nudge deliverable by the real driver. The compiler refuses the task shapes that cost nine review rounds — surface, goal-density, and unowned-symbol lints calibrated against the corpus that produced them — and the baseline gate fingerprints failures instead of matching vocabulary. The cockpit's folds tell the truth: parked is parked, done is done, and the fixture corpus is a verbatim capture of the current version. It ships with npm 12's pack output parsed as readily as npm 11's, and the contract sweep proving the domain without out-running its clock.

## v1.84 — the pointer bundle

This release gives the cockpit a mouse without surrendering an inch of the plan's authority or the keyboard's sovereignty. Clicks, the wheel, and hover act on the drawn run surface, and every hit resolves through planFrame's regions — the same plan the conformance oracle pins — via one resolver; no pointer path re-derives or caches geometry the renderer did not commit, so a click acts on what the operator actually saw, even mid-batch on a scrolled list. Pointer reporting is a loan the surface always repays: enabled only on an interactive terminal, released on every exit path including thrown failures and termination signals, and never emitted on the CI or non-tty surfaces; the enable is owned by a single borrow/release owner around the complete live lifecycle. The keyboard remains a complete interface — every pointer action has an advertised key producing the identical drawn frame, proven by driving both and comparing painted output, and pointer reports are a separate input class no key handler ever receives, with the byte demultiplexer preserving input order within a chunk and passing bare ESC through untouched. Hover highlights exactly the element the plan-resolver would return for a click at that cell — hover and click share one resolver, so the highlight cannot lie, and no highlight byte reaches any golden, anchor, or colour capture. Dragging a panel boundary sets a session-only override that flows into planFrame as an input: the plan recomputes, the renderer draws it unmodified, conformance holds on every resized layout, and a relaunch draws the default.

## v1.83 — plan-authoritative watch

This release ships the v1.82 operator-model line and the v1.83 watch-and-setup redesign as one version. The cockpit now draws from a single authoritative frame plan: `planFrame` owns every row and column at every terminal size, the renderer consumes it unmodified, and a conformance oracle fails any drawn cell that disagrees with the plan — the two-layout-models defect class is retired structurally rather than test-by-test. The appearance oracle moved from point fixtures to a property sweep over the whole contract domain, with superseded goldens retired by declaration (pinned to the regenerable manifest, never deleted) and the machine surfaces staying byte-compared. The sidebar separates its menu from its vitals, the second tab is named DECISIONS for what it actually is — journal-parked human decisions with approve and uphold as its only writes, with a truthful empty state and read-only tombstone rows — and the tip-verify strip reports the latest verification cycle, so a mid-run failure that a later cycle recovered draws as recovery instead of permanent red, while the log rows keep the failure history visible. The width migration is complete and enforced by a detector that flags every shape of hand-rolled width arithmetic across the cockpit, proven against a fixture of each shape.

## v1.81 — cockpit-product

This cockpit-product release routes `tickmarkr ui` to the cockpit and makes its keys real. The bare command opens the most recently started engagement, an explicit run reference always overrides it, and when no engagement exists — or its journal is unreadable, or stdout is not a TTY, or a flag is unknown — the command refuses with a reason before drawing anything, rather than inventing a plausible screen. The keybar is now generated from the key-handler registry, so an advertised key cannot be dead by construction: the advertisement is derived from the wiring. Every key acts on the drawn frame — help opens an overlay, filter opens a prompt, follow follows, selection narrows the rows — and each key's test asserts painted output, not a state field whose name echoes the label. The run and setup surfaces share one registry, the frozen appearance pin held byte-identical throughout, and the readiness classifier in the herdr driver no longer misreads a timed-out late pane read as a protocol failure — the defect that had masqueraded as a CI flake for three releases.

## v1.80 — surface-truth

This surface-truth release gives tickmarkr a studio cockpit and then makes that cockpit honest about the run it draws. The run and setup surfaces render from real captured journals through a frozen appearance pin, and every committed frame is a verbatim capture of a run that actually happened. Content now fills the container it was given: the journal draws as much history as its panel has rows rather than a fixed three, detail bands are sized by what they carry instead of fixed widths, and no wrapped line opens with a bare separator. Journal rows carry the outcome of the event they name rather than inheriting their task's final verdict, so a failure inside a task that later succeeded reads as a failure instead of a green pass — the surface can no longer claim work went well while the evidence says otherwise. Verified delivery gained the ability to see an occupied input box: a submit check that could not recognise a multi-row editor previously fell through to positional evidence that is always true for an interface drawing status chrome beneath its prompt, so a prompt that was typed but never submitted read as delivered.

## v1.79 — signal-truth

This signal-truth release makes every operator-facing signal accurate, current, and precisely addressed. Status and watch now render tip-verify as a first-class phase, naming failed gates and re-verify attempts without showing terminal green while verification is failed or pending. Doctor warns on resolved-identity drift when a model alias moves beyond its dated classification, while leaving routing unchanged. The remaining legacy wall-clock bounds use controlled time or load-proof margins. A stable JSONL decision-event stream carries the exact approve command and evidence pointer, with an optional fire-and-forget webhook sink. Verdicts can also carry line-anchored review feedback into retry and consult prompts; malformed optional comments fail open on the extra without weakening the verdict.

## v1.78 — evidence-literacy

This evidence-literacy release teaches the verifier and its tests to read the legitimate evidence classes reality produces. Launch submission now accepts a prompt-prefixed execution echo as positive shell-stage evidence; once seen, the launch submit window hands responsibility to readiness machinery instead of demanding first paint, while no echo and no paint continue to fail-closed. Driver timing oracles use controlled time through injected settle and clock seams rather than racing wall-clock bounds, and the signal-reaper and build-provisioning tests use controlled time or load-proof deadlines. Test-temp hygiene gets an owner: the shared helper tracks the temp repos it creates, and shared setup reaps tracked temp dirs at suite end, covering the dominant leak classes without a broad migration.

## v1.77 — readiness-truth

This readiness-truth release stops treating a painted interface as one that is listening. Delivery now gates on bounded interactive readiness: an adapter with a declared input box must show that box painted and stable, while an adapter without one must show a stable clean line; `readinessMatch` remains launch-liveness evidence, never permission to type. Submission verification accepts positive evidence only — the prompt echoed into the transcript, or the box emptied while remaining visible — so an absent prompt can no longer false-green. The submit window derives from the observed readiness timing, and a pane that never becomes interactive fails closed in the named READINESS phase with its waited duration and pane evidence journaled. A READINESS failure consumes a normal fresh attempt because cold-start variance can recover in a new pane, while structural driver errors remain immediately terminal. Every wait stays bounded and every uncertain path stays fail-closed.

## v1.76 — earned green

This earned-green release moves five green signals to the layer where they can actually fail, so a shallower layer's success can no longer stand in for a deeper one's. Worker delivery now verifies submission, not just typing: after the driver presses Enter it confirms the seed left the input box — the delivery line or declared input box no longer holds the typed prompt, or the prompt echoed into the transcript — through the existing settle-read seams before any bounded re-press, so a kimi TUI that swallows the Enter is caught and re-pressed instead of sitting verified-but-unsubmitted, while already-submitting panes (claude, codex, cursor) see no added latency and verification always precedes a re-press so a slow-but-successful submit is never double-submitted. The kimi launch now speaks the 0.29.0 contract: it passes the full config.toml model key rather than the dropped bare-suffix -m alias that the TUI accepted at launch and then killed config.invalid on the first turn, with the banner-parse mapping kept consistent with what the banner now prints. Doctor earns kimi's green with a real turn, not a file read: kimi health now spends a minimal real model turn — the codex candidate-sweep precedent — so a dead model contract surfaces in doctor instead of mid-run, and npm test stays zero-token because the turn probe runs only inside a real doctor invocation. The stall watchdog measures progress, not repaints: stall detection keys on progress the worker actually made — seed submitted, transcript grew, context advanced — rather than raw pane output, so an idle TUI's spinner and ANSI chrome repaints no longer read as liveness, with the preferred failure direction explicit — a spurious consult is recoverable, a silent watchdog is not, so when in doubt it fires. And the picker escape test settles on the fact it asserts: the escape-path assertion settles on cursor-row identity instead of sampling a racing last write, so a single frame race no longer taxes a release a full CI cycle. Nothing here weakens a refusal, a page, or a gate — fail-closed stays fail-closed.

## v1.75 — interface literacy

This interface-literacy release teaches three seams to read the interface in front of them, so a guard or surface can no longer turn healthy reality into failure or silence. The delivery clear-guard now recognizes an adapter-declared input box: the adapter owns the declaration of what its TUI input box looks like — the same declare-then-consult seam the trust dialog already uses — and the clear-guard accepts a declared, recognized input box as a legitimate delivery target, so Kimi Code's steady-state bordered input box no longer refuses fail-closed as an unclean shell line. Adapters that declare nothing keep exactly today's shell-line model, and a declared box that never matches still refuses. The trust auto-answer now covers claude and codex: claude-code and codex declare their workspace-trust dialogs through the existing trustDialog seam, so a worker no longer stalls silently at a dialog the daemon was built to answer — once-per-slot semantics, the blocked/idle precondition, and cursor's declaration are unchanged, and any dialog outside the declared set still pages the operator rather than auto-guessing. And fleet --print now renders the review and consult steering blocks with the same fidelity the editor already has, so config the run demonstrably loads and applies is no longer silently omitted from the print surface.

## v1.74 — harness truth

This harness-truth release closes four places where a guard, surface, or ledger turned verified reality into something false-looking, all born in one supervised cycle. Status now honors a journaled graph-rehash: after an audited mid-run recompile (`resume --graph-changed`) the comparability guard reads the rehash event instead of rendering a "not comparable" banner beside a correct done count, gate results recorded under the prior hash render as prior-graph results with channel attribution intact instead of blanking to empty circles, and status advice never walks an operator into starting a second run against a live engagement — recompiles with no journaled rehash still fail closed. The acceptance diff cap measures judge-relevant content: deletions are summarized as file-level facts while the full anti-flooding cap stays on added and modified content, so a deletion-heavy retirement task is no longer structurally fenced from its own judge. The pane delivery clear-guard settles before judging — bounded consecutive-stable reads in the OBS-111 settle-retry lineage, with no adapter fingerprints, no fixed sleeps, and zero added latency for already-stable panes — so a mid-paint welcome box no longer reads as corruption while truly-corrupted lines still refuse. And judge verdict failures leave evidence: a flaked or unparseable verdict captures the redacted judge transcript through the existing redaction seam on failure paths only, healthy runs grow no journal weight, and telemetry gains judge rows.

## v1.73 — studio migration + liveness rendering

This studio-migration and liveness-rendering release finishes the Ink adoption the fleet editor beached: all five Studio views (fleet, routing, preview, profile, runs) plus the consult dossier and diff-confirmation surface render as components reusing the beachhead component library, and the hand-rolled engine — frame renderer, keypress decoder, input stream, and the legacy view modules — is deleted with no surviving importer. The Studio stays a surface over existing fleet and run machinery, never a new control plane: the write path remains the single diff-confirm plus reload-guard funnel, a rejected write returns to the studio with staged edits intact, and non-interactive launches keep their line-mode guidance. Liveness ends "busy reads as idle": the daemon journals phase-start events for worker dispatch, each named gate, the acceptance judge, review, and merge, so `status --watch` and the runs cockpit render a per-task spinner and ticking elapsed driven by watcher-local clocks, worker liveness from last-output age, and a terminal title naming the hot phase — the journal stays an append-only ledger with no heartbeat, and older journals replay identically. Seeded fixes ride along: the daemon installs changed dependencies into the gate-visible module tree before gates run, dispatched workers inherit the fork cap for their self-checks, `approve` on a gate-fail park records a gate-satisfied marker that resume honors while resume gains an explicit dispatch retry, pane-slot allocation and delivery execute as one critical section per dispatch, and deny gains an additive worker scope so a channel can be worker-denied while staying eligible as judge or review.

## v1.72 — component-runtime migration + picker-everywhere

This component-runtime-migration and picker-everywhere release adopts Ink (the React terminal renderer) as tickmarkr's interactive UI runtime, starting with the fleet editor (`tickmarkr fleet`) as the beachhead: all six fleet editor screens now render as components, the diff-confirm and reload-guard write path is preserved as the single overlay writer, and the legacy openTerm/askTyped engine is deleted from the fleet command. Closed vocabularies are picked, never typed — adapters, models, tiers, seats, and prefer chains — while free text survives only for genuinely free fields; ordered multi-select makes selection order the chain order, the consult picker offers full adapter-and-model seats and the review picker additionally offers bare adapters, and a rejected overlay write returns the operator to the editor with staged edits intact. The daemon and every non-interactive path never import the UI runtime, and `--print` output stays byte-identical.

## v1.71 — failure-severity-rendering + kimi-seeding-hardening

This failure-severity-rendering and kimi-seeding-hardening release ships a two-tier task status vocabulary that distinguishes recoverable infrastructure dispatch failures (warn rendering) from verified work failures (terminal red), typed delivery-failure causes in task attempt history, early liveness classification for empty worker panes, seed-mode model-verification fixtures, serialized interactiveSeed delivery with narrow-pane safeguards, doctor and resume preflight checks for deny∩prefer routing contradictions, and journal dead-channel replay at resume.

## v1.70 — evidence/comparison + review-convergence

This evidence/comparison release ships an evidence-addressed judge verdict schema with path/line citations, run-start environment identity, `report --compare` with comparability guards and cost/gate/duration deltas, and `report --bundle` proof packets with task outcomes, evidence citations, content hashes, and secret redaction. The review-convergence contract classifies material and minor findings, records defer-with-rationale decisions, and parks tasks at the review round cap; nested infrastructure tests also gain load-margin timeout budgets.

## v1.69 — eval-lab + kimi-seeding

This eval-lab and kimi-seeding release ships checked-in fixtures with fail-as-shipped and pass-with-reference selfchecks, identical cross-channel prompts, incremental JSON reports with identity stamping, and a held-out known-fail judge canary. It also adds kimi launch-then-seed TUI workers with readiness checks, model and session banner confirmation, and pane cleanup after harvest.

## v1.68 — runs cockpit

This runs-cockpit release ships the fifth Fleet Studio tab with a journal timeline and run-level now-line, per-task gate ladder rendered through the status glyph vocabulary, attempt history naming typed failure reasons, a consult dossier viewer listing verdicts with persisted prompt content, a live per-channel cost ticker and tip-verify state line reusing the cost-signal formatter, human-gate approve routed through the existing approve path, interactive-harvest settle-retry at the parse boundary (OBS-111), and a default fork-cap for gate and verify children (OBS-110).

## v1.67 — fleet studio write path

This fleet-studio-write release adds staged-changes editing for fleet customization (pins, floors, prefer chain, allow/deny toggles, mode selection), a YAML diff modal that shows the overlay delta before atomic overlay write, live-run reload guards that surface "changes apply on next run" for active executions, and a repo↔global target toggle to draft changes in global config or workspace scope.

## v1.66 — fleet studio

This fleet-studio release ships a dependency-free terminal UI engine with alternate-screen rendering and incremental line repaint, the `tickmarkr ui` full-screen app exposing read-only Fleet, Routing, Preview, and Profile views, picker-parity candidate inspection so the studio never disagrees with the router, a plan dry-run preview with per-task routing consequences and cost signals, learned-routing profile inspection that names when a pin overrides a higher-scored channel, and retires the OBS-77 askTyped line-mode flow in favor of modal text input.

## v1.65 — fleet resilience

This fleet-resilience release adds typed worker-failure taxonomy for precise failover classification, quota-style free failover routing that limits retry burden, a transcript noise filter to clean consult dossiers, a doctor flag-drift warning to flag stale disable/allow policies, the quirk registry convention for provenance-tracked disable reasons, and macOS CI lanes for platform-specific workloads.

## v1.64 — gate integrity

This gate-integrity release adds a completion-faking checklist to judge and review prompts, requires quoted evidence from the judged diff, warns on vacuous command oracles at baseline, redacts secrets at journal and consult-dossier persistence seams, and closes status-watch narrators during run-end reconciliation.

## v1.63 — runtime integrity

The signal-reaper suite now runs in a serialized vitest project so its fixed fire deadline survives full-suite fork fan-out (OBS-98). Fatal setup errors after run-start append a terminal journal event before the daemon exits, status renders the recorded cause, and a baseline where every configured command is missing surfaces a wrong-environment warning (OBS-99). Compile refuses the pristine scaffold template init writes unchanged (OBS-100). Skills carry the OBS-99/101 verified-handoff and version-preflight fixes already on main.

## v1.62 — dispatch integrity

Worker dispatch now delivers a per-attempt script, never an inline line (OBS-85, verified pane delivery), eliminating paste-timing interleave corruption in codex channels. OBS-97 probe correctly handles brace glob patterns and single-character wildcards.

## v1.61 — review residue

The v1.60 pre-merge review panel's nine carried findings, retired: the mirror-publish
script's failure-recovery path is behaviorally tested and its diagnostics pinned; the
OBS-96 reproduction record names its amplified mechanism probe honestly; parked
human-gate tasks say so in `status`; FLEET.md's routing-precedence wording matches
route(); the fleet config module is split under the size ceiling; and compile now
rejects a `test:` acceptance oracle whose file scope cannot host a collectable test
(OBS-97).

## v1.60 — fleet integrity

Provenance notes survive unrelated fleet writes; the retired quality-env preview path is removed from routing; step-3 fleet editing re-prompts instead of hard-exiting; gate cells read at a glance; fresh-clone first-run test contention is fixed evidence-first; private release publish is guarded to the public repo identity; RELEASING.md matches the two-repository ritual.

## v1.59 — initial public OSS release and codex driving-agent support

v1.59 is the first public release on GitHub. Private development history (v1.0–v1.59) was squashed into a single import commit for the public repository; the private development repository retains complete history. Public repository history is append-only from this point forward (one commit per release).

- **Export boundary, fail-closed**: a dual-context allowlist manifest test verifies the public tree in both the private repository and the exported tree; nothing under `.planning/` or `specs/` ships (test inputs vendored into `tests/fixtures/`).
- **Codex as a driving agent**: `tickmarkr init --agent` installs the driving skills (`tickmarkr-loop`, `tickmarkr-auto`, `tickmarkr-overseer` with its pane watcher) into `.agents/skills/` with `AGENTS.md` guidance — the codex CLI now drives the loop as a first-class alternative to Claude Code, with per-host launch instructions in each skill.
- **Community surface**: issue and pull-request templates, support boundaries (solo project, best-effort, latest-version-only), a pre-2.0 versioning statement, and GitHub-only security/conduct reporting.
- **Standalone `npm test`** now provisions the build first — a fresh clone's first test run is green.

## v1.58 — OSS readiness groundwork

### Breaking changes in v1.38–v1.58

#### v1.38 — State directory and config locations

- `tickmarkr` now uses `.tickmarkr/` for on-disk state. Repositories created before v1.38 must migrate their existing state directory to `.tickmarkr/` before upgrading. Repositories with no existing state get a fresh `.tickmarkr/` on the next run; old state is not merged automatically.
- Global config is read only from `~/.config/tickmarkr/` (or `$XDG_CONFIG_HOME/tickmarkr/`). Move any existing global overlay to this path before upgrading.
- Native spec marker changed to `<!-- tickmarkr:spec -->`. Older markers are rejected at compile time.
- Resuming runs that started before v1.38 is not supported. Finish or discard in-flight pre-v1.38 engagements before upgrading.

#### v1.30–v1.37 — Tool versioning

- Configuration, state directory, and command-line interfaces stabilized.
- Binary names standardized; use `tickmarkr` and `tkr` for all work.

### Recent major features (v1.39–v1.58)

- **v1.51+**: Routing modes and tier matching — routes tasks to the most cost-effective channel within capability floors.
- **v1.52+**: Integrity hardening — enhanced gate verification and run-state assertions.
- **v1.54+**: Steering and failover improvements — more reliable task routing and error recovery.
- **v1.55+**: Docs-truth tests — automated verification that exported documentation remains accurate with code changes.
- **v1.56–v1.58**: OSS readiness — export boundary enforcement, public CI configuration, GitHub issue/PR templates, and append-only public history model.

## v1.38 — breaking changes (detailed)

### State directory

tickmarkr always uses `.tickmarkr/` for on-disk state. Repositories created before v1.38 must move their existing state directory to `.tickmarkr/` before upgrading. A repository with no migrated state gets a fresh `.tickmarkr/` on the next run; old state is not merged automatically.

### Global config

Global config is read only from `~/.config/tickmarkr/` (or `$XDG_CONFIG_HOME/tickmarkr/`). Move any existing global overlay to the current path before upgrading.

### Native spec marker

Native specs must start with `<!-- tickmarkr:spec -->`. Older markers are rejected at compile time.

### Resume

Resuming runs that started before v1.38 is not supported. Finish or discard in-flight pre-v1.38 engagements before upgrading.
