import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { render } from "ink";
import { createElement, type ReactNode } from "react";
import {
  createSourceFile,
  isCallExpression,
  isExpressionStatement,
  isIdentifier,
  isStringLiteral,
  ScriptKind,
  ScriptTarget,
  type ExpressionStatement,
  type Node,
} from "typescript";
import stringWidth from "string-width";
import { describe, expect, test } from "vitest";
import { GLYPHS } from "../../src/brand.js";
import * as cockpitComponents from "../../src/tui/cockpit/components.js";
import {
  BAND_CONTINUATION_PREFIX,
  KeyRoster,
} from "../../src/tui/cockpit/components.js";
import {
  captureCockpitOutput,
  GOLDEN_FRAME_CASES,
  goldenFrameMatchesCommitted,
  regenerateColourFrames,
  regenerateGoldenFrames,
} from "../../src/tui/cockpit/capture.js";
import { loadDemoCaptures } from "../../src/tui/cockpit/demo.js";
import {
  dispatchRunKey,
  dispatchRunSurfaceKey,
  initialRunInteractionState,
  openingRunInteractionState,
  openingRunSurfaceState,
  formatKeybarEntries,
  keybarEntries,
  projectRunKeyEntries,
  reconcileRunInteraction,
  resolveRunKeyBinding,
  RUN_INPUT_BINDINGS,
  RUN_KEY_BINDINGS,
  RUN_SIDE_RAIL_COLUMN_FLOOR,
  selectableRunViewRowIds,
  type RunInteractionState,
  type RunKeyBinding,
  type RunKeyEvent,
} from "../../src/tui/cockpit/keys.js";
import * as keyContract from "../../src/tui/cockpit/keys.js";
import {
  COCKPIT_COLUMN_FLOOR,
  COCKPIT_ROW_FLOOR,
  planFrame,
  SIDEBAR_COLUMN_FLOOR,
} from "../../src/tui/cockpit/layout.js";
import {
  deriveRunCockpitData,
  deriveRunViewRows,
  runKeyColumns,
  RunCockpitFrame,
  type RunCockpitData,
} from "../../src/tui/cockpit/run-cockpit.js";
import { ownedFailures, runOwned } from "../helpers/owned-process.js";
import { KEYS_LEDGER_TESTS, resolveForkCap } from "../../vitest.config.js";

const SURFACE_DECLARED_BRANCH_MODULES = [
  "src/tui/cockpit/keys.ts",
  "src/tui/cockpit/live.ts",
  "src/tui/cockpit/components.tsx",
  "src/tui/cockpit/capture.ts",
  "src/tui/cockpit/run-cockpit.tsx",
] as const;

type SurfaceBranchModule = typeof SURFACE_DECLARED_BRANCH_MODULES[number];
type LedgerTestFile =
  | "tests/cockpit/keys.test.ts"
  | "tests/cockpit/live.test.ts"
  | "tests/cockpit/views.test.ts"
  | "tests/cockpit/components.test.ts";

type BranchLedgerEntry = {
  readonly branch: string;
  readonly module: SurfaceBranchModule;
  readonly testFile: LedgerTestFile;
  readonly testTitle: string;
  readonly breakProduction: (source: string) => string;
};

const KEYS_TEST = "tests/cockpit/keys.test.ts" as const;
const LIVE_TEST = "tests/cockpit/live.test.ts" as const;
const VIEWS_TEST = "tests/cockpit/views.test.ts" as const;
const COMPONENTS_TEST = "tests/cockpit/components.test.ts" as const;
const KEY_HANDLERS_TITLE =
  "test: each advertised key of the run surface changes observable state when it is sent";
const WIDTH_ADVERTISEMENT_TITLE =
  "test: a key that cannot act at a supported width is not advertised at that width, and a key advertised at a supported width changes observable state in that exact context";
const NARROWEST_WIDTH_TITLE =
  "test: at the narrowest supported width every advertised key's effect is visible in the drawn frame";
const DRAWN_TAB_WORD_TITLE =
  "test: the drawn keybar names the tab the Tab key will draw, so the surface's own switch is advertised by its action rather than by a frozen word";
const SURFACE_ROUND_TRIP_TITLE =
  "test: tabbing away and back returns each tab to the state it was left in, so the surface's switch carries each tab's own state across the round trip";
const LIVE_PROMPT_EDIT_TITLE =
  "test: two characters typed into the filter prompt before any redraw both land in the query in order, driven through the live surface";
const NUMBER_JUMP_TITLE =
  "test: entering the selected view's rows with enter or the right arrow and backing out with escape or the left arrow returns focus to the sidebar with the same view selected, and each number key jumps straight to its view";
const PROMPT_TRANSITIONS_TITLE =
  "the filter prompt's edit, delete, apply and cancel bindings each execute their registered production transition";
const CAPTURE_BOUNDARY_TITLE =
  "the capture boundary sends an interactive TTY through the frame renderer and every non-interactive surface through the plain renderer";
const FRAME_DETAIL_TITLE =
  "a selected production journal row opens through the frame's detail branch";

function replaceProductionBranch(
  source: string,
  before: string,
  after: string,
  occurrence = 0,
): string {
  const offsets: number[] = [];
  let cursor = 0;
  while (cursor <= source.length) {
    const offset = source.indexOf(before, cursor);
    if (offset < 0) break;
    offsets.push(offset);
    cursor = offset + before.length;
  }
  const offset = offsets[occurrence];
  if (offset === undefined) {
    throw new Error(
      `production branch anchor ${JSON.stringify(before)} occurrence ${occurrence} is absent`,
    );
  }
  return source.slice(0, offset) + after + source.slice(offset + before.length);
}

const BRANCH_LEDGER = [
  {
    branch: "run key handler: rail movement",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: KEY_HANDLERS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "railSelection: moveRunViewSelection(state.railSelection, delta),",
      "railSelection: state.railSelection,",
    ),
  },
  {
    branch: "run key handler: rail open",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: KEY_HANDLERS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "if (railFocused(state, columns)) return openView(state, state.railSelection);",
      "if (railFocused(state, columns)) return state;",
    ),
  },
  {
    branch: "run key handler: a hidden rail leaves the arrow the views themselves",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: NARROWEST_WIDTH_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "      if (!runSideRailVisible(columns) && state.activeView === \"run\") {",
      "      if (false && !runSideRailVisible(columns) && state.activeView === \"run\") {",
    ),
  },
  {
    branch: "run key handler: back out of a view the rail's width hides",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: WIDTH_ADVERTISEMENT_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "      if (state.tab === \"watch\" && !runSideRailVisible(columns)) {",
      "      if (state.tab === \"watch\" && false && !runSideRailVisible(columns)) {",
    ),
  },
  {
    branch: "run key handler: back to the sidebar",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: "test: following that is on before a jump to another view and back is still on after the return",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "      return { ...state, panel: SIDEBAR_PANEL };",
      "      return state;",
    ),
  },
  {
    branch: "run key handler: tab switch",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: KEY_HANDLERS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  return { ...state, tab: state.tab === \"watch\" ? \"setup\" : \"watch\" };",
      "  return state;",
    ),
  },
  {
    branch: "run key projection: the tab key's word is the tab it draws",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: DRAWN_TAB_WORD_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "\n        ?? binding.destination?.(context.interaction)",
      "",
    ),
  },
  {
    branch: "run key handler: a digit pressed on the sections tab lands on its view",
    module: "src/tui/cockpit/keys.ts",
    testFile: VIEWS_TEST,
    testTitle: NUMBER_JUMP_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "    return state.tab === \"setup\" ? { ...jumped, tab: \"watch\" } : jumped;",
      "    return jumped;",
    ),
  },
  {
    branch: "run surface: the waiting tab comes forward with its own state",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: SURFACE_ROUND_TRIP_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "      interaction: { ...surface.stashed, tab: next.tab },",
      "      interaction: { ...surface.interaction, tab: next.tab },",
    ),
  },
  {
    branch: "live delivery: every key reaches the one surface dispatcher",
    module: "src/tui/cockpit/live.ts",
    testFile: LIVE_TEST,
    testTitle: LIVE_PROMPT_EDIT_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "      const next = dispatchRunSurfaceKey(",
      "      if (current.interaction.filterPrompt) return current;\n      const next = dispatchRunSurfaceKey(",
    ),
  },
  {
    branch: "run key handler: help",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: KEY_HANDLERS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "apply: (state) => ({ ...state, help: !state.help }),",
      "apply: (state) => state,",
      0,
    ),
  },
  {
    branch: "run key handler: quit",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: KEY_HANDLERS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "apply: (state) => ({ ...state, quit: true }),",
      "apply: (state) => state,",
      0,
    ),
  },
  {
    branch: "run key handler: follow",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: "test: following that is on before a jump to another view and back is still on after the return",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "        ? { ...state, follow: !state.follow }\n        : state,",
      "        ? state\n        : state,",
    ),
  },
  {
    branch: "run key handler: open filter prompt",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: "test: after every advertised key that acts on the selected row is sent to an empty view, the interaction state equals what it was before, field by field, and every other advertised key sent to that empty view still does its own job",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "        : { ...state, filterPrompt: true, filterQuery: \"\" },",
      "        : state,",
    ),
  },
  {
    branch: "run key handler: view jump",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: "test: after every advertised key that acts on the selected row is sent to an empty view, the interaction state equals what it was before, field by field, and every other advertised key sent to that empty view still does its own job",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "    const jumped = openView(state, RUN_VIEWS_INDEX[view.id]);",
      "    const jumped = state;",
    ),
  },
  {
    branch: "filter prompt handler: edit",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: PROMPT_TRANSITIONS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "filterQuery: state.filterQuery + input,",
      "filterQuery: state.filterQuery,",
    ),
  },
  {
    branch: "filter prompt handler: delete",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: PROMPT_TRANSITIONS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "filterQuery: [...state.filterQuery].slice(0, -1).join(\"\"),",
      "filterQuery: state.filterQuery,",
    ),
  },
  {
    branch: "filter prompt handler: apply",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: PROMPT_TRANSITIONS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "apply: (state) => ({ ...state, filterPrompt: false }),",
      "apply: (state) => state,",
    ),
  },
  {
    branch: "filter prompt handler: cancel",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: PROMPT_TRANSITIONS_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "apply: (state) => ({ ...state, filterPrompt: false, filterQuery: \"\" }),",
      "apply: (state) => state,",
    ),
  },
  {
    branch: "run key projection: contextual availability",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: WIDTH_ADVERTISEMENT_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "    .filter((binding) => binding.available?.(context) ?? true)",
      "    .filter(() => true)",
    ),
  },
  {
    branch: "run interaction reconciliation: retained selection",
    module: "src/tui/cockpit/keys.ts",
    testFile: KEYS_TEST,
    testTitle: "test: the selected row is still the same row after a change that removes a row above it, after one that adds a row above it, and after one that reorders without changing the count",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  const selection = state.selection !== null && available.has(state.selection)\n    ? state.selection\n    : null;",
      "  const selection = null;",
    ),
  },
  {
    branch: "live delivery: transitions read current state",
    module: "src/tui/cockpit/live.ts",
    testFile: LIVE_TEST,
    testTitle: "test: two back-to-back moves delivered before any redraw advance the selection twice, driven through the live surface rather than a helper that waits between keys",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "    const next = apply(surface);",
      "    const next = apply({ ...surface, interaction: initialRunInteractionState() });",
    ),
  },
  {
    branch: "live delivery: refresh installs refreshed data",
    module: "src/tui/cockpit/live.ts",
    testFile: LIVE_TEST,
    testTitle: "test: the refresh-first ordering is proved by a delivery seam that applies the refresh to the live state before the key, so an arm that only touches the disk while both inputs run in one turn makes the assertion fail",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "          data: refreshed,",
      "          data: current.data,",
    ),
  },
  {
    branch: "capture: interactive versus plain boundary",
    module: "src/tui/cockpit/capture.ts",
    testFile: KEYS_TEST,
    testTitle: CAPTURE_BOUNDARY_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  if (!interactive || options.output.isTTY !== true || ci || layout.renderer === \"plain\") {",
      "  if (false && (!interactive || options.output.isTTY !== true || ci || layout.renderer === \"plain\")) {",
    ),
  },
  {
    branch: "capture: plain run projection",
    module: "src/tui/cockpit/capture.ts",
    testFile: KEYS_TEST,
    testTitle: "test: every surface advertises exactly the roster a substituted projection returns, including entries no live binding defines and entries wider than the terminal, so a surface that filters, amends, bypasses or clips the projection makes the assertion fail",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "runKeyProjection({",
      "projectRunKeyEntries({",
    ),
  },
  {
    branch: "components: content-weighted column allocation",
    module: "src/tui/cockpit/components.tsx",
    testFile: COMPONENTS_TEST,
    testTitle: "test: in a two-column band the column whose longest line is longer is given more columns than its sibling rather than an equal share",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  const preferred = content.map((column) =>\n    longestBandLine(column) + chromeColumns\n  );",
      "  const preferred = content.map(() => minimumReadableColumns);",
    ),
  },
  {
    branch: "components: focused panel treatment",
    module: "src/tui/cockpit/components.tsx",
    testFile: COMPONENTS_TEST,
    testTitle: "test: a focused panel is distinguishable from an unfocused one by both its border treatment and a title marker, and remains distinguishable when colour is disabled",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "borderStyle={focused ? \"double\" : \"round\"}",
      "borderStyle=\"round\"",
    ),
  },
  {
    branch: "components: active state glyph",
    module: "src/tui/cockpit/components.tsx",
    testFile: COMPONENTS_TEST,
    testTitle: "test: no component renders a bracket toggle, and active and inactive states use the established glyph vocabulary",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "glyph: GLYPHS.toggleActive,",
      "glyph: GLYPHS.toggleInactive,",
    ),
  },
  {
    branch: "components: empty sparkline bucket",
    module: "src/tui/cockpit/components.tsx",
    testFile: COMPONENTS_TEST,
    testTitle: "test: an empty bucket renders as a gap rather than as a zero-height bar indistinguishable from a low one",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "if (sample === null) return <Text key={`gap:${index}`}> </Text>;",
      "if (sample === null) return <Text key={`gap:${index}`}>{SPARKLINE_GLYPHS[0]}</Text>;",
    ),
  },
  {
    branch: "components: width-safe key roster wrapping",
    module: "src/tui/cockpit/components.tsx",
    testFile: KEYS_TEST,
    testTitle: "test: at every supported width down to the floor the drawn interactive advertisement parses back to exactly the projected roster, with nothing clipped by the drawing of it",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  if (stringWidth(formatted) <= width) return [formatted];",
      "  return [formatted];",
    ),
  },
  {
    branch: "frame: genuinely empty view",
    module: "src/tui/cockpit/run-cockpit.tsx",
    testFile: KEYS_TEST,
    testTitle: "test: only the journal view draws journal rows, and a view whose own derivation produces nothing draws its genuinely empty state rather than borrowed rows",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  if (rows.length === 0) {",
      "  if (false && rows.length === 0) {",
    ),
  },
  {
    branch: "frame: opened row detail",
    module: "src/tui/cockpit/run-cockpit.tsx",
    testFile: KEYS_TEST,
    testTitle: FRAME_DETAIL_TITLE,
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  if (opened !== undefined) {",
      "  if (opened !== undefined && interaction.opened === \"__broken_detail__\") {",
    ),
  },
  {
    branch: "frame: overview help overlay",
    module: "src/tui/cockpit/run-cockpit.tsx",
    testFile: KEYS_TEST,
    testTitle: "test: the help overlay drawn at the narrowest supported width and the shortest supported height together contains every advertised entry and stays within the terminal",
    breakProduction: (source) => replaceProductionBranch(
      replaceProductionBranch(
        source,
        "  if (interaction?.help === true) {",
        "  if (false && interaction?.help === true) {",
      ),
      "  if (interaction?.help === true) {",
      "  if (false && interaction?.help === true) {",
    ),
  },
  {
    branch: "frame: active view selects its own panel",
    module: "src/tui/cockpit/run-cockpit.tsx",
    testFile: KEYS_TEST,
    testTitle: "test: only the journal view draws journal rows, and a view whose own derivation produces nothing draws its genuinely empty state rather than borrowed rows",
    breakProduction: (source) => replaceProductionBranch(
      source,
      ": activeView === \"run\"",
      ": activeView !== \"run\"",
    ),
  },
  {
    branch: "frame: selection-following row window",
    module: "src/tui/cockpit/run-cockpit.tsx",
    testFile: KEYS_TEST,
    testTitle: "test: the window that follows the selection lives on the surface that carries the selection, asserted by selecting past the screen there and observing the window move in the drawn frame",
    breakProduction: (source) => replaceProductionBranch(
      source,
      "  const offset = selectedIndex < limit\n    ? 0\n    : selectedIndex - limit + 1;",
      "  const offset = 0;",
    ),
  },
] as const satisfies readonly BranchLedgerEntry[];

// OBS-1141: local ≈2 s/entry (≈70 s / 35); the public 2-core runner blew a flat 180 s (>5 s/entry), and in
// December 2026 its macOS runners took 495 to 784 s for the whole ledger, 22 s/entry (queue row 664). So 40 s/entry plus 60 s for the sandbox, and it grows with the ledger.
const BRANCH_LEDGER_LEAF_TIMEOUT_MS = BRANCH_LEDGER.length * 40_000 + 60_000;

const PROJECT_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VITEST_BIN = join(PROJECT_ROOT, "node_modules", "vitest", "vitest.mjs");

type NamedTestResult = {
  readonly status: number | null;
  readonly output: string;
};

// SHARED CONVENTION (v2.7.8): the whole scripts/ directory — the production config's globalSetup (the suite
// lease hook), its shard sequencer and every later config dependency — copied and digested like src/
const SANDBOX_DIRECTORIES = ["src", "tests", "fixtures", "scripts"] as const;
const SANDBOX_FILES = ["package.json", "tsconfig.json", "vitest.config.ts"] as const;

function makeBranchSandbox(): string {
  const sandbox = mkdtempSync(join(tmpdir(), "tickmarkr-branch-ledger-"));
  for (const directory of SANDBOX_DIRECTORIES) {
    cpSync(join(PROJECT_ROOT, directory), join(sandbox, directory), { recursive: true });
  }
  for (const file of SANDBOX_FILES) {
    copyFileSync(join(PROJECT_ROOT, file), join(sandbox, file));
  }
  symlinkSync(join(PROJECT_ROOT, "node_modules"), join(sandbox, "node_modules"), "dir");
  return sandbox;
}

/** sha256 over every path and byte a ledger sandbox copied from the project (node_modules is a shared link). */
function sandboxRevision(sandbox: string): string {
  const files = [
    ...SANDBOX_DIRECTORIES.flatMap((directory) =>
      readdirSync(join(sandbox, directory), { recursive: true, withFileTypes: true })
        .filter((dirent) => dirent.isFile())
        .map((dirent) => relative(sandbox, join(dirent.parentPath, dirent.name)))),
    ...SANDBOX_FILES,
  ].sort();
  const hash = createHash("sha256");
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(sandbox, file))).update("\0");
  return hash.digest("hex");
}

