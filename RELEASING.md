# Releasing tickmarkr

## The two-repository split — how it was actually executed

Development happens in the **private** repository (`alzahrani-khalid/tickmarkr-dev`); publishing
happens from the **public** repository (`alzahrani-khalid/tickmarkr`). The split was executed as a
rename dance, in this order:

1. The private repository was originally named `alzahrani-khalid/tickmarkr`. It was **renamed to
   `alzahrani-khalid/tickmarkr-dev` first**, and every local checkout's `origin` was repointed to
   the new name.
2. With the `tickmarkr` name freed, the **public `alzahrani-khalid/tickmarkr` repository was
   created fresh** and seeded with a squashed export (see below).
3. The npm **trusted-publisher binding was re-saved** against the new public repository — required
   because of how the binding actually pins (next section).

### Trusted publishing follows repository identity, not name

npm's trusted-publisher binding follows the repository **identity** (GitHub's immutable internal
repository ID), not the `owner/name` string. When the private repository was renamed, the saved
binding silently followed the renamed `tickmarkr-dev` repository; the first publish from the newly
created public `tickmarkr` repository failed with `E404` until the binding was **re-saved** against
the public repository. After any repository rename or re-creation, the binding must be re-saved:

1. Open the package on npm → **Publishing access** → **Trusted publishers**.
2. Save the GitHub Actions trusted publisher against the repository that actually publishes:
   - **Organization or user:** `alzahrani-khalid`
   - **Repository:** `tickmarkr` (the public repository)
   - **Workflow filename:** `release.yml`
3. Save. No `NPM_TOKEN` GitHub secret is required — the workflow authenticates via OIDC
   (`permissions: id-token: write`).

**Symptom to remember:** a publish that fails with `E404` from a workflow that previously worked is
the trusted-publisher binding pointing at the wrong repository identity — re-save it.

## Release flow (guarded — publishes only from the public repository)

[`.github/workflows/release.yml`](.github/workflows/release.yml) is a shared tracked file: the
export ships it verbatim, so the identical workflow exists in both repositories. Its publish job
carries a repository-identity guard:

```yaml
if: github.repository == 'alzahrani-khalid/tickmarkr'
```

A `v*` tag pushed in the private `tickmarkr-dev` repository therefore **skips the publish job
entirely** — no billing, no doomed OIDC publish. Tagging the private repository does not release
anything; publication happens only when the tag is pushed in the public repository.

**Two ways to prove a release.** A small change since the last release takes the short way:

- While building: the tests that the change reaches, and those that the public tree does not have.
- One outside review of the change, and one of what was repaired after it.
- `bash scripts/short-proof.sh --onto /path/to/tickmarkr-public-mirror`, in place of `verify:export` and the Linux check in step 3.
  It exports, installs, builds and lints the candidate, runs the tests about the export in it, packs it, installs that file into an empty folder with
  npm, and asks it about projects whose answer is known (`scripts/known-answers.mjs`).
- The [`CI (public)`](.github/workflows/ci.public.yml) run of the mirror commit is the one full run. A red there costs a red commit on the public
  `main`, not a bad package: `release.yml` publishes only what that run proved.

The script lists what the short way covers: how a commit is checked and what is said about it, texts, skills and tests. It refuses everything
else, such as the daemon, stopping processes, merging, worktrees, installations, terminals, agent programs, the setup of the test runner, packages,
the Node version, workflows and release scripts. Those take the long way, step 3 as it stands. So does a release that needs a newer Git.

Per release:

1. Check the pinned LiveBench table for a newer release and bump it if one shipped:

   ```bash
   curl -s https://api.github.com/repos/LiveBench/livebench.github.io/contents/public \
     | grep -o 'table_[0-9_]*\.csv' | sort -u | tail -1
   ```

   If that filename is newer than `LIVEBENCH_TABLE_DATE` in `src/adapters/catalog-remote.ts`, bump
   the constant (the table and categories URLs derive from it) and re-run `npm test`. The constant
   is hand-bumped, so this listing is the only thing that notices a new question set; `tickmarkr
   doctor` lints the age past 90 days but never fetches, and a stale pin means every tier suggestion
   cites a dead table. Fetch tables from `livebench.ai`, never `raw.githubusercontent.com` — same
   filename, 15 fewer models on raw.
