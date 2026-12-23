import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { hostOf, hostViolations, skillCorpus, skillDirViolations, skillReading, plainLineFindings } from "./helpers/skill-reading.js";
const overseerDir = fileURLToPath(new URL("../skills/tickmarkr-overseer", import.meta.url));
const readShippedCorpus = () => skillCorpus(overseerDir);
const runtimeDir = "." + "tickmarkr";

function readShippedSkill(): string {
  return readFileSync(new URL("../skills/tickmarkr-overseer/SKILL.md", import.meta.url), "utf8");
}

const SEATS_HEADING = "#### Seats are visible, independent and closed on stdin (both hosts; queue row 242)";
function rescuedSeats(markdown: string): string {
  const start = markdown.indexOf(SEATS_HEADING);
  const end = markdown.indexOf("## Host-owned daemon and detached beats", start);
  expect(start).toBeGreaterThan(markdown.indexOf("### Seat-spawn and Leg-2 recipes"));
  expect(start).toBeGreaterThan(markdown.indexOf("For Leg-2 (both hosts)"));
  expect(end).toBeGreaterThan(start);
  return markdown.slice(start, end);
}

// Queue row 242; D-2141, D-2152: read the shipped rules through each host's actual scopes.
test("the shipped overseer skill carries no section, ledger or dispatch for a retired GSD leg, while every rule that section held for any seat, namely invisible subagents rejected on read, Fleet seat diversity at every dispatch and respawn, the codex worktree commit limit, the one-shot codex exec stdin close and the fix-leg battery laws, is read on herdr and on Orca, so a deletion that drops a rescued rule with the section fails", () => {
  const skill = readShippedSkill();
  expect(skill).not.toMatch(/^## Supervising GSD legs|Milestones that alternate GSD legs|seats\.jsonl|\/gsd:/m);
  const requirements = [
    "Every seat brief rejects invisible in-process subagents and teammates",
    "parent seat's turn, invisible to every watcher tier",
    "block its message queue until they return",
    "unwatchable and unsteerable are the same defect",
    "subagents is rejected on read",
    "Buy seat diversity through Fleet, at every dispatch and respawn",
    "tickmarkr fleet --pick consult",
    "tickmarkr fleet --pick review --author <author adapter:model>",
    "adding a `--exclude-vendor <prior-reviewer-vendor>` for every prior reviewer of the round and every mission exclusion under the Fleet selection contract",
    "Consume the successful JSON adapter/model before using the visible-seat recipes; never select directly from doctor data",
    "A codex seat inside a git WORKTREE cannot commit and cannot write outside the worktree",
    "report INSIDE the worktree and to commit nothing",
    "Every one-shot `codex exec` from an agent shell closes stdin (D-307-pre)",
    "Run it as `codex exec … < /dev/null`",
    "Gate every exec lane with the shipped battery, not hand-rolled greps",
    "tickmarkr verify --base <ref> --criteria <file>",
    "one fail-closed verdict, no daemon, no retries",
    "One command per lane, named in the lane's own brief",
    "A `test:` criterion for a fix leg is written FROM the landed test's title, verbatim, never before the test exists",
    "Every fix-leg verify carries `--author <the seat that wrote it>`",
    "A grader change is proved on a recorded run",
    "never on a synthetic job log: the grader reads no log text at all",
    "A public-CI red is classified in a throttled Linux container first (`docker run --cpus=2 node:22`)",
    "starvation on the base tree is not a defect on the branch",
  ];
  const assertRescue = (markdown: string) => {
    for (const host of ["herdr", "orca"] as const) {
      const reading = rescuedSeats(skillReading(markdown, host)).replace(/\s+/g, " ");
      for (const requirement of requirements) expect(reading, `${host}: ${requirement}`).toContain(requirement);
    }
  };
  assertRescue(skill);
  for (const requirement of [requirements[0], requirements[5], requirements[10], requirements[12], requirements[14]]) {
    expect(() => assertRescue(skill.replace(requirement, "DELETED")), requirement).toThrow();
  }
  const herdr = rescuedSeats(skillReading(skill, "herdr"));
  expect(herdr).toContain("subagents run as visible herdr panes in per-task tabs (`herdr agent start …`)");
  expect(herdr).toContain("independent seat uses its Fleet-selected adapter kind and model");
  const orca = rescuedSeats(skillReading(skill, "orca"));
  expect(orca).toContain("visible terminals created with the Orca seat-spawn recipe");
  expect(orca).toContain("it uses the Orca terminal-create");
});

test("the rescued interactive-seat rule is read on herdr and on Orca and never on a plain host, whose reading still meets none of the plain-impossible mandates, so a rescue that leaves the never-headless mandate universal fails", () => {
  const skill = readShippedSkill();
  for (const host of ["herdr", "orca"] as const) {
    const reading = rescuedSeats(skillReading(skill, host)).replace(/\s+/g, " ");
    expect(reading, host).toMatch(/Seats are interactive TUI,\s*(?:\*\*\s*)?never headless `-p`/);
  }
  const plain = skillReading(skill, "plain");
  expect(rescuedSeats(plain)).toContain("reviews and judges run headless");
  expect(plain).not.toContain("never headless");
  expect(plainHostFindings("overseer", skill)).toEqual([]);
  expect(skillDirViolations(overseerDir)).toEqual([]);
  const universal = skill.replace(
    "   - **On herdr (`HERDR_ENV=1`)**: **Seats are interactive TUI, never headless `-p`.**",
    "   **Seats are interactive TUI, never headless `-p`.**",
  );
  expect(universal).not.toBe(skill);
  expect(plainLineFindings(universal)).toContainEqual(expect.stringContaining("plain-host-impossible mandate"));
});

test("the overseer skill's setup opens with the project memory rule on herdr, on Orca and on a plain host, naming the per-project state directory, the method and discipline entries and the search by concept, so a skill read without the rule the managed block carried fails", () => {
  // Queue row 241; D-2141; D-2152: pin the retired block's rule independently of its new owner.
  const memory = "- **Read your host's PROJECT MEMORY before starting.** Hosts that keep one store it under a per-project\n"
    + "  state directory keyed by the absolute working-directory path; find it and read its index plus every entry\n"
    + "  whose name concerns METHOD or DISCIPLINE. It holds rules that cost real defects to learn. Entries may\n"
    + "  predate a project rename, so **search by CONCEPT, not by the current product name.** A memory nobody opens\n"
    + "  is worse than none: every seat assumes the lesson is recorded somewhere and no seat looks.";
  expect(memory).toContain("per-project\n  state directory keyed by the absolute working-directory path");
  expect(memory).toContain("read its index plus every entry\n  whose name concerns METHOD or DISCIPLINE");
  expect(memory).toContain("search by CONCEPT, not by the current product name");
  for (const host of ["herdr", "orca", "plain"] as const) {
    const reading = skillReading(readShippedSkill(), host);
    expect(reading, host).toContain(`## Setup\n\n${memory}\n\n0. **Adopt before you build.**`);
  }
});

test("Cite the changed engine-default paragraph, worker tab line and brief list naming no GSD leg, and the rescued subsection whose items two to four are byte-identical to the deleted ones, versus a diff that rewraps a rescued line or leaves a reference to a deleted section", () => {
  const skill = readShippedSkill();
  // Queue row 242; D-2141, D-2152: these digests pin the original items, including numbers and three-space wraps.
  // Queue row 286: exclude only the required author addition, pinned in skills-verify-author.test.ts.
  // Rows 362 and 367, D-2187 condition 5: item 3 now passes --author and prior-reviewer exclusions to Fleet.
  // Queue row 340; D-2180: one blank line ends the Orca bullet whose lazy continuation carried the codex worktree rule
  // into the Orca scope, so it reads on every host; the rescued bytes are otherwise identical.
  const seats = rescuedSeats(skill).replace(" --author <adapter:model of the agent that wrote it>", "")
    .replace("time pressure.\n\n   **A codex seat", "time pressure.\n   **A codex seat")
    .replace("`tickmarkr fleet --pick review --author <author adapter:model>`, adding a `--exclude-vendor <prior-reviewer-vendor>` for every prior reviewer of the round and every mission exclusion",
      "`tickmarkr fleet --pick review --exclude-vendor <author-vendor>`, adding every applicable vendor exclusion");
  const digests = [
    "2bd2610bc3b024ef984e1a5ae915fec5de05c8dc9afcb0a3729c6dd30b85ce86",
    // OVERSEER-SKILL-BYPASS-TEXT: report Git denials; do not switch tools to sidestep them.
    "0e4ee0dd6f0eb3b84e204944fce72ccffc5c60fd9d011a8e6175cd4f60d2f606",
    "8fef3add55aedc7eee323f0a572290d6513bd7e2c4e6b4a0d6e751ffc03e7794",
  ];
  for (const [index, digest] of digests.entries()) {
    const start = seats.indexOf(`\n${index + 2}. **`) + 1;
    const end = index === 2 ? seats.length : seats.indexOf(`\n${index + 3}. **`) + 1;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(createHash("sha256").update(seats.slice(start, end)).digest("hex"), `item ${index + 2}`).toBe(digest);
  }
  expect(seats).toContain("   - **On herdr (`HERDR_ENV=1`)**, subagents run as visible herdr panes in per-task tabs (`herdr agent start …`);\n   - **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**, they run as visible terminals created with the Orca seat-spawn recipe. A seat report whose work\n   was produced by invisible subagents is rejected on read.\n");
  expect(skill).toContain('loop: `tickmarkr compile` → `plan` → `run` → `report`, and the JOURNAL is the record. `compile` ingests\nGSD phase plans (`src/compile/gsd.ts`), so *"this repo uses GSD"* is not a reason to bypass it. The\nengine may be bypassed only on an explicit operator order, recorded in\nthe brief WITH its costs named — no journal (so no per-task adapter/model record), no routing, no\nenforced gate battery, no enforced cross-vendor review; each is re-implemented by hand or silently lost.');
  expect(skill).toContain("The P92→P98 GSD drift propagated\n   exactly this way");
  expect(skill).toContain("     - Worker/seat tabs — tickmarkr opens ONE TAB PER TASK itself, never the ORCH tab.\n");
  const briefStart = skill.indexOf("   The brief MUST contain: **Seat hygiene — ");
  const briefEnd = skill.indexOf("   *method guards*", briefStart);
  expect(briefStart).toBeGreaterThan(0);
  expect(briefEnd).toBeGreaterThan(briefStart);
  const brief = skill.slice(briefStart, briefEnd);
  expect(brief).toContain("the pane mechanics in `references/pane-mechanics.md`, rules 1–2, and require a verbatim one-sentence\n   acknowledgment of the human-checkpoint rule before anything is dispatched.");
  expect(brief).not.toMatch(/GSD|\/gsd:/);
  expect(skill).not.toMatch(/supervised GSD flow \(below\)|GSD-leg rules|GSD-leg seats|## Supervising GSD legs/);
});

describe("overseer skill host neutrality (HD-1 / OBS-1003)", () => {
  test("the shipped overseer skill, read as an Orca launch from the host line through setup, seat spawn, brief delivery and evidence collection, reaches each step on an Orca branch — the host requirement names herdr by its host variable and Orca by its terminal-program marker and no longer requires the herdr variable alone, setup no longer loads the herdr skill and maps a herdr workspace unconditionally, seats spawn with terminal create on a path worktree selector with a command, briefs travel as a file announced by terminal send with enter and a submit wait whose receipt is read for observed submission rather than input acceptance, and evidence is files beside terminal read — while every retained herdr-only command, tab canon and watcher instruction is qualified as herdr-specific with the herdr branch preserved, cited to the changed owned skill lines in the diff, so an Orca recipe appended beneath universal herdr instructions fails", () => {
    const skill = readShippedCorpus();
    const skillFile = readShippedSkill();

    expect(skillFile).toContain("Requires a supported host: herdr (`HERDR_ENV=1`) or Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)");
    expect(skillFile).not.toMatch(/^Requires `HERDR_ENV=1`; if unset, say so and stop\.$/m);

    expect(skill).toContain("Workspace setup (host-specific)");
    expect(skill).toContain("On herdr (`HERDR_ENV=1`)");
    expect(skill).toContain("Load the `herdr` skill. `herdr pane list` to map the workspace");
    expect(skill).toContain("On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)");
    expect(skill).toContain("Do not load the `herdr` skill and do not map a Herdr workspace.");

    expect(skill).toContain("Seats spawn with `orca terminal create` on a path worktree selector with a command");
    expect(skill).toContain("orca terminal create --worktree path:<repo>");
    expect(skill).toContain(`orca terminal send --terminal <handle> --text "Read ${runtimeDir}/overseer/ORCH-BRIEF.md and follow it exactly." --enter --wait-submit 15 --json`);
    expect(skill).toContain("Read `result.send.prompt.stages` and treat the brief as delivered only when a `turn_started` stage is present");
    expect(skill).toContain("`accepted: true` proves input acceptance, not a started turn");
    expect(skill).toContain("never resend on `accepted` alone");
    expect(skill).not.toMatch(/`submitted` receipt|result\.send\.submitted|submitted === true|verify submitted/);

    expect(skill).toContain("Evidence collection");
    expect(skill).toContain("Evidence is files beside `terminal read`: read verdict files, journals, and pane state with `orca terminal read --terminal <handle> --limit <lines> --json`");

    const setupHerdr = skillFile.indexOf("**On herdr (`HERDR_ENV=1`)**: Load the `herdr` skill");
    const setupOrca = skillFile.indexOf("**On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: Do not load the `herdr` skill");
    const canon = skillFile.indexOf("FIVE-TAB CANON");
    expect(skillFile.match(/FIVE-TAB CANON/g)).toHaveLength(1);
    expect(canon).toBeGreaterThan(setupHerdr);
    expect(canon).toBeLessThan(setupOrca);

    expect(skill.match(/^### A GO has a deadline/gm)).toHaveLength(1);
    const go = skill.slice(skill.indexOf("### A GO has a deadline"), skill.indexOf("The first argument chooses"));
    expect(go).toContain("**On herdr (`HERDR_ENV=1`) only:**");
    expect(go).toContain(`watch-launch.sh <worktree>/${runtimeDir}/graph.lock 900 <overseer-pane>`);

    const herdrSpawn = skillFile.slice(skillFile.indexOf("2. **Orchestrator**"), skillFile.indexOf("- **On Orca", skillFile.indexOf("2. **Orchestrator**")));
    expect(herdrSpawn).toContain("--settings '{\"promptSuggestionEnabled\":false}'");
    expect(herdrSpawn).toContain("stop and report rather than turn on auto-approval");
    expect(herdrSpawn).toContain("--permission-mode dontAsk");
    expect(herdrSpawn).toContain("-a never --sandbox workspace-write");
    expect(herdrSpawn).not.toMatch(/bypassPermissions|dangerously-bypass/);

    expect(skill).toContain("### A GO has a deadline");
    const context = skill.slice(skill.indexOf("### Context is a supervised resource"), skill.indexOf("### A GO has a deadline"));
    expect(context).toContain("**On herdr (`HERDR_ENV=1`) only**, use this protocol");
    expect(context).toContain("**On herdr (`HERDR_ENV=1`) only**, arm a context watcher");
    expect(context.match(/herdr pane run/g)?.length).toBeGreaterThan(0);

    const ownership = skill.slice(skill.indexOf("WATCHER OWNERSHIP"), skill.indexOf("An adopted seat ANNOUNCES"));
    expect(ownership).toContain("**On herdr (`HERDR_ENV=1`)**");
    expect(ownership).toContain("`watch-*.sh`");
    expect(ownership).toContain("`watch-artifacts.sh`");
    expect(ownership).toContain("TKR_ARMING_SEAT");
    expect(ownership).toContain("**On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**");
    expect(skillDirViolations(overseerDir)).toEqual([]);

    const herdrIndex = skill.indexOf("On herdr (`HERDR_ENV=1`)");
    const orcaIndex = skill.indexOf("On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)");
    expect(herdrIndex).toBeGreaterThan(0);
    expect(orcaIndex).toBeGreaterThan(0);
  });
});

test("host scope parser rejects escaped commands, fences, mandates and missing sibling branches", () => {
  for (const token of ["herdr agent wait", "herdr pane run", "herdr notification show", "watch-panes.sh", "watch-*.sh", "TKR_ARMING_SEAT", "watch-new-instrument.sh", "TKR_CLOSE_PANES", "FIVE-TAB CANON", "FOUR watchers"]) {
    expect(hostViolations(`On herdr applies everywhere.\n\n## Universal\n\`${token}\``)).not.toEqual([]);
    expect(hostViolations(`## On herdr\n\n## On Orca\n\n\`\`\`bash\n${token}\n\`\`\``)).not.toEqual([]);
    expect(hostViolations(`- On herdr: safe\n  \`${token}\`\n- On Orca: files\n- Universal: \`${token}\``)).not.toEqual([]);
    expect(hostViolations(`## On herdr\n\`\`\`bash\n${token}\n\`\`\`\n## On Orca\nFiles and terminal read.`)).toEqual([]);
    expect(hostViolations(`- On herdr: safe\n  \`${token}\`\n- On Orca: files`)).toEqual([]);
    expect(hostViolations(`## On herdr\n${token}`)).not.toEqual([]);
  }
});

test("replaying the recorded Orca screen read receipts exited beside ok true versus running against the changed seat liveness procedure declares the first dead plus the second live from result.terminal.status rather than the envelope ok, citing the changed skill lines", () => {
  const skill = readShippedCorpus();
  expect(skill).toMatch(/key liveness on `result\.terminal\.status === "running"` — never on the envelope's own `ok`/);
  expect(skill).toMatch(/a closed seat's read still returns that same `ok: true` with `result\.terminal\.status: "exited"`/);
  expect(skill).toContain("a matcher keyed on `ok` reads that exited seat as alive and never fires (OBS-1087)");
  expect(skill).toMatch(/Treat `result\.terminal\.status !== "running"`, `terminal_handle_stale`, or a missing terminal as seat death/);
});

test("the read-first procedure on both hosts appends one opened line per cited file to an append-only log under .tickmarkr/overseer and names that log as the record a later handoff is measured against, citing the changed lines", () => {
  const skill = readShippedCorpus();
  // Universal law (CITE-IS-NOT-READ), the herdr handoff protocol, and the Orca instruments each cite the log.
  expect(skill.match(/\.tickmarkr\/overseer\/opened-files\.log/g)?.length).toBeGreaterThanOrEqual(3);
  expect(skill).toMatch(/On BOTH hosts, log the open:\*\*\s*\n\s*append one line, `opened <path>`, to the append-only log `\.tickmarkr\/overseer\/opened-files\.log`/);
  expect(skill).toMatch(/is the record a later handoff is measured against: a claimed read with no matching line here did not\s*\n\s*happen\./);
  expect(skill).toContain("Nothing else records which cited files a successor actually opened after a clear (OBS-1102)");
  expect(skill).toMatch(/Log every open per CITE-IS-NOT-READ:\*\* the moment the returning seat opens `<handoff>` or\s*\n\s*`<brief>`/);
  expect(skill).toMatch(/On both hosts this log — not the\s*\n\s*transcript — is the record a later handoff is measured against \(OBS-1102\)/);
  expect(skill).toContain("log the open per CITE-IS-NOT-READ (`opened <path>` appended to `.tickmarkr/overseer/opened-files.log`)");
});

test("the beat recipe arms through the explicit new-arm and loop verbs and names the legacy wrapper loop as the unsafe form that re-armed after a stand-down, citing the changed lines", () => {
  const skill = readShippedCorpus();
  expect(skill).toContain("it arms through two explicit verbs, `--new-arm` and `--loop` —\nnever a bare invocation");
  expect(skill).toContain("cd <repo> && tickmarkr beat start overseer --seat <overseer-agent-or-pane>");
  expect(skill).toContain("Never launch it by hand: `beat start` runs it detached and owns it");
  expect(skill).not.toMatch(/while :; do tickmarkr beat overseer --seat <overseer-agent-or-pane>; sleep 10; done/);
  expect(skill).toMatch(/The legacy wrapper loop, `while :; do tickmarkr beat overseer --seat <pane>; sleep 10; done`, is the\s*\nUNSAFE form and must not be used\./);
  expect(skill).toMatch(/it is the shape that re-armed a recorded stand-down \(OBS-583, OBS-1088\)/);
  expect(skill).toContain("`--new-arm` and `--loop` are the only verbs that acknowledge a stand-down; a bare beat, wrapped in");
  expect(skill).toContain("**STAND DOWN THE BEAT THROUGH `--stand-down`, THEN VERIFY THE `--loop` EXITS.** The shipped loop");
  expect(skill).toContain("observes the recorded marker and exits within one interval; it does not re-arm after the stand-down.");

  const watchContext = readFileSync(new URL("../skills/tickmarkr-overseer/scripts/watch-context.sh", import.meta.url), "utf8");
  expect(watchContext).toContain('[ "$armed" -eq 0 ] && new_arm="--new-arm"');
  expect(watchContext).toContain('tickmarkr beat "$TIER" --seat "$SEAT" $new_arm');
  expect(watchContext).toMatch(/The skill's beat recipe\s*\n# names that bare-call shape the unsafe legacy form/);
});

test("D-265: the pre-arm beat sweep matches the legacy wrapper — the pgrep pattern never regains a --loop qualifier, because a --loop self-retires on a new arm and the wrapper is the writer that survives it", () => {
  const skill = readShippedCorpus();
  expect(skill).toContain('(`pgrep -f "tickmarkr beat <tier>"`, **read twice and intersected**');
  expect(skill).toContain("**The PRIMARY target is the legacy\n  `while … tickmarkr beat <tier>` wrapper**");
  expect(skill).not.toMatch(/pgrep -f "tickmarkr beat <tier>[^"]*--loop/);
});

test("the overseer skill's briefing recipe states the staged-text-and-no-prompt guard, resolve-first path, and post-Enter read-back, citing the changed skill lines", () => {
  const skill = readShippedCorpus();

  // skills/tickmarkr-overseer/SKILL.md:826-833 (OBS-1119): the herdr "Verified send protocol" no
  // longer fires `send-keys Enter` blind after the sleep — it reads back first and only retries the
  // Enter when that read-back shows the staged text with no prompt/choice holding focus.
  const protocolStart = skill.indexOf("- **Verified send protocol**:");
  const protocol = skill.slice(
    protocolStart,
    skill.indexOf("- **On Orca (`TERM_PROGRAM=Orca` and non-empty `ORCA_TERMINAL_HANDLE`)**: Briefs travel as a file", protocolStart),
  );
  expect(protocol).toContain(
    "Send `send-keys Enter` only when that read-back shows the staged text on the\n    composer and no permission prompt or numbered choice holds focus",
  );
  expect(protocol).toContain(
    "an Enter sent onto an active prompt\n    approves it or picks a choice instead of submitting the brief (OBS-1119)",
  );
  expect(protocol).toContain("When a prompt or choice holds\n    focus instead, resolve it first, then re-read before retrying");
  expect(protocol).not.toMatch(/sleep 2–3s → send-keys Enter → read back/);

  // The pre-Enter read only proves Enter was safe to send; restore a SEPARATE post-Enter read that
  // confirms the brief actually went through before reporting "briefed" (material review finding).
  expect(protocol).toContain(
    "After a submitted Enter, read back once\n    more and confirm the composer is empty or the agent shows `working`",
  );
  expect(protocol).toContain(
    "the pre-Enter read only proved\n    Enter was safe to send, not that the brief was submitted",
  );
  expect(protocol).toContain('Never report "briefed" without\n    both read-backs.');
});

test("replaying D-307-pre, a codex exec from an agent shell blocked on reading additional input from stdin, against the changed skill rule closes stdin, citing the changed lines", () => {
  const skill = readShippedSkill();
  for (const host of ["herdr", "orca"] as const) {
    const seats = rescuedSeats(skillReading(skill, host));
    const rule = seats.slice(
      seats.indexOf("**Every one-shot `codex exec` from an agent shell closes stdin (D-307-pre).**"),
      seats.indexOf("4. **Gate every exec lane"),
    );
    // Queue row 242; D-2141, D-2152: the rescued subsection's item 3 retains the D-307-pre stdin close.
    expect(rule.length, host).toBeGreaterThan(0);
    expect(rule).toContain("closes stdin");
    // The incident is historical. Present-tense "never closes stdin" contradicts the mandatory close.
    expect(rule).toContain("the seat's ad-hoc one-shot\n   did not close stdin");
    expect(rule).not.toMatch(/never closes stdin/);
    expect(rule).not.toMatch(/still closes stdin/);
    expect(rule).toMatch(/blocks on reading\s+additional input from stdin/);
    expect(rule).toContain("Reading additional input from stdin…");
    expect(rule).toContain("`codex exec … < /dev/null`");
  }
});

test("replaying D-302 add.3's orphaned home-wide recursive glob against the changed skill rule forbids the glob by name and binds the seat's background tasks to its life, citing the changed lines", () => {
  const skill = readShippedCorpus();
  const rule = skill.slice(
    skill.indexOf("**A seat's background tasks are bound to the seat's life (D-302 add.3).**"),
    skill.indexOf("**And EVERY process-table probe"),
  );
  // skills/tickmarkr-overseer/SKILL.md — rule 11 lifetime (D-302 add.3 / OBS-1135).
  expect(rule.length).toBeGreaterThan(0);
  expect(rule).toContain("bound to the seat's life");
  expect(rule).toContain("dies with the seat");
  expect(rule).toContain("reparented to pid 1");
  expect(rule).toContain("Forbid the home-wide recursive glob by name");
  expect(rule).toContain("glob.glob('~/**/.tickmarkr/runs/*/journal.jsonl', recursive=True)");
});

test("the liveness-reads bullet covers both the loop arm and the legacy wrapper forms, citing the changed lines", () => {
  const skill = readShippedCorpus();
  const bulletStart = skill.indexOf("- **Split the liveness reads.**");
  const bullet = skill.slice(bulletStart, skill.indexOf("- **At every adopt", bulletStart));
  // skills/tickmarkr-overseer/SKILL.md — the liveness-reads bullet (OBS-1136).
  expect(bullet).toMatch(/tier's liveness is read from beat freshness/);
  expect(bullet).toMatch(/loop's liveness is read from the live process payload/);
  expect(bullet).toContain("the loop arm");
  expect(bullet).toContain("`tickmarkr beat <tier> --seat <seat> --loop`");
  expect(bullet).toContain("the legacy wrapper");
  expect(bullet).toContain("`while :; do tickmarkr beat <tier> --seat <seat>; sleep 10; done`");
  expect(bullet).toMatch(/Neither liveness claim is read from a recorded pid/);
});

test("replaying D-265 (4) against the changed beat section finds the stand-down command entering the repository root and the pre-arm pgrep probe reconciled with the recorded-pid ownership rule, citing the changed lines", () => {
  const skill = readShippedCorpus();
  const beat = skill.slice(
    skill.indexOf("**Arm your OWN tier first"),
    skill.indexOf("Arm the bundled watcher as its OWN Bash call"),
  );
  // skills/tickmarkr-overseer/SKILL.md — beat arm, stand-down, and the pre-arm probe (D-265 (4)).
  expect(beat).toContain("cd <repo> && tickmarkr beat start overseer --seat <overseer-agent-or-pane>");
  expect(beat).toContain("cd <repo> && tickmarkr beat stop overseer --seat <overseer-agent-or-pane>  # deliberately hand off; reads back DISARMED");
  expect(beat).toContain('(`pgrep -f "tickmarkr beat <tier>"`, **read twice and intersected**');
  expect(beat).toContain("**Reconcile this probe with the recorded-pid ownership rule.**");
  expect(beat).toMatch(/retires watchers this seat\s+armed by the exact recorded pid/);
  expect(beat).toMatch(/never uses `pkill -f`, `pgrep -f`, or an argv pattern/);
  expect(beat).toMatch(/A stop is kill-by-pid of an unowned\s+survivor after the two reads\./);
  expect(beat).not.toMatch(/pgrep -f "tickmarkr beat <tier>[^"]*--loop/);
});


test("test: the overseer skill seats an independent reviewer with the author flag records the pick skips and cache age and stops on the context required exit", () => {
  // Rows 362 and 367; ruling Q-a; D-2187 condition 5. fleet.ts pickSeat requires --author for
  // review (exit 2 without it), passes excludeVendors to resolveSeats, writes resolver skips and
  // cache { ageMs, stale } in its successful JSON, reports staleness on stderr, and refuses other
  // nonzero outcomes. These assertions pin each corresponding instruction at the seat recipe.
  const assertRecipe = (markdown: string) => {
    const start = markdown.indexOf("**Fleet selection contract (OBS-1165)");
    const end = markdown.indexOf("Fleet pick never starts a seat.", start) + "Fleet pick never starts a seat.".length;
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const contract = markdown.slice(start, end);
    expect(contract).toContain("| independent reviewer (including checker and verifier) | review | Every vendor already used by independent reviewers in this round, and mission exclusions; the pick excludes the author's vendor |");
    expect(contract).toContain("`tickmarkr fleet --pick review --author <author adapter:model> --exclude-vendor <prior-reviewer-vendor>`");
    expect(contract).toContain("omit the prior-reviewer argument only for the first reviewer");
    expect(contract).toContain("for every applicable exclusion on either role; for review, this covers every prior reviewer of the\nround and every mission exclusion");
    expect(contract).toContain("The pick excludes the author's own vendor using `--author`");
    expect(contract).toContain("Track the author's `adapter:model` and actual vendor and each reviewer's\nreturned vendor in the seat record");
    expect(contract).toContain("plus `skips` and `cache: { ageMs, stale }`");
    expect(contract).toContain("record the receipt's skips and cache age with the seat");
    expect(contract).toContain("A stale cache is reported in the\nreceipt and on stderr; it does not refuse the pick");
    expect(contract).toContain("A nonzero refusal, including exit 2 for\n`context-required`, missing probe data");
    expect(contract).toContain("stops the spawn: report the named reason");
    expect(contract).not.toContain("--exclude-vendor <author-vendor>");
    expect(contract).not.toContain("stale\nprobe data) stops the spawn");
    const diversity = markdown.slice(markdown.indexOf("3. **Buy seat diversity through Fleet"), markdown.indexOf("When one vendor's model", markdown.indexOf("3. **Buy seat diversity through Fleet")));
    expect(diversity).toContain("`tickmarkr fleet --pick review --author <author adapter:model>`");
    expect(diversity).toContain("adding a `--exclude-vendor <prior-reviewer-vendor>` for every prior reviewer of the round and every mission exclusion");
    expect(diversity).not.toContain("--exclude-vendor <author-vendor>");
  };
  const skill = readShippedSkill();
  assertRecipe(skill);
  for (const host of ["herdr", "orca", "app"] as const) assertRecipe(skillReading(skill, host));
  for (const [before, after] of [
    ["--pick review --author <author adapter:model> --exclude-vendor <prior-reviewer-vendor>", "--pick review --exclude-vendor <author-vendor> --exclude-vendor <prior-reviewer-vendor>"],
    ["receipt and on stderr; it does not refuse the pick", "receipt and on stderr; stale probe data refuses the pick"],
    ["plus `skips` and `cache: { ageMs, stale }`", "with no diagnostics"],
    ["including exit 2 for\n`context-required`", "including missing author context"],
  ]) {
    expect(skill).toContain(before);
    expect(() => assertRecipe(skill.replace(before, after)), before).toThrow();
  }
});

test("The changed canonical overseer spawn/respawn contract requires every mapped seat purpose to consume a successful Fleet pick with the applicable vendor exclusions before using the existing visible-seat transport safeguards.", () => {
  const skill = readShippedCorpus();
  const contract = skill.slice(skill.indexOf("**Fleet selection contract (OBS-1165)"), skill.indexOf("- **On herdr", skill.indexOf("**Fleet selection contract (OBS-1165)")));
  for (const purpose of ["orchestrator", "records", "author (including planner, executor and scout)", "consultant", "lab-rater"]) {
    expect(contract).toContain(`| ${purpose} | consult |`);
  }
  expect(contract).toContain("| independent reviewer (including checker and verifier) | review |");
  expect(contract).toContain("including every respawn, replacement, delegated spawn and Leg-2 dispatch");
  expect(contract).toContain("Never reuse a prior pick at respawn");
  expect(contract).toContain("--pick review --author <author adapter:model> --exclude-vendor <prior-reviewer-vendor>");
  expect(contract).toContain("Consume only exit status zero and one complete JSON identity");
  for (const field of ["role", "adapter", "model", "vendor", "channel"]) expect(contract).toContain(`\`${field}\``);
  expect(contract).toContain("A nonzero refusal");
  expect(contract).toContain("stops the spawn");
  expect(contract).toContain("Build the launch command from the returned `adapter` and `model`");
  expect(contract).toContain("Preserve the existing\nvisible-seat transport safeguards");
  expect(contract).toContain("Unknown seat purposes require an explicit mapping decision");
  expect(skill).toContain("First consume a successful `tickmarkr fleet --pick consult`");
  expect(skill).toContain("Buy seat diversity through Fleet, at every dispatch and respawn");
  expect(skill).toContain("--dangerously-bypass-approvals-and-sandbox");
  expect(skill).toContain("-a never --sandbox workspace-write");
  expect(skill).toContain("promptSuggestionEnabled");
  expect(skill).toContain("turn_started");
});

test("D-837/D-838: loop, auto and overseer launch run and resume detached and logged at the ORCH address with no pane, detach idempotent seat beats, and stop them at run end", () => {
  for (const name of ["loop", "auto", "overseer"]) {
    const skill = readFileSync(new URL(`../skills/tickmarkr-${name}/SKILL.md`, import.meta.url), "utf8");
    const prose = skillCorpus(fileURLToPath(new URL(`../skills/tickmarkr-${name}`, import.meta.url)));
    const recipe = skill.slice(skill.indexOf("## Host-owned daemon and detached beats"));
    const daemon = recipe.slice(0, recipe.indexOf("Detached beats are product-owned"));
    for (const anchor of ['ORCA_TERMINAL_HANDLE="<ORCH handle>"', 'HERDR_PANE_ID="<ORCH pane id>"']) {
      for (const verb of ["tickmarkr run", "tickmarkr resume <runId>"]) {
        expect(daemon).toMatch(new RegExp(`^cd <repo> && ${anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} node -e .* ${verb} >> <state-dir>/daemon\\.log 2>&1 < /dev/null$`, "m"));
      }
    }
    expect(daemon).not.toMatch(/terminal split|pane split|pane run/);
    expect(daemon).toContain("Never launch it in a visible split, pane or tab");
    expect(daemon).toContain("lock pid from `<state-dir>/graph.lock`");
    expect(daemon).toContain("walk its ppid chain");
    expect(recipe).toContain("verify no agent session is an ancestor");
    expect(recipe).toContain("setsid plus nohup");
    expect(recipe).toContain("Verify ppid 1");
    expect(recipe).toContain('(tier, seat)');
    expect(recipe).toContain('"already running" no-op');
    expect(recipe).toContain("cd <repo> && tickmarkr beat start <tier> --seat <seat>\ncd <repo> && tickmarkr beat status <tier> --seat <seat>\ncd <repo> && tickmarkr beat stop <tier> --seat <seat>");
    expect(recipe).toContain("`status`\nis the check: it reads the recorded process identity and beat freshness, writes nothing");
    expect(recipe).toContain("`stop` signals only that recorded pid after its\ngeneration and identity still match, and reads back DISARMED");
    expect(recipe).toContain("Include a run-end `beat stop` item for every beat started, also\non failure, park or handoff");
    expect(recipe).toContain("Keep only watchers that must WAKE the seat in the harness");
    expect(recipe).toContain("their harness cap");
    expect(prose).not.toContain('the repo root as its own `run_in_background` Bash call');
    if (name !== "overseer") expect(prose).toMatch(/4\. \*\*Run\*\* — launch .*\[detached launch\]/);
    else expect(skillDirViolations(overseerDir)).toEqual([]);
  }
});


test("LEG A REPAIR: overseer fallback launches use the recorded ORCH handle or pane id, own-terminal launches are ORCH-only, and loop resume points above", () => {
  const skill = readShippedSkill();
  const start = skill.indexOf("**Sandbox-denial daemon launch (OVERSEER):**");
  expect(start).toBeGreaterThan(skill.indexOf("2. **Orchestrator**"));
  const fallback = skill.slice(start, skill.indexOf("**, after every `agent start`", start));
  expect(fallback).toContain("`result.terminal.handle` from its seat-create receipt");
  expect(fallback).toContain('`ORCA_TERMINAL_HANDLE="<ORCH handle>"` line of the detached launch below with that recorded handle');
  expect(fallback).toContain("`result.root_pane.pane_id` from its tab-create");
  expect(fallback).toContain('`HERDR_PANE_ID="<ORCH pane id>"` line of the detached\n  launch below with that recorded ORCH pane id');
  expect(fallback).toContain("never target the OVERSEER's pane");
  expect(fallback).toContain("use it only when the ORCH\n  launches its own daemon, never when the OVERSEER launches on the ORCH's behalf");
  expect(fallback).not.toMatch(/terminal split|pane split/);
  expect(fallback).toContain("same recorded ORCH address is required for a fallback `tickmarkr resume <runId>`");
  const recipe = skill.slice(skill.indexOf("## Host-owned daemon and detached beats"));
  expect(recipe).toContain("Only when the ORCH\n  launches its own daemon");
  expect(recipe).toContain("substitute the ORCH handle recorded\n  at seat creation");
  expect(skillDirViolations(overseerDir)).toEqual([]);
  const loop = skillCorpus(fileURLToPath(new URL("../skills/tickmarkr-loop", import.meta.url)));
  expect(loop).toContain("with the same detached launch above");
  expect(loop).not.toContain("host-owned split form");
});

// Queue row 192: the reading a plain host (neither herdr nor Orca) follows — every universal scope plus the one scope
// headed for it, every On herdr and On Orca scope skipped — over the same tree walk hostViolations uses.
const PLAIN_HEADING = "On a plain host (neither herdr nor Orca)";
const PLAIN_LINK = `[${PLAIN_HEADING}](#on-a-plain-host-neither-herdr-nor-orca)`;
function plainReading(markdown: string): { lines: string[]; scope: string[]; scopes: number } {
  type Node = { parent?: Node; host?: "herdr" | "orca" | "app" | "plain"; depth: number };
  const hostOfPlain = (text: string): Node["host"] => text.replace(/^[*_]+/, "").startsWith(PLAIN_HEADING) ? "plain" : hostOf(text);
  const headings: Node[] = [{ depth: -1 }];
  const bullets: Node[] = [];
  const inherited = (node: Node | undefined): Node["host"] => node && (node.host ?? inherited(node.parent));
  const lines: string[] = [];
  const scope: string[] = [];
  let scopes = 0;
  let fence: string | undefined;
  for (const line of markdown.split("\n")) {
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;
    if (!fence) {
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      const bullet = /^(\s*)(?:[-+*]|\d+[.)])\s+(.+)$/.exec(line);
      let node: Node | undefined;
      if (heading) {
        bullets.length = 0;
        while (headings.at(-1)!.depth >= heading[1].length) headings.pop();
        node = { parent: headings.at(-1), depth: heading[1].length, host: hostOfPlain(heading[2]) };
        headings.push(node);
      } else if (bullet) {
        while (bullets.length && bullets.at(-1)!.depth >= indent) bullets.pop();
        node = { parent: bullets.at(-1) ?? headings.at(-1), depth: indent, host: hostOfPlain(bullet[2]) };
        bullets.push(node);
      } else if (trimmed) {
        while (bullets.length && indent <= bullets.at(-1)!.depth) bullets.pop();
      }
      if (node?.host === "plain") scopes++;
    }
    const host = inherited(bullets.at(-1) ?? headings.at(-1));
    if (host === undefined || host === "plain") lines.push(line);
    if (host === "plain") scope.push(line);
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1];
    if (marker && (!fence || marker[0] === fence[0] && marker.length >= fence.length)) fence = fence ? undefined : marker;
  }
  return { lines, scope, scopes };
}

/** What a plain host meets that it cannot follow, or misses that it needs; empty means the skill routes it. */
function plainHostFindings(name: string, markdown: string): string[] {
  const { scope, scopes } = plainReading(markdown);
  const findings: string[] = [];
  if (scopes !== 1) findings.push(`${scopes} scopes headed ${PLAIN_HEADING}`);
  if (!markdown.includes(`\n## ${PLAIN_HEADING}\n`)) findings.push("no heading the route's anchor resolves to");
  const check = name === "overseer"
    ? markdown.split("\n").find((l) => l.startsWith("Requires a supported host")) ?? ""
    : markdown.slice(markdown.indexOf("## Two-tier by default — role check before the loop"), markdown.indexOf(`\n## ${PLAIN_HEADING}\n`));
  if (!check.includes(PLAIN_LINK) || check.includes("say so and stop")) findings.push("the host or role check does not route a plain host to its scope");
  const text = scope.join("\n");
  const needs: [string, boolean][] = [
    ["the single-tier orchestrator", /single-tier/i.test(text) && /orchestrator/i.test(text)],
    ["the background wait under the ten-minute cap", /background wait/i.test(text) && /ten-minute/i.test(text)],
    ["the status command with its plain watch view", text.includes("tickmarkr status <runId>") && text.includes("status --watch --plain")],
    ["the headless reviews", /reviews and judges run headless/i.test(text)],
    ["the empty-mission ask", /empty mission is asked for/i.test(text)],
    ["the anchor-free launch", /anchor-free lines/i.test(text)],
    ["the cross-session handoff confirmed by the peer's reply", /cross-session message tool/i.test(text) && /peer's reply/i.test(text)],
    ["the non-stalling permission mode", /permission mode that never stalls per command/i.test(text)],
  ];
  for (const [what, ok] of needs) if (!ok) findings.push(`the plain scope lacks ${what}`);
  return [...findings, ...plainLineFindings(markdown)];
}

test("test: a plain-host reading of each shipped skill, following every universal scope and the scope headed On a plain host (neither herdr nor Orca) and skipping every On herdr and On Orca scope, reaches that scope from the host or role check, finds there the single-tier orchestrator, the background wait under the ten-minute cap, the status command with its plain watch view and the headless reviews, and meets no herdr-only token, no Orca command and none of the closed list of plain-host-impossible mandates, so a skill that still stops on a plain host or leaves a board or seat mandate universal fails", () => {
  for (const name of ["overseer", "loop", "auto"]) {
    const skill = readFileSync(new URL(`../skills/tickmarkr-${name}/SKILL.md`, import.meta.url), "utf8");
    expect(plainHostFindings(name, skill), name).toEqual([]);
    // The herdr walk stays whole beside it: herdr-only tokens only in herdr scopes, every herdr scope beside an Orca one.
    const dir = fileURLToPath(new URL(`../skills/tickmarkr-${name}`, import.meta.url));
    expect(skillDirViolations(dir), name).toEqual([]);
    const references = join(dir, "references");
    if (existsSync(references)) {
      for (const file of readdirSync(references).sort()) {
        if (file.endsWith(".md") && statSync(join(references, file)).isFile()) {
          expect(plainLineFindings(readFileSync(join(references, file), "utf8")), `${name}/references/${file}`).toEqual([]);
        }
      }
    }

    // Wrong discriminators: each closed-list mandate left universal, and the old stop (or no route) in the check.
    const universal = (mandate: string) => `${skill}\n## Appended universally\n\n${mandate}\n`;
    for (const mandate of [
      "the daemon-placed board is the live surface.",
      "If it is absent, treat that as a daemon/run liveness fault and use the normal recovery path.",
      "2. **Seats are interactive TUI, never headless `-p`.**",
      "Keep a foreground `until grep` on the run's terminal events, re-armed at most every twenty minutes.",
    ]) expect(plainHostFindings(name, universal(mandate)), `${name}: ${mandate}`).not.toEqual([]);
    const stops = name === "overseer"
      ? skill.replace(/ for that hierarchy\b.*; if none is detected, do not stop: .*$/m, "; if neither host is detected, say so and stop.")
      : skill.replace(/^With neither herdr\b.* nor Orca there is no role to decide.*$/m, "Outside a multi-agent terminal environment, run the loop directly.");
    expect(stops, name).not.toBe(skill);
    expect(plainHostFindings(name, stops), `${name}: stops`).toContain("the host or role check does not route a plain host to its scope");
  }
});

// Queue row 240; D-2138 add.1 R3 supersedes the artifact watcher's herdr-only token pin.
test("test: the host scope law admits the artifact watcher in an On Orca scope while the herdr pane close variable, every herdr command and the other watcher scripts stay herdr-only, and the shipped overseer skill has no host violation, so a law that still bans the watcher from Orca or admits a herdr command outside herdr fails", () => {
  expect(hostViolations("## On Orca\nwatch-artifacts.sh")).toEqual([]);
  expect(skillDirViolations(overseerDir)).toEqual([]);
  for (const token of ["TKR_CLOSE_PANES", "herdr pane close <pane>", "herdr tab close <tab>", "herdr agent wait", "herdr notification show", "watch-panes.sh", "watch-context.sh", "watch-journal.sh", "watch-pending-input.sh", "watch-contamination.sh", "watch-launch.sh", "watch-new-instrument.sh", "watch-*.sh", "FIVE-TAB CANON"]) {
    expect(hostViolations(`## On Orca\n${token}`), token).not.toEqual([]);
    expect(hostViolations(`## Universal\n${token}`), token).not.toEqual([]);
    expect(hostViolations(`## On herdr\n${token}\n## On Orca\nfiles`), token).toEqual([]);
  }
});
