/**
 * Generated artifacts are not inferred from their directory or extension. A
 * path receives capture accounting only when its manifest row names a
 * registered producer and repeats that producer's current provenance exactly.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import { shq } from "../adapters/types.js";
import { literalParens } from "../graph/files-glob.js";
import { shGit } from "../run/git.js";
import { diffSidePath, gitHeaderPaths, quoteGitPath, unquoteGitPath } from "./git-paths.js";

export type CaptureProducerProvenance = {
  readonly source: string;
  readonly entrypoint: string;
  readonly revision: string;
};

export type CaptureProducerRegistration = {
  readonly id: string;
  readonly provenance: CaptureProducerProvenance;
};

export type CaptureArtifactManifestEntry = {
  readonly path: string;
  readonly producer: string;
  readonly provenance: CaptureProducerProvenance;
};

export type CaptureArtifactManifest = {
  readonly version: 1;
  readonly producers: readonly CaptureProducerRegistration[];
  readonly artifacts: readonly CaptureArtifactManifestEntry[];
};

const GOLDEN_PROVENANCE = {
  source: "src/tui/cockpit/capture.ts",
  entrypoint: "regenerateGoldenFrames",
  revision: "golden-frame-v1",
} as const satisfies CaptureProducerProvenance;

const COLOUR_PROVENANCE = {
  source: "src/tui/cockpit/capture.ts",
  entrypoint: "regenerateColourFrames",
  revision: "colour-frame-v1",
} as const satisfies CaptureProducerProvenance;

const SHELL_PROVENANCE = {
  source: "src/tui/cockpit/capture.ts", entrypoint: "captureShellOutput", revision: "final-shell-v1",
} as const satisfies CaptureProducerProvenance;
const SOAK_PROVENANCE = {
  source: "tests/fixtures/screen-soak/soak.mjs", entrypoint: "sample", revision: "C6-four-hour-production-v1",
} as const satisfies CaptureProducerProvenance;
const SOAK_ARCHIVE_PROVENANCE = {
  source: "tests/fixtures/screen-soak/archive.mjs", entrypoint: "archiveRecord", revision: "C6-lossless-gzip-v1",
} as const satisfies CaptureProducerProvenance;
export const CAPTURE_PRODUCERS = [
  { id: "screen-soak", provenance: SOAK_PROVENANCE },
  { id: "screen-soak-archive", provenance: SOAK_ARCHIVE_PROVENANCE },
  { id: "cockpit-final-shell", provenance: SHELL_PROVENANCE },
  { id: "cockpit-golden-frames", provenance: GOLDEN_PROVENANCE },
  { id: "cockpit-colour-frames", provenance: COLOUR_PROVENANCE },
] as const satisfies readonly CaptureProducerRegistration[];

const goldenFrameNames = [
  "run.width-stacked.80x24.txt",
  "run.width-folded-keys.100x24.txt",
  "run.width-three-column.140x24.txt",
  "run.height-14.140x14.txt",
  "run.height-18.140x18.txt",
  "run.height-24.140x24.txt",
  "run.height-40.140x40.txt",
  "run.no-colour.140x24.txt",
  "run.non-tty.140x24.txt",
  "run.ci.140x24.txt",
  "setup.width-stacked.80x24.txt",
  "setup.width-folded-keys.100x24.txt",
  "setup.width-three-column.140x24.txt",
  "setup.height-14.140x14.txt",
  "setup.height-18.140x18.txt",
  "setup.height-24.140x24.txt",
  "setup.height-40.140x40.txt",
  "setup.no-colour.140x24.txt",
  "setup.non-tty.140x24.txt",
  "setup.ci.140x24.txt",
] as const;

const colourFrameNames = [
  "run-20260718-000943.colour.140x24.txt",
  "run-20260718-000943.no-colour.140x24.txt",
  "run-20260725-025004.interrupted.colour.140x24.txt",
] as const;

const provenanceCopy = (
  provenance: CaptureProducerProvenance,
): CaptureProducerProvenance => ({ ...provenance });

export const CAPTURE_ARTIFACT_MANIFEST = {
  version: 1,
  producers: CAPTURE_PRODUCERS,
  artifacts: [
    // Exact measured artifacts only. Neighbouring harnesses, notes and unknown
    // records remain logic; duration evidence never grants a directory exemption.
    ...["static", "growth", "cutover-static", "cutover-growth", "final-static", "final-growth", "retry-static", "retry-growth"].flatMap(attempt =>
      ["build.json", "metadata.json", "samples.jsonl", "last-frame.ansi", "journal.jsonl.gz", "result.json.gz"].map(file => ({
        path: `tests/fixtures/screen-soak/records/${attempt}/${file}`,
        producer: file.endsWith(".gz") ? "screen-soak-archive" : "screen-soak",
        provenance: provenanceCopy(file.endsWith(".gz") ? SOAK_ARCHIVE_PROVENANCE : SOAK_PROVENANCE),
      }))),
    ...["home", "run", "evidence"].flatMap(view => ["120x40", "80x24"].map(size => ({
      path: `tests/fixtures/cockpit/final/${view}.${size}.txt`,
      producer: "cockpit-final-shell", provenance: provenanceCopy(SHELL_PROVENANCE),
    }))),
    ...goldenFrameNames.map((fixture) => ({
      path: `tests/fixtures/cockpit/frames/${fixture}`,
      producer: "cockpit-golden-frames",
      provenance: provenanceCopy(GOLDEN_PROVENANCE),
    })),
    ...colourFrameNames.map((fixture) => ({
      path: `tests/fixtures/cockpit/colour/${fixture}`,
      producer: "cockpit-colour-frames",
      provenance: provenanceCopy(COLOUR_PROVENANCE),
    })),
  ],
} as const satisfies CaptureArtifactManifest;

/** Compatibility name for the pre-manifest gate API; now derived from one manifest. */
export const REGENERABLE_CAPTURE_PATHS: readonly string[] =
  CAPTURE_ARTIFACT_MANIFEST.artifacts
    .map((artifact) => artifact.path);