2. In the private repository, bump `version` in `package.json`, `.claude-plugin/plugin.json` and both manifests in
   `hooks/pi-roam/panel/`, and commit it. When the panel changed, run `scripts/check-pi-roam-plugin.sh` first. The proof and mirror push
   are step 3; do not tag or publish from the private repository.
3. Produce and retain the release proof, including lint, before grading CI. The private rehearsal
   requires installed source dependencies (`npm ci` in the private checkout) and trusted historical
   tags for every recorded shipped-skill version. Run the following from the private tree with the
   persistent mirror. `verify:export` runs the exporter's `--onto` preflight first, including its
   cleanliness check for ignored files. After preflight succeeds, it removes the previous proof and
   runs the read-only `--require-certified` check, which verifies the historical tags against their
   recorded snapshots before exporting the candidate or running its npm commands.

   ```bash
   VITEST_MAX_FORKS=6 npm run-script verify:export -- --onto /path/to/tickmarkr-public-mirror
   ```

   The exported candidate runs `npm ci`, `npm run build`, and **`npm run lint`** once, then runs
   `suite`, `keys-ledger` with `built-cli`, and `sync-heavy` with `signal-reaper` in three separate
   Vitest invocations. All three must pass the CI record and project-set checks, and their combined
   records must cover every tracked test file exactly once on the exported HEAD. A green rehearsal
   writes the **export proof** (`tickmarkr-export-proof/1`) at
   `$(git rev-parse --git-path tickmarkr-release/export-proof.json)`, binding the source HEAD, export
   tree, version, and combined `RECORD_VERDICT` and `SET_ORACLE` lines. An `--onto` preflight refusal
   preserves the previous proof.

   The exported copy has no tags, so it skips the tests that read an earlier release's files. The public CI has the
   tags and runs them. Run the whole suite on the candidate in a private checkout with the release tags as well, before
   the mirror push.

   Before the release cut, require a green Linux export check for the exact private candidate SHA.
   **Before export**, use the private CI job below or a Linux virtual machine where root owns
   process 1 and the caller is not root. The former container recipe ran process 1 as the test
   user: it could not prove that the tests cannot signal process 1. The script checks both UIDs
   before creating evidence or starting npm. Run from a clean checkout at that SHA with Node 22
   and Git 2.56.1 (the measured version) or newer. To try an older Git version, pass
   `--allow-untested-git` before the source SHA and evidence directory. This does not bypass the
   host check. Supply a new evidence directory outside the checkout with an existing parent.

   ```bash
   bash scripts/verify-export-linux.sh "$(git rev-parse HEAD)" /path/outside/checkout/linux-export-evidence
   ```

   You can also dispatch the private **CI** workflow with that SHA as `source_sha` and download its
   `linux-export-evidence` artifact. For the cohort check, retain the three `*.log.record.json` files,
   `identity.json` binding their exported HEAD and tree to the private source SHA, and the green
   `result.txt`. Both files record the installed and measured Git versions and whether the override
   flag was passed. Check the source SHA against the candidate and the tree against the local export proof
   before exporting into the persistent mirror. A new candidate SHA requires a new green Linux run.

   ```bash
   bash scripts/export-public.sh --onto /path/to/tickmarkr-public-mirror
   ```

   `--onto` reads the export proof before it touches the mirror: no proof, a proof of another `HEAD` (a commit
   made since `verify:export`) or of another export tree refuses with exit 1 and leaves the mirror
   byte-identical — prove the new `HEAD` again. On success it prints exactly one `MIRROR_COMMIT=<40 hex>` line,
   the mirror commit whose tree is the proven tree. Paste that line into the shell (step 4 reads
   `$MIRROR_COMMIT`), review the commit, and push it:

   ```bash
   git -C /path/to/tickmarkr-public-mirror show --stat "$MIRROR_COMMIT"
   git -C /path/to/tickmarkr-public-mirror push origin HEAD:main
   ```

   **After the push**, the exact mirror commit needs its own public CI proof, separate from the private check.
   Wait for the [`CI (public)`](.github/workflows/ci.public.yml) workflow run triggered by that exact mirror `main`
   push to reach **run-end**. The run is the **twelve-job sharded inventory**, per OS (`ubuntu-latest` and
   `macos-latest`) six jobs, every one a release job (no quarantine lane; a red in any job is a release red):
   four `suite <os> k/4` jobs, each one duration-balanced shard (`--shard=k/4`) of the parallel `suite`
   project under coverage, held to its plan over the committed `scripts/ci/durations.json` as a set, uploading
   its record and coverage blob as `proof-<os>-suite-<k>`; one `single-fork <os>` job running
   the single-fork projects `ci.public.yml` runs by name, uploading `proof-<os>-single-fork`; and one `aggregate <os>` job that
   merges that OS's four blobs into one coverage map, writes the floors sidecar, checks the OS's proof group
   in-job and uploads its merge record (under `merge/`) and the sidecar as `proof-<os>-aggregate`. The shard
   plan reads only the committed durations table, so a refresh is a data-only commit **between** releases,
   never part of one: `npx tsx scripts/ci/cli.ts durations <record>...` over a graded sharded run's
   `proof-<os>-suite-*` records prints the new table (an unreadable record prints nothing and exits 2).
