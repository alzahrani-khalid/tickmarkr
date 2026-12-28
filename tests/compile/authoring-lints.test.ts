import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test, vi } from "vitest";
import { CompileError } from "../../src/compile/common.js";
import { compileSource } from "../../src/compile/index.js";
import { compileNative } from "../../src/compile/native.js";
import { makeRepo } from "../helpers/tmprepo.js";

const CORPUS = "fixtures/authoring-lints";

const MATRIX = [
  ["01-awk-range-self-pass.spec.md", "dependency-closure", "Finding 0 awk-range self-pass"],
  ["02-judge-text-key-miss.spec.md", "external-referent", "judge-text extractor"],
  ["03-c1-t41-rendered-observable.spec.md", "criterion-scope", "T41 amendment 10422761"],
  ["04-c1-t24-named-file.spec.md", "criterion-scope", "T24 amendment 46e744bf"],
  ["05-c2-t24-t28-dep-inversion.spec.md", "dependency-closure", "T24-T28 inversion"],
  ["06-c2-denumbered-coupling.spec.md", "dependency-coupling", "T26 de-numbered T28 coupling"],
  ["07-c3a-t41-line-count-proxy.spec.md", "proxy-metric", "T41 physical-line proxy"],
  ["08-c3b-t41-governance-referent.spec.md", "external-referent", "T41 the-audit referent"],
  ["09-c4-universals-without-pointer.spec.md", "closed-enumeration", "T26-T28 open universals"],
  ["10-c5-t34-conjunct-flood.spec.md", "one-behavior", "T34 criterion 3"],
  ["11-c6-t34-q3-q9-q20-bundle.spec.md", "concern-bundle", "T34 bundled Q3-Q9-Q20"],
  ["12-c7-t24-prose-seam.spec.md", "seam-exists", "T24 production-driver prose seam"],
] as const;

test("authoring-lint corpus matrix compiles all twelve fixtures and each emits its named lint", () => {
  const listing = readdirSync(CORPUS).filter((name) => name.endsWith(".spec.md")).sort();
  expect(listing).toEqual(MATRIX.map(([name]) => name));

  for (const [name, code, incident] of MATRIX) {
    const path = join(CORPUS, name);
    const provenance = readFileSync(path, "utf8").match(/^<!-- provenance: v1\.89 .* -->$/gm) ?? [];
    expect(provenance, `${name} must carry exactly one v1.89 provenance comment`).toHaveLength(1);
    expect(provenance[0], `${name} must name its incident`).toContain(incident);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let graph: ReturnType<typeof compileSource> | undefined;
    let error: unknown;
    try {
      graph = compileSource(path, "native");
    } catch (caught) {
      error = caught;
    }
    const emitted = [...warn.mock.calls.map(([message]) => String(message)), error instanceof Error ? error.message : ""].join("\n");
    warn.mockRestore();

    const id = basename(name).replace(/\.spec\.md$/, "");
    expect(emitted, `${name} must emit ${code}`).toContain(`authoring-lint[${code}]`);
    expect(emitted, `${name} finding must identify its fixture`).toContain(`fixture ${id}`);
    if (code === "criterion-scope") expect(error).toBeInstanceOf(CompileError);
    else expect(graph?.spec.source, `${name} must otherwise compile`).toBe("native");
  }

  const cleanFile = join(mkdtempSync(join(tmpdir(), "tickmarkr-authoring-clean-")), "clean.spec.md");
  writeFileSync(cleanFile, "<!-- tickmarkr:spec -->\n## T1: Clean control\n- goal: Ship one bounded behavior\n- acceptance:\n  - judge: the bounded behavior is observable\n");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(compileSource(cleanFile, "native").tasks).toHaveLength(1);
  expect(warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("authoring-lint"))).toEqual([]);
  warn.mockRestore();
});