/**
 * NOTES' CLOSED LEDGER ACCOUNTING (v2.29.0 suite-4 T3): owned ledger child starts, their wall time and the
 * assertion-body time the children themselves report (vitest's per-test durations in each child's JSON report),
 * counted apart from the validated control-only batch children (whose only executed test is their control) and the
 * missing-title entry proofs those batches gave. Any other child that executes no test is unclassified and rejected.
 * The standalone bounded cases use counters of their own.
 */
const newLedgerCounts = () => ({ starts: 0, ms: 0, bodyMs: 0, controlOnlyBatches: 0, missingTitleProofs: 0, unclassified: 0 });
type LedgerCounts = ReturnType<typeof newLedgerCounts>;
const LEDGER_CHILDREN: LedgerCounts = newLedgerCounts();

/** The fork cap every ledger child runs under, and the one this process's own vitest config resolved. */
const INNER_FORK_CAP = 1;
const OUTER_FORK_CAP = resolveForkCap(process.env.VITEST_MAX_FORKS);

/** What one named ledger run selects: a test title in a test file, labelled by the branch it proves. */
type NamedLedgerTest = Pick<BranchLedgerEntry, "branch" | "testTitle"> & { readonly testFile: string };

async function runNamedLedgerTest(
  sandbox: string,
  entry: NamedLedgerTest,
  counts = LEDGER_CHILDREN,
): Promise<NamedTestResult> {
  return runLedgerChild(sandbox, entry.testFile, [entry.testTitle], entry.branch, counts);
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

type ReportAssertion = {
  readonly title?: string;
  readonly status?: string;
  readonly duration?: unknown;
  readonly meta?: Record<string, unknown>;
};
type ReportFile = { readonly name?: string; readonly message?: string; readonly assertionResults: readonly ReportAssertion[] };

/** A child's JSON report files; a missing, unreadable or malformed report throws rather than reading as empty. */
function readChildReport(report: string, label: string): readonly ReportFile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(report, "utf8"));
  } catch (error) {
    throw new Error(`${label}: child wrote no readable JSON report (${error instanceof Error ? error.message : String(error)})`);
  }
  const files = (parsed as { testResults?: unknown } | null)?.testResults;
  if (!Array.isArray(files)) throw new Error(`${label}: child JSON report carries no testResults`);
  for (const file of files as ({ assertionResults?: unknown } | null)[]) {
    if (!Array.isArray(file?.assertionResults)) throw new Error(`${label}: child JSON report file carries no assertionResults`);
  }
  return files as ReportFile[];
}

const executedAssertions = (files: readonly ReportFile[]) =>
  files.flatMap((file) => file.assertionResults.filter((assertion) => assertion.status === "passed" || assertion.status === "failed"));

/**
 * The assertion-body milliseconds a child's report records for the tests it executed, or null when it executed
 * none. An executed test without a duration fails the measurement rather than counting as zero body time.
 */
function reportedBodyMs(files: readonly ReportFile[], label: string): number | null {
  const executed = executedAssertions(files);
  let bodyMs = 0;
  for (const assertion of executed) {
    if (typeof assertion.duration !== "number" || !Number.isFinite(assertion.duration)) {
      throw new Error(`${label}: executed test ${JSON.stringify(assertion.title)} reported no duration`);
    }
    bodyMs += assertion.duration;
  }
  return executed.length === 0 ? null : bodyMs;
}

type LedgerChildResult = NamedTestResult & {
  /** The child's fresh private report, or why it has none (a batch classifies that itself). */
  readonly files?: readonly ReportFile[];
  readonly reportError?: string;
};

async function runLedgerChild(
  sandbox: string,
  testFile: string,
  titles: readonly string[],
  label: string,
  counts = LEDGER_CHILDREN,
  kind: "named" | "batch" = "named",
): Promise<LedgerChildResult> {
  const nonce = randomUUID();
  const report = join(sandbox, `.ledger-report-${nonce}.json`);
  // a private report: no earlier run can have left these bytes
  if (existsSync(report)) throw new Error(`${label}: report path ${report} already exists`);
  const started = performance.now();
  try {
    // OBS-1167 / D-478 add.1: the nested runner is an owned subprocess — at its bound (or on any exit) its
    // whole tree, fork workers included, is torn down and awaited, and a runner that outlives it is red.
    const run = await runOwned(process.execPath, [
      VITEST_BIN,
      "run",
      testFile,
      "--configLoader",
      "runner",
      "--reporter=verbose",
      "--reporter=json",
      `--outputFile.json=${report}`,
      "-t",
      titles.length === 1 && kind === "named" ? titles[0]! : `(?:${titles.map(escapeRegExp).join("|")})`,
    ], {
      cwd: sandbox,
      ms: 45_000 * titles.length,
      env: {
        ...process.env,
        // OBS-886 (the OBS-854 precedent): every nested run is a whole vitest process whose fork pool pre-spawns
        // min(cpus-1, maxForks) workers; one ledger entry at a time inside a PARALLEL fork ran ≈60 s and starved
        // the worker↔host birpc window (post-summary "Timeout calling onTaskUpdate" with every test green).
        // The entries are awaited serially, so one fork per child costs nothing and ends the storm.
        VITEST_MAX_FORKS: String(INNER_FORK_CAP),
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        // a named child never inherits a benchmark invocation's schedule or record path
        TICKMARKR_KEYS_LEDGER_SCHEDULE: undefined,
        TICKMARKR_KEYS_LEDGER_RECORD: undefined,
        TICKMARKR_CI_RECORD: undefined,
        TICKMARKR_CI_COVERAGE_BLOB: undefined,
        TICKMARKR_TEST_NONCE: nonce,
        TICKMARKR_TEST_REPORT: report,
      },
    });
    if (run.pid === undefined) throw new Error(`${label}: named child did not start\n${run.err}`);
    counts.starts += 1;
    counts.ms += performance.now() - started;
    if (run.why === "expired") throw new Error(`${label}: named test exceeded ${45 * titles.length} seconds`);
    const owned = ownedFailures(run, label);
    if (owned.length > 0) throw new Error(owned.join("; "));
    const output = run.out + run.err;
    let files: readonly ReportFile[];
    try {
      files = readChildReport(report, label);
    } catch (error) {
      if (kind === "named") throw error;
      return { status: run.exitCode, output, reportError: error instanceof Error ? error.message : String(error) };
    }
    const bodyMs = reportedBodyMs(files, label);
    if (bodyMs !== null) counts.bodyMs += bodyMs;
    else if (kind === "named") {
      counts.unclassified += 1;
      throw new Error(`${label}: unclassified zero-test child — it executed no test and is neither a validated control-only batch nor a missing-title proof`);
    }
    return { status: run.exitCode, output, files };
  } finally {
    rmSync(report, { force: true });
  }
}

const ledgerIdentity = (entry: Pick<NamedLedgerTest, "testFile" | "testTitle">) =>
  `${entry.testFile}\0${entry.testTitle}`;

/**
 * Proves each named test not yet in `passed` green ALONE, under the very `-t` selection its mutation run uses,
 * then records it. Titles proved together share one worker: a test could pass on state a sibling left behind,
 * and its mutation run alone would then fail whatever production does — evidence of nothing.
 */
async function proveBaselines(
  sandbox: string,
  entries: readonly NamedLedgerTest[],
  passed: Set<string>,
  counts = LEDGER_CHILDREN,
): Promise<void> {
  for (const entry of entries) {
    if (passed.has(ledgerIdentity(entry))) continue;
    assertNamedTestPassed(entry, await runNamedLedgerTest(sandbox, entry, counts));
    passed.add(ledgerIdentity(entry));
  }
}

/**
 * NOTES' CLOSED GROUPING KEY (v2.29.0 suite-4 T3, R107 item 2, R111): entries batch together only when they share the
 * named test file, its vitest project and the one configuration, with production unchanged; each distinct named title
 * is one registration deleted from that file (entries naming the same title share one deletion). Every ledger file
 * resolves to exactly one project of the one configuration, so no entry is left outside a group.
 */
const LEDGER_CONFIG = "vitest.config.ts";
type LedgerGroupEntry = Pick<NamedLedgerTest, "branch" | "testFile" | "testTitle">;
type LedgerGroup<E extends LedgerGroupEntry = LedgerGroupEntry> = {
  readonly key: string;
  readonly testFile: string;
  readonly project: string;
  readonly entries: readonly E[];
  readonly titles: readonly string[];
};
const ledgerProject = (testFile: string) => (KEYS_LEDGER_TESTS.includes(testFile) ? "keys-ledger" : "suite");

function groupLedgerEntries<E extends LedgerGroupEntry>(entries: readonly E[]): LedgerGroup<E>[] {
  const groups = new Map<string, { key: string; testFile: string; project: string; entries: E[]; titles: string[] }>();
  for (const entry of entries) {
    const project = ledgerProject(entry.testFile);
    const key = `${entry.testFile} | ${project} | ${LEDGER_CONFIG}`;
    const group = groups.get(key) ?? { key, testFile: entry.testFile, project, entries: [], titles: [] };
    groups.set(key, group);
    group.entries.push(entry);
    if (!group.titles.includes(entry.testTitle)) group.titles.push(entry.testTitle);
  }
  return [...groups.values()];
}

const LEDGER_GROUPS = groupLedgerEntries(BRANCH_LEDGER);

type BatchVerdict = {
  /** Why the batch child proves nothing at all, apart from any entry. */
  readonly batchError?: string;
  /** Entries whose exact title executed nothing beside a control that ran: their missing-title proofs. */
  readonly rejected: readonly string[];
  /** Entries whose named title still executed: each reds alone. */
  readonly red: readonly string[];
  /** True when the control was the only test the child executed. */
  readonly controlOnly: boolean;
};

type BatchExpectation = Pick<LedgerGroup, "testFile" | "project" | "entries" | "titles"> & {
  readonly sandbox: string;
  readonly nonce: string;
  readonly controlTitle: string;
};

const BATCH_CONTROL_TITLE = "keys ledger batch control";

/**
 * A batch counts only from its fresh private report of one successfully collected expected file in which the control
 * executed, passed and marked this batch's nonce and expected project. An entry is rejected (proved) only when its exact
 * title executed nothing; a title still executing reds that entry alone. A missing report, a collection failure, a
 * wrong file, a missing or foreign control, or an executed test outside the batch reds the batch apart from any entry.
 */
function classifyBatch(child: LedgerChildResult, expected: BatchExpectation): BatchVerdict {
  const none = (batchError: string): BatchVerdict => ({ batchError, rejected: [], red: [], controlOnly: false });
  if (!child.files) return none(`no fresh report: ${child.reportError}`);
  if (child.files.length !== 1) return none(`report names ${child.files.length} files, not ${expected.testFile} alone`);
  const file = child.files[0]!;
  const sameFile = (a: string, b: string) => {
    try {
      return realpathSync(a) === realpathSync(b);
    } catch {
      return false;
    }
  };
  if (!file.name || !sameFile(file.name, join(expected.sandbox, expected.testFile))) {
    return none(`wrong file reported: ${file.name}`);
  }
  if (file.message) return none(`collection failed: ${file.message}`);
  const controls = file.assertionResults.filter((assertion) => assertion.title === expected.controlTitle);
  if (controls.length !== 1 || controls[0]!.status !== "passed") return none("the control did not execute and pass");
  const mark = controls[0]!.meta?.keysLedgerBatch as { nonce?: unknown; project?: unknown } | undefined;
  if (mark?.nonce !== expected.nonce) return none("the control's report is not this batch's");
  if (mark.project !== expected.project) return none(`the control ran in project ${String(mark.project)}, expected ${expected.project}`);
  const others = executedAssertions([file]).filter((assertion) => assertion.title !== expected.controlTitle);
  const stray = others.filter((assertion) => !expected.titles.includes(assertion.title ?? ""));
  if (stray.length > 0) return none(`executed a test outside the batch: ${stray.map((assertion) => assertion.title).join(", ")}`);
  const ran = new Set(others.map((assertion) => assertion.title));
  return {
    rejected: expected.entries.filter((entry) => !ran.has(entry.testTitle)).map((entry) => entry.branch),
    red: expected.entries.filter((entry) => ran.has(entry.testTitle))
      .map((entry) => `${entry.branch}: named test ${JSON.stringify(entry.testTitle)} still executed after its deletion`),
    controlOnly: others.length === 0,
  };
}

/**
 * One real child for a group: production unchanged, every grouped title deleted (deleteTitles narrows that only to
 * prove a title left in place) and one control test added to the batched copy; the test bytes are restored after.
 */
async function runMissingTitleBatch(
  sandbox: string,
  group: LedgerGroup,
  { counts = LEDGER_CHILDREN, deleteTitles = group.titles }: { counts?: LedgerCounts; deleteTitles?: readonly string[] } = {},
): Promise<BatchVerdict> {
  const testPath = join(sandbox, group.testFile);
  const original = readFileSync(testPath, "utf8");
  const nonce = randomUUID();
  const controlTitle = `${BATCH_CONTROL_TITLE} ${nonce}`;
  let batched = original;
  for (const title of deleteTitles) batched = deleteNamedTest(batched, group.testFile, title);
  batched += `\ntest(${JSON.stringify(controlTitle)}, ({ task }) => {\n`
    + `  task.meta.keysLedgerBatch = { nonce: ${JSON.stringify(nonce)}, project: task.file.projectName ?? null };\n});\n`;
  let child: LedgerChildResult;
  writeFileSync(testPath, batched);
  try {
    child = await runLedgerChild(sandbox, group.testFile, [...group.titles, controlTitle], `batch ${group.key}`, counts, "batch");
  } finally {
    writeFileSync(testPath, original);
  }
  const verdict = classifyBatch(child, { ...group, sandbox, nonce, controlTitle });
  if (verdict.batchError === undefined) {
    if (verdict.controlOnly) counts.controlOnlyBatches += 1;
    counts.missingTitleProofs += verdict.rejected.length;
  }
  return verdict;
}

/** The ledger's use of a batch: every grouped entry proved, or a throw naming the batch or each entry that reds. */
function requireBatch(group: LedgerGroup, verdict: BatchVerdict): readonly string[] {
  if (verdict.batchError !== undefined) throw new Error(`${group.key}: batch proves nothing: ${verdict.batchError}`);
  if (verdict.red.length > 0) throw new Error(`${group.key}: ${verdict.red.join("; ")}`);
  return verdict.rejected;
}

/**
 * A sandbox-only test file whose second test asserts nothing about production and passes only after the first
 * has run in the same worker: the shape a baseline proved beside its siblings would wrongly accept.
 */
const SHARED_STATE_FIXTURE = "tests/cockpit/ledger-shared-state.test.ts";
const SHARED_STATE_INIT_TITLE = "shared state fixture initializer sets the flag";
const SHARED_STATE_DEPENDENT_TITLE = "shared state fixture assertion reads only the flag";
const SHARED_STATE_FIXTURE_SOURCE = [
  'import { expect, test } from "vitest";',
  "let initialized = false;",
  `test(${JSON.stringify(SHARED_STATE_INIT_TITLE)}, () => { initialized = true; });`,
  `test(${JSON.stringify(SHARED_STATE_DEPENDENT_TITLE)}, () => { expect(initialized).toBe(true); });`,
  "",
].join("\n");

/**
 * The before schedule: TICKMARKR_KEYS_LEDGER_SCHEDULE=per-case runs the complete workload the way the cases ran
 * before positive results were shared — each case proves its own baselines, deduplicated only within that case.
 * The after schedule, "shared", proves each distinct baseline once for every case. Nothing else differs: both run
 * every proof of every case (LEDGER_CASES) in that case's own callback-scoped sandbox, and both prove every
 * baseline alone (proveBaselines). Only the paired benchmark's labelled invocation selects per-case, so the
 * ordinary run never pays for it, and its child count is measured there, never assumed.
 */
const LEDGER_SCHEDULE: "shared" | "per-case" =
  process.env.TICKMARKR_KEYS_LEDGER_SCHEDULE === "per-case" ? "per-case" : "shared";

/**
 * The cases of the complete ledger, in order, each in a sandbox of its own in both schedules — the boundaries the
 * serialized case, the two sweeps and the construction-only arm always had, plus the next case proved alone.
 */
const LEDGER_CASES = ["serialized", "broken sweep", "construction-only", "missing-test sweep", "next alone"] as const;
type LedgerCase = typeof LEDGER_CASES[number];

const ABSENT_TEST_TITLE = "__absent named test__";

type CompleteLedgerRecord = {
  readonly schedule: typeof LEDGER_SCHEDULE;
  /** sandboxRevision of every case sandbox — each must equal the first for a positive result to carry over. */
  readonly revision: string;
  readonly outerForkCap: number;
  readonly innerForkCap: number;
  /** The callback-scoped sandboxes opened, one per case, in the order the cases ran. */
  readonly sandboxes: readonly LedgerCase[];
  readonly baselines: ReadonlySet<string>;
  readonly broken: readonly string[];
  readonly missingTest: readonly string[];
  /**
   * Every mutation proof, labelled by its case, after which every ledger module and test file was byte-identical
   * to its case sandbox's intact bytes — so it also lists which mutation proofs each case ran.
   */
  readonly restored: readonly string[];
  readonly constructionOnlyRejected: boolean;
  /** A named test that passes only after another selected test was rejected at its baseline. */
  readonly sharedStateRejected: boolean;
  readonly grownBudgetPassed: boolean;
  readonly next: { readonly branch: string; readonly afterPredecessor: string; readonly alone: string };
  readonly childStarts: number;
  /** The validated batch children, labelled by case and grouping key, in the order they ran. */
  readonly batches: readonly string[];
  readonly controlOnlyBatches: number;
  readonly missingTitleProofs: number;
  readonly unclassifiedChildren: number;
  readonly setupMs: number;
  readonly childTotalMs: number;
  readonly bodyMs: number;
};

let completeLedger: Promise<CompleteLedgerRecord> | undefined;

/**
 * The complete compared workload — every ledger child this file starts, auxiliary proofs included — proved
 * once per process and shared by every case that asserts it, each case in its own sandbox: the serialized case
 * (the first entry's broken-production and missing-test proofs and the grown-ledger budget); the broken sweep
 * (per entry a broken-production proof: its named test must fail); the construction-only arm and the
 * shared-state baseline rejection; the missing-test sweep (per entry a deleted named test must NOT satisfy the
 * proof, then a proof that throws after breaking production); and the case after a predecessor re-proved alone.
 * Every mutation is followed by a byte comparison of every ledger module and test file. Any skipped or vacuous
 * proof throws, failing every awaiting case.
 */
