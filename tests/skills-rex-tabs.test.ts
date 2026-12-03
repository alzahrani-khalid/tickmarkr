import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { skillReading } from "./helpers/skill-reading.js";

const read = (name: string) =>
  readFileSync(new URL(`../skills/tickmarkr-${name}/SKILL.md`, import.meta.url), "utf8");

const overseer = read("overseer");
const plainHeading = "## On a plain host (neither herdr nor Orca)\n";
const sharedHeading = "## Tabs and waiting watchers\n";
const sharedAnchor = "#tabs-and-waiting-watchers)";
const plain = (markdown: string) => markdown.split(plainHeading)[1]!.split("\n## ")[0]!;
const rex = plain(overseer).split("### On Rex\n")[1]!;
const shared = overseer.split(sharedHeading)[1]!.split("\n## ")[0]!;
const flat = (text: string) => text.replace(/\s+/g, " ");

test("the loop and auto skills reach by anchor an overseer Rex subsection that opens a tab only after a positive Rex reading and a verified session", () => {
  for (const name of ["loop", "auto"]) {
    expect(plain(read(name))).toContain("[On Rex](../tickmarkr-overseer/SKILL.md#on-rex)");
  }
  const guidance = flat(rex);
  expect(guidance).toMatch(/TERM_PROGRAM.*equal to `rex` ignoring case and at least one of `REX_SERVER`, `REX_SESSION` or `REX_BLOCK` nonblank after trimming/);
  expect(guidance).toMatch(/Otherwise open no Rex tab.*Verify an explicit `<session>` first/);
  expect(guidance).toMatch(/one `rex whoami --json` must name that session for the current `REX_BLOCK`/);
  expect(guidance).toMatch(/one `rex -S <host> session ls` must list it.*If verification fails, open no tab/);
  expect(guidance).toMatch(/session inspect <session> --json` for an active window.*Open nothing unless focus can be kept in place.*rex window new -s <session> <label> --focus=false --json -- <command>/);
});

function transportFindings(markdown: string): string[] {
  const commands = [...markdown.matchAll(/`(rex (?:-S <host> )?(?:capture|send-key|send) [^`]+)`/g)]
    .map((match) => match[1]!);
  const findings = commands.filter((command) => !/ -b <block>(?: |$)/.test(command));
  if (commands.length !== 3) findings.push("expected capture, send and send-key");
  if (!/every remote call below insert the same `-S <host>` immediately after `rex`/.test(flat(markdown))) {
    findings.push("remote prefix missing");
  }
  for (const line of markdown.split("\n").filter((line) => line.includes("session ls"))) {
    if (!line.includes("rex -S <host> session ls")) findings.push(line);
  }
  return findings;
}

test("every Rex capture send and send-key line carries the recorded block and every remote Rex call carries the host flag", () => {
  expect(flat(rex)).toMatch(/creation receipt's full window and block IDs. Before each use, verify their binding with `rex window inspect <window> -s <session> --json`/);
  expect(transportFindings(rex)).toEqual([]);
  expect(transportFindings(rex.replace("send-key -s <session> -b <block>", "send-key -s <session>"))).not.toEqual([]);
  expect(transportFindings(rex.replaceAll("-S <host>", "-S <session>"))).not.toEqual([]);
});

test("the Rex close rule closes only the recorded archived blocks by full block id so a split added after the inspect survives while a window-close variant fails", () => {
  const guidance = flat(rex);
  expect(guidance).toContain("At close, inspect again. Keep and report the tab unless the window contains exactly the recorded owned blocks and every one is archived.");
  expect(guidance).toContain("only those full block IDs");
  expect(guidance).toContain("Read back `rex window ls -s <session> --json`");

  const close = /Close using `([^`]+)`/.exec(guidance)![1]!;
  function replay(command: string, splitAtInspect: boolean, archived: boolean) {
    const owned = ["full-owned-block-id"];
    const observed = splitAtInspect ? [...owned, "later-split"] : owned;
    const live = new Set([...owned, "later-split"]);
    if (observed.length !== owned.length || !archived) return [...live];
    if (command === "rex window close -s <session> <window>") live.clear();
    else {
      expect(command).toBe("rex block close -s <session> <block>...");
      for (const id of owned) live.delete(id);
    }
    return [...live];
  }
  expect(replay(close, false, true)).toEqual(["later-split"]);
  expect(replay(close, true, true)).toEqual(["full-owned-block-id", "later-split"]);
  expect(replay(close, false, false)).toEqual(["full-owned-block-id", "later-split"]);
  expect(replay("rex window close -s <session> <window>", false, true)).not.toEqual(["later-split"]);
});

test("the shared tab rule records each tab in the handover inventory and keeps a tab whose archive failed or whose owner changed", () => {
  for (const host of ["plain", "herdr", "orca", "app"] as const) {
    expect(skillReading(overseer, host), host).toContain(sharedAnchor);
  }
  expect(rex).toContain(sharedAnchor);
  const rule = flat(shared);
  expect(rule).toMatch(/Open a seat or job tab unfocused or skip opening it. At launch, record its host, session, stable IDs, purpose and close condition in the handover inventory/);
  expect(rule).toMatch(/archive its output, verify ownership and the listing, close it and read the listing back/);
  expect(rule).toMatch(/Keep and report the tab if the archive fails, ownership changes or the listing cannot be verified/);
  expect(rule).toMatch(/sweep this session's leftover tabs using the same checks. Leave every other tab untouched and report it/);
});

test("the fallback seat watcher wakes on a bounded timer so a blocked seat under a quiet journal or no run is read through its recorded block and reported unanswered", () => {
  const rule = flat(shared);
  expect(rule).toMatch(/one waiting watcher per supervised seat or run.*Re-arm after each wake.*host scope's watcher duties take precedence/);
  expect(rule).toMatch(/supervising session uses the journal-backed `tickmarkr wait`.*use its host's done, idle or dialog wake/);
  const wake = /arm a bounded timer that wakes independently of the journal, at most (five) minutes apart, even without a run/.exec(rule);
  expect(wake).not.toBeNull();
  expect(rule).toMatch(/On wake, re-read only the recorded owned seat. Report any dialog and leave it unanswered/);
  expect(rule).toMatch(/banner for model and effort. Record unknown/);
  const capture = /Read with `(rex capture -s <session> -b <block>)`/.exec(rex)![1]!;
  const cadence = { five: 5 }[wake![1] as "five"] * 60_000;

  vi.useFakeTimers();
  try {
    for (const journal of [[], undefined]) {
      const readSeat = vi.fn((_command: string) => "blocked dialog");
      const report = vi.fn();
      const answer = vi.fn();
      const waitForJournal = vi.fn();
      const arm = () => {
        if (journal && !wake) waitForJournal();
        else setTimeout(() => {
          const output = readSeat(capture.replace("<block>", "owned-block"));
          if (output === "blocked dialog") {
            report(output);
            if (!rule.includes("leave it unanswered")) answer(output);
          }
          arm();
        }, cadence);
      };

      arm();
      vi.advanceTimersByTime(cadence * 2);
      expect(waitForJournal).not.toHaveBeenCalled();
      expect(readSeat.mock.calls).toEqual([
        ["rex capture -s <session> -b owned-block"],
        ["rex capture -s <session> -b owned-block"],
      ]);
      expect(report.mock.calls).toEqual([["blocked dialog"], ["blocked dialog"]]);
      expect(answer).not.toHaveBeenCalled();
      vi.clearAllTimers();
    }
  } finally {
    vi.useRealTimers();
  }
});

const neutralFindings = (passage: string) => [
  /\b(?:host|server)\s+(?:named\s+)?["'`]?[\w]+(?:-[\w]+)+\b/i,
  /\b(?:claude|codex|sonnet|opus|gpt(?:-[\w.]+)?|gemini|kimi)\b/i,
  /\b(?:usage[ -]limits?|quota|switch accounts?)\b/i,
  /(?:^\s*>|\bsaid\s+["“])/im,
  /\b(?:queue row\s+\d+|D-\d+|rulings?)\b/i,
  /(?:^|[\s`"'])(?:~\/|\/(?:Users|home|private)\/)/m,
].filter((pattern) => pattern.test(passage));

test("the new and rewritten passages pass the neutrality scan while a planted host label model name usage advice quote row id or private path each fails it", () => {
  const passages = [rex, shared];
  for (const name of ["overseer", "loop", "auto"]) {
    const markdown = read(name);
    const scope = plain(markdown);
    passages.push(scope.split("- **An empty mission")[0]!);
    passages.push(...markdown.split("\n").filter((line) => line.includes(sharedAnchor) || line.includes("for a read-only view.")));
  }
  for (const passage of passages) expect(neutralFindings(passage), passage).toEqual([]);
  for (const planted of [
    "Connect to host example-node.",
    "Launch with GPT-5.",
    "Switch accounts at the usage limit.",
    'The operator said "open another tab".',
    "Follow queue row 512.",
    "Follow D-1234.",
    "Read /Users/example/notes.",
  ]) expect(neutralFindings(`${shared}\n${planted}`), planted).not.toEqual([]);
});