export const PROTECTED_EVIDENCE_PREFIXES = [
  "tests/fixtures/cockpit/anchors/",
  "tests/fixtures/cockpit/sources/",
  "tests/fixtures/cockpit/colour/sources/",
] as const;

export function isProtectedEvidence(path: string): boolean {
  return PROTECTED_EVIDENCE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export type ArtifactPathClassification = {
  readonly path: string;
  readonly kind: "logic";
  readonly reason:
    | "protected-evidence"
    | "unmanifested"
    | "malformed-manifest"
    | "missing-producer"
    | "stale-provenance";
  readonly error?: string;
} | {
  readonly path: string;
  readonly kind: "capture";
  readonly reason: "manifest-provenance";
  readonly producer: string;
  readonly provenance: CaptureProducerProvenance;
};

type ManifestIndex = {
  readonly producers: ReadonlyMap<string, CaptureProducerRegistration>;
  readonly artifacts: ReadonlyMap<string, CaptureArtifactManifestEntry>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isCanonicalRepoPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("/") || value.includes("\\")) return false;
  const parts = value.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function parseProvenance(value: unknown): CaptureProducerProvenance | null {
  if (!isRecord(value)) return null;
  const { source, entrypoint, revision } = value;
  if (!isCanonicalRepoPath(source)) return null;
  if (typeof entrypoint !== "string" || !/^[A-Za-z_$][\w$]*$/.test(entrypoint)) return null;
  if (typeof revision !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(revision)) return null;
  return { source, entrypoint, revision };
}

const sameProvenance = (
  left: CaptureProducerProvenance,
  right: CaptureProducerProvenance,
): boolean =>
  left.source === right.source
  && left.entrypoint === right.entrypoint
  && left.revision === right.revision;

function indexManifest(manifest: unknown): ManifestIndex | string {
  if (!isRecord(manifest) || manifest.version !== 1) {
    return "artifact manifest version must be 1";
  }
  if (!Array.isArray(manifest.producers) || !Array.isArray(manifest.artifacts)) {
    return "artifact manifest producers and artifacts must be arrays";
  }

  const producers = new Map<string, CaptureProducerRegistration>();
  for (const [index, raw] of manifest.producers.entries()) {
    if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) {
      return `artifact manifest producer ${index} is malformed`;
    }
    const provenance = parseProvenance(raw.provenance);
    if (!provenance) return `artifact manifest producer ${raw.id} has malformed provenance`;
    if (producers.has(raw.id)) return `artifact manifest producer ${raw.id} is duplicated`;
    producers.set(raw.id, { id: raw.id, provenance });
  }

  const artifacts = new Map<string, CaptureArtifactManifestEntry>();
  for (const [index, raw] of manifest.artifacts.entries()) {
    if (!isRecord(raw) || !isCanonicalRepoPath(raw.path)
      || typeof raw.producer !== "string" || !raw.producer.trim()) {
      return `artifact manifest entry ${index} is malformed`;
    }
    const provenance = parseProvenance(raw.provenance);
    if (!provenance) return `artifact manifest entry ${raw.path} has malformed provenance`;
    if (artifacts.has(raw.path)) return `artifact manifest path ${raw.path} is duplicated`;
    artifacts.set(raw.path, { path: raw.path, producer: raw.producer, provenance });
  }

  return { producers, artifacts };
}