function proveCompleteLedger(): Promise<CompleteLedgerRecord> {
  completeLedger ??= (async () => {
    const from = { ...LEDGER_CHILDREN };
    const shared = LEDGER_SCHEDULE === "shared";
    const ledgerPaths = [...new Set(BRANCH_LEDGER.flatMap((entry) => [entry.module, entry.testFile]))];
    let setupMs = 0;
    let revision: string | undefined;
    const sandboxes: LedgerCase[] = [];
    const restored: string[] = [];
    // Setup is the sandbox copy, its revision and teardown; a sandbox whose bytes differ from the first case's
    // cannot inherit a positive result proved elsewhere, so it fails the ledger rather than being trusted.
    const inCase = async (
      name: LedgerCase,
      run: (sandbox: string, expectRestored: (mutation: string) => void) => Promise<void>,
    ) => {
      let mark = performance.now();
      await withBranchSandbox(async (sandbox) => {
        const own = sandboxRevision(sandbox);
        revision ??= own;
        if (own !== revision) throw new Error(`${name}: sandbox bytes differ from the first case's sandbox`);
        const read = () => ledgerPaths.map((path) => readFileSync(join(sandbox, path), "utf8"));
        const intact = read();
        sandboxes.push(name);
        setupMs += performance.now() - mark;
        await run(sandbox, (mutation) => {
          const current = read();
          const changed = ledgerPaths.filter((_, index) => current[index] !== intact[index]);
          if (changed.length > 0) throw new Error(`${name}: ${mutation}: bytes not restored in ${changed.join(", ")}`);
          restored.push(`${name}: ${mutation}`);
        });
        mark = performance.now();
      });
      setupMs += performance.now() - mark;
    };
    const provedBaselines = new Set<string>();
    const caseSets: Set<string>[] = [];
    // shared: one positive-result set for every case; per-case: each case proves its own baselines
    const casePassed = () => {
      if (shared) return provedBaselines;
      const passed = new Set<string>();
      caseSets.push(passed);
      return passed;
    };
    const broken: string[] = [];
    const missingTest: string[] = [];
    const batches: string[] = [];
    let constructionOnlyRejected = false;
    let sharedStateRejected = false;
    let grownBudgetPassed = false;
    const first = BRANCH_LEDGER[0];
    const nextIndex = BRANCH_LEDGER.findIndex((entry, index) => index > 0
      && entry.module !== BRANCH_LEDGER[index - 1]!.module
      && entry.testFile !== BRANCH_LEDGER[index - 1]!.testFile);
    if (nextIndex < 0) throw new Error("no ledger case follows a predecessor on another module and test file");
    const next = BRANCH_LEDGER[nextIndex]!;
    let afterPredecessor = "not run";
    let alone = "not run";

    await inCase("serialized", async (sandbox, expectRestored) => {
      const passed = casePassed();
      // This runs the named baseline, breaks the production arm, and requires that named test to fail.
      await proveLedgerEntry(sandbox, first, passed, { proof: "compare" });
      expectRestored(`${first.branch}: passing mutation`);
      // Removing the same test must then invalidate that evidence, not silently satisfy it: a batch of this entry
      // alone, beside a control that ran, rejects it.
      const firstGroup = groupLedgerEntries([first])[0]!;
      expect(await runMissingTitleBatch(sandbox, firstGroup)).toEqual({ rejected: [first.branch], red: [], controlOnly: true });
      batches.push(`serialized: ${firstGroup.key}`);
      expectRestored(`${first.branch}: deleted-title mutation`);
      // Grow the real ledger in the sandbox, then collect its actual test registrations again.
      // A flat timeout equal to today's formula must fail after this size perturbation.
      const testPath = join(sandbox, KEYS_TEST);
      const source = readFileSync(testPath, "utf8");
      const grown = source.replace("const BRANCH_LEDGER = [", "const ORIGINAL_BRANCH_LEDGER = [")
        .replace("// OBS-1141: local", "const BRANCH_LEDGER = [...ORIGINAL_BRANCH_LEDGER, ORIGINAL_BRANCH_LEDGER[0]];\n\n// OBS-1141: local");
      expect(grown).not.toBe(source);
      writeFileSync(testPath, grown);
      try {
        const budgetEntry = { ...first, testTitle: "ledger sweep budgets follow the runtime ledger size" };
        assertNamedTestPassed(budgetEntry, await runNamedLedgerTest(sandbox, budgetEntry));
      } finally {
        writeFileSync(testPath, source);
      }
      grownBudgetPassed = true;
      expectRestored("grown ledger budget");
    });

    await inCase("broken sweep", async (sandbox, expectRestored) => {
      const passed = casePassed();
      for (const [index, entry] of BRANCH_LEDGER.entries()) {
        await proveLedgerEntry(sandbox, entry, passed, { proof: "in-process" });
        broken.push(entry.branch);
        if (index === nextIndex) afterPredecessor = "passed";
        expectRestored(`${entry.branch}: passing mutation`);
      }
    });

    await inCase("construction-only", async (sandbox, expectRestored) => {
      const constructionOnly: BranchLedgerEntry = {
        ...first,
        branch: "test-owned construction-only arm",
        breakProduction: (source) => source,
      };
      await expect(proveLedgerEntry(sandbox, constructionOnly, casePassed()))
        .rejects.toThrow(/did not change production module/u);
      constructionOnlyRejected = true;
      expectRestored("construction-only arm");

      // Selected together the dependent test passes; the ledger's baseline proof must still reject it, because
      // alone — as its mutation run would select it — it fails whatever production does.
      const fixturePath = join(sandbox, SHARED_STATE_FIXTURE);
      writeFileSync(fixturePath, SHARED_STATE_FIXTURE_SOURCE);
      try {
        const together = await runLedgerChild(
          sandbox,
          SHARED_STATE_FIXTURE,
          [SHARED_STATE_INIT_TITLE, SHARED_STATE_DEPENDENT_TITLE],
          "shared-state fixture together",
        );
        if (together.status !== 0 || !/Tests\s+2 passed\b/u.test(stripAnsi(together.output))) {
          throw new Error(`shared-state fixture did not pass with its initializer selected\n${together.output}`);
        }
        const initializer = { branch: "shared-state initializer", testFile: SHARED_STATE_FIXTURE, testTitle: SHARED_STATE_INIT_TITLE };
        const dependent = { ...initializer, branch: "production-independent shared-state assertion", testTitle: SHARED_STATE_DEPENDENT_TITLE };
        await expect(proveBaselines(sandbox, [initializer, dependent], new Set()))
          .rejects.toThrow(/production-independent shared-state assertion: named baseline test did not execute and pass/u);
      } finally {
        rmSync(fixturePath, { force: true });
      }
      sharedStateRejected = true;
    });

    await inCase("missing-test sweep", async (sandbox, expectRestored) => {
      const passed = casePassed();
      const rejected = new Set<string>();
      // one real child per group of the closed grouping key; each entry keeps its green-alone baseline
      for (const group of LEDGER_GROUPS) {
        await proveBaselines(sandbox, group.entries, passed);
        for (const branch of requireBatch(group, await runMissingTitleBatch(sandbox, group))) rejected.add(branch);
        batches.push(`missing-test sweep: ${group.key}`);
        for (const entry of group.entries) {
          expectRestored(`${entry.branch}: deleted-title mutation`);
          // Production is broken, then the proof throws before any child starts; its finally must restore both.
          const absent = { ...entry, testTitle: ABSENT_TEST_TITLE };
          await expect(proveLedgerEntry(sandbox, absent, new Set([ledgerIdentity(absent)]), { deleteNamedTest: true }))
            .rejects.toThrow(/named test is absent/u);
          expectRestored(`${entry.branch}: throwing mutation`);
        }
      }
      missingTest.push(...BRANCH_LEDGER.map((entry) => entry.branch).filter((branch) => rejected.has(branch)));
    });

    // alone in both schedules: a fresh sandbox and no positive result carried in from any other case
    await inCase("next alone", async (sandbox) => {
      alone = await proveLedgerEntry(sandbox, next, new Set()).then(
        () => "passed",
        (error: unknown) => `rejected: ${String(error).split("\n")[0]}`,
      );
    });

    const record: CompleteLedgerRecord = {
      schedule: LEDGER_SCHEDULE,
      revision: revision!,
      outerForkCap: OUTER_FORK_CAP,
      innerForkCap: INNER_FORK_CAP,
      sandboxes,
      baselines: new Set([...provedBaselines, ...caseSets.flatMap((passed) => [...passed])]),
      broken,
      missingTest,
      restored,
      constructionOnlyRejected,
      sharedStateRejected,
      grownBudgetPassed,
      next: { branch: next.branch, afterPredecessor, alone },
      childStarts: LEDGER_CHILDREN.starts - from.starts,
      batches,
      controlOnlyBatches: LEDGER_CHILDREN.controlOnlyBatches - from.controlOnlyBatches,
      missingTitleProofs: LEDGER_CHILDREN.missingTitleProofs - from.missingTitleProofs,
      unclassifiedChildren: LEDGER_CHILDREN.unclassified - from.unclassified,
      setupMs,
      childTotalMs: LEDGER_CHILDREN.ms - from.ms,
      bodyMs: LEDGER_CHILDREN.bodyMs - from.bodyMs,
    };
    console.info(`keys ledger measurement ${JSON.stringify({
      schedule: record.schedule,
      outerForkCap: record.outerForkCap,
      innerForkCap: record.innerForkCap,
      sandboxes: record.sandboxes.length,
      childStarts: record.childStarts,
      controlOnlyBatches: record.controlOnlyBatches,
      missingTitleProofs: record.missingTitleProofs,
      setupMs: Math.round(record.setupMs),
      childTotalMs: Math.round(record.childTotalMs),
      bodyMs: Math.round(record.bodyMs),
    })}`);
    return record;
  })();
  return completeLedger;
}

/** Every mutation proof the complete ledger must restore bytes after, by case, in the order it makes them. */
const EXPECTED_RESTORED = [
  ...["passing", "deleted-title"].map((kind) => `serialized: ${BRANCH_LEDGER[0].branch}: ${kind} mutation`),
  "serialized: grown ledger budget",
  ...BRANCH_LEDGER.map((entry) => `broken sweep: ${entry.branch}: passing mutation`),
  "construction-only: construction-only arm",
  ...LEDGER_GROUPS.flatMap((group) => group.entries.flatMap((entry) =>
    ["deleted-title", "throwing"].map((kind) => `missing-test sweep: ${entry.branch}: ${kind} mutation`))),
];

/** One validated batch per group of the missing-test sweep, after the serialized case's batch of the first entry. */
const EXPECTED_BATCHES = [
  `serialized: ${groupLedgerEntries([BRANCH_LEDGER[0]])[0]!.key}`,
  ...LEDGER_GROUPS.map((group) => `missing-test sweep: ${group.key}`),
];

function expectedLedgerChildStarts(schedule: typeof LEDGER_SCHEDULE): number {
  const namedBaselines = new Set(BRANCH_LEDGER.map(ledgerIdentity)).size;
  const baselines = schedule === "shared" ? namedBaselines : 2 * namedBaselines + 2;
  const brokenChildren = BRANCH_LEDGER.filter((entry) => !freshKeysDiagnostic(entry)).length;
  // One batch per group; serialized broken/batched/grown, shared-state together/initializer/dependent, next alone
  // (baseline and broken).
  return baselines + brokenChildren + LEDGER_GROUPS.length + 8;
}

/** What one labelled benchmark invocation writes: its schedule's complete-ledger record as plain JSON. */
type LedgerMeasurement = Omit<CompleteLedgerRecord, "baselines" | "next"> & {
  readonly baselines: readonly string[];
  readonly nextAlone: string;
  /** Every ledger child the invocation's process started, counted apart from the record's own window. */
  readonly processChildStarts: number;
};

const ledgerMeasurement = ({ baselines, next, ...ledger }: CompleteLedgerRecord): LedgerMeasurement => ({
  ...ledger,
  baselines: [...baselines].sort(),
  nextAlone: next.alone,
  processChildStarts: LEDGER_CHILDREN.starts,
});

/** The capacity the paired benchmark measures both schedules at. */
const PAIRED_OUTER_FORK_CAP = 3;

/** Every reason one invocation's measurement cannot stand for its schedule's complete ledger at paired capacity. */
function measurementProblems(value: unknown, schedule: LedgerMeasurement["schedule"]): string[] {
  if (typeof value !== "object" || value === null) return [`${schedule}: measurement absent`];
  const m = value as Partial<LedgerMeasurement>;
  const problems: string[] = [];
  const fail = (what: string) => problems.push(`${schedule}: ${what}`);
  const same = (actual: unknown, expected: readonly string[]) => Array.isArray(actual)
    && actual.length === expected.length && actual.every((item, index) => item === expected[index]);
  const branches = BRANCH_LEDGER.map((entry) => entry.branch);
  if (m.schedule !== schedule) fail(`labelled ${JSON.stringify(m.schedule)}`);
  if (typeof m.revision !== "string" || m.revision.length === 0) fail("no revision");
  for (const key of [
    "outerForkCap", "innerForkCap", "childStarts", "processChildStarts", "controlOnlyBatches", "missingTitleProofs",
    "unclassifiedChildren", "setupMs", "childTotalMs", "bodyMs",
  ] as const) {
    if (typeof m[key] !== "number" || !Number.isFinite(m[key])) fail(`no ${key}`);
  }
  if (m.outerForkCap !== PAIRED_OUTER_FORK_CAP || m.innerForkCap !== INNER_FORK_CAP) {
    fail(`ran at outer cap ${m.outerForkCap} / inner cap ${m.innerForkCap}`);
  }
  // the same cases in the same callback-scoped sandboxes and the same mutation proofs in each, for either schedule
  if (!same(m.sandboxes, LEDGER_CASES)) fail("case sandboxes differ from the per-case boundaries");
  if (!same(m.baselines, [...new Set(BRANCH_LEDGER.map(ledgerIdentity))].sort())) fail("baseline proofs incomplete");
  if (!same(m.broken, branches)) fail("broken-production proofs incomplete");
  if (!same(m.missingTest, branches)) fail("missing-test proofs incomplete");
  if (!same(m.restored, EXPECTED_RESTORED)) fail("restoration proofs incomplete");
  if (m.constructionOnlyRejected !== true) fail("construction-only arm not rejected");
  if (m.sharedStateRejected !== true) fail("shared-state baseline not rejected");
  if (m.grownBudgetPassed !== true) fail("grown ledger budget not proved");
  if (m.nextAlone !== "passed") fail(`next case alone ${JSON.stringify(m.nextAlone)}`);
  // NOTES' closed ledger accounting: one validated control-only batch per group and one missing-title proof per entry
  if (!same(m.batches, EXPECTED_BATCHES)) fail("validated batches incomplete: one per group expected");
  if (m.controlOnlyBatches !== EXPECTED_BATCHES.length) fail("a validated batch was not control-only");
  if (m.missingTitleProofs !== BRANCH_LEDGER.length + 1) fail("missing-title proofs incomplete: one per ledger entry expected");
  if (m.unclassifiedChildren !== 0) fail("a child outside the batches executed no test (unclassified)");
  if (m.childStarts !== m.processChildStarts) fail("children started outside the recorded ledger");
  return problems;
}

/**
 * Both labelled invocations measured, each running the complete proof workload in the per-case sandboxes at paired
 * capacity, on one revision, and the shared count strictly below the per-case one — or a throw naming every
 * reason it is not. Only the positive-result scope differs between them, so the fall is that sharing's saving.
 */
function compareLedgerPair(before: unknown, after: unknown): { before: LedgerMeasurement; after: LedgerMeasurement } {
  const problems = [...measurementProblems(before, "per-case"), ...measurementProblems(after, "shared")];
  if (problems.length === 0) {
    const [perCase, shared] = [before, after] as LedgerMeasurement[];
    if (perCase!.revision !== shared!.revision) problems.push("the invocations measured different revisions");
    if (shared!.childStarts >= perCase!.childStarts) {
      problems.push(`shared started ${shared!.childStarts} children, not fewer than per-case's ${perCase!.childStarts}`);
    }
  }
  if (problems.length > 0) throw new Error(`keys ledger paired benchmark rejected: ${problems.join("; ")}`);
  return { before: before as LedgerMeasurement, after: after as LedgerMeasurement };
}

/** Set only on a paired benchmark invocation: where it writes its measurement. */
const LEDGER_RECORD_PATH = process.env.TICKMARKR_KEYS_LEDGER_RECORD || undefined;
const BENCHMARK_INVOCATION_TITLE = "keys ledger benchmark invocation writes its schedule measurement";
const BENCHMARK_INVOCATION_TIMEOUT_MS = 2 * BRANCH_LEDGER_LEAF_TIMEOUT_MS;

/**
 * One labelled invocation of this file, in a sandbox of its own (a lease-free copy of the same bytes), that runs
 * only the invocation leaf at the paired outer cap; its measurement, or undefined when it wrote none.
 */
async function runBenchmarkInvocation(schedule: LedgerMeasurement["schedule"]): Promise<{ measured: unknown; ms: number }> {
  let measured: unknown;
  let ms = 0;
  await withBranchSandbox(async (sandbox) => {
    const nonce = randomUUID();
    const record = join(sandbox, `.keys-ledger-${schedule}-${nonce}.json`);
    const started = performance.now();
    const run = await runOwned(process.execPath, [
      VITEST_BIN, "run", KEYS_TEST, "--configLoader", "runner", "-t", escapeRegExp(BENCHMARK_INVOCATION_TITLE),
    ], {
      cwd: sandbox,
      ms: BENCHMARK_INVOCATION_TIMEOUT_MS + 60_000,
      env: {
        ...process.env,
        VITEST_MAX_FORKS: String(PAIRED_OUTER_FORK_CAP),
        TICKMARKR_KEYS_LEDGER_SCHEDULE: schedule,
        TICKMARKR_KEYS_LEDGER_RECORD: record,
        TICKMARKR_KEYS_LEDGER_BENCHMARK: undefined,
        TICKMARKR_CI_RECORD: undefined,
        TICKMARKR_CI_COVERAGE_BLOB: undefined,
        TICKMARKR_TEST_NONCE: nonce,
        TICKMARKR_TEST_REPORT: record,
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      },
    });
    ms = performance.now() - started;
    if (run.why === "expired") throw new Error(`${schedule} benchmark invocation exceeded its bound`);
    const owned = ownedFailures(run, `${schedule} benchmark invocation`);
    if (owned.length > 0) throw new Error(owned.join("; "));
    if (run.exitCode !== 0) throw new Error(`${schedule} benchmark invocation exited ${run.exitCode}\n${run.out}${run.err}`);
    try {
      measured = JSON.parse(readFileSync(record, "utf8"));
    } catch {
      measured = undefined;
    }
  });
  return { measured, ms };
}

function assertNamedTestPassed(entry: Pick<NamedLedgerTest, "branch" | "testTitle">, result: NamedTestResult): void {
  const output = stripAnsi(result.output);
  if (
    result.status !== 0
    || !output.includes(entry.testTitle)
    || !/Tests\s+1 passed\b/u.test(output)
  ) {
    throw new Error(
      `${entry.branch}: named baseline test did not execute and pass\n${output}`,
    );
  }
}

function assertNamedTestFailed(entry: BranchLedgerEntry, result: NamedTestResult): void {
  const output = stripAnsi(result.output);
  if (
    result.status === 0
    || !output.includes(entry.testTitle)
    || !/Tests\s+1 failed\b/u.test(output)
  ) {
    throw new Error(
      `${entry.branch}: named test did not execute and fail against its broken production branch\n${output}`,
    );
  }
}

