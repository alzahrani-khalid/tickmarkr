import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { buildTaskPrompt, classifyDeadChannel, classifyTransientCapacity, NO_TRAILER_SUMMARY, parseWorkerResult, trailerPattern, UNPARSEABLE_TRAILER_SUMMARY, writePrompt } from "../../src/adapters/prompt.js";
import { renderAcceptanceItem, validateGraph, type AcceptanceItem, type Task } from "../../src/graph/schema.js";
import { makeTestTempDir } from "../helpers/tmprepo.js";

const N = "testnonce"; // fixed nonce for direct-call tests; the daemon uses a random per-run one

const task = validateGraph({
  version: 1,
  spec: { source: "prd", paths: ["p"], hash: "h" },
  tasks: [{
    id: "T1", title: "add refresh", goal: "401s retried once", shape: "implement",
    complexity: 5, files: ["src/auth/**"], context: ["specs/auth.md#refresh"],
    acceptance: ["retries once with refreshed token"],
  }],
}).tasks[0];

describe("buildTaskPrompt", () => {
  test("test: a task declaring no out of scope items writes a worker prompt byte identical to its prompt before this change, so a heading rendered empty fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-prompt-bounds-"));
    // Baseline captured before adding outOfScope rendering.
    const baseline = buildTaskPrompt(task, "", N);
    expect(baseline).toMatchInlineSnapshot(`
      "You are an autonomous coding worker dispatched by tickmarkr into an isolated git worktree.

      ## Task T1: add refresh
      Goal: 401s retried once

      ## Acceptance criteria (you will be judged against these, verbatim)
      - retries once with refreshed token

      ## File scope — touch ONLY paths matching:
      - src/auth/**

      ## Context (read these first)
      - specs/auth.md#refresh

      ## Rules
      - Work only inside the current directory (your isolated worktree). Never push. Never switch branches.
      - Make small atomic git commits as you go (git add + git commit, conventional messages).
      - Touch ONLY paths matching the file scope. Out-of-scope edits FAIL the scope gate. The operator's allowlist is fixed when the run starts and nothing you do can change it while your work is judged; declaring a deviation never passes the gate either. If you cannot complete the task without an out-of-scope edit, stop and report ok:false explaining why in "summary". List any out-of-scope paths you did touch, each with a reason, in "deviations" (journaled for the operator's audit).
      - No background process may outlive the worker, and no suite may run beside another.
      - Do not ask questions; you are unattended. Make the smallest correct change.

      If something other than your own work stopped you, first print this line, right before the result line below:
      TICKMARKR_PROBLEM_testnonce {"kind":"environment"|"spec","detail":"<what, and what you tried>"}
      "environment" is a missing tool, access or service; "spec" is a task that cannot be met as written. The operator reads it; no gate does.

      When finished, end your final message with exactly one line (no code fence):
      TICKMARKR_RESULT_testnonce {"ok":true|false,"summary":"<one sentence>","deviations":["<path or reason>"]}
      "
    `);
    for (const variant of [task, { ...task, outOfScope: [] }]) {
      const path = writePrompt(dir, variant, 0, "", N);
      expect(readFileSync(path, "utf8")).toBe(baseline);
    }
  });

  test("contains task fields, rules, and the trailer contract", () => {
    const p = buildTaskPrompt(task, "", N);
    expect(p).toContain("T1: add refresh");
    expect(p).toContain("retries once with refreshed token");
    expect(p).toContain("src/auth/**");
    expect(p).toContain("specs/auth.md#refresh");
    expect(p).toMatch(/atomic.*commit/i);
    expect(p).toMatch(/never push/i);
    expect(p).toContain(`TICKMARKR_RESULT_${N} {"ok"`);
    expect(p).not.toContain("Previous attempt");
  });

  test("feedback appears in retry prompts", () => {
    expect(buildTaskPrompt(task, "scope gate failed: touched README.md", N)).toContain("touched README.md");
  });

  // v1.19: typed acceptance oracles render as text via the shared renderAcceptanceItem helper.
  test("typed acceptance items render as text (command/test/judge + plain)", () => {
    const t = validateGraph({
      version: 1, spec: { source: "prd", paths: ["p"], hash: "h" },
      tasks: [{ id: "T9", title: "t", goal: "g", shape: "implement", complexity: 3,
        acceptance: [
          { oracle: "command", command: "npm test" },
          { oracle: "test", test: "auth suite" },
          { oracle: "judge", text: "behaves under load" },
          "plain criterion",
        ] }],
    }).tasks[0];
    const p = buildTaskPrompt(t, "", N);
    expect(p).toContain("$ npm test");
    expect(p).toContain("test: auth suite");
    expect(p).toContain("behaves under load");
    expect(p).toContain("plain criterion");
    expect(p).not.toContain("[object Object]");
  });

  // Queue row 234 (D-2130 add.1, D-2131): suite guidance belongs to every worker engagement.
  test("test: a task with two test oracles in two distinct suites gets, in both its first brief and a feedback-built repair brief, every oracle as its shared line followed by the suite marker and its own path, plus one note that the title precedes the marker and tests must pass there, so annotating one oracle or only first briefs fails", () => {
    const suited: Task = { ...task, acceptance: [
      { oracle: "test", test: "refreshes once", landing: "tests/auth/refresh.test.ts" },
      { oracle: "test", test: "stores credentials", text: "declared credential criterion", landing: "tests/auth/storage.test.ts" },
    ] };
    const shared = suited.acceptance.map(renderAcceptanceItem);
    const annotated = [
      "test: refreshes once | suite: tests/auth/refresh.test.ts",
      "declared credential criterion | suite: tests/auth/storage.test.ts",
    ];
    const note = "For test criteria with ` | suite: `, the test title is the text before the marker, and the test must pass in the named file.";
    const block = annotated.map((line) => `- ${line}`).join("\n") + `\n\n${note}`;
    const dir = makeTestTempDir("tickmarkr-prompt-suites-");
    for (const [attempt, feedback] of ["", "acceptance gate failed: refresh oracle is missing", "review gate failed: fix credential storage"].entries()) {
      const brief = buildTaskPrompt(suited, feedback, N);
      expect(readFileSync(writePrompt(dir, suited, attempt, feedback, N), "utf8")).toBe(brief);
      expect(brief).toContain(block);
      expect(brief.split(note)).toHaveLength(2);
      const unannotated = buildTaskPrompt({ ...suited, acceptance: shared }, feedback, N);
      expect(brief.replace(block, shared.map((line) => `- ${line}`).join("\n"))).toBe(unannotated);
      if (feedback) expect(brief).toContain(`## Previous attempt failed gates — fix these specifically\n${feedback}\n`);
    }
  });

  test("test: in one brief a test oracle without a suite, a command oracle, a judge oracle and a plain criterion each render byte-equal to their shared criterion line, and a brief with no suited oracle carries no suite note, so a change to any line but the suited oracle's fails", () => {
    const unchanged: AcceptanceItem[] = [
      { oracle: "test", test: "unsuited oracle" },
      { oracle: "test", test: "unsuited declared oracle", text: "declared test criterion" },
      { oracle: "command", command: "npm run lint" },
      { oracle: "command", command: "npm run build", text: "declared command criterion" },
      { oracle: "judge", text: "behaves under load" },
      "plain criterion",
    ];
    const suited: AcceptanceItem = { oracle: "test", test: "lands in refresh", landing: "tests/auth/refresh.test.ts" };
    const shared = unchanged.map(renderAcceptanceItem);
    for (const feedback of ["", "acceptance gate failed: repair the oracle"]) {
      for (const acceptance of [[suited, ...unchanged], unchanged]) {
        const brief = buildTaskPrompt({ ...task, acceptance }, feedback, N);
        const lines = brief.split("## Acceptance criteria (you will be judged against these, verbatim)\n")[1]!.split("\n\n")[0]!.split("\n");
        expect(lines).toEqual(acceptance === unchanged
          ? shared.map((line) => `- ${line}`)
          : ["- test: lands in refresh | suite: tests/auth/refresh.test.ts", ...shared.map((line) => `- ${line}`)]);
        if (acceptance === unchanged) {
          expect(brief).not.toContain("For test criteria with");
          expect(brief).not.toContain(" | suite: ");
          expect(brief).toBe(buildTaskPrompt({ ...task, acceptance: shared }, feedback, N));
        }
      }
    }
  });

  // v1.87 T5: the prompt used to say an out-of-scope edit fails "unless the operator's config
  // allowlists that path" — an exemption bound at run-start, which a worker reading it mid-run can
  // neither reach nor influence. A surface may not assert more than the runtime enforces.
  test("test: the worker prompt states that an out-of-scope edit fails the scope gate and that the allowlist is fixed for the run, and names no capability the worker can invoke mid-run", () => {
    const p = buildTaskPrompt(task, "", N);
    const rule = p.split("\n").find((l) => /scope gate/.test(l))!;
    expect(rule).toBeDefined();
    // what is actually enforced: the gate fails, and the allowlist it decides against is frozen
    expect(rule).toMatch(/Out-of-scope edits FAIL the scope gate\./);
    expect(rule).toMatch(/allowlist is fixed when the run starts/);
    expect(rule).toMatch(/nothing you do can change it while your work is judged/);
    expect(rule).toMatch(/declaring a deviation never passes the gate/);
    // and no mid-run capability, in either grammar: a conditional exemption, or something to invoke
    expect(rule).not.toMatch(/\bunless\b/i);
    expect(rule).not.toMatch(/\b(?:ask|request)\b/i);
    expect(p).not.toContain("unless the operator's config allowlists that path");
  });

  test("test: the worker prompt names the rule that no background process may outlive the worker and no suite may run beside another whereas a prompt without that rule fails", () => {
    const prompt = buildTaskPrompt(task, "", N);
    expect(prompt).toContain("No background process may outlive the worker");
    expect(prompt).toContain("no suite may run beside another");
  });

  test("test: writePrompt over a path already holding a brief copies the existing bytes to an engagement-suffixed sibling before writing the fixed path so after approve --uphold plus resume both engagements attempt-0 briefs exist under prompts with the fixed path holding the newest whereas the shipped overwrite that loses the first brief or a rename that leaves the fixed path stale fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickmarkr-prompt-archive-"));
    const fixed = writePrompt(dir, task, 0, "first engagement", "first");
    const first = readFileSync(fixed);
    expect(writePrompt(dir, task, 0, "upheld engagement", "second")).toBe(fixed);
    expect(readFileSync(fixed, "utf8")).toContain("upheld engagement");
    const archived = readdirSync(join(dir, "prompts")).filter((name) => name.startsWith("T1-a0-engagement-"));
    expect(archived).toHaveLength(1);
    expect(readFileSync(join(dir, "prompts", archived[0]!))).toEqual(first);
  });
});