export function classifyArtifactPath(
  path: string,
  manifest: unknown = CAPTURE_ARTIFACT_MANIFEST,
): ArtifactPathClassification {
  // Protected evidence wins even over a forged manifest row.
  if (isProtectedEvidence(path)) {
    return { path, kind: "logic", reason: "protected-evidence" };
  }

  const indexed = indexManifest(manifest);
  if (typeof indexed === "string") {
    return { path, kind: "logic", reason: "malformed-manifest", error: indexed };
  }
  const artifact = indexed.artifacts.get(path);
  if (!artifact) return { path, kind: "logic", reason: "unmanifested" };
  const producer = indexed.producers.get(artifact.producer);
  if (!producer) {
    return {
      path,
      kind: "logic",
      reason: "missing-producer",
      error: `capture producer ${artifact.producer} is not registered`,
    };
  }
  if (!sameProvenance(artifact.provenance, producer.provenance)) {
    return {
      path,
      kind: "logic",
      reason: "stale-provenance",
      error: `capture provenance for ${path} does not match producer ${producer.id}`,
    };
  }
  return {
    path,
    kind: "capture",
    reason: "manifest-provenance",
    producer: producer.id,
    provenance: producer.provenance,
  };
}

// Queue rows 128/129: patch text is split into lines at "\n" only. Under the m flag JS `^` and `$` also break at
// U+2028/U+2029 (and `.` never matches them), so an added line holding one could forge a header line; these patterns
// anchor on "\n" instead, and a name written back into the text is quoted (quoteGitPath) so it cannot end a line.
const SET_ASIDE_RECEIPT = /(?<=^|\n)set aside: regenerable capture ("(?:[^"\\\r\n]|\\.)*"|[^\r\n]+?) — \d+ bytes withheld\b/;
// R199: consume a complete JSON string before looking for the byte count and declaring glob.
const DATA_FIXTURE_RECEIPT = /(?<=^|\n)set aside: data fixture ("(?:[^"\\\r\n]|\\.)*") — \d+ bytes withheld \(declared by gates\.dataFixtures /;

// v2.54.0, row 218: what stands for the text of a lockfile.
const LOCKFILE_RECEIPT = /(?<=^|\n)set aside: lockfile ("(?:[^"\\\r\n]|\\.)*") — \d+ bytes read\b/;

/** The path named by a citable capture receipt, or null when there is none. */
export function setAsideReceiptPath(section: string): string | null {
  const fixture = (DATA_FIXTURE_RECEIPT.exec(section) ?? LOCKFILE_RECEIPT.exec(section))?.[1];
  if (fixture !== undefined) {
    try { return JSON.parse(fixture) as string; } catch { return null; }
  }
  const path = SET_ASIDE_RECEIPT.exec(section)?.[1];
  return path === undefined ? null : unquoteGitPath(path);
}

const DIFF_SECTIONS = /(?<=^|\n)(?=diff --git )/;

function deletedPath(section: string): string | null {
  if (!/(?<=^|\n)deleted file mode /.test(section)) return null;
  const oldPath = /(?<=^|\n)--- ([^\r\n]+)/.exec(section)?.[1]
    ?? /(?<=^|\n)Binary files ([^\r\n]+) and \/dev\/null differ(?=[\r\n]|$)/.exec(section)?.[1];
  return oldPath ? diffSidePath(oldPath) : null;
}