function deleteNamedTest(source: string, fileName: string, title: string): string {
  const sourceFile = createSourceFile(
    fileName,
    source,
    ScriptTarget.Latest,
    true,
    ScriptKind.TS,
  );
  let statement: ExpressionStatement | undefined;
  const visit = (node: Node): void => {
    if (
      isExpressionStatement(node)
      && isCallExpression(node.expression)
      && isIdentifier(node.expression.expression)
      && node.expression.expression.text === "test"
      && isStringLiteral(node.expression.arguments[0])
      && node.expression.arguments[0].text === title
    ) {
      if (statement !== undefined) {
        throw new Error(`named test is registered more than once: ${title}`);
      }
      statement = node;
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  if (statement === undefined) throw new Error(`named test is absent: ${title}`);
  return source.slice(0, statement.getFullStart()) + source.slice(statement.getEnd());
}

// Each dropped broken-sweep child witness has its own expected failure in the named body.
// The missing-name proofs still collect the edited test in a child.
const FRESH_KEYS_FAILURES = new Map([
  ["run key handler: rail movement", "Down moves the rail selection"],
  ["run key handler: rail open", "Enter opens the selected view"],
  ["run key handler: tab switch", "Tab brings the setup tab forward"],
  ["run key handler: help", "Question mark toggles help"],
  ["run key handler: quit", "Q requests quit"],
]);

function freshKeysDiagnostic(entry: BranchLedgerEntry): string | undefined {
  if (entry.module !== "src/tui/cockpit/keys.ts" || entry.testFile !== KEYS_TEST || entry.testTitle !== KEY_HANDLERS_TITLE) return;
  return FRESH_KEYS_FAILURES.get(entry.branch);
}

type LoadedKeys = typeof keyContract & { ledgerLoadNonce?: string };
const importKeys = (path: string): Promise<LoadedKeys> => import(/* @vite-ignore */ path);

async function runFreshNamedKeysTest(sandbox: string, entry: BranchLedgerEntry, load = importKeys): Promise<void> {
  if (!freshKeysDiagnostic(entry)) throw new Error(`no in-process named test for ${entry.branch}`);
  const modulePath = join(sandbox, entry.module);
  const nonce = randomUUID();
  // Keep relative imports beside the original. A unique module id also bypasses Vite's transform cache.
  const source = readFileSync(modulePath, "utf8");
  const path = join(sandbox, "src/tui/cockpit", `keys-ledger-${nonce}.ts`);
  writeFileSync(path, `${source}\nexport const ledgerLoadNonce = ${JSON.stringify(nonce)};\n`, { flag: "wx" });
  try {
    const keys = await load(path);
    if (keys.ledgerLoadNonce !== nonce) throw new Error(`${entry.branch}: refused stale keys module before running "${entry.testTitle}"`);
    await namedAdvertisedKeysTest(keys);
  } finally {
    rmSync(path, { force: true });
  }
}

async function proveLedgerEntry(
  sandbox: string,
  entry: BranchLedgerEntry,
  passed: Set<string>,
  options: {
    readonly deleteNamedTest?: boolean;
    readonly proof?: "in-process" | "compare";
    readonly counts?: typeof LEDGER_CHILDREN;
  } = {},
): Promise<void> {
  await proveBaselines(sandbox, [entry], passed, options.counts);

  const modulePath = join(sandbox, entry.module);
  const originalProduction = readFileSync(modulePath, "utf8");
  const brokenProduction = entry.breakProduction(originalProduction);
  if (brokenProduction === originalProduction) {
    throw new Error(`${entry.branch}: broken arm did not change production module ${entry.module}`);
  }

  const testPath = join(sandbox, entry.testFile);
  const originalTest = readFileSync(testPath, "utf8");
  const diagnostic = freshKeysDiagnostic(entry);
  if (options.proof === "compare") await runFreshNamedKeysTest(sandbox, entry);
  writeFileSync(modulePath, brokenProduction);
  try {
    if (options.deleteNamedTest === true) {
      writeFileSync(
        testPath,
        deleteNamedTest(originalTest, entry.testFile, entry.testTitle),
      );
    }
    if (diagnostic && options.proof) {
      await expect(runFreshNamedKeysTest(sandbox, entry)).rejects.toMatchObject({
        name: "AssertionError",
        message: expect.stringContaining(diagnostic),
      });
      if (options.proof === "in-process") return;
    }
    const child = await runNamedLedgerTest(sandbox, entry, options.counts);
    assertNamedTestFailed(entry, child);
    if (options.proof === "compare") expect(child.output).toContain(diagnostic);
  } finally {
    writeFileSync(modulePath, originalProduction);
    writeFileSync(testPath, originalTest);
  }
}

async function withBranchSandbox(
  run: (sandbox: string) => Promise<void>,
): Promise<void> {
  const sandbox = makeBranchSandbox();
  try {
    await run(sandbox);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const stripAnsi = (value: string) =>
  value.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

async function renderComponent(node: ReactNode, columns = 120): Promise<string> {
  const output = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
    rows: number;
  };
  output.isTTY = true;
  output.columns = columns;
  output.rows = 40;

  const writes: string[] = [];
  const write = output.write.bind(output);
  output.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return Reflect.apply(write, output, [chunk, ...args]) as boolean;
  }) as typeof output.write;

  let painted!: () => void;
  const firstPaint = new Promise<void>((resolve) => {
    painted = resolve;
  });
  const app = render(node, {
    stdout: output as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    onRender: painted,
  });
  await firstPaint;
  const frame = stripAnsi(writes.at(-1) ?? "");
  app.unmount();
  return frame;
}

const drawRunKeybar = () =>
  renderComponent(createElement(KeyRoster, {
    entries: keybarEntries(RUN_KEY_BINDINGS),
    width: 120,
  }));

/** The run data the behaviour frames are drawn from: the healthy demo capture. */
const RUN_DATA: RunCockpitData = (() => {
  const captures = loadDemoCaptures();
  const healthy = captures.journals.find((journal) =>
    journal.fileName === "run-20260724-231138.journal.jsonl"
  );
  if (!healthy) throw new Error("healthy cockpit capture is missing");
  return deriveRunCockpitData(healthy, "0.0.0-test");
})();

/** The frame the live surface paints under an interaction state. */
const drawRunFrame = (interaction?: RunInteractionState) =>
  renderComponent(createElement(RunCockpitFrame, {
    data: RUN_DATA,
    columns: 140,
    rows: 40,
    interaction,
  }), 140);

type ProjectedEntry = { readonly key: string; readonly label: string };
type ProjectionContext = {
  readonly interaction: RunInteractionState;
  readonly columns: number;
};
type RunKeyProjection = (context: ProjectionContext) => readonly ProjectedEntry[];
type T13KeyContract = {
  readonly RUN_INPUT_BINDINGS: readonly RunKeyBinding[];
  readonly RUN_FILTER_PROMPT_BINDINGS: readonly RunKeyBinding[];
  readonly formatKeybarEntries: (entries: readonly ProjectedEntry[]) => string;
  readonly projectRunKeyEntries: (
    context: ProjectionContext,
    bindings?: readonly RunKeyBinding[],
  ) => readonly ProjectedEntry[];
  readonly runPanelFocusOrder: (columns: number) => readonly ("CONTENT" | "VIEWS")[];
  readonly runSideRailVisible: (columns: number) => boolean;
};
type T13ComponentContract = {
  readonly keyRosterLines: (
    entries: readonly ProjectedEntry[],
    columns: number,
  ) => readonly string[];
};

function t13Keys(): T13KeyContract {
  const contract = keyContract as unknown as Partial<T13KeyContract>;
  expect(typeof contract.projectRunKeyEntries).toBe("function");
  expect(typeof contract.formatKeybarEntries).toBe("function");
  expect(typeof contract.runPanelFocusOrder).toBe("function");
  expect(typeof contract.runSideRailVisible).toBe("function");
  expect(Array.isArray(contract.RUN_FILTER_PROMPT_BINDINGS)).toBe(true);
  return contract as T13KeyContract;
}

function t13Components(): T13ComponentContract {
  const contract = cockpitComponents as unknown as Partial<T13ComponentContract>;
  expect(typeof contract.keyRosterLines).toBe("function");
  return contract as T13ComponentContract;
}

/** The rows the frame supplies to the projection, supplied the same way here. */
function frameRowIds(interaction: RunInteractionState): readonly string[] {
  return selectableRunViewRowIds(
    interaction.activeView,
    deriveRunViewRows(RUN_DATA, interaction.activeView, interaction.filterQuery)
      .map((row) => row.id),
  );
}

function renderRunContext(
  interaction: RunInteractionState,
  columns: number,
  rows: number,
  keyProjection?: RunKeyProjection,
  data: RunCockpitData = RUN_DATA,
): Promise<string> {
  const props = { data, columns, rows, interaction, keyProjection };
  return renderComponent(
    createElement(
      RunCockpitFrame as unknown as (props: typeof props) => ReactNode,
      props,
    ),
    columns,
  );
}

function memoryStream(isTTY: boolean, columns: number, rows: number) {
  const output = new PassThrough() as PassThrough & {
    isTTY: boolean;
    columns: number;
    rows: number;
    writes: string[];
  };
  output.isTTY = isTTY;
  output.columns = columns;
  output.rows = rows;
  output.writes = [];
  const write = output.write.bind(output);
  output.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    output.writes.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return Reflect.apply(write, output, [chunk, ...args]) as boolean;
  }) as typeof output.write;
  return output;
}

function frameLines(frame: string): string[] {
  return stripAnsi(frame).trimEnd().split("\n");
}

function drawnRosterLines(
  frame: string,
  entries: readonly ProjectedEntry[],
): readonly string[] {
  const firstEntry = entries[0];
  if (firstEntry === undefined) return [];
  const start = frameLines(frame).findLastIndex((line) =>
    line.startsWith(`${firstEntry.key} `)
  );
  if (start < 0) return [];
  return frameLines(frame).slice(start);
}

function parseDrawnRoster(lines: readonly string[]): string {
  return lines.map((line, index) => {
    if (index === 0) return line;
    if (!line.startsWith(BAND_CONTINUATION_PREFIX)) {
      throw new Error(`roster continuation lacks marker: ${JSON.stringify(line)}`);
    }
    return line.slice(BAND_CONTINUATION_PREFIX.length);
  }).join("");
}

function drawnKeysRailLines(frame: string): readonly string[] {
  const lines = frameLines(frame);
  const titleRow = lines.findIndex((line) => line.includes("│ KEYS "));
  if (titleRow < 0) return [];
  const right = lines[titleRow]!.lastIndexOf("│");
  const left = lines[titleRow]!.lastIndexOf("│", right - 1);
  const body: string[] = [];
  for (const line of lines.slice(titleRow + 1)) {
    if (line[left] !== "│" || line[right] !== "│") break;
    body.push(line.slice(left + 2, right - 1).trimEnd());
  }
  while (body.at(-1) === "") body.pop();
  return body;
}

/** The key events a terminal sends, one per advertised key. */
const EVENTS = {
  moveDown: { input: "", key: { downArrow: true } },
  moveUp: { input: "", key: { upArrow: true } },
  // Ink preserves carriage return as input because "return" is not in its
  // non-alphanumeric key list; prompt matchers must handle this live shape.
  open: { input: "\r", key: { return: true } },
  back: { input: "", key: { leftArrow: true } },
  panel: { input: "", key: { tab: true } },
  help: { input: "?", key: {} },
  quit: { input: "q", key: {} },
  follow: { input: "f", key: {} },
  filter: { input: "/", key: {} },
} as const satisfies Record<string, RunKeyEvent>;

function mustResolve(
  bindings: readonly RunKeyBinding[],
  event: RunKeyEvent,
  resolve = resolveRunKeyBinding,
): RunKeyBinding {
  const binding = resolve(bindings, event);
  if (binding === undefined) {
    throw new Error(`no registered handler owns ${JSON.stringify(event)}`);
  }
  return binding;
}

/**
 * The behaviour contract, written against the keys the run surface advertises
 * — a fixed expectation, not a walk over whatever the registry happens to
 * hold. Each advertised key must be owned by a handler and must produce the
 * change its own label promises in the context that owns it: rail movement and
 * opening, view back-navigation, two-way focus, global view jumps, the passive
 * overview's follow state, and filtering only after a list view is open.
 */
async function expectEveryAdvertisedKeyBehaves(
  bindings: readonly RunKeyBinding[],
  keys = keyContract,
): Promise<void> {
  const initial = keys.initialRunInteractionState();
  const handler = (event: RunKeyEvent) => mustResolve(bindings, event, keys.resolveRunKeyBinding);
  const initialFrame = await drawRunFrame(initial);

  // The pinned appearance: the initial state paints exactly the frame that
  // carries no interaction state at all.
  expect(initialFrame).toBe(await drawRunFrame());

  const move = handler(EVENTS.moveDown);
  expect(move.label).toBe("Move");
  const railFocused = { ...initial, panel: 1 };
  const moved = move.apply(railFocused, EVENTS.moveDown);
  expect(moved.railSelection, "Down moves the rail selection").toBe(1);
  const movedFrame = await drawRunFrame(moved);
  expect(movedFrame).toContain(`${GLYPHS.pointer} Tasks`);
  const movedUp = move.apply(moved, EVENTS.moveUp);
  expect(movedUp.railSelection).toBe(0);
  expect(await drawRunFrame(movedUp)).toBe(await drawRunFrame(railFocused));

  const open = handler(EVENTS.open);
  expect(open.label).toBe("Open");
  const opened = open.apply(moved, EVENTS.open);
  expect(opened.activeView, "Enter opens the selected view").toBe("tasks");
  const openedFrame = await drawRunFrame(opened);
  expect(openedFrame).not.toBe(movedFrame);
  expect(openedFrame).toContain(`${GLYPHS.pointer} TASKS`);
  expect(openedFrame).not.toContain("PROGRESS");

  const back = handler(EVENTS.back);
  expect(back.label).toBe("Back");
  const returned = back.apply(opened, EVENTS.back);
  // Backing out of a view returns focus to the sidebar holding it, with that
  // same view still selected there.
  expect(returned.activeView).toBe("tasks");
  expect(returned.railSelection).toBe(1);
  const returnedFrame = await drawRunFrame(returned);
  expect(returnedFrame).not.toBe(openedFrame);
  expect(returnedFrame).toContain(`${GLYPHS.pointer} VIEWS`);
  expect(returnedFrame).toContain(`${GLYPHS.pointer} Tasks`);
  expect(returnedFrame).not.toContain(`${GLYPHS.pointer} TASKS`);

  const panel = handler(EVENTS.panel);
  const tabbed = panel.apply(opened, EVENTS.panel);
  expect(tabbed.tab, "Tab brings the setup tab forward").toBe("setup");
  const tabbedFrame = await drawRunFrame(tabbed);
  expect(tabbedFrame).not.toBe(openedFrame);
  expect(tabbedFrame).toContain("SECTIONS");
  expect(tabbedFrame).not.toContain(`${GLYPHS.pointer} TASKS`);
  expect(await drawRunFrame(panel.apply(tabbed, EVENTS.panel))).toBe(openedFrame);

  const help = handler(EVENTS.help);
  expect(help.label).toBe("Help");
  const helping = help.apply(initial, EVENTS.help);
  expect(helping.help, "Question mark toggles help").toBe(!initial.help);
  const helpFrame = await drawRunFrame(helping);
  expect(helpFrame).not.toBe(initialFrame);
  expect(helpFrame).toContain("HELP");
  expect(await drawRunFrame(help.apply(helping, EVENTS.help))).toBe(initialFrame);

  const quit = handler(EVENTS.quit);
  expect(quit.label).toBe("Quit");
  const quitting = quit.apply(initial, EVENTS.quit);
  expect(quitting.quit, "Q requests quit").toBe(true);
  expect(await drawRunFrame(quitting)).toContain(
    `${GLYPHS.toggleActive} Quit requested`,
  );

  const follow = handler(EVENTS.follow);
  expect(follow.label).toBe("Follow");
  const following = follow.apply(initial, EVENTS.follow);
  expect(following.follow).toBe(!initial.follow);
  const followFrame = await drawRunFrame(following);
  expect(followFrame).not.toBe(initialFrame);
  // The status strip gains the brand's active-toggle glyph next to Follow.
  expect(followFrame).toContain(`${GLYPHS.toggleActive} Follow`);
  expect(initialFrame).not.toContain(`${GLYPHS.toggleActive} Follow`);
  expect(await drawRunFrame(follow.apply(following, EVENTS.follow)))
    .toBe(initialFrame);

  const filter = handler(EVENTS.filter);
  expect(filter.label).toBe("Filter");
  // The overview owns no list, so / is inert there.
  expect(filter.apply(initial, EVENTS.filter)).toBe(initial);
  const prompting = filter.apply(opened, EVENTS.filter);
  expect(prompting.filterPrompt).toBe(true);
  const promptFrame = await drawRunFrame(prompting);
  expect(promptFrame).not.toBe(openedFrame);

  // The prompt's own scope is not part of the roster under test here, so its
  // transitions are dispatched through the whole registry, as production does.
  const typed = keys.dispatchRunKey({ input: "x", key: {} }, prompting, keys.RUN_INPUT_BINDINGS)!;
  expect(typed.filterQuery).toBe("x");
  const cancelled = keys.dispatchRunKey(
    { input: "", key: { escape: true } },
    typed,
    keys.RUN_INPUT_BINDINGS,
  )!;
  expect(cancelled.filterQuery).toBe("");
  expect(await drawRunFrame(cancelled)).toBe(openedFrame);

}

async function namedAdvertisedKeysTest(keys: typeof keyContract): Promise<void> {
  // The keys the keybar advertises are exactly the keys under test here.
  expect(keys.keybarEntries(keys.RUN_KEY_BINDINGS).map((item) => item.key)).toEqual([
    "↑↓", "⏎", "←", "Tab", "?", "q", "f", "/",
  ]);
  await expectEveryAdvertisedKeyBehaves(keys.RUN_KEY_BINDINGS, keys);
}