describe("parseWorkerResult", () => {
  test("extracts last trailer (new TICKMARKR_RESULT marker)", () => {
    const raw = `blah\nTICKMARKR_RESULT_${N} {"ok":false,"summary":"first"}\nmore\nTICKMARKR_RESULT_${N} {"ok":true,"summary":"done","deviations":["touched ci.yml"]}\n`;
    const r = parseWorkerResult(raw, N);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("done");
    expect(r.deviations).toEqual(["touched ci.yml"]);
    expect(r.raw).toBe(raw);
  });

  test("fail-closed on missing or garbled trailer", () => {
    const missing = parseWorkerResult("no trailer here", N);
    expect(missing.ok).toBe(false);
    expect(missing.summary).toBe("worker produced no TICKMARKR_RESULT trailer");
    const garbled = parseWorkerResult(`TICKMARKR_RESULT_${N} {not json`, N);
    expect(garbled.ok).toBe(false);
    expect(garbled.summary).toBe("unparseable TICKMARKR_RESULT trailer");
  });
});

// v1.2: interactive TUIs echo the prompt (which contains the trailer TEMPLATE) and redraw lines —
// the parser must survive both without weakening fail-closed.
const TEMPLATE = `TICKMARKR_RESULT_${N} {"ok":true|false,"summary":"<one sentence>","deviations":["<path or reason>"]}`;