4. At run-end grade that run against `MIRROR_COMMIT`, the mirror's `HEAD` — never the badge and never an
   in-progress run — with the shipped tri-state grader, giving it the mirror clone that holds the commit:

   ```bash
   bash skills/tickmarkr-overseer/scripts/grade-ci.sh <run-id> "$MIRROR_COMMIT" /path/to/tickmarkr-public-mirror v3.1.2
   ```

   The grader is bound to that head: a run of any other commit, or one not yet at run-end, reads
   `UNREADABLE` (exit 2) before anything is downloaded — a hard stop, not green. It reads each job's step
   outcomes and conclusions from `gh run view --json`, downloads each OS's six `proof-<os>-<part>` artifacts (an
   authenticated `gh` is required; an expired or missing artifact reads `UNREADABLE`) and recomputes that OS's
   proof group — the four shard records and the single-fork record, never the aggregate's merge record — with
   `scripts/ci/cli.ts proof --merge-record <file> --blobs <dir>`: the Vitest records CLEAN or RPC-only at that
   head, every test file the commit tracks recorded exactly once and finished, the floors sidecar GREEN, the
   merge record equal to the shards' union and exactly `blob-1.json` to `blob-4.json`. A missing, duplicated or
   unknown job is `UNREADABLE` by the inventory. No job log text is read and no count is derived by hand. `RED` exits 1 and `INFRA_KILLED` (a cancelled job) exits 3; neither is green.
   This is the set-checked full-suite proof for the exported tree; the Release workflow (step 5) grades the
   same run again before it publishes.

   Before creating the public tag, check that the graded commit is still the clean mirror tip and
   fetched `origin/main`, and that the tag is absent both locally and at the origin. Both checks must
   print `GREEN` (exit 0); stop on `RED` or `UNREADABLE`:

   ```bash
   npx --no-install tsx scripts/ci/cli.ts release subject /path/to/tickmarkr-public-mirror "$MIRROR_COMMIT"
   npx --no-install tsx scripts/ci/cli.ts release tag-absent /path/to/tickmarkr-public-mirror v3.1.2
   ```

   Only after the grader prints `VERDICT rc=0` (GREEN for every job of the inventory), tag `MIRROR_COMMIT` in the **public**
   mirror and push the tag. The two release checks above must also have printed `GREEN` immediately
   before this act:

   ```bash
   cd /path/to/tickmarkr-public-mirror
   git tag -a v3.1.2 "$MIRROR_COMMIT" -m "v3.1.2"
   git push origin v3.1.2
   ```

