import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import { followerGlobMembers, type CompileFollower } from "../config/config.js";
import { filesGlob } from "../graph/files-glob.js";
import type { Task } from "../graph/schema.js";
import { collateralHits, filesOverlap } from "./collateral.js";

export type OwnershipCorroboration =
  | { kind: "direct-import"; source: string }
  | { kind: "command-entry-spawn"; source: string; entry: "src/cli/index.ts" };

export type OwnershipFinding =
  | { code: "unowned-follower"; taskId: string; when: string; missing: string[]; detail: string }
  | { code: "unowned-test"; test: string; taskIds: string[]; corroboration?: OwnershipCorroboration; detail: string }
  | { code: "unowned-shape-oracle"; taskId: string; source: string; oracle: string; detail: string }
  | { code: "test-path-outside-allowlist"; taskId: string; test: string; path: string; detail: string }
  | { code: "unordered-context-write"; taskId: string; ownerTaskId: string; path: string; detail: string }
  | { code: "unowned-earlier-suite"; taskId: string; earlierTaskId: string; source: string; test: string; detail: string }
  | { code: "unowned-source-of-owned-test"; taskId: string; test: string; source: string; corroboration?: OwnershipCorroboration; detail: string };

export const SHAPE_ORACLES = [
  "tests/run/narration.test.ts",
  "tests/cli/brand-surfaces.test.ts",
  "tests/run/notify-identity.test.ts",
  "tests/run/outcome-projections.test.ts",
  "tests/cockpit/setup.test.ts",
] as const;

export const SHAPE_ORACLE_SOURCES = [
  "src/run/daemon.ts",
  "src/cli/commands/run.ts",
] as const;

export const SHAPE_ORACLE_MAP: Record<string, readonly string[]> = {
  "src/run/daemon.ts": SHAPE_ORACLES,
  "src/cli/commands/run.ts": SHAPE_ORACLES,
};