describe("parseWorkerResult v1.2 hardening (interactive transcripts)", () => {
  test("template echo after the real trailer does not clobber it", () => {
    const r = parseWorkerResult(`did work\nTICKMARKR_RESULT_${N} {"ok":true,"summary":"real"}\n${TEMPLATE}\n`, N);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("real");
  });

  test("last parseable trailer wins across redraw duplicates and trailing garbage", () => {
    const raw = `TICKMARKR_RESULT_${N} {"ok":false,"summary":"stale"}\nTICKMARKR_RESULT_${N} {"ok":true,"summary":"final"}\nTICKMARKR_RESULT_${N} {"ok":garb\n`;
    const r = parseWorkerResult(raw, N);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("final");
  });

  // OBS-1062: the echoed template is the brief on screen, not the worker speaking — it fails
  // closed as NO trailer (the daemon's poll loop breaks on the unparseable sentinel and would
  // otherwise reap every interactive worker at its first poll).
  test("template echo alone fails closed as no trailer, never as an unparseable one", () => {
    const r = parseWorkerResult(`prompt says:\n${TEMPLATE}\n`, N);
    expect(r.ok).toBe(false);
    expect(r.summary).toBe("worker produced no TICKMARKR_RESULT trailer");
    expect(r.cause).toBe("no-verdict");
    // a real token followed by garbage is still the worker speaking badly
    expect(parseWorkerResult(`${TEMPLATE}\nTICKMARKR_RESULT_${N} {"ok":fals`, N).summary).toBe("unparseable TICKMARKR_RESULT trailer");
    // reversed order (review finding): a malformed worker token BEFORE a later template redraw is
    // still the worker speaking badly — the echo filter is bounded to its own occurrence
    const reversed = parseWorkerResult(`TICKMARKR_RESULT_${N} garbage\n${TEMPLATE}`, N);
    expect(reversed.summary).toBe("unparseable TICKMARKR_RESULT trailer");
    expect(reversed.cause).not.toBe("no-verdict");
  });

  // v1.5 pi live check (2026-07-10, pi 0.80.3): pi renders NON-BLOCKING update banners in its
  // output — banner chrome surrounding the trailer must not break extraction.
  test("update-banner chrome around the trailer does not break extraction (pi render)", () => {
    const raw = `╭──────────────────────────────╮\n│ Update available: pi 0.81.0  │\n│ Run: npm i -g @pi/cli        │\n╰──────────────────────────────╯\nwork done\nTICKMARKR_RESULT_${N} {"ok":true,"summary":"bannered","deviations":[]}\n│ pi 0.81.0 is available │\n`;
    const r = parseWorkerResult(raw, N);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("bannered");
  });

  test("TUI box chrome around the trailer is stripped (leading and trailing)", () => {
    const r = parseWorkerResult(`work...\n│ TICKMARKR_RESULT_${N} {"ok":true,"summary":"boxed"} │\n`, N);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe("boxed");
  });

  // v1.2 live check regression: cursor's renderer HARD-wraps the trailer JSON across terminal
  // lines with a left margin — recent-unwrapped cannot rejoin hard newlines.
  test("hard-wrapped multi-line trailer with per-line margins parses (cursor render)", () => {
    const raw = `work...\n  TICKMARKR_RESULT_${N} {"ok":true,"summ\n  ary":"implemented capitalize a\n  nd tests","deviations":[]}\n`;
    const r = parseWorkerResult(raw, N);
    expect(r.ok).toBe(true);
    expect(r.deviations).toEqual([]);
  });

  test("hard-wrapped template echo still fails closed; later wrapped real trailer wins", () => {
    const wrappedTemplate = `  TICKMARKR_RESULT_${N} {"ok":true|false,"su\n  mmary":"<one sentence>","deviation\n  s":["<path or reason>"]}`;
    expect(parseWorkerResult(`${wrappedTemplate}\n`, N).ok).toBe(false);
    expect(parseWorkerResult(`${wrappedTemplate}\n`, N).summary).toBe("worker produced no TICKMARKR_RESULT trailer");
    const r = parseWorkerResult(`${wrappedTemplate}\nwork\n  TICKMARKR_RESULT_${N} {"ok":false,"summary\n  ":"tests failing"}\n`, N);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("tests failing");
  });
});