describe("run surface keys", () => {
  test("test: the entries the keybar draws are derived from the registered handlers rather than from a list written beside them", async () => {
    const derived = keybarEntries(RUN_KEY_BINDINGS);

    // And the drawn keybar carries exactly the derived entries, in order.
    const expectedLine = derived
      .map((entry) => `${entry.key} ${entry.label}`)
      .join(" · ");
    expect(await drawRunKeybar()).toContain(expectedLine);
  });

  test("test: a key with no registered handler cannot appear in the keybar, asserted by removing a handler and observing the entry disappear", async () => {
    const drawn = await drawRunKeybar();
    expect(drawn).toContain("f Follow");

    const withoutFollow = RUN_KEY_BINDINGS.filter(
      (binding) => binding.key !== "f",
    );
    const entries = keybarEntries(withoutFollow);

    expect(entries).toHaveLength(RUN_KEY_BINDINGS.length - 1);
    expect(entries.some((entry) => entry.key === "f")).toBe(false);
    expect(entries.map((entry) => `${entry.key} ${entry.label}`).join(" · "))
      .not.toContain("f Follow");
    // The un-owned key no longer dispatches either.
    expect(dispatchRunKey(EVENTS.follow, initialRunInteractionState(), withoutFollow))
      .toBeUndefined();
  });

  test("test: each advertised key of the run surface changes observable state when it is sent", async () => {
    await namedAdvertisedKeysTest(keyContract);
  });

  test("test: removing a handler makes that key's behaviour assertion fail, so a key that stops working cannot pass", async () => {
    await expect(expectEveryAdvertisedKeyBehaves(RUN_KEY_BINDINGS))
      .resolves.toBeUndefined();

    const removed = RUN_KEY_BINDINGS.filter(
      (binding) => binding.label !== "Follow",
    );
    await expect(expectEveryAdvertisedKeyBehaves(removed)).rejects.toThrow();

    // A handler that is present but does nothing fails the same way.
    const dead: readonly RunKeyBinding[] = RUN_KEY_BINDINGS.map((binding) =>
      binding.label === "Follow"
        ? { ...binding, apply: (state: RunInteractionState) => state }
        : binding
    );
    await expect(expectEveryAdvertisedKeyBehaves(dead)).rejects.toThrow();
  });

  test("test: the keybar is projected from the live binding registry, so removing a handler removes its advertisement and every advertised key has a handler", async () => {
    const drawnKeys = async (
      interaction: RunInteractionState,
      bindings: readonly RunKeyBinding[] = RUN_INPUT_BINDINGS,
    ): Promise<readonly string[]> => {
      const entries = projectRunKeyEntries(
        { interaction, columns: 140, rowIds: frameRowIds(interaction) },
        bindings,
      );
      const frame = await renderRunContext(
        interaction,
        140,
        24,
        (context) => projectRunKeyEntries(context, bindings),
      );
      // What the keybar drew, parsed back out of the frame itself.
      expect(parseDrawnRoster(drawnRosterLines(frame, entries)))
        .toBe(formatKeybarEntries(entries));
      return entries.map((entry) => entry.key);
    };

    const gates: RunInteractionState = {
      ...initialRunInteractionState(),
      activeView: "gates",
      railSelection: 2,
    };
    const advertised = await drawnKeys(gates);
    expect(advertised).toContain("?");

    // Every advertised key is owned by a handler in the registry that produced
    // it — an advertisement with nothing behind it is not expressible.
    for (const key of advertised) {
      expect(
        RUN_INPUT_BINDINGS.some((binding) => binding.key === key),
        key,
      ).toBe(true);
    }

    // And the projection runs the other way too: in each of these contexts, a
    // key the keybar leaves out is a key nothing dispatches, and every key it
    // draws does dispatch. The advertisement is the whole roster of what acts.
    const contexts: readonly (readonly [string, RunInteractionState, number])[] = [
      ["gates", gates, 140],
      ["journal", { ...gates, activeView: "journal", railSelection: 3 }, 140],
      ["setup", openingRunInteractionState("setup"), 140],
      ["narrow", initialRunInteractionState(), COCKPIT_COLUMN_FLOOR],
    ];
    const eventsByKey: Readonly<Record<string, RunKeyEvent>> = {
      "↑↓": EVENTS.moveDown,
      "⏎": EVENTS.open,
      "←": EVENTS.back,
      Tab: EVENTS.panel,
      "?": EVENTS.help,
      q: EVENTS.quit,
      f: EVENTS.follow,
      "/": EVENTS.filter,
      "1–5": { input: "2", key: {} },
    };
    for (const [name, interaction, columns] of contexts) {
      const rowIds = frameRowIds(interaction);
      const keys = projectRunKeyEntries({ interaction, columns, rowIds })
        .map((entry) => entry.key);
      for (const [key, event] of Object.entries(eventsByKey)) {
        const dispatched = dispatchRunKey(
          event,
          interaction,
          RUN_INPUT_BINDINGS,
          rowIds,
          columns,
        );
        expect(dispatched !== undefined, `${name}: ${key}`).toBe(keys.includes(key));
      }
    }

    // And removing a handler removes its advertisement from the drawn keybar.
    const withoutHelp = RUN_INPUT_BINDINGS.filter((binding) => binding.key !== "?");
    expect(await drawnKeys(gates, withoutHelp)).not.toContain("?");
    // The removed key no longer dispatches either.
    expect(dispatchRunKey(EVENTS.help, gates, withoutHelp)).toBeUndefined();
  });

  test("test: a view with nothing to open does not advertise open, asserted on the drawn keybar in that view", async () => {
    // A view whose own derivation produces rows advertises the open key once a
    // row is selected; the same view with nothing to open does not.
    const gatesRows = deriveRunViewRows(RUN_DATA, "gates", "");
    expect(gatesRows.length).toBeGreaterThan(0);
    const withRow: RunInteractionState = {
      ...initialRunInteractionState(),
      activeView: "gates",
      railSelection: 2,
      selection: gatesRows[0]!.id,
    };
    const bare = productionJournalData([{ event: "one" }, { event: "two" }]);
    const rowless: RunInteractionState = {
      ...initialRunInteractionState(),
      activeView: "gates",
      railSelection: 2,
    };
    expect(deriveRunViewRows(bare, "gates", "")).toEqual([]);

    const keybarOf = async (
      interaction: RunInteractionState,
      data: RunCockpitData,
    ): Promise<string> => {
      const entries = projectRunKeyEntries({
        interaction,
        columns: 140,
        rowIds: selectableRunViewRowIds(
          interaction.activeView,
          deriveRunViewRows(data, interaction.activeView, interaction.filterQuery)
            .map((row) => row.id),
        ),
      });
      const frame = await renderRunContext(interaction, 140, 24, undefined, data);
      return parseDrawnRoster(drawnRosterLines(frame, entries));
    };

    expect(await keybarOf(withRow, RUN_DATA)).toContain("⏎ Open");
    expect(await keybarOf(rowless, bare)).not.toContain("⏎ Open");
    // The journal has rows and still opens nothing: it is a tail, not a list.
    expect(await keybarOf({
      ...initialRunInteractionState(),
      activeView: "journal",
      railSelection: 3,
    }, RUN_DATA)).not.toContain("⏎ Open");
  });

  test("test: the drawn keybar names the tab the Tab key will draw, so the surface's own switch is advertised by its action rather than by a frozen word", async () => {
    expect(await drawRunKeybar()).toContain(
      "↑↓ Move · ⏎ Open · ← Back · Tab Decisions · ? Help · q Quit · f Follow · / Filter",
    );

    // The promise is resolved against the live state, not frozen beside the
    // key: on the watch tab it names Decisions, on the Decisions tab it names
    // Watch — asserted on the roster slice the keybar band draws.
    const components = t13Components();
    const drawnFor = (tab: "watch" | "setup"): string => {
      const interaction = openingRunInteractionState(tab);
      const entries = projectRunKeyEntries({
        interaction,
        columns: 120,
        rowIds: frameRowIds(interaction),
      });
      return components.keyRosterLines(entries, 120).join("\n");
    };
    expect(drawnFor("watch")).toContain("Tab Decisions");
    expect(drawnFor("watch")).not.toContain("Tab Setup");
    expect(drawnFor("setup")).toContain("Tab Watch");
  });

  test("test: tabbing away and back returns each tab to the state it was left in, so the surface's switch carries each tab's own state across the round trip", () => {
    const surface = openingRunSurfaceState();
    // The rail owns focus on open, so the first arrow moves the watch tab's
    // view selection: the state the watch tab is left in.
    const left = dispatchRunSurfaceKey(EVENTS.moveDown, surface);
    expect(left?.interaction.railSelection).toBe(1);

    // Tab draws the tab that was waiting — with its own state, not watch's.
    const away = dispatchRunSurfaceKey(EVENTS.panel, left!);
    expect(away?.interaction.tab).toBe("setup");
    expect(away?.interaction.railSelection).toBe(0);

    // The setup tab is left with a mark of its own.
    const leftSetup = dispatchRunSurfaceKey(EVENTS.moveDown, away!);
    expect(leftSetup?.interaction.railSelection).toBe(1);

    // Tabbing back returns watch exactly as it was left, and setup likewise.
    const back = dispatchRunSurfaceKey(EVENTS.panel, leftSetup!);
    expect(back?.interaction.tab).toBe("watch");
    expect(back?.interaction.railSelection).toBe(1);
    const roundTrip = dispatchRunSurfaceKey(EVENTS.panel, back!);
    expect(roundTrip?.interaction.tab).toBe("setup");
    expect(roundTrip?.interaction.railSelection).toBe(1);
  });

  test("test: the keybar hint advertises Tab Decisions at every size the plan draws the hint", () => {
    // The surface opens on the watch tab, so the destination Tab promises is
    // the second tab, by its real name. The keybar band owns one row of the
    // plan at every frame size, and RunKeybar draws the roster's first
    // lossless slice there — so the slice is what the plan draws, and the
    // hint must be on it at every size, never the retired "Setup" word.
    const interaction = openingRunInteractionState("watch");
    const components = t13Components();
    let sizes = 0;
    for (let columns = 40; columns <= 220; columns += 1) {
      for (let rows = 14; rows <= 50; rows += 1) {
        const plan = planFrame({ columns, rows });
        if (plan.kind !== "frame") continue;
        expect(plan.rowSpans.keybar, `${columns}x${rows}`).toBe(1);
        sizes += 1;
        const entries = projectRunKeyEntries({
          interaction,
          columns,
          rowIds: frameRowIds(interaction),
        });
        const drawn = components.keyRosterLines(entries, columns)[0] ?? "";
        expect(drawn, `${columns}x${rows}`).toContain("Tab Decisions");
        expect(drawn, `${columns}x${rows}`).not.toContain("Tab Setup");
      }
    }
    expect(sizes).toBeGreaterThan(0);
  });

  test("test: the toggle glyphs the brand reserves are used wherever a key reports an on or off state, and bracket toggles appear nowhere", async () => {
    const reporters = RUN_KEY_BINDINGS.filter(
      (binding) => binding.report !== undefined,
    );
    // The run surface's on/off key is Follow, and it reports its state.
    expect(reporters.map((binding) => binding.label)).toEqual(["Follow"]);

    const initial = initialRunInteractionState();
    const reports: string[] = [];
    for (const binding of reporters) {
      const report = binding.report!;
      const off = report(initial);
      const on = report(binding.apply(initial, EVENTS.follow));
      expect(on).toContain(GLYPHS.toggleActive);
      expect(on).not.toContain(GLYPHS.toggleInactive);
      expect(off).toContain(GLYPHS.toggleInactive);
      expect(off).not.toContain(GLYPHS.toggleActive);
      reports.push(on, off);
    }

    // Bracket toggles are forbidden on every surface: reports, labels, the bar.
    const bracketToggle = /\[(?:x|X| |on|off)\]/;
    const surfaces = [
      await drawRunKeybar(),
      ...reports,
      ...RUN_KEY_BINDINGS.map((binding) => `${binding.key} ${binding.label}`),
    ];
    for (const surface of surfaces) {
      expect(surface).not.toMatch(bracketToggle);
      expect(surface).not.toContain("[");
    }
  });

  test("test: every committed frame is byte-identical after this task", async () => {
    // The bytes still committed are pinned directly; rendered run and colour
    // cases are absent until operator UAT, so rendering them is coverage.
    const framesDirectory = new URL("../fixtures/cockpit/frames/", import.meta.url);
    for (const frame of await regenerateGoldenFrames()) {
      const committed = readFileSync(
        new URL(frame.fixture, framesDirectory),
        "utf8",
      );
      expect(goldenFrameMatchesCommitted(frame, committed), frame.fixture)
        .toBe(true);
    }
    for (const frame of await regenerateColourFrames()) {
      expect(frame.emitted, frame.fixture).toBe(frame.output);
    }
  });

  test("test: the keys the non-interactive surface advertises are the keys the interactive one advertises, drawn from one registry rather than from a second list", async () => {
    const contract = t13Keys();
    const interaction = initialRunInteractionState();
    const columns = 140;
    const entries = contract.projectRunKeyEntries({ interaction, columns });
    const interactive = await renderRunContext(interaction, columns, 24);
    expect(drawnRosterLines(interactive, entries)).toEqual(
      t13Components().keyRosterLines(entries, columns),
    );

    const output = memoryStream(false, columns, 24);
    const emission = await captureCockpitOutput({
      cockpit: "run",
      output: output as unknown as NodeJS.WriteStream,
      binaryVersion: "0.0.0-test",
      columns,
      rows: 24,
      interactive: false,
      captures: loadDemoCaptures(),
    });
    expect(frameLines(emission.output).at(-1)).toBe(
      `keys ${contract.formatKeybarEntries(entries)}`,
    );
  });

  test("the capture boundary sends an interactive TTY through the frame renderer and every non-interactive surface through the plain renderer", async () => {
    const interactiveOutput = memoryStream(true, 140, 24);
    const interactive = await captureCockpitOutput({
      cockpit: "run",
      output: interactiveOutput as unknown as NodeJS.WriteStream,
      binaryVersion: "0.0.0-test",
      columns: 140,
      rows: 24,
      interactive: true,
      captures: loadDemoCaptures(),
      frameRenderer: async () => "FRAME BRANCH\n",
      plainRenderer: () => "PLAIN BRANCH\n",
    });
    expect(interactive).toEqual({ renderer: "frame", output: "FRAME BRANCH\n" });

    const plainOutput = memoryStream(false, 140, 24);
    const plain = await captureCockpitOutput({
      cockpit: "run",
      output: plainOutput as unknown as NodeJS.WriteStream,
      binaryVersion: "0.0.0-test",
      columns: 140,
      rows: 24,
      interactive: false,
      captures: loadDemoCaptures(),
      frameRenderer: async () => {
        throw new Error("the non-interactive branch mounted a frame");
      },
      plainRenderer: () => "PLAIN BRANCH\n",
    });
    expect(plain).toEqual({ renderer: "plain", output: "PLAIN BRANCH\n" });
  });

  test("test: removing a handler removes its advertisement from every surface that advertises it, including the non-interactive one and the prompt's own keys", async () => {
    const contract = t13Keys();
    const withoutHelp = contract.RUN_INPUT_BINDINGS.filter((binding) =>
      binding.key !== "?"
    );
    const projectWithoutHelp: RunKeyProjection = (context) =>
      contract.projectRunKeyEntries(context, withoutHelp);
    const interaction = initialRunInteractionState();
    const entries = projectWithoutHelp({ interaction, columns: 140 });
    const interactive = await renderRunContext(interaction, 140, 24, projectWithoutHelp);
    expect(entries.some((entry) => entry.key === "?")).toBe(false);
    expect(drawnRosterLines(interactive, entries)).toEqual(
      t13Components().keyRosterLines(entries, 140),
    );
    expect(interactive).not.toContain("? Help");

    const output = memoryStream(false, 140, 24);
    const emission = await captureCockpitOutput({
      cockpit: "run",
      output: output as unknown as NodeJS.WriteStream,
      binaryVersion: "0.0.0-test",
      columns: 140,
      rows: 24,
      interactive: false,
      captures: loadDemoCaptures(),
      ...({ runKeyProjection: projectWithoutHelp } as Record<string, unknown>),
    });
    expect(emission.output).not.toContain("? Help");

    const prompting = {
      ...interaction,
      activeView: "tasks" as const,
      filterPrompt: true,
    };
    const withoutEdit = contract.RUN_INPUT_BINDINGS.filter((binding) =>
      binding.key !== "text"
    );
    const projectWithoutEdit: RunKeyProjection = (context) =>
      contract.projectRunKeyEntries(context, withoutEdit);
    const promptEntries = contract.projectRunKeyEntries(
      { interaction: prompting, columns: 80 },
      withoutEdit,
    );
    expect(promptEntries.some((entry) => entry.key === "text")).toBe(false);
    const promptFrame = await renderRunContext(
      prompting,
      80,
      24,
      projectWithoutEdit,
    );
    expect(drawnRosterLines(promptFrame, promptEntries)).toEqual(
      t13Components().keyRosterLines(promptEntries, 80),
    );
    expect(promptFrame).not.toContain("text Edit");
    // With the edit handler removed, the character reaches nothing at all.
    expect(dispatchRunKey({ input: "x", key: {} }, prompting, withoutEdit))
      .toBeUndefined();
  });

  test("test: the view-jump keys the interactive surface advertises appear on the non-interactive surface too, so a reader of either learns the same interface", async () => {
    const contract = t13Keys();
    const interaction = initialRunInteractionState();
    const entries = contract.projectRunKeyEntries({ interaction, columns: 140 });
    expect(entries).toContainEqual({ key: "1–5", label: "Move" });
    const interactive = await renderRunContext(interaction, 140, 24);
    expect(interactive).toContain("1–5 Move");

    const output = memoryStream(false, 140, 24);
    const emission = await captureCockpitOutput({
      cockpit: "run",
      output: output as unknown as NodeJS.WriteStream,
      binaryVersion: "0.0.0-test",
      interactive: false,
      captures: loadDemoCaptures(),
    });
    expect(emission.output).toContain("1–5 Move");
  });

  test("test: every surface advertises exactly the roster a substituted projection returns, including entries no live binding defines and entries wider than the terminal, so a surface that filters, amends, bypasses or clips the projection makes the assertion fail", async () => {
    const contract = t13Keys();
    const sentinel = [
      { key: "Z", label: "Outside registry" },
      { key: "Ω", label: `wide-${"x".repeat(80)}` },
    ] as const;
    const substituted: RunKeyProjection = () => sentinel;
    for (const columns of [COCKPIT_COLUMN_FLOOR, 140]) {
      const interaction = { ...initialRunInteractionState(), help: true };
      // The keybar draws the projected roster whole. The help overlay is that
      // same roster one entry per line, and it replaces the bar rather than
      // repeating it, so each surface is measured where it is drawn.
      const barred = await renderRunContext(
        { ...interaction, help: false },
        columns,
        24,
        substituted,
      );
      const plannedBar = t13Components().keyRosterLines(sentinel, columns)[0]!;
      expect(drawnRosterLines(barred, sentinel)).toEqual([plannedBar]);
      const interactive = await renderRunContext(interaction, columns, 24, substituted);
      expect(drawnRosterLines(interactive, sentinel)).toEqual([]);
      for (const entry of sentinel) {
        // The overlay owns the complete projection. At the floor width it may
        // wrap after the key, so prove the key and its label bytes independently
        // instead of requiring them to share a physical terminal row.
        expect(interactive, entry.key).toContain(entry.key);
        expect(interactive, entry.label).toContain(entry.label.slice(0, 12));
      }
      expect(drawnKeysRailLines(interactive)).toEqual([]);
      expect(interactive).not.toContain("KEYS");
      expect(interactive).toContain("Z Outside registry");
      expect(interactive).not.toContain("f Follow");
      expect(barred).not.toContain("f Follow");

      const output = memoryStream(false, columns, 24);
      const emission = await captureCockpitOutput({
        cockpit: "run",
        output: output as unknown as NodeJS.WriteStream,
        binaryVersion: "0.0.0-test",
        columns,
        rows: 24,
        interactive: false,
        captures: loadDemoCaptures(),
        ...({
          runInteraction: interaction,
          runKeyProjection: substituted,
        } as Record<string, unknown>),
      });
      expect(frameLines(emission.output).at(-1)).toBe(
        `keys ${contract.formatKeybarEntries(sentinel)}`,
      );
      expect(emission.output).not.toContain("f Follow");
    }
  });

  test("test: while the filter prompt owns input no normal binding is advertised, a character that would edit the query edits it and nothing else, and the prompt's own keys are the advertised ones", async () => {
    const contract = t13Keys();
    const prompting: RunInteractionState = {
      ...initialRunInteractionState(),
      activeView: "tasks",
      filterPrompt: true,
      filterQuery: "x",
    };
    const entries = contract.projectRunKeyEntries({ interaction: prompting, columns: 80 });
    expect(entries).toEqual(contract.RUN_FILTER_PROMPT_BINDINGS.map(({ key, label }) => ({
      key,
      label,
    })));
    // The prompt's roster is its own scope's keys plus the one key that owns
    // the whole surface rather than the view being narrowed.
    expect(entries.map((entry) => entry.key)).toEqual(["text", "⌫", "⏎", "Esc", "Tab"]);
    expect(entries.some((entry) => entry.key === "q")).toBe(false);

    const typed = dispatchRunKey(
      { input: "q", key: {} },
      prompting,
      contract.RUN_INPUT_BINDINGS,
    )!;
    expect(typed).toEqual({ ...prompting, filterQuery: "xq" });
    expect(typed.quit).toBe(false);
    // Tab is advertised in the prompt because it acts in the prompt: the tab
    // switches and the query the prompt was holding is untouched.
    const switched = dispatchRunKey(
      EVENTS.panel,
      typed,
      contract.RUN_INPUT_BINDINGS,
    )!;
    expect(switched).toEqual({ ...typed, tab: "setup" });
    const applied = dispatchRunKey(EVENTS.open, typed, contract.RUN_INPUT_BINDINGS)!;
    expect(applied).toEqual({ ...typed, filterPrompt: false });
    expect(dispatchRunKey(EVENTS.open, typed, contract.RUN_INPUT_BINDINGS))
      .toEqual(applied);
    expect(dispatchRunKey(
      { input: "x", key: {} },
      initialRunInteractionState(),
      contract.RUN_INPUT_BINDINGS,
    )).toBeUndefined();
    const frame = await renderRunContext(prompting, 80, 24);
    expect(drawnRosterLines(frame, entries)).toEqual(
      t13Components().keyRosterLines(entries, 80),
    );
  });

  test("the filter prompt's edit, delete, apply and cancel bindings each execute their registered production transition", () => {
    const prompting = journalInteraction({ filterPrompt: true, filterQuery: "a" });
    const typed = dispatchRunKey(
      { input: "b", key: {} },
      prompting,
      RUN_INPUT_BINDINGS,
      [],
    )!;
    expect(typed).toMatchObject({ filterPrompt: true, filterQuery: "ab" });

    const deleted = dispatchRunKey(
      { input: "", key: { backspace: true } },
      typed,
      RUN_INPUT_BINDINGS,
      [],
    )!;
    expect(deleted).toMatchObject({ filterPrompt: true, filterQuery: "a" });

    const applied = dispatchRunKey(EVENTS.open, deleted, RUN_INPUT_BINDINGS, [])!;
    expect(applied).toMatchObject({ filterPrompt: false, filterQuery: "a" });

    const cancelled = dispatchRunKey(
      { input: "", key: { escape: true } },
      prompting,
      RUN_INPUT_BINDINGS,
      [],
    )!;
    expect(cancelled).toMatchObject({ filterPrompt: false, filterQuery: "" });
  });

  test("test: with a detail open and the rail focused, the rail's keys are advertised and operate the visible rail", async () => {
    const contract = t13Keys();
    const interaction: RunInteractionState = {
      ...initialRunInteractionState(),
      activeView: "tasks",
      railSelection: 1,
      panel: 1,
      selection: "task:T1",
      opened: "task:T1",
    };
    const entries = contract.projectRunKeyEntries({ interaction, columns: 140 });
    expect(entries.map((entry) => entry.key)).toEqual(
      expect.arrayContaining(["↑↓", "⏎", "Tab"]),
    );
    const moved = mustResolve(contract.RUN_INPUT_BINDINGS, EVENTS.moveDown)
      .apply(interaction, EVENTS.moveDown);
    expect(moved.railSelection).toBe(2);
    expect(await renderRunContext(moved, 140, 24)).toContain(`${GLYPHS.pointer} Gates`);
    const opened = mustResolve(contract.RUN_INPUT_BINDINGS, EVENTS.open)
      .apply(moved, EVENTS.open);
    expect(opened.activeView).toBe("gates");
    expect(await renderRunContext(opened, 140, 24)).toContain(`${GLYPHS.pointer} GATES`);
  });

  test("test: at every supported width down to the floor the drawn interactive advertisement parses back to exactly the projected roster, with nothing clipped by the drawing of it", async () => {
    const contract = t13Keys();
    const contexts = [
      initialRunInteractionState(),
      { ...initialRunInteractionState(), activeView: "tasks" as const },
    ];
    for (let columns = COCKPIT_COLUMN_FLOOR; columns <= 170; columns += 1) {
      for (const interaction of contexts) {
        const entries = contract.projectRunKeyEntries({
          interaction,
          // Advertised at the width the surface routes keys at; drawn at the
          // terminal's own.
          columns: runKeyColumns(columns),
          rowIds: frameRowIds(interaction),
        });
        const frame = await renderRunContext(interaction, columns, 24);
        const drawn = drawnRosterLines(frame, entries);
        expect(drawn, `${columns} columns`).toEqual([
          t13Components().keyRosterLines(entries, columns)[0],
        ]);
        expect(Math.max(...drawn.map(stringWidth)))
          .toBeLessThanOrEqual(columns);
      }
    }
  });

  test("test: a key that cannot act at a supported width is not advertised at that width, and a key advertised at a supported width changes observable state in that exact context", async () => {
    const contract = t13Keys();
    const interaction = initialRunInteractionState();
    // Tab is a top-level surface action, not a sidebar action: the floor
    // width hides the sidebar and Tab is advertised and acts there all the
    // same. The keybar and the handler cannot disagree about it at any width.
    expect(contract.runSideRailVisible(COCKPIT_COLUMN_FLOOR)).toBe(false);
    expect(
      contract.projectRunKeyEntries({ interaction, columns: COCKPIT_COLUMN_FLOOR })
        .some((entry) => entry.key === "Tab"),
    ).toBe(true);
    const narrow = dispatchRunKey(
      EVENTS.panel,
      interaction,
      contract.RUN_INPUT_BINDINGS,
      [],
      COCKPIT_COLUMN_FLOOR,
    )!;
    expect(narrow).toBeDefined();
    expect(narrow.tab).toBe("setup");
    expect(await renderRunContext(narrow, COCKPIT_COLUMN_FLOOR, 24))
      .not.toBe(await renderRunContext(interaction, COCKPIT_COLUMN_FLOOR, 24));

    expect(contract.runSideRailVisible(80)).toBe(true);
    expect(
      contract.projectRunKeyEntries({ interaction, columns: 80 })
        .some((entry) => entry.key === "Tab"),
    ).toBe(true);
    const tabbed = dispatchRunKey(
      EVENTS.panel,
      interaction,
      contract.RUN_INPUT_BINDINGS,
      [],
      80,
    )!;
    expect(tabbed.tab).toBe("setup");
    expect(await renderRunContext(tabbed, 80, 24))
      .not.toBe(await renderRunContext(interaction, 80, 24));

    // The number keys name views, and a digit means its view on every tab:
    // on the tab that holds sections rather than views it is advertised, and
    // it acts — it switches to the views' tab and lands on the view it numbers.
    const setup: RunInteractionState = { ...interaction, tab: "setup" };
    expect(
      contract.projectRunKeyEntries({ interaction: setup, columns: 140 })
        .some((entry) => entry.key === "1–5"),
    ).toBe(true);
    for (const [index, digit] of ["1", "2", "3", "4", "5"].entries()) {
      const jumped = dispatchRunKey(
        { input: digit, key: {} },
        setup,
        contract.RUN_INPUT_BINDINGS,
      )!;
      expect(jumped, digit).toBeDefined();
      expect(jumped.tab, digit).toBe("watch");
      expect(jumped.activeView, digit).toBe(
        ["run", "tasks", "gates", "journal", "fleet"][index],
      );
    }

    // A width that hides the rail gives back no sidebar to hand focus to, so
    // back is advertised there exactly when a view is drawn, and it acts: it
    // steps out of the view itself and returns to the overview.
    const narrowView: RunInteractionState = {
      ...interaction,
      activeView: "tasks",
      railSelection: 1,
    };
    expect(
      contract.projectRunKeyEntries({
        interaction: narrowView,
        columns: COCKPIT_COLUMN_FLOOR,
        rowIds: frameRowIds(narrowView),
      }).some((entry) => entry.key === "←"),
    ).toBe(true);
    const backedOut = dispatchRunKey(
      EVENTS.back,
      narrowView,
      contract.RUN_INPUT_BINDINGS,
      frameRowIds(narrowView),
      COCKPIT_COLUMN_FLOOR,
    )!;
    expect(backedOut).toBeDefined();
    expect(backedOut.activeView).toBe("run");
    expect(await renderRunContext(backedOut, COCKPIT_COLUMN_FLOOR, 24))
      .not.toBe(await renderRunContext(narrowView, COCKPIT_COLUMN_FLOOR, 24));

    // And the row keys are advertised only where a row exists to act on: the
    // journal is a tail, so it advertises neither the pointer nor the filter.
    const journal: RunInteractionState = {
      ...interaction,
      activeView: "journal",
    };
    const journalKeys = contract.projectRunKeyEntries({
      interaction: journal,
      columns: 140,
      rowIds: frameRowIds(journal),
    }).map((entry) => entry.key);
    expect(journalKeys).not.toContain("↑↓");
    expect(journalKeys).not.toContain("⏎");
    expect(journalKeys).not.toContain("/");
  });

  test("test: at the narrowest supported width every advertised key's effect is visible in the drawn frame", async () => {
    const contract = t13Keys();
    const interaction = initialRunInteractionState();
    const entries = contract.projectRunKeyEntries({
      interaction,
      columns: COCKPIT_COLUMN_FLOOR,
    });
    const eventsByKey: Readonly<Record<string, RunKeyEvent>> = {
      "↑↓": EVENTS.moveDown,
      Tab: EVENTS.panel,
      "?": EVENTS.help,
      q: EVENTS.quit,
      f: EVENTS.follow,
      "1–5": { input: "2", key: {} },
    };
    const before = await renderRunContext(interaction, COCKPIT_COLUMN_FLOOR, 24);
    for (const entry of entries) {
      const event = eventsByKey[entry.key];
      expect(event, entry.key).toBeDefined();
      const next = mustResolve(contract.RUN_INPUT_BINDINGS, event!).apply(
        interaction,
        event!,
        { rowIds: [], columns: COCKPIT_COLUMN_FLOOR },
      );
      expect(await renderRunContext(next, COCKPIT_COLUMN_FLOOR, 24), entry.key)
        .not.toBe(before);
    }
  });

  test("test: an indicator that reports state is drawn where it cannot be clipped, asserted at the narrowest supported width", async () => {
    const contract = t13Keys();
    const following = mustResolve(contract.RUN_INPUT_BINDINGS, EVENTS.follow)
      .apply(initialRunInteractionState(), EVENTS.follow);
    const frame = await renderRunContext(following, COCKPIT_COLUMN_FLOOR, 24);
    const indicatorLine = frameLines(frame).find((line) =>
      line.includes(`${GLYPHS.toggleActive} Follow`)
    );
    expect(indicatorLine).toBeDefined();
    expect(stringWidth(indicatorLine!)).toBeLessThanOrEqual(COCKPIT_COLUMN_FLOOR);
  });

  test("test: the help overlay drawn at the narrowest supported width and the shortest supported height together contains every advertised entry and stays within the terminal", async () => {
    const contract = t13Keys();
    const interaction = { ...initialRunInteractionState(), help: true };
    const entries = contract.projectRunKeyEntries({
      interaction,
      columns: COCKPIT_COLUMN_FLOOR,
    });
    const frame = await renderRunContext(interaction, COCKPIT_COLUMN_FLOOR, 14);
    expect(frameLines(frame).length).toBeLessThanOrEqual(14);
    expect(Math.max(...frameLines(frame).map(stringWidth))).toBeLessThanOrEqual(
      COCKPIT_COLUMN_FLOOR,
    );
    expect(frame).toContain("HELP");
    for (const entry of entries) {
      expect(frame, `${entry.key} ${entry.label}`).toContain(`${entry.key} ${entry.label}`);
    }
  });

  test("test: at every supported width, cycling focus leaves a visible focus ring at each step, and focus never rests on something the width omits", async () => {
    const contract = t13Keys();
    for (let columns = COCKPIT_COLUMN_FLOOR; columns <= 170; columns += 1) {
      // Every width the plan bands a sidebar at is a width the sidebar can
      // hold focus at — no band where the frame draws a rail the focus order
      // omits.
      const railPlanned = columns >= SIDEBAR_COLUMN_FLOOR;
      const order = contract.runPanelFocusOrder(runKeyColumns(columns));
      expect(order, `${columns} focus order`).toEqual(
        railPlanned ? ["CONTENT", "VIEWS"] : ["CONTENT"],
      );
      if (railPlanned) {
        // And the arrow that lands there moves the rail's own selection
        // rather than the body's row.
        const rail = { ...initialRunInteractionState(), panel: 1 };
        const moved = dispatchRunKey(
          EVENTS.moveDown,
          rail,
          contract.RUN_INPUT_BINDINGS,
          frameRowIds(rail),
          runKeyColumns(columns),
        )!;
        expect(moved.railSelection, `${columns} rail arrow`).toBe(1);
        expect(moved.selection, `${columns} row untouched`).toBe(rail.selection);
      }
      for (const [panel, focused] of order.entries()) {
        const frame = await renderRunContext(
          { ...initialRunInteractionState(), panel },
          columns,
          24,
        );
        expect(frame, `${columns} ${focused}`).toContain(
          `${GLYPHS.pointer} ${focused === "CONTENT" ? "RUN" : "VIEWS"}`,
        );
      }
      if (columns < SIDEBAR_COLUMN_FLOOR) {
        const hiddenRailState = await renderRunContext(
          { ...initialRunInteractionState(), panel: 1 },
          columns,
          24,
        );
        expect(hiddenRailState).toContain(`${GLYPHS.pointer} RUN`);
        expect(hiddenRailState).not.toContain("VIEWS");
      }
    }
  });
});