/**
 * Whole-file source deletions retain their operation fact instead of spending
 * the reader cap on bytes that no longer exist. Capture receipts and protected
 * evidence are deliberately exempt from this older reduction.
 */
export function reviewableLogicDiff(diff: string): string {
  return diff.split(DIFF_SECTIONS).map((section) => {
    if (setAsideReceiptPath(section)) return section;
    const path = deletedPath(section);
    if (!path || isProtectedEvidence(path)) return section;
    return `deleted file: ${quoteGitPath(path)}\n`;
  }).join("");
}

type ParsedSection = {
  readonly lines: string[];
  readonly minus: number;
  readonly sides: readonly [string | null, string | null];
  readonly body: string[];
};

function parseContentSection(section: string): ParsedSection | null {
  const lines = section.split("\n");
  const minus = lines.findIndex((line) => line.startsWith("--- "));
  if (minus === -1 || !lines[minus + 1]?.startsWith("+++ ")) return null;
  const body = lines.slice(minus + 2);
  if (!body.some((line) => line.startsWith("@@ "))) return null;
  return {
    lines,
    minus,
    sides: [
      diffSidePath(lines[minus]!.slice(4)),
      diffSidePath(lines[minus + 1]!.slice(4)),
    ],
    body,
  };
}

function sectionPaths(section: string, parsed: ParsedSection | null): string[] {
  if (parsed) return [...new Set(parsed.sides.filter((path): path is string => path !== null))];
  const renamedFrom = /(?<=^|\n)rename from ([^\r\n]+)/.exec(section)?.[1];
  const renamedTo = /(?<=^|\n)rename to ([^\r\n]+)/.exec(section)?.[1];
  if (renamedFrom || renamedTo) {
    return [...new Set([renamedFrom, renamedTo].filter((path): path is string => path !== undefined).map(unquoteGitPath))];
  }
  const header = /(?<=^|\n)diff --git ([^\r\n]+)/.exec(section)?.[1];
  return header ? gitHeaderPaths(header) : [];
}

function hunkPayload(body: readonly string[], sign: "+" | "-"): string {
  return body
    .filter((line) => line.startsWith(sign) || line.startsWith("\\"))
    .map((line) => line[0] === sign ? line.slice(1) : line)
    .join("\n");
}

function kindOnlyPaths(sections: readonly string[]): ReadonlySet<string> {
  const removed = new Map<string, string>();
  const added = new Map<string, string>();
  for (const section of sections) {
    const parsed = parseContentSection(section);
    if (!parsed) continue;
    const [before, after] = parsed.sides;
    if (before && !after) removed.set(before, hunkPayload(parsed.body, "-"));
    else if (after && !before) added.set(after, hunkPayload(parsed.body, "+"));
  }
  return new Set(
    [...removed]
      .filter(([path, payload]) => added.get(path) === payload)
      .map(([path]) => path),
  );
}

export type ArtifactDiffSection = {
  readonly paths: readonly string[];
  readonly kind: "capture" | "logic";
  readonly reason: string;
  /** Queue row 575: the gates.dataFixtures glob that declared a data fixture section. */
  readonly dataFixtureGlob?: string;
  readonly producer?: string;
  readonly provenance?: CaptureProducerProvenance;
  /** UTF-8 bytes left for a reviewer to read, including any receipt. */
  readonly logicBytes: number;
  /** UTF-8 bytes withheld behind the finite capture bound. */
  readonly captureBytes: number;
};

export type ArtifactDiffMeasurement = {
  readonly rendered: string;
  readonly logicBytes: number;
  readonly captureBytes: number;
  readonly sections: readonly ArtifactDiffSection[];
};

function sameCaptureProducer(
  classifications: readonly ArtifactPathClassification[],
): classifications is readonly Extract<ArtifactPathClassification, { kind: "capture" }>[] {
  if (!classifications.length || classifications.some((row) => row.kind !== "capture")) return false;
  const [first] = classifications as readonly Extract<ArtifactPathClassification, { kind: "capture" }>[];
  return first !== undefined && classifications.every((row) =>
    row.kind === "capture"
    && row.producer === first.producer
    && sameProvenance(row.provenance, first.provenance)
  );
}

