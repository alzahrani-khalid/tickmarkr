- finished 1/1 done · tip verify mixed · end-to-end first pass 1/1
- time 1m 30s wall, each instant once: residual 1m 28s · test 2s
- needs you: outstanding 0 · 0 parked · 0 failed

# tickmarkr engagement

- **runId:** run-brand-pin
- **base ref:** abc123def456
- **branch:** tickmarkr/run-brand-pin
- **done:** 1
- **failed:** 0
- **human:** 0
- **verification:** passed — tip proof: reused — commit deadbeef; build: cached (reused) — carried, not re-run; test: verified fresh; lint: cached (reused) — carried, not re-run

## Usage & efficiency

- **fake:fake-1** — attempts/windows: 1; tokens: not measurable; price: not measurable; basis: no telemetry row
- **wall-clock:** 1m 30s
- **end-to-end first pass:** 1/1 — this journal's dispatch, park, approval and merge lineage
- **first-attempt rate (engagement-local telemetry):** not measurable — attempts restart at every resume
- **gate failures:** test: 1
- **consults:** 1
- **escalations:** 0

## Wall budget

- **window:** 1m 30s — each instant counted once, by priority interruption › host-sleep › test › acceptance › judge › review › worker › queue › no-verdict › other-gate › baseline-wait › operator-wait › residual; task-time sums concurrent spans
- **interruption:** 0s (0%) · task-time 0s
- **test:** 2s (2%) · task-time 2s · 1 row without a duration, untimed
- **acceptance:** 0s (0%) · task-time 0s
- **review:** 0s (0%) · task-time 0s
- **worker:** unknown — 1 dispatch without a launch row
- **queue:** 0s (0%) · task-time 0s
- **other-gate:** unknown — 1 row without a duration
- **residual:** 1m 28s (98%) — unattributed, not proven idle
- **gate evidence:** fresh 0 · replay 0 · reuse 0 · unknown 2
- **full test runs:** 2 (1 for the final check) for 1 merged task · 2.00 per task
- **suite telemetry (baseline test capture):** not recorded — this run's baseline holds no test capture

## Channels

- **fake:fake-1** — worker: 1, review: 0, consult: 0; tokens: unknown; money: unknown

## Audit trail

## T1

- **opinion:** unqualified opinion
- **attempts:** 1
- **channels tried:** fake:fake-1
- **routing:** floor cheap
- **route deviation:** —
- **tickmarks:**
  - build: pass — exit 0
  - test: fail — 1 failed
- **National Office:**
  - retry — fix the test
- **consolidation branch:** tickmarkr/run-brand-pin--T1
- **consolidation commit:** deadbeef