describe("trailerPattern (interactive completion anchor)", () => {
  test("matches real trailers in any key order; rejects the prompt template", () => {
    const re = new RegExp(trailerPattern(N));
    expect(re.test(`TICKMARKR_RESULT_${N} {"ok":true,"summary":"s"}`)).toBe(true);
    expect(re.test(`TICKMARKR_RESULT_${N} {"deviations":[],"ok":false}`)).toBe(true); // fake adapter key order
    expect(re.test(`TICKMARKR_RESULT_${N} {"ok": true, "summary":"spaced"}`)).toBe(true);
    expect(re.test(`TICKMARKR_RESULT_${N} {"ok":true}`)).toBe(true);
    expect(re.test(TEMPLATE)).toBe(false);
  });

  // IN-01: completion detection (daemon.ts:213/218/241) runs the raw anchor against the transcript
  // and does NOT strip box chrome — pi's banner/box lines must not defeat the finished-signal.
  test("tolerates pi's banner/box chrome on surrounding lines (pi render)", () => {
    const re = new RegExp(trailerPattern(N));
    expect(re.test(`│ TICKMARKR_RESULT_${N} {"ok":true,"summary":"x"} │`)).toBe(true);
    expect(re.test(`╭────────╮\n│ Update available: pi 0.81.0 │\n╰────────╯\nTICKMARKR_RESULT_${N} {"ok":false,"summary":"done"}`)).toBe(true);
  });
});