/**
 * Classify and compact a Git diff once. Invalid manifest facts remain ordinary
 * logic. Valid capture content is replaced by one citable receipt, while its
 * exact UTF-8 payload remains charged to the separate capture bucket.
 */
export function measureArtifactDiff(
  diff: string,
  manifest: unknown = CAPTURE_ARTIFACT_MANIFEST,
  // The caller has projected these object-proven additions out of the Git patch.
  dataFixtures: ReadonlyMap<string, DataFixtureAdmission> = new Map(),
  // Row 218: what each changed lockfile installs, for those that could be read whole.
  lockfiles: ReadonlyMap<string, readonly string[]> = new Map(),
): ArtifactDiffMeasurement {
  const rawSections = diff.includes("diff --git ") ? diff.split(DIFF_SECTIONS) : [];
  const kindOnly = kindOnlyPaths(rawSections);
  const rendered: string[] = rawSections.length ? [] : [diff];
  const measurements: ArtifactDiffSection[] = [];

  for (const section of rawSections) {
    const parsed = parseContentSection(section);
    const paths = sectionPaths(section, parsed);
    const classifications = paths.map((path) => classifyArtifactPath(path, manifest));
    const validCapture = sameCaptureProducer(classifications);
    const producer = validCapture ? classifications[0] : undefined;
    const isKindOnly = paths.some((path) => kindOnly.has(path));
    const installs = parsed && paths.length === 1 ? lockfiles.get(paths[0]!) : undefined;
    if (parsed && installs) {
      const bytes = Buffer.byteLength(parsed.lines.slice(parsed.minus).join("\n"), "utf8");
      const compact = [...parsed.lines.slice(0, parsed.minus), `set aside: lockfile ${receiptString(paths[0]!)} — ${bytes} bytes read. What they install (the file itself has the rest):`,
        ...installs.map((line) => `  ${line}`), ""].join("\n");
      rendered.push(compact);
      measurements.push({ paths, kind: "logic", reason: "lockfile", logicBytes: Buffer.byteLength(compact, "utf8"), captureBytes: 0 });
      continue;
    }
    if (!parsed || !validCapture || !producer || isKindOnly) {
      rendered.push(section);
      measurements.push({
        paths,
        kind: validCapture ? "capture" : "logic",
        reason: validCapture
          ? parsed ? "content-identical-kind-change" : "file-operation-only"
          : classifications.map((row) => row.reason).join(",") || "unparsed-diff-section",
        ...(producer ? { producer: producer.producer, provenance: producer.provenance } : {}),
        logicBytes: Buffer.byteLength(section, "utf8"),
        captureBytes: 0,
      });
      continue;
    }

    const withheld = parsed.lines.slice(parsed.minus).join("\n");
    const captureBytes = Buffer.byteLength(withheld, "utf8");
    const receiptPath = paths.at(-1)!;
    const receipt = `set aside: regenerable capture ${quoteGitPath(receiptPath)} — ${captureBytes} bytes withheld (producer ${producer.producer}; provenance ${producer.provenance.source}#${producer.provenance.entrypoint}@${producer.provenance.revision})`;
    const compact = `${parsed.lines.slice(0, parsed.minus).join("\n")}\n${receipt}\n`;
    rendered.push(compact);
    measurements.push({
      paths,
      kind: "capture",
      reason: "manifest-provenance",
      producer: producer.producer,
      provenance: producer.provenance,
      logicBytes: Buffer.byteLength(compact, "utf8"),
      captureBytes,
    });
  }

  for (const [path, { bytes, glob }] of dataFixtures) {
    const receipt = `set aside: data fixture ${receiptString(path)} — ${bytes} bytes withheld (declared by gates.dataFixtures ${receiptString(glob)})`;
    const compact = `diff --git ${quoteGitPath(`a/${path}`)} ${quoteGitPath(`b/${path}`)}\nnew file mode 100644\n${receipt}\n`;
    rendered.push(compact);
    measurements.push({
      paths: [path], kind: "capture", reason: "data-fixture", dataFixtureGlob: glob,
      logicBytes: Buffer.byteLength(compact, "utf8"), captureBytes: bytes,
    });
  }

  return {
    rendered: rendered.join(""),
    logicBytes: measurements.reduce((sum, row) => sum + row.logicBytes, rawSections.length ? 0 : Buffer.byteLength(diff, "utf8")),
    captureBytes: measurements.reduce((sum, row) => sum + row.captureBytes, 0),
    sections: measurements,
  };
}

