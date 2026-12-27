import type { ScopeCollateralVerdict } from "../compile/collateral.js";
import type { GateResult } from "../gates/types.js";
import { filesGlob } from "../graph/files-glob.js";

// Queue row 635: approve and the daemon share the literal check for repair hints.
/** Exact literals in the shared files[] matcher, including its literal parentheses convention. */
export function grantableRepairPath(path: string): boolean {
  return /^[A-Za-z0-9/ #$%&'()+\-.:;<=>@\]^_}~`]+$/.test(path)
    && !path.startsWith(":") && !path.startsWith("/") && !path.endsWith("/")
    && !path.startsWith(" ") && !path.endsWith(" ")
    && path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** Pure decision table of the scope-red disposition (OBS-1077, OBS-1074 residual): no filesystem,
 * process, clock or journal. The caller supplies the inventory and performs every side effect. */

export type RepairDispositionKind = "fund-repair" | "scope-request" | "authoring" | "none";

export interface RepairDisposition {
  kind: RepairDispositionKind;
  /** Queue row 235 (D-2134): validated inventory paths or explicitly declared oracle landings. */
  paths: string[];
  reason: string;
  /** which evidence decided: a gate name, "worker" for a refusal, absent for the ordinary disposition */
  source?: string;
  /** an independent classification that kept priority over path prose */
  blocker?: "infra" | "scope-collateral";
  /** candidates that bound to nothing, or to more than one path; evidence, never approval advice */
  diagnostics: ScopeHintDiagnostic[];
}

export interface ScopeHintDiagnostic {
  candidate: string;
  kind: "unresolved" | "ambiguous";
  matches: string[];
  reason: string;
}

export interface ScopeHintResolution {
  resolved: string[];
  diagnostics: ScopeHintDiagnostic[];
}

export interface RepairDispositionInput {
  /** the failing gate results (passing rows are ignored) */
  results: readonly GateResult[];
  files: readonly string[];
  /** the worker's refusal summary — present only when the worker reported ok:false */
  refusalSummary?: string;
  /** task tree plus diff, deleted tracked paths included */
  inventory: Iterable<string>;
}

const failed = (g: GateResult) => !(g.pass || g.meta?.skipped === true) || g.meta?.infra === true;
const REFUSAL_RE = /outside|out.of.scope|allowlist|scope expansion|not (?:in|own)|unowned/i;
/** Queue row 410: the repair brief's lawful report, read up to its first delimiter and no further. */
const LAWFUL_RE = /infeasible inside files\[\]:(.*?)(?: — | - |;|$)/is;

/** Queue row 410: the paths of the lawful `infeasible inside files[]: <paths>` form, comma or space
 * separated; undefined when the summary does not carry the form. Text after the delimiter is never read. */
export const lawfulInfeasiblePaths = (summary: string): string[] | undefined => {
  const list = LAWFUL_RE.exec(summary)?.[1];
  // A path token is a maximal run of non-comma, non-whitespace characters, passed exactly as written
  // (src/trailing., 'leading.ts, Dockerfile, src/über.ts): no character is trimmed or cleaned.
  return list === undefined ? undefined : list.match(/[^\s,]+/g) ?? [];
};

const conventionalFile = /^(?:LICEN[CS]E|README|COPYING|AUTHORS|CHANGELOG|CONTRIBUTING|CODEOWNERS|Makefile|Dockerfile|Containerfile|Procfile|Gemfile|Rakefile|Justfile|Jenkinsfile|Vagrantfile|CMakeLists)$/;

/** Queue row 230: numeric or normalized (#) source positions end a path, named parentheses stay.
 * Dotfiles and conventional names stand alone. Any other word, a log prefix such as NOTICE included, needs a
 * quotation or a source position as well as an inventory match. */
export function namedPaths(text: string): string[] {
  const paths = [...text.matchAll(/(?:^|[\s`'"])((?:[A-Za-z0-9_@.()[\]-]+\/)+(?:[A-Za-z0-9_@.[\]-]|\([A-Za-z0-9_@.[\]-]*\))+|(?:[A-Za-z0-9_@-]|\([A-Za-z0-9_@.[\]-]*\))+(?:\.(?:[A-Za-z0-9_-]|\([A-Za-z0-9_@.[\]-]*\))+)+)(?=$|[\s`'"),:;.!?]|\((?:\d+|#),\s*(?:\d+|#)\))/g)]
    .map((match) => match[1]!.replace(/^\.\//, "").replace(/\.$/, ""))
    .filter((path) => !path.split("/").includes(".."));
  for (const match of text.matchAll(/(?:^|\s)([\x60'"]?)(\.?[A-Za-z_][\w-]*(?:\.[\w-]+)*)\1(?=$|[\s),:;.!?])/g)) {
    const name = match[2]!;
    if (name.startsWith(".") || !name.includes(".") && (conventionalFile.test(name)
      || match[1] || /^:\d+/.test(text.slice(match.index + match[0].length)))) paths.push(name);
  }
  return paths;
}

/** Binds candidates to the SUPPLIED inventory and nothing else: an exact path, else a unique
 * path-suffix. Anything unbound or bound twice comes back as a non-executable diagnostic. */
export function resolveScopeHints(candidates: Iterable<string>, inventory: Iterable<string>): ScopeHintResolution {
  const known = new Set(inventory);
  const resolved = new Set<string>();
  const diagnostics: ScopeHintDiagnostic[] = [];
  for (const candidate of new Set(candidates)) {
    if (known.has(candidate)) { resolved.add(candidate); continue; }
    const matches = [...known].filter((path) => path.endsWith(`/${candidate}`)).sort();
    if (matches.length === 1) resolved.add(matches[0]!);
    else diagnostics.push(matches.length === 0
      ? { candidate, kind: "unresolved", matches, reason: `scope hint resolves to nothing in the task tree: ${candidate}` }
      : { candidate, kind: "ambiguous", matches, reason: `scope hint ${candidate} matches ${matches.length} paths: ${matches.join(", ")}` });
  }
  return { resolved: [...resolved].sort(), diagnostics };
}

/** A duration, ratio, count or version (0.5s, 0/1, 6.45, 0.5sec, v2.35.0, v1.2.3-rc.1): never a path unless tracked
 * under that exact name. A numeric path suffix (2024/01 for data/2024/01) reads the same as a ratio, so it needs its full path. */
const QUANTITY_RE = new RegExp([
  /v?\d+(?:[./]\d+)*/, // count, ratio, decimal, version
  // Keep versioned documents and sources such as v2.35.1-notes.spec.md and 1.2.3-config.toml.
  /(?!.*\.(?:md|txt|sql|jsonl?|ya?ml|toml|ini|cfg|conf|env|xml|csv|tsv|lock|snap|svg|[cm]?[jt]sx?|py|rb|rs|go|java|kt|swift|c|h|cpp|sh|html|css|scss)$)v?\d+(?:\.\d+){2,}-[0-9a-z-]+(?:\.[0-9a-z-]+)*/,
  /\d+(?:[./]\d+)*(?:ns|us|ms|s|m|h|d|w|x|b|k|kb|mb|gb|tb|kib|mib|gib|(?:milli|micro|nano)?sec(?:ond)?s?|msecs?|min(?:ute)?s?|h(?:ou)?rs?|days?|weeks?)/, // closed units
].map((form) => `^(?:${form.source})$`).join("|"), "i");
const extensionOf = (path: string) => /[^/]\.([A-Za-z][A-Za-z0-9]*)$/.exec(path)?.[1];

/** Binds path-shaped tokens lexed from PROSE. A tracked path always binds; a token that binds to nothing is
 * reported only when it looks like a project path: a separator plus an extension or a tracked top-level
 * directory, or a bare name whose extension the project uses. Typed paths go to resolveScopeHints directly. */
export function resolveProseHints(candidates: readonly string[], inventory: readonly string[]): ScopeHintResolution {
  const known = new Set(inventory);
  const r = resolveScopeHints(candidates.filter((path) => known.has(path) || !QUANTITY_RE.test(path)), inventory);
  if (!r.diagnostics.length) return r;
  const roots = new Set(inventory.filter((path) => path.includes("/")).map((path) => path.split("/")[0]!));
  const extensions = new Set(inventory.map(extensionOf));
  const credible = ({ candidate, kind }: ScopeHintDiagnostic) => {
    if (kind === "ambiguous") return true;
    const extension = extensionOf(candidate);
    return candidate.includes("/") ? extension !== undefined || roots.has(candidate.split("/")[0]!)
      : extension !== undefined && extensions.has(extension);
  };
  return { ...r, diagnostics: r.diagnostics.filter(credible) };
}

export function classifyRepairDisposition(input: RepairDispositionInput): RepairDisposition {
  const reds = input.results.filter(failed);
  const none = (reason: string, extra: Partial<RepairDisposition> = {}): RepairDisposition =>
    ({ kind: "none", paths: [], reason, diagnostics: [], ...extra });

  // Independent classifications first: prose naming a path never erases them.
  const infra = reds.find((g) => g.meta?.infra === true);
  if (infra) return none(`${infra.gate}: infra red keeps its own classification`, { source: infra.gate, blocker: "infra" });
  const verdict = reds.find((g) => g.gate === "scope")?.meta?.collateral as ScopeCollateralVerdict | undefined;
  if (verdict) {
    return verdict.authoring
      ? { kind: "authoring", paths: [...verdict.predicted], reason: verdict.repair, source: "scope", blocker: "scope-collateral", diagnostics: [] }
      : none("scope: collateral verdict has unpredicted offenders — ordinary chargeable disposition", { source: "scope", blocker: "scope-collateral" });
  }
  if (input.files.length === 0) return none("task declares no files[]");

  const allowed = filesGlob([...input.files]);
  const inventory = [...input.inventory];
  const unowned = (text: string, typed?: readonly string[]) => {
    const r = typed ? resolveScopeHints(typed.filter((path) => !allowed(path)), inventory)
      : resolveProseHints(namedPaths(text).filter((path) => !allowed(path)), inventory);
    return { paths: r.resolved.filter((path) => !allowed(path)), diagnostics: r.diagnostics };
  };
  const owned = (text: string) => resolveProseHints(namedPaths(text), inventory).resolved.some(allowed);
  // Queue row 235 (D-2134): acceptance prose quotes declarations; only execution and typed evidence
  // attribute a repair. A misplaced declared landing is authoritative even when it was never written.
  // Oracle output is prose; a judgment's paths are typed.
  const acceptanceEvidence = (g: GateResult): { paths: string[]; landings: string[]; resolve: typeof resolveProseHints } => {
    if (Array.isArray(g.meta?.oracles)) {
      const paths: string[] = [];
      const landings: string[] = [];
      for (const oracle of g.meta.oracles) {
        if (!oracle || typeof oracle !== "object") continue;
        if (typeof oracle.output === "string") paths.push(...namedPaths(oracle.output));
        if (["absent", "elsewhere", "untitled"].includes(oracle.failure) && typeof oracle.landing === "string" && !allowed(oracle.landing)) {
          landings.push(oracle.landing);
        }
      }
      return { paths, landings, resolve: resolveProseHints };
    }
    const judgment = g.meta?.judgment;
    const criteria = Array.isArray(judgment) ? judgment
      : judgment && typeof judgment === "object" && "criteria" in judgment ? judgment.criteria : undefined;
    const paths = Array.isArray(criteria) ? criteria.flatMap((row) =>
      row?.met === false && Array.isArray(row.paths) ? row.paths.filter((path: unknown) => typeof path === "string") : []) : [];
    return { paths, landings: [], resolve: resolveScopeHints };
  };

  const summary = input.refusalSummary;
  const lawful = summary === undefined ? undefined : lawfulInfeasiblePaths(summary);
  const refusal = lawful !== undefined ? unowned("", lawful)
    : summary !== undefined && REFUSAL_RE.test(summary) ? unowned(summary) : { paths: [], diagnostics: [] };
  // A test gate names where the ASSERTION lives — a detection site, not the code that needs fixing.
  const sites = reds.filter((g) => g.gate === "test").map((g) => unowned(g.details));
  const others = reds.filter((g) => g.gate !== "test");
  const evidence = others.map((g) => g.gate === "acceptance" ? acceptanceEvidence(g) : undefined);
  const hints = others.map((g, i) => {
    const e = evidence[i];
    if (!e) return unowned(g.details);
    const r = e.resolve(e.paths.filter((path) => !allowed(path)), inventory);
    return { paths: [...e.landings, ...r.resolved.filter((path) => !allowed(path))], diagnostics: r.diagnostics };
  });
  const diagnostics = [refusal, ...sites, ...hints].flatMap((r) => r.diagnostics)
    .filter((d, i, all) => all.findIndex((o) => o.candidate === d.candidate) === i);
  const uniq = (rs: { paths: string[] }[]) => [...new Set(rs.flatMap((r) => r.paths))].sort();

  if (refusal.paths.length) {
    return { kind: "scope-request", paths: refusal.paths, source: "worker", diagnostics,
      reason: `worker refusal names unowned paths: ${refusal.paths.join(", ")}` };
  }
  const repair = uniq(hints);
  if (repair.length && !others.some((g, i) => evidence[i]
    ? evidence[i]!.resolve(evidence[i]!.paths, inventory).resolved.some(allowed) : owned(g.details))) {
    const review = others.some((g) => g.gate === "review");
    return { kind: review ? "scope-request" : "authoring", paths: repair, source: others[0]!.gate, diagnostics,
      reason: `files[] repair hint: ${repair.join(", ")}` };
  }
  const detection = uniq(sites);
  if (detection.length) {
    return { kind: "fund-repair", paths: detection, source: "test", diagnostics,
      reason: `test gate names a detection site, not an out-of-scope repair: ${detection.join(", ")}` };
  }
  // Unknown attribution never blocks funding: the ordinary chargeable disposition applies.
  return none("no attributable out-of-scope repair — ordinary chargeable disposition", { diagnostics });
}