// v1.65 T1: typed dead-channel classification lives at THIS parsing boundary — the daemon consumes
// the returned type and never re-derives it from raw text.
describe("classifyDeadChannel (v1.65 T1)", () => {
  const dead = (raw: string) => classifyDeadChannel(parseWorkerResult(raw, N));

  test("auth signatures in no-trailer output classify auth-required", () => {
    expect(dead("Not logged in. Please run /login to authenticate.")).toBe("auth-required");
    expect(dead("Error: invalid API key provided")).toBe("auth-required");
  });

  test("setup signatures in no-trailer output classify setup-required", () => {
    expect(dead("zsh: command not found: codex")).toBe("setup-required");
    expect(dead("Error: spawn cursor-agent ENOENT")).toBe("setup-required");
  });

  test("provider-outage signatures in no-trailer output classify provider-outage", () => {
    expect(dead("committing…\nUnable to reach the model provider\n")).toBe("provider-outage");
    expect(dead("api error: overloaded_error")).toBe("provider-outage");
  });

  test("CLI-reported timeout signatures in no-trailer output classify timeout", () => {
    expect(dead("Error: request timed out after 120000ms")).toBe("timeout");
    expect(dead("fetch failed: ETIMEDOUT")).toBe("timeout");
  });

  test("a parseable trailer is the worker speaking — never a dead channel, even over matching text", () => {
    const okFalse = parseWorkerResult(`Not logged in mentioned during work\nTICKMARKR_RESULT_${N} {"ok":false,"summary":"tests failing"}`, N);
    expect(classifyDeadChannel(okFalse)).toBeUndefined();
    const okTrue = parseWorkerResult(`note: request timed out handled in code\nTICKMARKR_RESULT_${N} {"ok":true,"summary":"done"}`, N);
    expect(classifyDeadChannel(okTrue)).toBeUndefined();
  });

  test("a no-trailer failure without a dead-channel signature stays untyped", () => {
    expect(dead("still working on the diff...")).toBeUndefined();
  });

  // E1: the recorded refresh failure names neither login nor credentials, so it read as an ordinary
  // failure; its sentence also asks to "log out and sign in again", which no older signature matches.
  test("the production worker failure classifier maps access token could not be refreshed to auth-required while a quoted review finding with unrelated token wording remains an ordinary failure", () => {
    const recorded = "■ Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.";
    const refused = parseWorkerResult(`codex\n${recorded}\n`, N);
    expect(refused).toMatchObject({ ok: false, cause: "no-verdict" });
    expect(classifyDeadChannel(refused)).toBe("auth-required");
    expect(dead(recorded.toUpperCase())).toBe("auth-required");

    // A worker quoting a review finding about token handling is doing work, not reporting its own auth.
    const finding = [
      "Addressing the carried review material:",
      "> F2 (material): src/auth/refresh.ts:14 — the access token refresh path could not be exercised, and the refresh token is never rotated",
      "still editing src/auth/refresh.ts...",
    ].join("\n");
    const ordinary = parseWorkerResult(finding, N);
    expect(ordinary).toMatchObject({ ok: false, cause: "no-verdict" });
    expect(classifyDeadChannel(ordinary)).toBeUndefined();
    // The phrase inside a parsed trailer is the worker speaking — never a dead channel.
    const spoken = parseWorkerResult(`${recorded}\nTICKMARKR_RESULT_${N} {"ok":false,"summary":"tests failing"}`, N);
    expect(classifyDeadChannel(spoken)).toBeUndefined();
  });
});

