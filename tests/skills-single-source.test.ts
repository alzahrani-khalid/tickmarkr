import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { skillCorpus } from "./helpers/skill-reading.js";

const canonicalRoot = resolve("skills/tickmarkr-overseer");
const installedRoot = resolve(".claude/skills/tickmarkr-overseer");
const trackedFiles = [
  "SKILL.md",
  "references/pane-mechanics.md",
  "references/watchers.md",
  "references/specialist-pipeline.md",
  "references/security-briefing.md",
  "references/evidence-discipline.md",
  "references/release-proof.md",
  "references/context-supervision.md",
  "scripts/seat-send.sh",
  "scripts/watch-pending-input.sh",
  "scripts/watch-artifacts.sh",
  "scripts/watch-contamination.sh",
  "scripts/watch-context.sh",
];

// Check the delivered instructions (including references), not a release or a
// closed list of current providers. Examples may explain flags, not set policy.
test.each(["loop", "auto", "overseer"])("%s uses live model choices and binds every approval", name => {
  const text = skillCorpus(resolve(`skills/tickmarkr-${name}`));
  expect(text).not.toMatch(/--(?:model|effort)(?:=|[ \t]+)["']?[a-zA-Z0-9]/);
  const approvals = [...text.matchAll(/`tickmarkr approve\s+([^`]+)`/g)];
  expect(approvals.length).toBeGreaterThan(0);
  for (const [, args] of approvals) expect(args).toContain("--park <line>@<ts>");
  if (name === "overseer") {
    expect(text).toContain("--require-current claude-code:opus");
    expect(text).toContain("Never reuse a prior pick at respawn");
  } else expect(text).toContain("../tickmarkr-overseer/SKILL.md#seat-spawn-and-leg-2-recipes");
});

// The installed `.claude/skills` copy is private — the public export excludes `.claude/` — so the
// twin-bytes check skips there BY NAME, exactly as tests/repo/skills-single-source.test.ts does; the
// canonical `skills/` copy ships and its law text is asserted in every context (OBS-878).
test.skipIf(!existsSync(installedRoot))("the overseer skill's tracked copies are byte-identical (skipped on the exported tree: .claude/skills is absent)", () => {
  for (const file of trackedFiles) {
    const canonical = resolve(canonicalRoot, file);
    const installed = resolve(installedRoot, file);
    expect(readFileSync(installed), `${file} tracked-copy bytes`).toEqual(readFileSync(canonical));
    if (lstatSync(installed).isSymbolicLink()) {
      expect(realpathSync(installed), `${file} symlink identity`).toBe(realpathSync(canonical));
    }
  }
});

test("the overseer skill states in both tracked copies that a seat retires only watchers it armed by recorded pid never by pattern that a same-process clear keeps every background task alive so the re-arm is kill-by-pid then arm verified by two process-table reads that a fire-and-exit watcher's re-arm is the same act as handling its wake with the new pid named that a stand-down order lists the partner's watchers armed on the ordering seat that must survive it that the duplicate-id check prints nothing new against a committed baseline and carries the five method laws cite-is-not-read executing-form probe resume-aware contamination the queue-inheritance diff and re-run a premise as the diff shows in the changed skill lines", () => {
  const skill = skillCorpus(canonicalRoot);
  expect(skill).toMatch(/A seat retires only watchers it armed,[\s\S]*exact recorded pids; it never uses `pkill -f`, `pgrep -f`, or[\s\S]*pattern/);
  expect(skill).toMatch(/same-process `?\/clear`?[\s\S]{0,80}keeps every background task alive/);
  expect(skill).toMatch(/kill-by-pid, arm the replacement,[\s\S]{0,120}two process-table reads/);
  expect(skill).toMatch(/fire-and-exit watcher's wake and re-arming it are the same act[\s\S]{0,160}new recorded pid/);
  expect(skill).toMatch(/stand-down order[\s\S]{0,220}partner's watchers armed on the ordering seat[\s\S]{0,80}must survive it/);
  expect(skill).toMatch(/list the duplicated ids[\s\S]{0,160}the project's own recorded\s+baseline[\s\S]{0,80}print nothing NEW/);
  // The rule ships; this repository's own list of old duplicates does not.
  expect(skill).not.toMatch(/OBS-106 OBS-12 OBS-129/);
  for (const law of [
    "CITE-IS-NOT-READ",
    "EXECUTING-FORM PROBE",
    "RESUME-AWARE CONTAMINATION",
    "THE QUEUE-INHERITANCE DIFF",
    "RE-RUN A PREMISE",
  ]) expect(skill, law).toContain(law);
  expect(skill).toContain("comm -23 <previous-queue-ids> <new-queue-ids>");
  expect(skill).toMatch(/RESUME-AWARE CONTAMINATION[\s\S]{0,300}continue across `run-resume`/);
  expect(skill).toMatch(/RE-RUN A PREMISE[\s\S]{0,400}call-site premise[\s\S]{0,160}rejected alternatives/);
});

test("T14: both tracked copies key Orca liveness on result.terminal.status, log cited opens under .tickmarkr/overseer, and arm the beat loop through --new-arm/--loop (OBS-1087, OBS-1102, OBS-1050 (1))", () => {
  for (const root of [canonicalRoot, installedRoot]) {
    if (!existsSync(root)) continue;
    const skill = skillCorpus(root);
    expect(skill, `${root} SKILL.md`).toContain(
      'key liveness on `result.terminal.status === "running"` — never on the envelope\'s own `ok`',
    );
    expect(skill, `${root} SKILL.md`).toContain("reads that exited seat as alive and never fires (OBS-1087)");
    expect(skill.match(/\.tickmarkr\/overseer\/opened-files\.log/g)?.length, `${root} SKILL.md`).toBeGreaterThanOrEqual(3);
    expect(skill, `${root} SKILL.md`).toContain("Nothing else records which cited files a successor actually opened after a clear (OBS-1102)");
    expect(skill, `${root} SKILL.md`).toContain("`--new-arm` and `--loop` are the only verbs that acknowledge a stand-down");
    expect(skill, `${root} SKILL.md`).toContain("it is the shape that re-armed a recorded stand-down (OBS-583, OBS-1088)");

    const watchContext = readFileSync(resolve(root, "scripts/watch-context.sh"), "utf8");
    expect(watchContext, `${root} watch-context.sh`).toContain("OBS-583/OBS-1088");
    expect(watchContext, `${root} watch-context.sh`).toContain('[ "$armed" -eq 0 ] && new_arm="--new-arm"');
    expect(watchContext, `${root} watch-context.sh`).toContain('tickmarkr beat "$TIER" --seat "$SEAT" $new_arm');
  }
});

test("the overseer skill keeps the rule of every incident story it no longer tells", () => {
  const skill = readFileSync(resolve(canonicalRoot, "SKILL.md"), "utf8");
  for (const rule of [
    /An executor choice nobody made is still an executor choice/,
    /burns the context of the seat that cannot be\s+replaced cheaply/,
    /record it before a run and at[\s\S]{0,1200}stand the run down at a clean boundary and write the handoff first; afterwards re-resolve seat\s+handles and re-arm watchers\. Never kill or restart launchservicesd yourself/,
    /kill the process GROUP so forked children die with the parent,\s+and identify the target \*\*by PID from a parse/,
    /After any sweep, verify what SURVIVED/,
    /if no credential, tag or public remote is touched by the ACTION/,
    /STAND DOWN THE BEAT THROUGH/,
    /RECORD YOUR WATCHERS AS DYING WITH THIS SESSION/,
    /READ "Release exit" IN `references\/release-proof\.md` BEFORE STANDING DOWN/,
  ]) expect(skill).toMatch(rule);
  const description = skill.match(/^description: "(.*)"$/m)?.[1] ?? "";
  expect(description).toMatch(/oversee, supervise or babysit an autonomous tickmarkr run/);
  expect(description).toMatch(/argument is the mission/);
  expect(description.split(/\s+/).length).toBeLessThanOrEqual(45);
});