// OBS-545: criterion-scope is a THROWING lint, and its path extractor read `.json` as `.js` and
// `.tsx` as `.ts` (first-match-wins alternation), so a criterion naming a file squarely inside its
// own files[] refused to compile and named a path its author never wrote. Proven over the closed set
// of shadowed extensions — .json behind .js, .tsx behind .ts, .jsx behind .js — plus the control that
// a genuinely out-of-scope path still throws AND is reported with its real extension.
test("a criterion naming a .json, .tsx or .jsx file inside its own files[] compiles, and a genuinely out-of-scope path is still refused under the name its author wrote", () => {
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-authoring-ext-"));
  const spec = (files: string, criterion: string) => {
    const path = join(dir, `${Buffer.from(criterion).toString("hex").slice(0, 24)}.spec.md`);
    writeFileSync(path, [
      "<!-- tickmarkr:spec -->",
      "## T1: Rewrite the localisation sources",
      "- goal: Rewrite the sources named in the write scope",
      `- files: ${files}`,
      "- acceptance:",
      `  - judge: ${criterion}`,
      "",
    ].join("\n"));
    return path;
  };
  const compile = (files: string, criterion: string) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      return compileSource(spec(files, criterion), "native");
    } finally {
      warn.mockRestore();
    }
  };

  const scope = "src/i18n/{ar/common.json,en/common.json}, src/ui/Card.tsx, src/ui/Legacy.jsx";
  expect(compile(scope, "src/i18n/ar/common.json carries a non-empty Arabic value for every key").tasks).toHaveLength(1);
  expect(compile(scope, "src/ui/Card.tsx renders the Arabic label beside the English one").tasks).toHaveLength(1);
  expect(compile(scope, "src/ui/Legacy.jsx mounts without the removed prop").tasks).toHaveLength(1);

  let error: unknown;
  try {
    compile(scope, "src/other/Untouched.tsx renders the same label");
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(CompileError);
  expect(String(error)).toContain("src/other/Untouched.tsx"); // the real path, not `Untouched.ts`
});

test("test: a criterion that keeps or does not weaken a backticked identifier-shaped symbol with zero hits in the task's files fails compile naming the symbol the task and OBS-604 while the same criterion with the symbol present in an owned file compiles and a criterion that backticks an ordinary word such as flat compiles whereas a compiler that warns on the absent fence or reds the ordinary word fails", () => {
  const repo = makeRepo({
    "src/owned.ts": "export const PresentSymbol = 1;\n",
    "absent.spec.md": "<!-- tickmarkr:spec -->\n## T1: Preserve absent\n- files: src/owned.ts\n- acceptance:\n  - judge: keeps `MissingSymbol` behavior from weakening\n",
    "present.spec.md": "<!-- tickmarkr:spec -->\n## T1: Preserve present\n- files: src/owned.ts\n- acceptance:\n  - judge: keeps `PresentSymbol` behavior from weakening\n",
    "flat.spec.md": "<!-- tickmarkr:spec -->\n## T1: Preserve word\n- files: src/owned.ts\n- acceptance:\n  - judge: keeps `flat` output readable\n",
  });

  expect(() => compileSource(join(repo, "absent.spec.md"), "native", repo)).toThrow(CompileError);
  const message = (() => { try { compileSource(join(repo, "absent.spec.md"), "native", repo); } catch (error) { return String(error); } return ""; })();
  expect(message).toContain("fence-symbol-absent");
  expect(message).toContain("MissingSymbol");
  expect(message).toContain("task T1");
  expect(message).toContain("OBS-604");
  expect(compileSource(join(repo, "present.spec.md"), "native", repo).tasks).toHaveLength(1);
  expect(compileSource(join(repo, "flat.spec.md"), "native", repo).tasks).toHaveLength(1);
});

test("test: a task whose criteria cite a preservation fence and whose files match nothing on disk refuses compile naming the task and the empty match while the same task with one matching owned file compiles whereas a compiler that skips the fence lint on zero matches fails", () => {
  const repo = makeRepo({
    "src/owned.ts": "export const PresentSymbol = 1;\n",
    "no-match.spec.md": "<!-- tickmarkr:spec -->\n## T1: Preserve absent\n- files: src/missing-*.ts\n- acceptance:\n  - judge: keeps `MissingSymbol` behavior from weakening\n",
    "present.spec.md": "<!-- tickmarkr:spec -->\n## T1: Preserve present\n- files: src/owned.ts\n- acceptance:\n  - judge: keeps `PresentSymbol` behavior from weakening\n",
  });

  expect(() => compileSource(join(repo, "no-match.spec.md"), "native", repo)).toThrow(CompileError);
  const message = (() => { try { compileSource(join(repo, "no-match.spec.md"), "native", repo); } catch (error) { return String(error); } return ""; })();
  expect(message).toContain("fence-symbol-absent");
  expect(message).toContain("MissingSymbol");
  expect(message).toContain("task T1");
  expect(message).toContain("files[] matched zero files on disk (src/missing-*.ts)");
  expect(message).toContain("OBS-604");
  expect(compileSource(join(repo, "present.spec.md"), "native", repo).tasks).toHaveLength(1);
});