function productionJournalData(
  records: readonly {
    readonly event: string;
    readonly taskId?: string;
    readonly data?: Record<string, unknown>;
  }[],
): RunCockpitData {
  const events = [
    {
      ts: "2026-07-27T12:00:00.000Z",
      event: "run-start",
      data: { branch: "spec/t14", pid: process.pid },
    },
    ...records.map((record, index) => ({
      ts: new Date(Date.parse("2026-07-27T12:00:00.000Z") + (index + 1) * 1_000)
        .toISOString(),
      event: record.event,
      ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
      data: record.data ?? {},
    })),
  ];
  return deriveRunCockpitData({
    fileName: "run-20260727-120000.journal.jsonl",
    raw: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
  }, "0.0.0-test");
}

const rowIds = (rows: ReturnType<typeof deriveRunViewRows>) =>
  rows.map((row) => row.id);

function journalInteraction(
  overrides: Partial<RunInteractionState> = {},
): RunInteractionState {
  return {
    ...initialRunInteractionState(),
    activeView: "journal",
    railSelection: 3,
    ...overrides,
  };
}

function selectProductionRow(
  rows: ReturnType<typeof deriveRunViewRows>,
  targetId: string,
): RunInteractionState {
  const target = rows.findIndex((row) => row.id === targetId);
  if (target < 0) throw new Error(`production row is absent: ${targetId}`);
  let state = journalInteraction();
  for (let index = 0; index <= target; index += 1) {
    state = dispatchRunKey(
      EVENTS.moveDown,
      state,
      RUN_INPUT_BINDINGS,
      rowIds(rows),
    )!;
  }
  return state;
}