/** Queue row 575 / R199: an addition admitted by Git object facts. */
export type DataFixtureAdmission = { readonly glob: string; readonly bytes: number };

const receiptString = (value: string): string =>
  JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

const TEST_ROOTS = new Set(["tests", "test", "__tests__"]);
const FIXTURE_DIRS = new Set(["fixtures", "__fixtures__"]);
const CONFIG_JSON = /^(?:package(?:-lock)?|(?:ts|js)config(?:\..*)?|\.eslintrc.*|\.babelrc.*|.*\.config|.*rc)\.json$/s;

/** The path half of the closed DATA FIXTURE rule in the spec and R199. */
function isDataFixturePath(path: string): boolean {
  if (!path.endsWith(".json") || isProtectedEvidence(path) || REGENERABLE_CAPTURE_PATHS.includes(path)) return false;
  const parts = path.split("/");
  if (parts.some((part) => !part || part !== part.trim() || part === "." || part === "..")) return false;

  let testRoot = -1;
  let fixtureDir = -1;
  for (const [index, part] of parts.slice(0, -1).entries()) {
    if (TEST_ROOTS.has(part)) testRoot = index;
    // A nested test suite can have its own dedicated fixture directory.
    if (testRoot > fixtureDir && FIXTURE_DIRS.has(part)) fixtureDir = index;
  }
  return fixtureDir !== -1
    && !parts.slice(fixtureDir + 1).some((part) => part.startsWith("."))
    && !CONFIG_JSON.test(parts.at(-1)!);
}

const TREE_HEADER = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})$/;
type TreeEntry = { mode: string; type: string; oid: string };

/** Latin-1 is a byte-preserving map key. Decode UTF-8 only when testing a head path for admission. */
async function readFixtureTree(worktree: string, commit: string): Promise<Map<string, TreeEntry> | null> {
  // Include tree entries too: replacing a directory with a file at the same path is not a new path.
  const result = await shGit("git --no-replace-objects ls-tree -r -z --full-tree -t " + shq(commit), worktree, undefined, {}, { bytes: true });
  if (result.code !== 0 || result.timedOut || !result.stdoutBytes) return null;
  const tree = new Map<string, TreeEntry>();
  const raw = result.stdoutBytes;
  for (let start = 0; start < raw.length;) {
    const end = raw.indexOf(0, start);
    if (end === -1) return null;
    const tab = raw.indexOf(9, start);
    if (tab === -1 || tab >= end - 1) return null;
    const header = TREE_HEADER.exec(raw.toString("latin1", start, tab));
    if (!header) return null;
    tree.set(raw.toString("latin1", tab + 1, end), { mode: header[1]!, type: header[2]!, oid: header[3]! });
    start = end + 1;
  }
  return tree;
}