5. The tag push runs `release.yml` in the public repository:
   - `npm install -g npm@11` (OIDC trusted publishing needs a current npm)
   - `npm ci`
   - `npm run build`
   - `npm run lint`
   - the release gate (`permissions: actions: read`): `gh run list --workflow ci.public.yml --commit
     <tagged sha> --event push` must return exactly one run, completed with conclusion `success` — none, two,
     one still running or one concluded otherwise fails the job (it fails, it does not wait: rerun the Release
     workflow after CI ends) — and `skills/tickmarkr-overseer/scripts/grade-ci.sh` must grade that run GREEN
     against the tagged checkout: the same inventory, declared steps, conclusions, proof groups and recomputed
     test-file set as step 4. The step has no `if:` and no `continue-on-error`, so nothing after it runs when it
     fails. No test subset runs here any more: the multi-project, tree-count-asserted full-suite proof from
     step 3 is read, not rerun (the teardown RPC timeout was real, but release trees have also carried genuine
     assertion failures a subset does not run)
   - `npm publish --provenance --access public` (only if all checks pass)

   After the Release run reaches success, query `npm view tickmarkr version` and the published
   `dist.attestations`. Registry propagation can lag the completed run by seconds: if the first read
   returns the prior version, wait and **re-read the registry before ruling**. Record publication only
   after a fresh read shows the intended version and provenance.

6. Before a release is complete, run and retain the enabled forced-stall proof and the installed-Orca smoke
   for the release tree, each decided from its own record and never from its exit status — Vitest exits 0
   when the named leaf is skipped:

   ```bash
   TICKMARKR_CI_RECORD=/tmp/tickmarkr-forced-stall.record.json TICKMARKR_TEST_FORCE_STALL=1 npx --no-install vitest run tests/e2e/forced-stall.e2e.test.ts -t 'the enabled forced-stall release proof makes the integration tip verifier recover a real RPC-stranded serial file as parallel exit1 then serial-only exit0 under distinct nonces, so a helper-only green or a full-suite retry fails'
   npx --no-install tsx scripts/ci/cli.ts verdict --require-test 'tests/e2e/forced-stall.e2e.test.ts::the enabled forced-stall release proof makes the integration tip verifier recover a real RPC-stranded serial file as parallel exit1 then serial-only exit0 under distinct nonces, so a helper-only green or a full-suite retry fails' /tmp/tickmarkr-forced-stall.record.json
   TICKMARKR_CI_RECORD=/tmp/tickmarkr-orca-smoke.record.json TICKMARKR_E2E=1 npx --no-install vitest run tests/e2e/orca-smoke.e2e.test.ts
   npx --no-install tsx scripts/ci/cli.ts verdict --require-test 'tests/e2e/orca-smoke.e2e.test.ts::e2e: orca driver smoke > live: the real-orca terminal leg — vitest-skipped without the gate or a reachable runtime' /tmp/tickmarkr-orca-smoke.record.json
   ```

   Each proof passes only when its `verdict --require-test` exits 0: the named leaf recorded `passed`. An unset
   `TICKMARKR_TEST_FORCE_STALL`, a `-t` filter that drifted from the title (every leaf recorded skipped), or an
   Orca live leg that left through `ctx.skip()` reads `RED` (exit 1).

   This opt-in experiment takes at least 60 seconds: it drops only the final parallel worker
   acknowledgement after the production reporter records completion, then lets the installed
   Vitest RPC timer expire. It must pass through `verifyIntegrationTip`, with the two-file manifest
   leading to parallel exit1 and a serial-only retry exit0 under distinct nonces. Retain the printed
   artifact directory: both expected manifests, original reporter certificates, stdout/stderr and
   their hashed receipts, the dropped-ack record, execution log, and `tip-result.json` must prove
   manifest-to-retry continuity without overwriting the first invocation. A helper-only green,
   full-suite retry, or skipped expensive leaf is not release proof. Normal suites may skip this
   experiment; the healthy, assertion-red, and all-skipped controls always run in unfiltered suites.