// OBS-1161: transient capacity shares the parse boundary AND a row boundary — the phrase is a banner
// only when it opens its row; a `>` quote, a quotation mark or a sentence in front is work evidence.
describe("classifyTransientCapacity (OBS-1161)", () => {
  const cap = (raw: string) => classifyTransientCapacity(parseWorkerResult(raw, N))?.[0];

  test("a banner row opening with the phrase classifies as capacity, glyph or error label allowed", () => {
    expect(cap("working…\nSelected model is at capacity\nplease try again later")).toBe("Selected model is at capacity");
    expect(cap("■ Selected model is at capacity. Please try a different model.")).toMatch(/Selected model is at capacity$/);
    expect(cap("stream error: model is at capacity")).toMatch(/model is at capacity$/);
  });

  test("the phrase quoted in a no-trailer transcript is work evidence, never capacity", () => {
    expect(cap("> Selected model is at capacity")).toBeUndefined();
    expect(cap('the log said "Selected model is at capacity"')).toBeUndefined();
    expect(cap("  - handle `Selected model is at capacity` banners")).toBeUndefined();
  });

  test("a parsed trailer quoting the phrase is the worker speaking, never capacity", () => {
    expect(classifyTransientCapacity(parseWorkerResult(`Selected model is at capacity\nTICKMARKR_RESULT_${N} {"ok":false,"summary":"tests failing"}`, N))).toBeNull();
  });
});

describe("parser cause owns channel classification (OBS-1175)", () => {
  test.each([NO_TRAILER_SUMMARY, UNPARSEABLE_TRAILER_SUMMARY])(
    "a parsed false trailer with summary %s preserves work failure over every channel diagnostic",
    (summary) => {
      for (const [raw, reason] of [
        ["Not logged in. Please run /login", "auth-required"],
        ["zsh: command not found: codex", "setup-required"],
        ["Unable to reach the model provider", "provider-outage"],
        ["Error: request timed out", "timeout"],
        ["Selected model is at capacity", undefined],
      ] as const) {
        const parsed = parseWorkerResult(`${raw}\nTICKMARKR_RESULT_${N} ${JSON.stringify({ ok: false, summary })}`, N);
        expect(parsed).toMatchObject({ ok: false, summary });
        expect(parsed.cause).toBeUndefined();
        expect(classifyDeadChannel(parsed), raw).toBeUndefined();
        expect(classifyTransientCapacity(parsed), raw).toBeNull();

        // Identical diagnostics without the trailer still classify, even when display text changes.
        const unparsed = { ...parseWorkerResult(raw, N), summary: "localized parser diagnostic" };
        expect(unparsed.cause).toBe("no-verdict");
        expect(classifyDeadChannel(unparsed), raw).toBe(reason);
        expect(classifyTransientCapacity(unparsed)?.[0], raw).toBe(reason ? undefined : raw);
      }
    },
  );
});

// v1.4 self-reference-premature-harvest regression: a worker editing tickmarkr's own source DISPLAYS
// literal TICKMARKR_RESULT/TICKMARKR_EXIT markers from the files/diffs it views. Without the run
// nonce the parser accepted those and harvested mid-task. With it, only the nonce'd trailer is honored.
describe("parseWorkerResult nonce guard (self-reference-premature-harvest regression)", () => {
  test("a displayed non-nonce'd trailer is NOT accepted; the nonce'd one is", () => {
    const displayed =
      '...worker viewed source... TICKMARKR_RESULT {"ok":true,"summary":"x"} ... TICKMARKR_EXIT:0 ...';
    const spoof = parseWorkerResult(displayed, "abc12345");
    expect(spoof.ok).toBe(false);
    expect(spoof.summary).toBe("worker produced no TICKMARKR_RESULT trailer");

    const real = parseWorkerResult('... TICKMARKR_RESULT_abc12345 {"ok":true,"summary":"done","deviations":[]} ...', "abc12345");
    expect(real.ok).toBe(true);
    expect(real.summary).toBe("done");
  });
});