// A files[] entry touches a mapped shape-oracle source when it names it literally or by stem, or when
// the entry's glob — anchored or broad — matches the source AND the source exists in the repository
// being compiled: "src/run/**" owning this repository's daemon owns the five oracles, while the
// shipped sample PRD's "src/**" task in a repository holding no mapped source compiles clean.
// Anchored globs like "src/run/daemon.*" target the source specifically and touch it regardless.
function touchesSource(files: readonly string[], source: string, repoRoot?: string): boolean {
  const stem = source.replace(/\.(?:[cm]?[jt]sx?)$/, "");
  return files.some((entry) => {
    if (entry === source || entry === stem) return true;
    const special = entry.search(/[*?{[]/);
    if (special === -1) return false;
    if (!filesGlob([entry])(source)) return false;
    if (entry.slice(0, special) === `${stem}.`) return true;
    return repoRoot !== undefined && existsSync(join(repoRoot, source));
  });
}

type TestSource = { path: string; text: string };

const normalize = (path: string): string => path.replace(/^\.\//, "").split("\\").join("/");

function testSources(repoRoot: string): TestSource[] {
  const root = join(repoRoot, "tests");
  try {
    return readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".test.ts"))
      .sort()
      .flatMap((path) => {
        try {
          return [{ path: `tests/${normalize(path)}`, text: readFileSync(join(root, path), "utf8") }];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

// Conventional, not universal: a name match supplies candidates only. Compile may refuse one when the
// test itself also supplies one of the two corroborating edges below; the raw name mapping stays data.
type NamedSource = { taskId: string; source: string; fromGlob: boolean };

function sourceFiles(repoRoot: string): string[] {
  const root = join(repoRoot, "src");
  try {
    return readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => /\.(?:[cm]?[jt]sx?)$/.test(path))
      .map((path) => `src/${normalize(path)}`)
      .sort();
  } catch {
    return [];
  }
}

// OBS-898: expand the task's source declarations against ONE source-tree listing, once per compile.
// Tests then query this in-memory index; neither a test file nor a second corroboration pass can
// trigger another source walk or glob expansion.
function namedSourceIndex(tasks: readonly Task[], allSources: readonly string[]): NamedSource[] {
  const matches = new Map<string, NamedSource>();
  for (const task of tasks) {
    for (const entry of task.files.map(normalize).filter((path) => path.startsWith("src/"))) {
      const fromGlob = /[*?{[]/.test(entry);
      const entries = fromGlob ? allSources.filter(filesGlob(entry)) : [entry];
      for (const sourcePath of entries) {
        matches.set(`${task.id}:${sourcePath}`, { taskId: task.id, source: sourcePath, fromGlob });
      }
    }
  }
  return [...matches.values()];
}

function namedSources(test: string, index: readonly NamedSource[]): NamedSource[] {
  const stem = basename(test).replace(/\.test\.ts$/, "");
  return index.filter(({ source }) => {
    const sourceStem = basename(source, extname(source));
    return stem === sourceStem || stem.startsWith(`${sourceStem}-`);
  });
}

const moduleKey = (path: string): string => normalize(path).replace(/\.(?:[cm]?[jt]sx?)$/, "");

function directImportSpecifiers(text: string): string[] {
  // Comments cannot create an edge. Keep strings intact because they are the import target.
  const source = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const specifiers = new Set<string>();
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?(?:[\w$*{},\s]+?\s+from\s+)?["']([^"']+)["']/g)) {
    specifiers.add(match[1]);
  }
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.add(match[1]);
  }
  return [...specifiers];
}

function directlyImports(test: TestSource, source: string): boolean {
  // DIRECT is load-bearing: do not walk through imported helpers. src/run/journal.ts alone has 84
  // test importers in the measured tree, so transitive closure would recreate the raw alarm flood.
  const target = moduleKey(source);
  return directImportSpecifiers(test.text).some((specifier) => {
    const imported = specifier.startsWith(".")
      ? posix.normalize(posix.join(posix.dirname(test.path), specifier))
      : specifier.startsWith("src/") ? specifier : "";
    return imported !== "" && moduleKey(imported) === target;
  });
}

function invokesChildProcessSpawn(text: string): boolean {
  const source = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const bindings = new Set<string>();
  for (const match of source.matchAll(/\bimport\s*{([^}]*)}\s*from\s*["'](?:node:)?child_process["']/g)) {
    for (const member of match[1].split(",")) {
      const binding = member.trim().match(/^spawn(?:Sync)?(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (binding) bindings.add(binding[1] ?? member.trim());
    }
  }
  for (const match of source.matchAll(/\bimport\s*\*\s*as\s*([A-Za-z_$][\w$]*)\s*from\s*["'](?:node:)?child_process["']/g)) {
    if (new RegExp(`\\b${match[1]}\\.spawn(?:Sync)?\\s*\\(`).test(source)) return true;
  }
  return [...bindings].some((binding) => new RegExp(`\\b${binding}\\s*\\(`).test(source));
}

function mentionsCommandEntry(text: string): boolean {
  return /(?:^|\/)src\/cli\/index\.(?:ts|js)\b/.test(text)
    || /["'`]src["'`]\s*,\s*["'`]cli["'`]\s*,\s*["'`]index\.(?:ts|js)["'`]/.test(text);
}

function corroborateSource(test: TestSource, sourcePath: string): OwnershipCorroboration | undefined {
  const executable = test.text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  if (!/\b(?:test|it)(?:\.(?:concurrent|each|fails|only|skip|todo))*\s*\(/.test(executable)) return undefined;
  if (directlyImports(test, sourcePath)) return { kind: "direct-import", source: sourcePath };
  if (invokesChildProcessSpawn(test.text) && mentionsCommandEntry(test.text)) {
    if (/^src\/cli\/commands\/[^/]+\.(?:[cm]?[jt]sx?)$/.test(sourcePath)) {
      return { kind: "command-entry-spawn", source: sourcePath, entry: "src/cli/index.ts" };
    }
  }
  return undefined;
}

function corroboration(test: TestSource, matches: readonly NamedSource[]): OwnershipCorroboration | undefined {
  for (const match of matches) {
    const evidence = corroborateSource(test, match.source);
    if (evidence) return evidence;
  }
  return undefined;
}

function repositoryPaths(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(/["'`]((?:src|tests|fixtures|scripts|skills|docs|\.claude)\/[^"'`\s]+)["'`]/g)) {
    paths.add(normalize(match[1]));
  }
  return [...paths].sort();
}

function* dependencies(task: Task, byId: ReadonlyMap<string, Task>): Generator<string> {
  const seen = new Set<string>();
  const pending = [...task.deps];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    yield id;
    pending.push(...(byId.get(id)?.deps ?? []));
  }
}

function dependencyOrdered(a: Task, b: Task, byId: ReadonlyMap<string, Task>): boolean {
  for (const id of dependencies(a, byId)) if (id === b.id) return true;
  for (const id of dependencies(b, byId)) if (id === a.id) return true;
  return false;
}

const underTests = (path: string): boolean => path.replace(/^\.\//, "").startsWith("tests/");

// Queue row 634 (W1): use the graph's filesOverlap evidence. A literal controls a
// containment hit, and either test-rooted operand confines an intersection to tests/.
function sharedSource(earlier: Task, later: Task): string | undefined {
  const witnesses = filesOverlap(earlier.files, later.files).flatMap((hit) => {
    const [member, container] = hit.split(" ⊂ ");
    if (container !== undefined) return underTests(member) ? [] : [member];
    const operands = hit.split(" ∩ ");
    if (operands.some(underTests)) return [];
    // Identical patterns are returned before brace expansion. Ask the same overlap
    // rules for their members so a brace list entirely under tests/ can be excluded.
    if (operands.length === 1 && hit.includes("{")) {
      const members = filesOverlap([hit], ["**"]);
      if (members.length > 0 && members.every((part) => part.split(" ∩ ").some(underTests))) return [];
    }
    return [hit];
  });
  return witnesses.find((hit) => !/[*?[\]{}]/.test(hit)) ?? witnesses[0];
}

function earlierSuiteFindings(tasks: readonly Task[], byId: ReadonlyMap<string, Task>): OwnershipFinding[] {
  const suitesById = new Map<string, Set<string>>();
  for (const task of tasks) {
    const suites = new Set(task.acceptance.flatMap((item) =>
      typeof item !== "string" && item.oracle === "test" && item.landing ? [item.landing] : []));
    if (suites.size > 0) suitesById.set(task.id, suites);
  }

  const findings: OwnershipFinding[] = [];
  if (suitesById.size === 0) return findings;
  for (const later of tasks) {
    if (later.files.length === 0) continue;
    const owns = filesGlob(later.files.map(normalize));
    for (const id of dependencies(later, byId)) {
      const suites = suitesById.get(id);
      if (!suites || id === later.id) continue;
      const earlier = byId.get(id)!;
      const source = sharedSource(earlier, later);
      if (source === undefined) continue;
      for (const test of suites) {
        if (owns(normalize(test))) continue;
        findings.push({
          code: "unowned-earlier-suite",
          taskId: later.id,
          earlierTaskId: id,
          source,
          test,
          detail: `${later.id} depends on ${id} and both declare ${source}, but ${later.id}.files[] does not own ${id}'s suite ${test}`,
        });
      }
    }
  }
  return findings;
}

function repositoryOwnershipFindings(
  tasks: readonly Task[],
  byId: ReadonlyMap<string, Task>,
  repoRoot: string,
): OwnershipFinding[] {
  const sources = testSources(repoRoot);
  const sourceByPath = new Map(sources.map((source) => [source.path, source]));
  const indexed = tasks.map((task) => {
    const files = task.files.map(normalize);
    const context = task.context.map(normalize);
    return {
      task,
      files,
      owns: files.length === 0 ? () => false : filesGlob(files),
      allows: files.length === 0 ? () => true : filesGlob([...files, ...context]),
    };
  });
  const owners = (path: string) => indexed.filter(({ owns }) => owns(path));

  const predictedBy = new Map<string, Set<string>>();
  for (const [taskId, hits] of collateralHits(tasks, repoRoot)) {
    for (const hit of hits) {
      if (!sourceByPath.has(hit)) continue;
      const ids = predictedBy.get(hit) ?? new Set<string>();
      ids.add(taskId);
      predictedBy.set(hit, ids);
    }
  }
  const globOwnedTests = new Map<string, Set<string>>();
  const allSources = sourceFiles(repoRoot);
  const namedIndex = namedSourceIndex(tasks, allSources);
  for (const source of sources) {
    const ids = predictedBy.get(source.path) ?? new Set<string>();
    for (const named of namedSources(source.path, namedIndex)) {
      ids.add(named.taskId);
      if (named.fromGlob) {
        const owners = globOwnedTests.get(source.path) ?? new Set<string>();
        owners.add(named.taskId);
        globOwnedTests.set(source.path, owners);
      }
    }
    if (ids.size > 0) predictedBy.set(source.path, ids);
  }

  const findings: OwnershipFinding[] = [];
  for (const [test, taskIds] of predictedBy) {
    if (owners(test).length === 0 && !(globOwnedTests.get(test)?.size)) {
      const ids = [...taskIds].sort();
      const source = sourceByPath.get(test)!;
      const evidence = corroboration(source, namedSources(test, namedIndex));
      findings.push({
        code: "unowned-test",
        test,
        taskIds: ids,
        ...(evidence ? { corroboration: evidence } : {}),
        detail: `${test} is a dedicated test of source owned by ${ids.join(", ")} but no task owns the test`
          + (evidence?.kind === "direct-import" ? `; it imports ${evidence.source} directly`
            : evidence?.kind === "command-entry-spawn"
              ? `; it spawns ${evidence.entry} to exercise ${evidence.source}` : ""),
      });
    }
  }
  for (const entry of indexed) {
    for (const [source, oracles] of Object.entries(SHAPE_ORACLE_MAP)) {
      if (!touchesSource(entry.files, source, repoRoot)) continue;
      for (const oracle of oracles) {
        if (!entry.owns(oracle)) {
          findings.push({
            code: "unowned-shape-oracle",
            taskId: entry.task.id,
            source,
            oracle,
            detail: `${entry.task.id} touches ${source} without owning shape oracle ${oracle}`,
          });
        }
      }
    }
  }

  for (const test of sources) {
    const testOwners = owners(test.path);
    if (testOwners.length === 0) continue;
    const testStem = basename(test.path).replace(/\.test\.ts$/, "");
    for (const sourcePath of allSources) {
      if (owners(sourcePath).length > 0) continue;
      const sourceStem = basename(sourcePath, extname(sourcePath));
      if (testStem !== sourceStem && !testStem.startsWith(`${sourceStem}-`)) continue;
      const evidence = corroborateSource(test, sourcePath);
      if (!evidence) continue;
      for (const owner of testOwners) {
        findings.push({
          code: "unowned-source-of-owned-test",
          taskId: owner.task.id,
          test: test.path,
          source: sourcePath,
          corroboration: evidence,
          detail: `${test.path} owned by ${owner.task.id} is a dedicated test of ${sourcePath} but no task owns ${sourcePath}`
            + (evidence.kind === "direct-import" ? `; it imports ${evidence.source} directly`
              : evidence.kind === "command-entry-spawn"
                ? `; it spawns ${evidence.entry} to exercise ${evidence.source}` : ""),
        });
      }
    }
  }


  for (const source of sources) {
    for (const owner of owners(source.path)) {
      for (const path of repositoryPaths(source.text)) {
        if (!owner.allows(path)) {
          findings.push({
            code: "test-path-outside-allowlist",
            taskId: owner.task.id,
            test: source.path,
            path,
            detail: `${source.path} owned by ${owner.task.id} references ${path} outside that task's files[] and context[]`,
          });
        }
      }
    }
  }

  for (const reader of indexed) {
    for (const entry of reader.task.context.map(normalize)) {
      for (const owner of owners(entry)) {
        if (owner.task.id === reader.task.id || dependencyOrdered(reader.task, owner.task, byId)) continue;
        findings.push({
          code: "unordered-context-write",
          taskId: reader.task.id,
          ownerTaskId: owner.task.id,
          path: entry,
          detail: `${reader.task.id} names ${entry} as context while ${owner.task.id} owns it for writing, with no dependency order between them`,
        });
      }
    }
  }
  return findings;
}

const globSegment = /[*?[\]{}]/;

function followerPrefix(member: string): string {
  const segments = member.split("/");
  const firstGlob = segments.findIndex((part) => globSegment.test(part));
  return segments.slice(0, firstGlob < 0 ? -1 : firstGlob).join("/");
}

function followerFindings(tasks: readonly Task[], rows: readonly CompileFollower[]): OwnershipFinding[] {
  if (rows.length === 0) return [];
  const followers = rows.map(({ when, own }) => ({
    when,
    own: [...new Set(own)].sort(),
    matches: globSegment.test(when) ? filesGlob(when) : (path: string) => path === when,
    prefixes: followerGlobMembers(when)!.map(followerPrefix),
  }));
  const findings: OwnershipFinding[] = [];
  for (const task of tasks) {
    // W2 M1–M2: an unrestricted scope or any member without safe directory analysis reaches
    // every row. Check safety across the entire scope before making any M3 or M4 miss.
    const members = task.files.flatMap((entry) => followerGlobMembers(entry.replace(/^\.\//, "")) ?? [""]);
    const scope = members.map((member) => ({ member, prefix: followerPrefix(member) }));
    const uncertain = scope.length === 0 || scope.some(({ prefix }) => prefix === "");
    const owns = task.files.length ? filesGlob(task.files) : () => false;
    for (const { when, own, matches, prefixes } of followers) {
      // W2 M3: a safe literal is matched against the row. M4: a safe glob can intersect
      // any row member with a comparable directory prefix, comparing whole segments.
      const reaches = uncertain || scope.some(({ member, prefix }) => globSegment.test(member)
        ? prefixes.some((other) => other === "" || prefix === other
          || prefix.startsWith(`${other}/`) || other.startsWith(`${prefix}/`))
        : matches(member));
      if (!reaches) continue;
      const missing = own.filter((path) => !owns(path));
      if (missing.length > 0) findings.push({
        code: "unowned-follower", taskId: task.id, when, missing,
        detail: `${task.id} can touch follower glob ${when} but does not own ${missing.join(", ")}`,
      });
    }
  }
  return findings;
}

/** Cross-task ownership evidence. Findings describe the graph without changing it. */
export function ownershipFindings(
  tasks: readonly Task[],
  repoRoot?: string,
  followers: readonly CompileFollower[] = [],
): OwnershipFinding[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const findings = repoRoot ? repositoryOwnershipFindings(tasks, byId, repoRoot) : [];
  findings.push(...earlierSuiteFindings(tasks, byId));
  findings.push(...followerFindings(tasks, followers));
  const target = (f: OwnershipFinding): string => {
    switch (f.code) {
      case "unowned-test": return f.test;
      case "unowned-follower": return f.when;
      case "unowned-shape-oracle": return f.oracle;
      case "test-path-outside-allowlist": return f.test;
      case "unordered-context-write": return f.path;
      case "unowned-earlier-suite":
      case "unowned-source-of-owned-test": return f.test;
    }
  };
  return findings.sort((a, b) => {
    const taskA = "taskId" in a ? a.taskId : "";
    const taskB = "taskId" in b ? b.taskId : "";
    return `${a.code}:${target(a)}:${taskA}`.localeCompare(`${b.code}:${target(b)}:${taskB}`);
  });
}

export function renderOwnershipFinding(finding: OwnershipFinding): string {
  return `tickmarkr: ownership-lint[${finding.code}]: ${finding.detail}`;
}

export function blocksCompile(finding: OwnershipFinding): boolean {
  return (finding.code === "unowned-test" && finding.corroboration !== undefined)
    || finding.code === "unowned-shape-oracle" || finding.code === "unowned-follower";
}