describe("run row identity and empty-view invariants", () => {
  test("test: only the journal view draws journal rows, and a view whose own derivation produces nothing draws its genuinely empty state rather than borrowed rows", async () => {
    // An engagement that recorded nothing but plain events: its journal has
    // rows, and the three promoted views genuinely have none.
    const bare = productionJournalData([{ event: "one" }, { event: "two" }]);
    const journalRows = deriveRunViewRows(bare, "journal", "");
    expect(journalRows.length).toBeGreaterThan(1);
    for (const view of ["tasks", "gates", "fleet"] as const) {
      expect(deriveRunViewRows(bare, view, "")).toEqual([]);
      const drawn = await renderRunContext({
        ...initialRunInteractionState(),
        activeView: view,
      }, 140, 24, undefined, bare);
      expect(drawn).toContain(`No ${view} in this engagement`);
      const plan = planFrame({ columns: 140, rows: 24 }, view);
      if (plan.kind !== "frame") throw new Error("expected frame plan");
      const body = plan.regions.find((region) => region.id === "body")!;
      const tail = plan.regions.find((region) => region.id === "tail")!;
      const lines = frameLines(drawn);
      expect(lines.slice(body.row, body.row + body.rows).join("\n"))
        .not.toContain(journalRows[0]!.text);
      expect(lines.slice(tail.row, tail.row + tail.rows).join("\n"))
        .toContain(journalRows[0]!.text);
    }
    const journal = await renderRunContext(
      journalInteraction(),
      140,
      24,
      undefined,
      bare,
    );
    expect(journal).toContain(journalRows[0]!.text);
  });

  test("test: a selection cannot move on a view that has no rows, and the open key leaves that view's empty state drawn, asserted on a genuinely rowless production view rather than on emptiness a filter manufactured", async () => {
    const bare = productionJournalData([{ event: "one" }, { event: "two" }]);
    const empty = {
      ...initialRunInteractionState(),
      activeView: "fleet" as const,
      railSelection: 4,
    };
    const rows = deriveRunViewRows(bare, empty.activeView, empty.filterQuery);
    expect(rows).toEqual([]);
    const moved = dispatchRunKey(EVENTS.moveDown, empty, RUN_INPUT_BINDINGS, rowIds(rows)) ?? empty;
    const opened = dispatchRunKey(EVENTS.open, moved, RUN_INPUT_BINDINGS, rowIds(rows)) ?? moved;
    expect(moved).toEqual(empty);
    expect(opened).toEqual(empty);
    expect(await renderRunContext(opened, 140, 24, undefined, bare)).toContain(
      "No fleet in this engagement",
    );
  });

  test("test: an opened row still shows the same row after a change that removes a row above it, after one that adds a row above it, and after one that reorders without changing the count", async () => {
    const data = productionJournalData([
      { event: "one" },
      { event: "two" },
      { event: "three" },
    ]);
    const rows = deriveRunViewRows(data, "journal", "");
    const target = rows.find((row) => row.text === "neutral · two")!;
    const prepended = deriveRunViewRows(productionJournalData([
      { event: "one" },
      { event: "two" },
      { event: "three" },
      { event: "four" },
    ]), "journal", "");
    const selected = selectProductionRow(rows, target.id);
    const opened = dispatchRunKey(
      EVENTS.open,
      selected,
      RUN_INPUT_BINDINGS,
      rowIds(rows),
    )!;
    const changes = [
      rows.slice(1),
      prepended,
      [rows[2]!, rows[0]!, rows[1]!, ...rows.slice(3)],
    ];
    for (const changed of changes) {
      const repaired = reconcileRunInteraction(opened, rowIds(changed));
      expect(repaired.opened).toBe(target.id);
      const drawn = await renderRunContext(repaired, 140, 24, undefined, {
        ...data,
        journalRows: changed,
      });
      expect(drawn).toContain(target.text);
    }
  });

  test("test: the selected row is still the same row after a change that removes a row above it, after one that adds a row above it, and after one that reorders without changing the count", async () => {
    const data = productionJournalData([
      { event: "one" },
      { event: "two" },
      { event: "three" },
    ]);
    const rows = deriveRunViewRows(data, "journal", "");
    const target = rows.find((row) => row.text === "neutral · two")!;
    const prepended = deriveRunViewRows(productionJournalData([
      { event: "one" },
      { event: "two" },
      { event: "three" },
      { event: "four" },
    ]), "journal", "");
    const selected = selectProductionRow(rows, target.id);
    const changes = [
      rows.slice(1),
      prepended,
      [rows[2]!, rows[0]!, rows[1]!, ...rows.slice(3)],
    ];
    for (const changed of changes) {
      const repaired = reconcileRunInteraction(selected, rowIds(changed));
      expect(repaired.selection).toBe(target.id);
      const drawn = await renderRunContext(repaired, 140, 24, undefined, {
        ...data,
        journalRows: changed,
      });
      expect(frameLines(drawn).find((line) => line.includes(target.text)))
        .toContain(GLYPHS.pointer);
    }
  });

  test("test: an opened row whose own row disappears is cleared rather than left showing whichever row took its place, and a selection whose own row disappears is cleared the same way", () => {
    const rows = deriveRunViewRows(RUN_DATA, "journal", "");
    const target = rows[1]!;
    const selected = selectProductionRow(rows, target.id);
    const opened = dispatchRunKey(
      EVENTS.open,
      selected,
      RUN_INPUT_BINDINGS,
      rowIds(rows),
    )!;
    const repaired = reconcileRunInteraction(
      opened,
      rowIds(rows.filter((row) => row.id !== target.id)),
    );
    expect(repaired.selection).toBeNull();
    expect(repaired.opened).toBeNull();
  });

  test("test: a row's identity comes from its source record rather than its drawn presentation, so a row whose drawn text changes when a newer event arrives keeps its selection and detail, and two rows drawn identically remain distinct", () => {
    const beforeData = productionJournalData([{
      event: "task-dispatch",
      taskId: "T1",
      data: { assignment: { adapter: "codex", model: "gpt-5.6-sol" } },
    }]);
    const beforeRows = deriveRunViewRows(beforeData, "journal", "");
    const target = beforeRows.find((row) => row.id === "event:2")!;
    const afterData = productionJournalData([
      {
        event: "task-dispatch",
        taskId: "T1",
        data: { assignment: { adapter: "codex", model: "gpt-5.6-sol" } },
      },
      { event: "newer-event" },
    ]);
    const afterRows = deriveRunViewRows(afterData, "journal", "");
    const changedTarget = afterRows.find((row) => row.id === target.id)!;
    expect(changedTarget.text).not.toBe(target.text);
    const selected = selectProductionRow(beforeRows, target.id);
    const opened = dispatchRunKey(
      EVENTS.open,
      selected,
      RUN_INPUT_BINDINGS,
      rowIds(beforeRows),
    )!;
    expect(reconcileRunInteraction(
      opened,
      rowIds(afterRows),
    )).toMatchObject({ selection: target.id, opened: target.id });

    const identical = deriveRunViewRows(productionJournalData([
      { event: "same-event" },
      { event: "same-event" },
    ]), "journal", "").filter((row) => row.text === "neutral · same-event");
    expect(identical).toHaveLength(2);
    expect(new Set(identical.map((row) => row.id)).size).toBe(2);
  });

  test("test: the row identity criteria are asserted on rows the production derivation builds rather than on rows a test builds by hand", () => {
    const data = productionJournalData([
      { event: "one" },
      { event: "two" },
      { event: "three" },
    ]);
    const rows = deriveRunViewRows(data, "journal", "");
    expect(rows).toBe(data.journalRows);
    expect(rows.every((row) => /^event:\d+$/u.test(row.id))).toBe(true);
  });

  test("test: following that is on before a jump to another view and back is still on after the return", () => {
    const following = dispatchRunKey(
      EVENTS.follow,
      initialRunInteractionState(),
      RUN_INPUT_BINDINGS,
      [],
    )!;
    const away = dispatchRunKey(
      { input: "2", key: {} },
      following,
      RUN_INPUT_BINDINGS,
      [],
    )!;
    const back = dispatchRunKey(EVENTS.back, away, RUN_INPUT_BINDINGS, [])!;
    const home = dispatchRunKey({ input: "1", key: {} }, back, RUN_INPUT_BINDINGS, [])!;
    expect(back.activeView).toBe("tasks");
    // Backing out lands on the sidebar, which is what the return then leaves.
    expect(back.panel).toBe(1);
    expect(home.activeView).toBe("run");
    expect(home.follow).toBe(true);
    expect(back.follow).toBe(true);
  });

  test("test: after every advertised key that acts on the selected row is sent to an empty view, the interaction state equals what it was before, field by field, and every other advertised key sent to that empty view still does its own job", () => {
    const empty = {
      ...initialRunInteractionState(),
      activeView: "fleet" as const,
      railSelection: 4,
    };
    for (const event of [EVENTS.moveDown, EVENTS.open]) {
      expect(dispatchRunKey(event, empty, RUN_INPUT_BINDINGS, []) ?? empty)
        .toEqual(empty);
    }
    const entries = projectRunKeyEntries({ interaction: empty, columns: 140, rowIds: [] });
    expect(entries.map((entry) => entry.key)).not.toEqual(
      expect.arrayContaining(["↑↓", "⏎"]),
    );
    const globalEffects: Readonly<Record<string, [RunKeyEvent, (state: RunInteractionState) => boolean]>> = {
      "←": [EVENTS.back, (state) => state.panel === 1],
      Tab: [EVENTS.panel, (state) => state.tab === "setup"],
      "?": [EVENTS.help, (state) => state.help],
      q: [EVENTS.quit, (state) => state.quit],
      "/": [EVENTS.filter, (state) => state.filterPrompt],
      "1–5": [{ input: "2", key: {} }, (state) => state.activeView === "tasks"],
    };
    for (const entry of entries) {
      const effect = globalEffects[entry.key];
      expect(effect, entry.key).toBeDefined();
      const next = dispatchRunKey(effect![0], empty, RUN_INPUT_BINDINGS, [])!;
      expect(effect![1](next), entry.key).toBe(true);
    }
  });

  test("test: leaving a detail that was never opened draws the view rather than somewhere else", async () => {
    const invalid = journalInteraction({ opened: "event:not-present" });
    const repaired = reconcileRunInteraction(
      invalid,
      rowIds(deriveRunViewRows(RUN_DATA, "journal", "")),
    );
    expect(repaired.opened).toBeNull();
    const drawn = await renderRunContext(repaired, 140, 24);
    expect(drawn).toContain(`${GLYPHS.pointer} JOURNAL`);
    expect(drawn).not.toContain("EVENT DETAIL");
    expect(drawn).not.toContain("PROGRESS");
  });

  test("a selected production journal row opens through the frame's detail branch", async () => {
    const rows = deriveRunViewRows(RUN_DATA, "journal", "");
    const target = rows[0]!;
    const drawn = await renderRunContext(
      journalInteraction({ selection: target.id, opened: target.id }),
      140,
      24,
    );
    expect(drawn).toContain("EVENT DETAIL");
    expect(drawn).toContain(target.text);
  });

  test("test: a row beyond the first painted screen can be selected and is brought into view", async () => {
    const rows = deriveRunViewRows(RUN_DATA, "journal", "");
    expect(rows.length).toBeGreaterThan(20);
    let state = journalInteraction();
    for (let index = 0; index <= 22; index += 1) {
      state = dispatchRunKey(
        EVENTS.moveDown,
        state,
        RUN_INPUT_BINDINGS,
        rowIds(rows),
      )!;
    }
    expect(state.selection).toBe(rows[22]!.id);
    const drawn = await renderRunContext(state, 140, 14);
    expect(frameLines(drawn).find((line) => line.includes(rows[22]!.text)))
      .toContain(GLYPHS.pointer);
    expect(drawn).not.toContain(rows[0]!.text);
  });

  test("test: a drawn frame never has more lines than the terminal has rows, in every view at every supported size, so bringing a row into view means moving a window rather than overrunning the terminal", async () => {
    const dimensions = new Map(
      GOLDEN_FRAME_CASES.map(({ columns, rows }) => [`${columns}x${rows}`, { columns, rows }]),
    );
    // Review carryforward: the golden cases carry no case at the corner where
    // the column floor and the row floor meet, which is exactly where a rail
    // whose labels wrap would push the frame past the terminal. Both tabs are
    // measured there, and at the row floor of every golden width.
    for (const { columns } of GOLDEN_FRAME_CASES) {
      dimensions.set(`${columns}x${COCKPIT_ROW_FLOOR}`, { columns, rows: COCKPIT_ROW_FLOOR });
    }
    dimensions.set(
      `${RUN_SIDE_RAIL_COLUMN_FLOOR}x${COCKPIT_ROW_FLOOR}`,
      { columns: RUN_SIDE_RAIL_COLUMN_FLOOR, rows: COCKPIT_ROW_FLOOR },
    );

    // The setup tab is drawn at every one of those sizes too, in each of its
    // sections and in its help variant.
    for (const { columns, rows } of dimensions.values()) {
      for (const railSelection of [0, 1, 2]) {
        for (const help of [false, true]) {
          const drawn = await renderRunContext(
            {
              ...initialRunInteractionState(),
              tab: "setup",
              railSelection,
              help,
            },
            columns,
            rows,
          );
          expect(
            frameLines(drawn).length,
            `setup section ${railSelection} help ${help} ${columns}x${rows}`,
          ).toBeLessThanOrEqual(rows);
        }
      }
    }

    for (const view of ["run", "tasks", "gates", "journal", "fleet"] as const) {
      for (const { columns, rows } of dimensions.values()) {
        const base = {
          ...initialRunInteractionState(),
          activeView: view,
          railSelection: ["run", "tasks", "gates", "journal", "fleet"].indexOf(view),
        };
        const journalRows = deriveRunViewRows(RUN_DATA, "journal", "");
        const states = [
          base,
          { ...base, help: true },
          ...(view === "run" ? [] : [{ ...base, filterPrompt: true }]),
          ...(view === "journal"
            ? [
              { ...base, selection: journalRows[22]!.id },
              {
                ...base,
                selection: journalRows[22]!.id,
                opened: journalRows[22]!.id,
              },
            ]
            : []),
        ];
        for (const [variant, state] of states.entries()) {
          const drawn = await renderRunContext(state, columns, rows);
          expect(
            frameLines(drawn).length,
            `${view} variant ${variant} ${columns}x${rows}`,
          ).toBeLessThanOrEqual(rows);
          if (view === "journal" && variant === 0 && columns >= 140) {
            expect(drawn, `${view} ${columns}x${rows}`)
              .toContain("T2 attempt 4");
          }
        }
      }
    }

    // Review carryforward: a short demo detail is not a height oracle. This
    // row comes from the production derivation and forces the opened detail to
    // wrap far past the 40x14 terminal unless the detail owns a real window.
    const longData = productionJournalData([{ event: `long-${"x".repeat(1_000)}` }]);
    const longRow = deriveRunViewRows(longData, "journal", "")[0]!;
    const openedLongRow = await renderRunContext(
      journalInteraction({ selection: longRow.id, opened: longRow.id }),
      40,
      14,
      undefined,
      longData,
    );
    expect(openedLongRow).toContain("EVENT DETAIL");
    expect(frameLines(openedLongRow).length).toBeLessThanOrEqual(14);
  });

  test("test: the window that follows the selection lives on the surface that carries the selection, asserted by selecting past the screen there and observing the window move in the drawn frame", async () => {
    const rows = deriveRunViewRows(RUN_DATA, "journal", "");
    const first = await renderRunContext(journalInteraction(), 140, 14);
    const selected = journalInteraction({ selection: rows[22]!.id });
    const moved = await renderRunContext(selected, 140, 14);
    expect(first).toContain(rows[0]!.text);
    expect(moved).not.toContain(rows[0]!.text);
    expect(frameLines(moved).find((line) => line.includes(rows[22]!.text)))
      .toContain(GLYPHS.pointer);
    expect(moved).toContain(`${GLYPHS.pointer} JOURNAL`);
  });

  test("test: every branch either surface can still reach carries a test, and any branch neither can reach is gone from the source rather than left uncovered", () => {
    expect(BRANCH_LEDGER.length).toBeGreaterThan(SURFACE_DECLARED_BRANCH_MODULES.length);
    expect(new Set(BRANCH_LEDGER.map((entry) => entry.module))).toEqual(
      new Set(SURFACE_DECLARED_BRANCH_MODULES),
    );
    for (const entry of BRANCH_LEDGER) {
      expect(entry.branch.length).toBeGreaterThan(0);
      expect(entry.testTitle.length).toBeGreaterThan(0);
    }
  });
});

/** A bounded fixture ledger: three entries in one sandbox-only file, beside a bystander no entry names. */
const BATCH_FIXTURE = "tests/cockpit/ledger-batch.test.ts";
const BATCH_FIXTURE_TITLES = [
  "batch fixture entry one passes",
  "batch fixture entry two passes",
  "batch fixture entry three passes",
] as const;
const BATCH_FIXTURE_SOURCE = [
  'import { expect, test } from "vitest";',
  ...BATCH_FIXTURE_TITLES.map((title) => `test(${JSON.stringify(title)}, () => { expect(1).toBe(1); });`),
  'test("batch fixture bystander outside the ledger", () => { expect(1).toBe(1); });',
  "",
].join("\n");
const BATCH_FIXTURE_LEDGER = BATCH_FIXTURE_TITLES.map((testTitle, index) => ({
  branch: `fixture entry ${index + 1}`,
  testFile: BATCH_FIXTURE,
  testTitle,
}));

async function withBatchFixture(run: (sandbox: string) => Promise<void>): Promise<void> {
  await withBranchSandbox(async (sandbox) => {
    writeFileSync(join(sandbox, BATCH_FIXTURE), BATCH_FIXTURE_SOURCE);
    await run(sandbox);
  });
}