test("a task that refers to a section before the first task is told that nobody is shown it, and --strict refuses the spec (row 619)", () => {
  const compiled = (preamble: string, goal: string, criterion = "the bounded behavior is observable", strict = false) => {
    const spec = join(mkdtempSync(join(tmpdir(), "tickmarkr-unseen-section-")), "table.spec.md");
    writeFileSync(spec, `# Release\n\n${preamble}\n\n## T1: First\n- goal: ${goal}\n- acceptance:\n  - judge: ${criterion}\n\n## T2: Second\n- goal: Ship another behavior\n- acceptance:\n  - judge: it is observable\n`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(compileNative(spec, { strict }).tasks).toHaveLength(2);
      return warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes("unseen-section"));
    } finally { warn.mockRestore(); }
  };
  const notes = "NOTES (closed tables). REFRESH: every 24 hours.";
  const section = "## Refresh table\n\n| age | action |";
  for (const [preamble, goal, criterion, name] of [
    [notes, "Follow the closed table in NOTES (REFRESH)", undefined, "NOTES"],
    ["## Notes\n\nREFRESH: every 24 hours.", "Refresh as NOTES says", undefined, "Notes"],
    [section, "Refresh ages", "every row of the refresh table above holds", "Refresh table"],
    [section, "Refresh as the section \"Refresh table\" says", undefined, "Refresh table"],
    [section, "Refresh by \"Refresh table\"", undefined, "Refresh table"],
    ["API: return JSON.", "Follow the API section above", undefined, "API"],
    ["## API", "Follow the **API** section above", undefined, "API"],
    ["## Notes", "Refresh ages\n- outOfScope:\n  - any path that NOTES names", undefined, "Notes"],
    ["## API_V2", "Follow the API_V2 section above", undefined, "API_V2"],
    ["## Limits", "Follow the [Limits](#limits) section", undefined, "Limits"],
    [section, "Refresh [as agreed](#refresh-table)", undefined, "Refresh table"],
    ["## Limits", "Refresh [as agreed](#limits \"Rate limits\")", undefined, "Limits"],
    ["## Limits", "Refresh [as agreed](<#limits>)", undefined, "Limits"],
    ["API_V2: return JSON.", "Follow the API_V2 section above", undefined, "API_V2"],
    ["## Limits", "Refresh ages within the Limits above.", undefined, "Limits"],
    ["## API\n\n## API Limits", "Follow section \"API Limits\"", undefined, "API Limits"],
    ["## API\n\n## API Limits", "Follow the API Limits section", undefined, "API Limits"],
    ["## API limits\n\n## Limits", "Apply the API Limits section", undefined, "API limits"],
    ["## Limits", "Follow the `Limits` section", undefined, "Limits"],
  ] as const) {
    const found = compiled(preamble, goal, criterion);
    expect(found, goal).toHaveLength(1);
    expect(found[0]).toContain(`task T1: refers to "${name}", which stands before the first task.`);
    expect(() => compiled(preamble, goal, criterion, true), goal).toThrow(CompileError);
  }
  // Controls: ordinary words, a file, a comment and code are no reference to a section.
  for (const [preamble, goal] of [
    [notes, "Write the release notes to NOTES.md and docs/NOTES"],
    ["## Status", "Show the \"Status\" column in the current status"],
    [section, "Refresh the table every 24 hours"],
    ["<!--\nNOTES: for authors\n-->\n\n```\n## NOTES\n```", "Follow NOTES"],
    ["Plain prose without a heading.", "Follow NOTES"],
    ["## Notes", "Refresh ages <!-- see NOTES -->"],
    ["## Notes", "Export the constant `NOTES`"],
    ["## Notes", "Keep the `NOTES` section above the footer"],
    ["## Notes", "Keep the ``NOTES`` section collapsed"],
    ["## Notes", "Translate the string `See NOTES above.` and keep `NOTES section`"],
    ["## Notes", "Move `NOTES` above `SUMMARY` in the output"],
    ["## API", "Follow section \"API Limits\" of the guide"],
    ["## Status", "Add a section\n- outOfScope:\n  - Status of a closed account"],
    ["## Notes", "Refresh ages\n- outOfScope:\n  - the example:\n    ```js\n    const NOTES = [];\n    ```"],
    ["## Notes", "Keep this:\n  ```js\n  const NOTES = [];\n  ```"],
    ["## Notes", "Refresh ages\n- files: a.txt\n- acceptance:\n  - command: grep -q NOTES README.md"],
  ]) expect(compiled(preamble!, goal!), goal).toEqual([]);
  for (const heading of ["## Limits", "  ## Limits"]) expect(compiled(heading, "Follow the ``Limits`` section")).toHaveLength(1);
  // Two sections with the same words in their names are two references when each has its own.
  expect(compiled("## API\n\n## API Limits", "Follow [the interface](#api).", "it respects [the caps](#api-limits)").map((line) => line.match(/refers to "([^"]+)"/)?.[1]))
    .toEqual(["API", "API Limits"]);
});