/** Read each distinct blob once. The batch headers and byte framing bind the parsed JSON to its object size. */
async function jsonBlobSizes(worktree: string, ids: readonly string[]): Promise<Map<string, number>> {
  const parsed = new Map<string, number>();
  if (!ids.length) return parsed;
  // The own-Git runner closes stdin by default. Redirect a private file of verified object ids into each batch.
  const dir = mkdtempSync(join(tmpdir(), "tickmarkr-fixture-objects-"));
  try {
    const input = join(dir, "ids");
    writeFileSync(input, ids.join("\n") + "\n", { mode: 0o600 });
    const sizes = await shGit("git --no-replace-objects cat-file --batch-check < " + shq(input), worktree);
    if (sizes.code !== 0 || sizes.timedOut) return parsed;
    const lines = sizes.stdout.split("\n");
    if (lines.pop() !== "" || lines.length !== ids.length) return parsed;
    const blobs = await shGit("git --no-replace-objects cat-file --batch < " + shq(input), worktree, undefined, {}, { bytes: true });
    if (blobs.code !== 0 || blobs.timedOut || !blobs.stdoutBytes) return parsed;
    const raw = blobs.stdoutBytes;
    let offset = 0;
    for (const [index, oid] of ids.entries()) {
      const header = lines[index]!;
      const newline = raw.indexOf(10, offset);
      if (newline < 0 || raw.toString("latin1", offset, newline) !== header) return new Map();
      offset = newline + 1;
      if (header === oid + " missing") continue;
      const prefix = oid + " blob ";
      const digits = header.slice(prefix.length);
      const bytes = Number(digits);
      if (!header.startsWith(prefix) || !/^\d+$/.test(digits) || !Number.isSafeInteger(bytes)
        || bytes >= raw.length - offset || raw[offset + bytes] !== 10) return new Map();
      try {
        JSON.parse(raw.toString("utf8", offset, offset + bytes));
        parsed.set(oid, bytes);
      } catch { /* invalid JSON remains logic */ }
      offset += bytes + 1;
    }
    return offset === raw.length ? parsed : new Map();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * R199: classify once over the whole TASK BASE and gated head trees, by pinned sha.
 * The reviewed tree only supplies additional blob identities that make a closure's addition logic.
 * An identical blob at any prior path is a move or reuse. An edited move has a new blob.
 */
export async function resolveDataFixtures(
  worktree: string, taskBase: string, head: string, globs: readonly string[], reviewed?: string,
): Promise<Map<string, DataFixtureAdmission>> {
  const admitted = new Map<string, DataFixtureAdmission>();
  if (!globs.length) return admitted;
  const commits = [...new Set(reviewed ? [taskBase, head, reviewed] : [taskBase, head])];
  const trees = new Map(await Promise.all(commits.map(async (commit) =>
    [commit, await readFixtureTree(worktree, commit)] as const)));
  const baseTree = trees.get(taskBase);
  const headTree = trees.get(head);
  const reviewedTree = reviewed ? trees.get(reviewed) : undefined;
  if (!baseTree || !headTree || (reviewed && !reviewedTree)) return admitted;

  const priorBlobs = new Set<string>();
  for (const tree of [baseTree, reviewedTree]) {
    if (!tree) continue;
    for (const entry of tree.values()) {
      if (entry.type === "blob") priorBlobs.add(entry.oid);
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  // A Git path can contain an interior line separator. Dotall lets the globstar's regex
  // cross it while keeping the same literal parens and dotfile matching as files[].
  const declarations = globs.map((glob) => ({ glob, matches: picomatch(literalParens(glob), { dot: true, flags: "s" }) }));
  const candidates = new Map<string, { oid: string; glob: string }>();
  for (const [rawPath, entry] of headTree) {
    if (entry.mode !== "100644" || entry.type !== "blob" || baseTree.has(rawPath) || priorBlobs.has(entry.oid)) continue;
    let path: string;
    try { path = decoder.decode(Buffer.from(rawPath, "latin1")); }
    catch { continue; }
    if (!isDataFixturePath(path)) continue;
    const declaration = declarations.find(({ matches }) => matches(path));
    if (declaration) candidates.set(path, { oid: entry.oid, glob: declaration.glob });
  }

  const blobSizes = await jsonBlobSizes(worktree, [...new Set([...candidates.values()].map(({ oid }) => oid))]);
  for (const [path, { oid, glob }] of candidates) {
    const bytes = blobSizes.get(oid);
    if (bytes !== undefined) admitted.set(path, { bytes, glob });
  }
  return admitted;
}

/** The original API now delegates to the provenance-backed measurement. */
export function setAsideRegenerableCaptures(diff: string): string {
  return measureArtifactDiff(diff).rendered;
}

// The default corpus is about 134 KiB. Capture bytes are bounded, never free;
// the floor avoids making a deliberately lowered logic cap reintroduce Q14.
export const MIN_CAPTURE_DIFF_CAP = 1_000_000;
export const CAPTURE_DIFF_CAP_MULTIPLIER = 4;

export function captureDiffCapFor(logicCap: number): number {
  return Math.max(MIN_CAPTURE_DIFF_CAP, logicCap * CAPTURE_DIFF_CAP_MULTIPLIER);
}