describe("executed cockpit branch ledger", () => {
  test("test: the keys ledger sandbox copies the whole scripts directory and its revision digest changes when a scripts/ci file changes versus a digest blind to scripts", async () => {
    const files = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((dirent) => dirent.isFile())
      .map((dirent) => relative(dir, join(dirent.parentPath, dirent.name)))
      .sort();
    await withBranchSandbox(async (sandbox) => {
      const projectScripts = files(join(PROJECT_ROOT, "scripts"));
      expect(projectScripts).toEqual(expect.arrayContaining(["vitest-lease.ts", "ci/shard.ts", "ci/durations.json"]));
      expect(files(join(sandbox, "scripts"))).toEqual(projectScripts);
      for (const file of projectScripts) {
        expect(readFileSync(join(sandbox, "scripts", file)), file).toEqual(readFileSync(join(PROJECT_ROOT, "scripts", file)));
      }
      const intact = sandboxRevision(sandbox);
      const changed = join(sandbox, "scripts", "ci", "durations.json");
      const original = readFileSync(changed);
      writeFileSync(changed, Buffer.concat([original, Buffer.from(" ")]));
      expect(sandboxRevision(sandbox)).not.toBe(intact);
      writeFileSync(changed, original);
      expect(sandboxRevision(sandbox)).toBe(intact);
    });
  }, 120_000);

  test("ledger sweep budgets follow the runtime ledger size", ({ task }) => {
    // Observe registered Vitest leaf timeouts, including both complete mutation sweeps.
    for (const title of [
      "test: the branch ledger is proved by breaking each reachable branch and observing the test the entry names fail, not a weaker inline assertion beside it",
      "deleting any test the ledger names makes the ledger itself fail rather than pass by silence",
      "test: the serialized keys ledger still fails when a named production branch is broken or its named test is deleted and derives its timeout from ledger size, so replacing mutation evidence with a source assertion or a flat budget fails",
    ]) {
      const sweep = task.suite!.tasks.find((candidate) => candidate.name === title);
      expect(sweep?.type).toBe("test");
      if (sweep?.type === "test") expect(sweep.timeout).toBe(BRANCH_LEDGER.length * 40_000 + 60_000);
    }
  });

  test("test: the serialized keys ledger still fails when a named production branch is broken or its named test is deleted and derives its timeout from ledger size, so replacing mutation evidence with a source assertion or a flat budget fails", async ({ task }) => {
    expect(task.timeout).toBe(BRANCH_LEDGER.length * 40_000 + 60_000);
    // The complete ledger's serialized case, in its own sandbox, breaks the first entry's production arm and
    // requires its named test to fail, requires the same proof to fail once that test is deleted, and
    // re-collects a grown ledger.
    const ledger = await proveCompleteLedger();
    expect(ledger.sandboxes[0]).toBe("serialized");
    expect(ledger.restored.filter((mutation) => mutation.startsWith("serialized: "))).toEqual([
      `serialized: ${BRANCH_LEDGER[0].branch}: passing mutation`,
      `serialized: ${BRANCH_LEDGER[0].branch}: deleted-title mutation`,
      "serialized: grown ledger budget",
    ]);
    expect(ledger.grownBudgetPassed).toBe(true);
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: the branch ledger is proved by breaking each reachable branch and observing the test the entry names fail, not a weaker inline assertion beside it", async () => {
    const ledger = await proveCompleteLedger();
    expect(ledger.broken).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: a ledger broken arm breaks the production branch it names rather than code the test owns, so an arm that fails by construction without touching production makes the assertion fail", async () => {
    const ledger = await proveCompleteLedger();
    expect(ledger.constructionOnlyRejected).toBe(true);
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: the ledger covers every module either surface declares, so a reachable branch in the capture, components or frame module is enumerated the same way as one in the key handlers", () => {
    expect(new Set(BRANCH_LEDGER.map((entry) => entry.module))).toEqual(
      new Set(SURFACE_DECLARED_BRANCH_MODULES),
    );
  });

  test("deleting any test the ledger names makes the ledger itself fail rather than pass by silence", async () => {
    const ledger = await proveCompleteLedger();
    expect(ledger.missingTest).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: the keys ledger discriminates intact production from broken production for every recorded branch and rejects deletion of its named test so a skipped or vacuous mutation proof fails", async () => {
    const ledger = await proveCompleteLedger();
    // intact production: every named test executed and passed alone, selected exactly as its mutation run selects it
    expect(ledger.baselines).toEqual(new Set(BRANCH_LEDGER.map(ledgerIdentity)));
    // a test that passes only beside the test that initializes its state was rejected, not taken as mutation evidence
    expect(ledger.sharedStateRejected).toBe(true);
    // broken production: every named test executed and failed
    expect(ledger.broken).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
    // deleted named test, baseline already proved: every proof was rejected rather than satisfied by silence
    expect(ledger.missingTest).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
    expect(ledger.batches).toEqual(EXPECTED_BATCHES);
    expect(ledger.unclassifiedChildren).toBe(0);
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: the complete keys ledger executes every baseline positive broken-production and missing-test proof with fewer than 123 owned child starts at outer fork cap 3 and inner cap 1; unchanged 123-start work or a reduced count obtained by omitting a proof fails", async ({ task }) => {
    const ledger = await proveCompleteLedger();
    // every proof is present, so a lower count cannot come from omitting one
    expect(ledger.baselines).toEqual(new Set(BRANCH_LEDGER.map(ledgerIdentity)));
    expect(ledger.broken).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
    expect(ledger.missingTest).toEqual(BRANCH_LEDGER.map((entry) => entry.branch));
    expect(ledger.constructionOnlyRejected).toBe(true);
    expect(ledger.sharedStateRejected).toBe(true);
    expect(ledger.grownBudgetPassed).toBe(true);
    expect(ledger.next.alone).toBe("passed");
    // Count every child of the complete ledger, including its auxiliary proofs.
    expect(ledger.childStarts).toBe(LEDGER_CHILDREN.starts);
    expect(ledger.childStarts).toBe(expectedLedgerChildStarts(ledger.schedule));
    // NOTES' closed accounting: one control-only batch per group, one missing-title proof per entry, nothing unclassified
    expect(ledger.batches).toEqual(EXPECTED_BATCHES);
    expect(ledger.controlOnlyBatches).toBe(EXPECTED_BATCHES.length);
    expect(ledger.missingTitleProofs).toBe(BRANCH_LEDGER.length + 1);
    expect(ledger.unclassifiedChildren).toBe(0);
    task.meta.keysLedger = {
      schedule: ledger.schedule,
      outerForkCap: ledger.outerForkCap,
      innerForkCap: ledger.innerForkCap,
      childStarts: ledger.childStarts,
      controlOnlyBatches: ledger.controlOnlyBatches,
      missingTitleProofs: ledger.missingTitleProofs,
      setupMs: ledger.setupMs,
      childTotalMs: ledger.childTotalMs,
      bodyMs: ledger.bodyMs,
    };
    // the task's fixed bound; the measured before/after comparison is the paired benchmark below
    expect(ledger.childStarts).toBeLessThan(123);
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("test: a bounded keys case loads an intact and a freshly broken module and reds only the broken one exactly as its child-runner run does", async () => {
    const counts = newLedgerCounts();
    const [first, ...rest] = BRANCH_LEDGER;
    await withBranchSandbox(async (sandbox) => {
      const passed = new Set<string>();
      await proveLedgerEntry(sandbox, first, passed, { proof: "compare", counts });
      const moved = rest.filter(freshKeysDiagnostic);
      expect(moved.map((entry) => entry.branch)).toEqual([...FRESH_KEYS_FAILURES.keys()].slice(1));
      for (const entry of moved) await proveLedgerEntry(sandbox, entry, passed, { proof: "in-process", counts });
    });
    expect(counts.starts).toBe(2);
    expect(counts.unclassified).toBe(0);
  }, 120_000);

  test("test: a keys mutant served from the module cache is detected and refused as a vacuous pass", async () => {
    const entry = BRANCH_LEDGER[0];
    await withBranchSandbox(async (sandbox) => {
      let cached: LoadedKeys | undefined;
      await runFreshNamedKeysTest(sandbox, entry, async (path) => (cached = await importKeys(path)));
      const modulePath = join(sandbox, entry.module);
      const intact = readFileSync(modulePath, "utf8");
      const broken = entry.breakProduction(intact);
      expect(broken).not.toBe(intact);
      writeFileSync(modulePath, broken);
      // The intact namespace is what a stale import would return. Its named test already passed above.
      await expect(runFreshNamedKeysTest(sandbox, entry, async () => cached!))
        .rejects.toThrow(/refused stale keys module before running/u);
    });
  }, 120_000);

  test("a batched missing-test child rejects exactly the grouped entries whose titles executed nothing beside a control that ran", async () => {
    // the closed grouping key: one file, project and configuration per group; a shared title is one deletion
    const [group, ...others] = groupLedgerEntries(BATCH_FIXTURE_LEDGER);
    expect(others).toEqual([]);
    expect(group!).toMatchObject({ testFile: BATCH_FIXTURE, project: "suite", titles: [...BATCH_FIXTURE_TITLES] });
    const mixed = groupLedgerEntries([...BATCH_FIXTURE_LEDGER, { ...BATCH_FIXTURE_LEDGER[0]!, branch: "same title" }, BRANCH_LEDGER[0]]);
    expect(mixed.map((each) => [each.project, each.entries.length, each.titles.length])).toEqual([["suite", 4, 3], ["keys-ledger", 1, 1]]);
    expect(new Set(LEDGER_GROUPS.map((each) => each.testFile))).toEqual(new Set(BRANCH_LEDGER.map((entry) => entry.testFile)));
    expect(LEDGER_GROUPS.length).toBeLessThan(BRANCH_LEDGER.length);
    const counts = newLedgerCounts();
    await withBatchFixture(async (sandbox) => {
      const verdict = await runMissingTitleBatch(sandbox, group!, { counts });
      expect(verdict).toEqual({ rejected: BATCH_FIXTURE_LEDGER.map((entry) => entry.branch), red: [], controlOnly: true });
      expect(readFileSync(join(sandbox, BATCH_FIXTURE), "utf8")).toBe(BATCH_FIXTURE_SOURCE);
    });
    expect(counts).toMatchObject({ starts: 1, controlOnlyBatches: 1, missingTitleProofs: 3, unclassified: 0 });
  }, 120_000);

  test("a batch with one named title left in place reds that entry alone and a failed collection reds the batch apart from any entry", async () => {
    const group = groupLedgerEntries(BATCH_FIXTURE_LEDGER)[0]!;
    const [one, two, three] = BATCH_FIXTURE_LEDGER as [LedgerGroupEntry, LedgerGroupEntry, LedgerGroupEntry];
    const counts = newLedgerCounts();
    await withBatchFixture(async (sandbox) => {
      const kept = await runMissingTitleBatch(sandbox, group, { counts, deleteTitles: [one.testTitle, three.testTitle] });
      expect(kept.batchError).toBeUndefined();
      expect(kept.rejected).toEqual([one.branch, three.branch]);
      expect(kept.red).toEqual([`${two.branch}: named test ${JSON.stringify(two.testTitle)} still executed after its deletion`]);
      expect(kept.controlOnly).toBe(false);
      expect(() => requireBatch(group, kept)).toThrow(new RegExp(`^${escapeRegExp(group.key)}: ${escapeRegExp(two.branch)}: `, "u"));

      // a module that throws while it is collected executes nothing, its control included
      writeFileSync(join(sandbox, BATCH_FIXTURE), `${BATCH_FIXTURE_SOURCE}throw new Error("batch fixture collection failure");\n`);
      const failed = await runMissingTitleBatch(sandbox, group, { counts });
      expect(failed).toMatchObject({ rejected: [], red: [], controlOnly: false });
      expect(failed.batchError).toMatch(/^collection failed: .*batch fixture collection failure/u);
      expect(() => requireBatch(group, failed)).toThrow(/batch proves nothing: collection failed/u);
    });
    // a report of another file, or one whose control is not this batch's, proves nothing either
    const expectation = { ...group, sandbox: PROJECT_ROOT, nonce: "this batch", controlTitle: "control" };
    const control = { title: "control", status: "passed", duration: 1, meta: { keysLedgerBatch: { nonce: "this batch", project: "suite" } } };
    const report = (name: string, meta = control.meta) => ({ status: 0, output: "", files: [{ name, message: "", assertionResults: [{ ...control, meta }] }] });
    expect(classifyBatch(report(join(PROJECT_ROOT, KEYS_TEST)), expectation).batchError).toMatch(/^wrong file reported/u);
    expect(classifyBatch(report(join(PROJECT_ROOT, BATCH_FIXTURE)), expectation).batchError).toMatch(/^wrong file reported/u);
    const own = { ...expectation, testFile: KEYS_TEST };
    expect(classifyBatch(report(join(PROJECT_ROOT, KEYS_TEST)), own)).toEqual({ rejected: group.entries.map((entry) => entry.branch), red: [], controlOnly: true });
    expect(classifyBatch(report(join(PROJECT_ROOT, KEYS_TEST), { keysLedgerBatch: { nonce: "stale", project: "suite" } }), own).batchError)
      .toMatch(/not this batch's/u);
    expect(classifyBatch({ status: 1, output: "", reportError: "no report" }, own).batchError).toMatch(/^no fresh report/u);
    expect(counts).toMatchObject({ starts: 2, controlOnlyBatches: 0, missingTitleProofs: 2, unclassified: 0 });
  }, 180_000);

  test("the keys ledger counts starts, control-only batches and missing-title proofs apart and rejects an unclassified zero-test child", async () => {
    const group = groupLedgerEntries(BATCH_FIXTURE_LEDGER)[0]!;
    const counts = newLedgerCounts();
    await withBatchFixture(async (sandbox) => {
      expect(requireBatch(group, await runMissingTitleBatch(sandbox, group, { counts }))).toHaveLength(3);
      expect(counts).toMatchObject({ starts: 1, controlOnlyBatches: 1, missingTitleProofs: 3, unclassified: 0 });
      // the same deleted title run as a plain named child executes nothing: it is no proof, so it is rejected
      writeFileSync(join(sandbox, BATCH_FIXTURE), deleteNamedTest(BATCH_FIXTURE_SOURCE, BATCH_FIXTURE, BATCH_FIXTURE_TITLES[0]));
      await expect(runNamedLedgerTest(sandbox, BATCH_FIXTURE_LEDGER[0]!, counts)).rejects.toThrow(/unclassified zero-test child/u);
    });
    expect(counts).toMatchObject({ starts: 2, controlOnlyBatches: 1, missingTitleProofs: 3, unclassified: 1 });
    // the record oracle refuses an unclassified child, and the expected start count carries one child per group
    const measured = (unclassifiedChildren: number) => measurementProblems({
      schedule: "shared", batches: EXPECTED_BATCHES, controlOnlyBatches: EXPECTED_BATCHES.length,
      missingTitleProofs: BRANCH_LEDGER.length + 1, unclassifiedChildren,
    }, "shared").filter((problem) => /batch|missing-title|executed no test/u.test(problem));
    expect(measured(0)).toEqual([]);
    expect(measured(1)).toEqual(["shared: a child outside the batches executed no test (unclassified)"]);
    expect(expectedLedgerChildStarts("shared") - expectedLedgerChildStarts("per-case"))
      .toBe(new Set(BRANCH_LEDGER.map(ledgerIdentity)).size - (2 * new Set(BRANCH_LEDGER.map(ledgerIdentity)).size + 2));
  }, 120_000);

  test("test: the keys ledger restores production and test bytes after passing failing and throwing mutations so the next case has the same result alone and after its predecessor", async () => {
    const ledger = await proveCompleteLedger();
    expect(ledger.restored).toEqual(EXPECTED_RESTORED);
    expect(ledger.next.afterPredecessor).toBe("passed");
    expect(ledger.next.alone).toBe(ledger.next.afterPredecessor);
  }, BRANCH_LEDGER_LEAF_TIMEOUT_MS);

  test("the paired keys ledger comparison rejects an absent measurement, a capacity or revision mismatch, incomplete proof coverage and a child count that did not strictly fall", () => {
    // synthetic records: this proves the comparison's rejections, the benchmark leaf measures the real pair
    const complete = (schedule: LedgerMeasurement["schedule"], childStarts: number): LedgerMeasurement => ({
      schedule,
      revision: "one revision",
      outerForkCap: PAIRED_OUTER_FORK_CAP,
      innerForkCap: INNER_FORK_CAP,
      baselines: [...new Set(BRANCH_LEDGER.map(ledgerIdentity))].sort(),
      broken: BRANCH_LEDGER.map((entry) => entry.branch),
      missingTest: BRANCH_LEDGER.map((entry) => entry.branch),
      sandboxes: [...LEDGER_CASES],
      restored: EXPECTED_RESTORED,
      constructionOnlyRejected: true,
      sharedStateRejected: true,
      grownBudgetPassed: true,
      nextAlone: "passed",
      childStarts,
      processChildStarts: childStarts,
      batches: EXPECTED_BATCHES,
      controlOnlyBatches: EXPECTED_BATCHES.length,
      missingTitleProofs: BRANCH_LEDGER.length + 1,
      unclassifiedChildren: 0,
      setupMs: 1,
      childTotalMs: 1,
      bodyMs: 1,
    });
    const before = complete("per-case", 10);
    const after = complete("shared", 9);
    expect(compareLedgerPair(before, after)).toEqual({ before, after });
    expect(() => compareLedgerPair(undefined, after)).toThrow(/per-case: measurement absent/u);
    expect(() => compareLedgerPair(before, undefined)).toThrow(/shared: measurement absent/u);
    expect(() => compareLedgerPair(before, { ...after, bodyMs: undefined })).toThrow(/shared: no bodyMs/u);
    expect(() => compareLedgerPair(before, { ...after, schedule: "per-case" })).toThrow(/shared: labelled "per-case"/u);
    expect(() => compareLedgerPair(before, { ...after, outerForkCap: 6 })).toThrow(/shared: ran at outer cap 6 \/ inner cap 1/u);
    expect(() => compareLedgerPair({ ...before, innerForkCap: 2 }, after)).toThrow(/per-case: ran at outer cap 3 \/ inner cap 2/u);
    expect(() => compareLedgerPair(before, { ...after, revision: "another revision" })).toThrow(/different revisions/u);
    expect(() => compareLedgerPair(before, { ...after, baselines: after.baselines.slice(1) }))
      .toThrow(/shared: baseline proofs incomplete/u);
    expect(() => compareLedgerPair(before, { ...after, broken: after.broken.slice(1) }))
      .toThrow(/shared: broken-production proofs incomplete/u);
    expect(() => compareLedgerPair(before, { ...after, missingTest: after.missingTest.slice(1) }))
      .toThrow(/shared: missing-test proofs incomplete/u);
    expect(() => compareLedgerPair(before, { ...after, restored: after.restored.slice(3) }))
      .toThrow(/shared: restoration proofs incomplete/u);
    // a before schedule that ran an extra proof, or its cases in one sandbox, is not the same workload
    expect(() => compareLedgerPair({ ...before, restored: [...before.restored, "serialized: grown ledger budget"] }, after))
      .toThrow(/per-case: restoration proofs incomplete/u);
    expect(() => compareLedgerPair({ ...before, sandboxes: ["serialized"] }, after))
      .toThrow(/per-case: case sandboxes differ from the per-case boundaries/u);
    expect(() => compareLedgerPair(before, { ...after, sharedStateRejected: false }))
      .toThrow(/shared: shared-state baseline not rejected/u);
    expect(() => compareLedgerPair(before, { ...after, unclassifiedChildren: 1 })).toThrow(/executed no test/u);
    expect(() => compareLedgerPair(before, { ...after, batches: after.batches.slice(1) })).toThrow(/validated batches incomplete/u);
    expect(() => compareLedgerPair(before, { ...after, controlOnlyBatches: 1 })).toThrow(/was not control-only/u);
    expect(() => compareLedgerPair(before, { ...after, missingTitleProofs: 1 })).toThrow(/missing-title proofs incomplete/u);
    expect(() => compareLedgerPair(before, { ...after, processChildStarts: 10 })).toThrow(/outside the recorded ledger/u);
    expect(() => compareLedgerPair(before, complete("shared", 10))).toThrow(/shared started 10 children, not fewer than per-case's 10/u);
  });

  // Run by the paired benchmark only (TICKMARKR_KEYS_LEDGER_RECORD names where the measurement goes).
  test.runIf(LEDGER_RECORD_PATH !== undefined)(BENCHMARK_INVOCATION_TITLE, async () => {
    const measurement = ledgerMeasurement(await proveCompleteLedger());
    expect(measurementProblems(measurement, LEDGER_SCHEDULE)).toEqual([]);
    writeFileSync(LEDGER_RECORD_PATH!, JSON.stringify(measurement));
  }, BENCHMARK_INVOCATION_TIMEOUT_MS);

  // The before/after measurement, opt-in because it runs the complete ledger twice more:
  //   TICKMARKR_KEYS_LEDGER_BENCHMARK=1 npx vitest run tests/cockpit/keys.test.ts -t "paired benchmark"
  // Measured 2026-09-30 (local darwin, revision 6cafa042…, outer cap 3 / inner cap 1, 5 sandboxes each side):
  //   per-case 128 child starts, setup 972 ms, child total 204.8 s, body 9.3 s (its invocation: 208.1 s of overhead)
  //   shared   102 child starts, setup 1008 ms, child total 163.3 s, body 5.4 s — 26 fewer starts, setup unchanged
  test.runIf(process.env.TICKMARKR_KEYS_LEDGER_BENCHMARK === "1")("keys ledger paired benchmark measures the per-case and shared schedules in separate labelled invocations at outer fork cap 3 and inner cap 1 and requires a strict child-start reduction", async ({ task }) => {
    const perCase = await runBenchmarkInvocation("per-case");
    const shared = await runBenchmarkInvocation("shared");
    const { before, after } = compareLedgerPair(perCase.measured, shared.measured);
    const side = (m: LedgerMeasurement, invocationMs: number) => ({
      sandboxes: m.sandboxes.length,
      childStarts: m.childStarts,
      controlOnlyBatches: m.controlOnlyBatches,
      missingTitleProofs: m.missingTitleProofs,
      setupMs: Math.round(m.setupMs),
      childTotalMs: Math.round(m.childTotalMs),
      bodyMs: Math.round(m.bodyMs),
      invocationMs: Math.round(invocationMs),
      // the invocation's own vitest start, collection and reporting, outside setup and every ledger child
      harnessMs: Math.round(invocationMs - m.setupMs - m.childTotalMs),
    });
    const pair = {
      revision: after.revision,
      outerForkCap: after.outerForkCap,
      innerForkCap: after.innerForkCap,
      before: side(before, perCase.ms),
      after: side(after, shared.ms),
      savedChildStarts: before.childStarts - after.childStarts,
      // measuring the before schedule is extra work the ordinary run never does: its whole invocation, plus the
      // benchmark's own two invocation starts, neither of which is counted in either side's childStarts
      baselineMeasurementOverhead: {
        invocationMs: Math.round(perCase.ms),
        childStarts: before.childStarts,
        benchmarkInvocationStarts: 2,
      },
    };
    console.info(`keys ledger paired benchmark ${JSON.stringify(pair)}`);
    task.meta.keysLedgerPair = pair;
  }, 2 * (BENCHMARK_INVOCATION_TIMEOUT_MS + 120_000));
});
