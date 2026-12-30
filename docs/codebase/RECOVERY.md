# Recovery after an interruption

Use the original checkout and run ID. Start with `tickmarkr status <run-id>` and `tickmarkr clean`. Both are readers. If the selected run was superseded, inspect the successor. A PID on this machine proves nothing about an owner on another machine.

## Low disk space

Tickmarkr checks the volume that will hold the next checkout. The default minimum is 512 MiB free. Set `TICKMARKR_MIN_FREE_MIB` to a positive integer to choose another reserve. This is a lower bound, so allow additional space for the checkout, dependencies and build products. A full destination can still cause a real write failure between checks.

Before a run has started, a refusal creates no new engagement. Free space and repeat the original command. During a run, `disk-space-pause` names the volume, free and required MiB and the resume command. `wait <run-id> --json` returns exit 5 with that cause and the stop reason in `snapshot.runtimeStop`. `status <run-id> --json` reports a partial lifecycle. A paused run never supplies a green verdict.

1. Preview `tickmarkr clean`. For a particular run, use `tickmarkr clean --run <run-id>`. Shared baseline and verification scratch checkouts are included only in an unfiltered preview.
2. Review the paths, decisions and estimated sizes. If the disk is completely full, first make room elsewhere for the lock, journal and recovery objects.
3. Repeat the same command with `--apply`. Check for failures and the saved refs. Preserve anything in a kept folder before moving it manually.
4. Check `tickmarkr doctor --cached`, then run `tickmarkr resume <run-id>` after the reported volume has enough space. Check the final tip and outstanding obligations again.

## What clean can remove

A preview does not initialize the repository. Applying a plan takes the same repository claim and graph lock as the daemon and checks ownership again. A live or unverifiable lock blocks cleanup. A task requires a readable, complete journal, a recorded dispatch, a verified dead local daemon, a matching empty process census for each worker launch, a matching task branch and the original repository's linked Git registration. Removed tasks remain untouched. Keep other writers out of these checkouts while applying a plan.

| Entry | Action | What stays |
| --- | --- | --- |
| Dead task checkout | Preserve uncommitted files in Git before removing the checkout. Pin an unmerged clean head as well. Verify the exact working files and index. | Integration and task branches, existing recovery refs, `refs/tickmarkr/preserved/<commit>` and the journal |
| Staged task | Keep it unless `--archive-staged` was explicitly supplied. Save the exact index in a separate commit before preserving the working copy. Conflicts, hidden entries and ignored payloads require manual attention. | `refs/tickmarkr/archive/<commit>`, the working version and the original committed version |
| Baseline, final tip, candidate, focused check or standalone verification checkout | Require the recorded local owner, dead PID, private Git registration, physical checkout identity, detached commit and unchanged contents. Older unmarked directories stay. | Reports, verification evidence, caches and unrecognized files outside the checkout |
| Embedded repositories, unrecognized files or uncertain ownership | Keep the checkout. Inspect locally. | All unverified contents |
| Worker output | Off by default. `--logs-older-than 30` considers logs older than 30 days from successful, completed tasks in ended runs. Only recorded, unchanged output up to 2 MiB with a matching digest is eligible. | A smaller, lossless `.out.gz` copy verified before the original is unlinked, plus the journal receipt. Reports, failed logs and gate evidence stay. |
| Claude Code session files of a task | Off by default. `--sessions-older-than 7` considers the folder under `~/.claude/projects` that belongs to a task checkout of an ended run, once that checkout is gone and nothing in the folder has changed for 7 days. Every session in it must have been started in that checkout, and nothing else may lie there. This deletes the files. | Sessions of every other folder, the run's journal, prompts and worker output |

For staged work, preview `tickmarkr clean --run <run-id> --archive-staged` and append `--apply` only after reviewing the items. The index and working copy can hold different versions of a file. Inspect each recorded ref with `git show <ref>:<path>` or compare trees with `git diff <index-ref> <working-ref>`. If the working tree matches HEAD there need be no extra working ref. Do not delete a recovery ref until you have preserved everything you need. Use `gzip -cd <path>.out.gz` to inspect a compressed log.

The JSON result includes `apply`, `blocked`, `reclaimableBytes` and `items`. A kept item has a reason. A failed action reports `error` and exits nonzero. Estimates count logical bytes, exclude linked targets and do not deduct the storage cost of new recovery objects. Actual space recovered depends on the filesystem. The command never prunes the whole repository.

## Restart checklist

The rows below follow the order in which a daemon can leave durable state. Stop writers before moving any file. Save damaged evidence separately. Never edit a compiled graph, invent a journal row or move a branch to make a check pass.

| Last observable state | What to do |
| --- | --- |
| Host identity, graph lock or repository claim | Check the owning machine and most recent engagement. A missing local PID on its own is insufficient. Use `tickmarkr unlock` only for a confirmed stale local lock. A further run takes the repository claim independently. |
| Run directory or graph copy without an admitted start | Keep the partial directory for inspection. Repeat the original launch with its options, a fresh ID and `--concurrency 1`. A partial successor cannot retire its predecessor. |
| Integration branch creation or Git lock | Compare the exact ref with the journaled base or last published commit. Check every writer and linked checkout. Preserve an abandoned lock outside its original path only after confirming that no writer owns it. Re-read status and follow the new identity-specific remedy. Never force-update another tip. |
| Start published before reverse supersession bookkeeping | Read the validated successor start. Resume that successor when it owns the handoff. A stale predecessor must not accept a new approval. |
| Journal append, approval, staged publication or split record | Resume the same ID and let its recovery reader reconcile it. Never truncate a partial row or infer a decision from a worker message. Stop on unresolved metadata or a conflicting subject. |
| Candidate test or publication (`gates.stack.candidateProof`) | Resume the same ID. It finishes a publication whose branch update already landed, and otherwise leaves the branch alone. A full test run that started before the cut, passing or not, is not repeated on its own: the task parks, and `tickmarkr approve <run-id> <task> --recheck` allows one more run. Do not delete `proof/` in the run directory. Without it nothing is published and the final check runs again. |
| Graph projection or approved scope | Resume with the recorded graph. For a deliberate revision, repair the source, recompile and use the documented graph-change workflow. A refused or pending scope expansion grants no independent write permission. |
| Collateral predictions | A missing pre-dispatch pin can be generated. Preserve a damaged pin and restore only the original for that run. If none exists, start a new run. Recomputing predictions after edits would change attribution. |
| Initial baseline, its replacement or a superseded archive | A missing baseline can be recaptured on the original base with matching commands. For an unreadable capture, follow the provenance check printed by resume. Preserve a damaged file before moving it away. Keep all superseded copies. A capture is published as one synced file. |
| Partly launched worker, copied context, prompt or script | Check for surviving workers. Resume uses the recorded dispatch and task branch. Preserve the checkout when the producer, branch or index is uncertain. A progress log alone cannot establish completion. |
| Verification checkout, partial receipt or interrupted gate | Keep evidence. A missing or incomplete receipt does not clear a gate. Resume to measure what remains. Use the cleanup preview for abandoned scratch checkouts. |
| Final identity check or interrupted cleanup | Read the last integration identity and terminal record together. Repeat verification if proof is incomplete. A saved ref may survive even when checkout removal failed. Preview again. |

These procedures address interrupted local writers. A malicious rewrite of the repository, journal or Git metadata by someone with write access is outside this trust model.