### 7. Private tag after step 6

   After merging the release into private `main`, record that commit and compare its three shipped trees
   with the public tag before creating the private annotated tag. Other private paths may differ. Run
   the check from the private repository; only `GREEN` (exit 0) permits the tag:

   ```bash
   cd /path/to/tickmarkr-private-main
   PRIVATE_RELEASE_COMMIT=$(git -C /path/to/tickmarkr-private-main rev-parse main)
   npx --no-install tsx scripts/ci/cli.ts release trees-equal /path/to/tickmarkr-private-main "$PRIVATE_RELEASE_COMMIT" /path/to/tickmarkr-public-mirror v3.1.2
   git -C /path/to/tickmarkr-private-main tag -a v3.1.2 "$PRIVATE_RELEASE_COMMIT" -m "v3.1.2"
   ```

### 8. Branch deletion after the private tag

   Before deleting any release spec or merged run branch, list every branch intended for deletion in
   `BRANCHES_TO_DELETE` (replace the run id with the actual branch). Check them together against the
   private release commit. A missing or unmerged branch prints `RED` and names that branch; archive
   any unmerged branch under `refs/archive/<name>` before a separate deletion decision. Delete branches
   by hand only after `GREEN` (exit 0):

   ```bash
   BRANCHES_TO_DELETE=(spec/v3.1.2 tickmarkr/run-<run-id>)
   npx --no-install tsx scripts/ci/cli.ts release prune-safe /path/to/tickmarkr-private-main "$PRIVATE_RELEASE_COMMIT" "${BRANCHES_TO_DELETE[@]}"
   git -C /path/to/tickmarkr-private-main branch -d "${BRANCHES_TO_DELETE[@]}"
   ```

Publish is fail-closed: a failing build, lint, or release gate blocks publication.

## Post-publish local sync (when nothing runs)

Immediately after the registry shows the new version, install the packed package in an empty folder and run it there. This
proves the publish, and touches nothing that somebody uses:

```bash
cd "$(mktemp -d)" && npm init -y >/dev/null && npm install tickmarkr@3.1.2 && npx --no-install tickmarkr version
```

The operator machine follows when no run there uses the global binary; a run that is live keeps the version that it started with.
Look first: `ps -axo command | grep -E "[t]ickmarkr[^ ]* (run|resume)( |$)"` prints nothing.

1. `npm i -g tickmarkr@latest` — registry propagation can lag a minute; if the next step still
   shows the prior release, wait and retry once.
2. From the private source repository, check the installed binary against the just-published
   version; only `GREEN` (exit 0) permits local sync to continue:

   ```bash
   cd /path/to/tickmarkr-private-main
   npx --no-install tsx scripts/ci/cli.ts release installed-version tickmarkr 3.1.2
   ```

   `tickmarkr version` must report exactly the just-published version. A mismatch is a hard
   stop: diagnose the publish or the install — never leave the machine half-updated (a stale
   binary silently skips daemon gates; see the version preflight in the agent docs).
3. A consumer workspace is updated only when its owner asks for it: `tickmarkr clean --setup` there shows what would change,
   and `tickmarkr version --check` accepts the skills and texts of earlier releases until then. Do not run
   `tickmarkr init --agent --runs --force` in the tickmarkr source repository: its tracked
   scaffold sources can be newer than the installed package build, and `--force` here has reverted
   tracked source to that installed build and silently deleted a committed guard harvest (OBS-584).

## Public GitHub export (squashed snapshot)

The public `tickmarkr` repository is a **squashed** export — no `.planning/`, `specs/`,
`.tickmarkr/`, operator history, or private documentation. The private development repository retains full history; the public repository follows an append-only model with one commit per release.

### Prerequisites

- Clean working tree (`git status` shows no changes).
- OSS table-stakes files present at HEAD (`LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`).

### Export

```bash
bash scripts/export-public.sh
```

The script:

1. Refuses to run on a dirty working tree (exits non-zero, writes nothing).
2. Archives `HEAD` into a fresh temp directory, excluding:
   - `.planning/` (private planning and operational records)
   - `specs/` (private specification files — a stub is generated for compiler tests)
   - `.tickmarkr/`, `.overseer/`, `.claude/` (private state and configuration)
   - internal documentation (private reference pages and archived analysis only)
   - `ASSESSMENT-*.md`, `CLAUDE.md`, `.gitignore` (private operator files)
   - internal measurement scripts
   - any `*.local.*` files
3. Generates a `.gitignore` covering `node_modules/`, `dist/`, `coverage/`, `.vitest-cache/`, `.tickmarkr/`, environment files, and editor/OS debris.
4. `git init` + one orphan commit: `tickmarkr <version> — public export`
5. Prints the export path and runs leak checks:
   - scans for retired vocabulary in committed history
   - obvious secret-pattern scan (API keys, private keys, tokens)
6. **Never pushes** and never mutates the operator's checkout.

### Public documentation included

The export ships these public reference pages from `docs/codebase/`:
- `ARCHITECTURE.md` — system design and module organization
- `CLI-DESIGN.md` — command-line interface design decisions
- `CONVENTIONS.md` — code style and file-naming conventions
- `INTEGRATIONS.md` — agent CLI integration points
- `RECOVERY.md` — what to do after an interrupted run
- `STACK.md` — runtime dependencies and versions
- `STRUCTURE.md` — repository structure with relative paths
- `TESTING.md` — test framework, organization, and patterns

It also ships `docs/runs.md`, the page about runs that the README leads to.

Private documentation pages (`.planning/`, `docs/superpowers/`, `docs/analysis/`, and `CONCERNS.md`) remain in the private repository.

### Publish to GitHub — append-only model

The public repository maintains **append-only history** with one commit per release. Instead of force-pushing, each export is committed on top of a persistent clone by the script itself:

1. Clone the public repository (one time), then immediately install and drill its identity guard.
   This is a prerequisite of using the mirror: Git hooks are **not cloned**, and `--onto` refuses
   a mirror without the guard.

   ```bash
   git clone git@github.com:alzahrani-khalid/tickmarkr.git /path/to/tickmarkr-public-mirror
   bash .planning/install-mirror-hooks.sh /path/to/tickmarkr-public-mirror
   ```

2. For each release, run the export in mirror publish mode:

   ```bash
   bash scripts/export-public.sh --onto /path/to/tickmarkr-public-mirror
   ```

   After building and leak-checking the export exactly as above (a leak aborts before the mirror
   is touched), `--onto`:
   - refuses, before the mirror is touched, unless the export proof `verify:export` wrote (per-release
     step 3) names this `HEAD` and this export's tree;
   - fetches the mirror's `origin` and **resets the mirror clone to its own `origin/main`**
     (`git reset --hard origin/main`) before applying anything;
   - removes the mirror's tracked files with `git rm` only — it never runs a filesystem delete
     against the mirror, so the mirror's own `.git` metadata directory is never at risk (the
     retired manual recipe's `rm -rf -- */ *.* .*` glob could match `.git`);
   - extracts the export's committed tree on top;
   - records a single commit on top of `main` — `tickmarkr <version> — public export`, with the
     version read from the export's own `package.json` — and prints it as `MIRROR_COMMIT=<40 hex>`;
   - **never pushes**.

3. Review the mirror commit, then push manually:

   ```bash
   git -C /path/to/tickmarkr-public-mirror show --stat
   git -C /path/to/tickmarkr-public-mirror push origin main   # normal fast-forward, never force-push
   ```

The public history is fully reviewable and fork-friendly: every external fork has a stable merge-base, and each release is a single diffable commit pinned by a tag.

**Do not force-push:** Public history is append-only. Force-pushing orphans external forks and invalidates open pull requests. Each release is one new commit on top of `main`.
