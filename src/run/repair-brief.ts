// What a worker reads about a red gate and about the work it already committed: everything it has to act on once,
// and long output or its own diff by reference (REPAIR-BRIEF-DIET).
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { failureHeadline } from "../gates/baseline.js";
import { MASK, redactSecrets } from "./redact.js";

/** A failure this small is quoted whole. */
const INLINE_BYTES = 8_192;
const LINE_CHARS = 600;
const MESSAGE_CHARS = 700;
/** Room for the names of the failing tests whose messages did not fit: a few hundred of them. */
const NAMES_BYTES = 32_768;
/** How much of one unmet criterion's explanation is kept: the lines after its first, and the characters of one line. */
const REASON_LINES = 20;
const REASON_CHARS = 4_000;
/** Nothing is cut shorter than this: less says too little to be worth its line. */
const MIN_CHARS = 80;

type Evidence = { test: string; text: string };

/** What each item may take of `room`: all of it when it is small, and an even share of what the small ones leave. */
function evenShare(sizes: readonly number[], room: number): number {
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [at, size] of sorted.entries()) {
    const share = Math.floor(room / (sorted.length - at));
    if (size > share) return share;
    room -= size;
  }
  return Infinity;
}

function evidenceOf(value: unknown): Evidence[] {
  return Array.isArray(value) ? value.filter((row): row is Evidence => row !== null && typeof row === "object"
    && typeof row.test === "string" && typeof row.text === "string") : [];
}

const clipped = (text: string, chars: number): string => text.length <= chars + 40 ? text // the note below would be longer than what it replaces
  : `${text.slice(0, chars * 2 / 3)} … ${text.length - chars} characters left out … ${text.slice(text.length - chars / 3)}`;

/** `cut` with the most characters whose result still takes no more than `bytes`, down to the shortest cut there is. */
function within(text: string, bytes: number, most: number, cut: (text: string, chars: number) => string): string {
  for (let chars = Math.min(most, bytes); ; chars = Math.floor(chars * 0.8)) {
    const short = cut(text, Math.max(MIN_CHARS, chars));
    if (chars <= MIN_CHARS || Buffer.byteLength(short) <= bytes) return short;
  }
}

/**
 * The lines that say which criterion is unmet and why, as much of each as there is room for: a command's or a judge's own
 * line for every criterion first, then what was said about each, a line of every criterion in turn. A judge's reason
 * may run over several lines and paragraphs.
 */
function unmetLines(lines: string[]): Map<number, string> {
  const criteria: number[][] = [];
  let open = false;
  for (const [at, line] of lines.entries()) {
    if (line.startsWith("✗ ") || line.startsWith("oracle failed: ")) { criteria.push([at]); open = true; }
    else if (line.startsWith("✓ ")) open = false;
    else if (open && criteria.at(-1)!.length <= REASON_LINES) criteria.at(-1)!.push(at);
  }
  const unmet = new Map<number, string>();
  let room = NAMES_BYTES;
  for (let depth = 0; depth <= REASON_LINES && room > 0; depth++) {
    const row = criteria.flatMap((said) => said[depth] ?? []);
    const share = evenShare(row.map((at) => Buffer.byteLength(lines[at]!) + 1), room);
    for (const at of row) {
      const text = within(lines[at]!, share - 1, REASON_CHARS, clipped);
      if ((room -= Buffer.byteLength(text) + 1) < 0) break;
      unmet.set(at, text);
    }
  }
  return unmet;
}

/** The lines that fit from both ends, the `wanted` ones first, and which of them those are. */
function bothEnds(all: string[], wanted: ReadonlyMap<number, string>): { text: string; kept: Set<number> } {
  const lines = all.map((line, at) => wanted.get(at) ?? clipped(line, LINE_CHARS));
  const kept = new Set(wanted.keys());
  let room = INLINE_BYTES;
  for (let from = 0, to = lines.length - 1, taken = 0; from <= to; taken++) {
    // Two lines from the end for each one from the start: a command says why it failed last.
    const at = taken % 3 === 0 ? from++ : to--;
    if (kept.has(at)) continue;
    room -= Buffer.byteLength(lines[at]!) + 1;
    if (room < 0) break;
    kept.add(at);
  }
  const shown: string[] = [];
  let skipped = 0;
  for (const [at, line] of lines.entries()) {
    if (!kept.has(at)) { skipped++; continue; }
    if (skipped) shown.push(`… ${skipped} lines left out …`);
    skipped = 0;
    shown.push(line);
  }
  if (skipped) shown.push(`… ${skipped} lines left out …`);
  return { text: shown.join("\n"), kept };
}

/** Keep the full output beside the run. It only helps the worker, so a folder that cannot take it fails nothing. */
function kept(text: string, gate: string, runDir: string): string {
  const dir = join(runDir, "gate-output");
  const file = join(dir, `${gate}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}.txt`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    if (!lstatSync(dir).isDirectory()) throw new Error("not a folder of this run");
    // Written whole or not at all, and never through a link.
    writeFileSync(tmp, text, { flag: "wx" });
    renameSync(tmp, file);
    return `Full output: ${file}`;
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* the same folder refused it */ }
    return "The full output could not be saved.";
  }
}

/** A failure line without the message pytest or Vitest puts behind the name. */
function bare(name: string): string {
  const at = name.indexOf("::");
  if (at === -1) return name.replace(/: (?:[A-Z]\w*)?(?:Error|Exception)(?::.*)?$/, "");
  const id = /::[^[\s]+(?:\[.*?\])?(?= - )/y; // tried at this one place: a name may hold a whole input
  id.lastIndex = at;
  return id.test(name) ? name.slice(0, id.lastIndex) : name;
}
const middleCut = (name: string, chars: number): string =>
  name.length <= chars ? name : `${name.slice(0, chars >> 1)} … ${name.slice(-(chars >> 1))}`;

/**
 * Names while they fit, then how many more. When not all fit whole, first their messages go, then the long ones lose
 * their middle: a path starts them and a test's own name ends them.
 */
function named(all: string[], heading: string): string[] {
  const size = (names: string[]): number[] => names.map((name) => Buffer.byteLength(name) + 3);
  const names = evenShare(size(all), NAMES_BYTES) === Infinity ? all : [...new Set(all.map(bare))];
  const share = evenShare(size(names), NAMES_BYTES);
  let room = NAMES_BYTES;
  const shown = names.map((name) => `- ${within(name, share - 3, LINE_CHARS, middleCut)}`).filter((line) => (room -= Buffer.byteLength(line) + 1) >= 0);
  return shown.length ? [heading, ...shown, ...(names.length > shown.length ? [`… and ${names.length - shown.length} more`] : [])] : [];
}

const failName = (line: string): string => line.trim().replace(/^FAIL\s+/, "");
/** The failing tests a runner's text names: its FAIL lines, without the message a line may carry. */
const failLines = (details: string): string[] =>
  [...new Set(details.split("\n").filter((line) => /^\s*FAIL\s+\S/.test(line)).map(failName))];

/**
 * Whether `tests` holds the test a line names: alone, with its Vitest project, or followed by its message. A name may
 * hold a whole input with a `: ` at every step, so a part of the line is read only when its length can be a test's.
 */
function holds(tests: Set<string>, lengths: Set<number>, line: string): boolean {
  const named = (end: number): boolean => lengths.has(end) && tests.has(line.slice(0, end));
  for (let at = line.indexOf(": "); ; at = line.indexOf(": ", at + 1)) {
    const end = at < 0 ? line.length : at;
    if (named(end) || (line[end - 1] === "]" && named(line.lastIndexOf(" [", end)))) return true;
    if (at < 0) return false;
  }
}

/**
 * Text as the kept file may hold it. The values of this process's variables that are named like secrets go first, whole,
 * wherever they were printed; then what looks like a credential, a signed session token included. A value of one to three
 * characters is in every other word, so it goes only where it is assigned.
 */
function masked(text: string): string {
  const values = Object.entries(process.env)
    .flatMap(([name, value]) => value && /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH(?!OR(?!I))/i.test(name)
      && (value.length >= 8 || !/^(?:\d+|true|false|yes|no|on|off)$/i.test(value)) ? [value] : [])
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) {
    if (value.length < 4) {
      const literal = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`([=:]\\s*["']?)${literal}(?!\\w)`, "g"), (_, before: string) => before + MASK);
      continue;
    }
    out = out.replaceAll(value, MASK);
    // The journal's own masking stops at a value's first space or quote and leaves the rest of it.
    const rest = value.search(/[\s"'`\\,;[\]]/);
    if (rest !== -1) out = out.replaceAll(MASK + value.slice(rest), MASK);
  }
  return redactSecrets(out).replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, MASK);
}

/**
 * One red gate for the worker. A review is always whole. Any other gate is whole while it is short; a longer one names
 * the failing tests, with their messages while there is room, and says which file holds the full output. The same row
 * gives the same text whether it is read live or from the journal, so a brief that merges both says it once.
 */
export function gateFailure(gate: string, rawDetails: string, evidence: unknown, runDir: string, oracles?: unknown): string | undefined {
  if (gate === "review") return undefined;
  const raw = evidenceOf(evidence);
  // The details of a failed command or named test quote only the end of what it printed.
  const printed = (Array.isArray(oracles) ? oracles : []).flatMap((oracle) =>
    oracle && typeof oracle.output === "string" && !rawDetails.includes(oracle.output.trim()) ? [`Output of ${oracle.kind} "${oracle.criterion}":\n${oracle.output}`] : []);
  const short = Buffer.byteLength(rawDetails) + raw.reduce((sum, row) => sum + Buffer.byteLength(row.test) + Buffer.byteLength(row.text), 0) <= INLINE_BYTES;
  if (short && !printed.length) return undefined;
  // Masked before anything is measured or named: the journal's copy already is.
  const details = masked(rawDetails);
  // A row keeps the reporter's word that its text was cut or could not be had.
  const rows = raw.map((row) => ({ ...row, test: masked(row.test), text: masked(row.text) }));
  const whole = kept([details, ...(rows.length ? [`Assertion evidence:\n${JSON.stringify(rows, null, 2)}`] : []), ...printed.map(masked)].join("\n\n"), gate, runDir);
  if (short) return `${details}\n${whole}`;
  if (!rows.length) {
    const lines = details.split("\n");
    const { text, kept: shown } = bothEnds(lines, gate === "acceptance" ? unmetLines(lines) : new Map());
    // The gate's own comparison keys follow its output and repeat it in another form.
    const keys = lines.findIndex((line) => line.startsWith("new failure fingerprints vs baseline"));
    const failing = (keys < 0 ? lines : lines.slice(0, keys)).flatMap((line, at) => {
      const headline = failureHeadline(line);
      return headline === undefined ? [] : [{ at, name: failName(headline) }];
    });
    const told = new Set(failing.filter(({ at }) => shown.has(at)).map(({ name }) => name));
    return [whole, text, ...named([...new Set(failing.map(({ name }) => name))].filter((name) => !told.has(name)), "Also failing:")].join("\n");
  }
  let room = INLINE_BYTES;
  const messages: string[] = [], names: string[] = [];
  for (const { test, text } of rows) {
    const entry = `- ${test}\n${clipped(text, MESSAGE_CHARS).replace(/^/gm, "    ")}`;
    room -= Buffer.byteLength(entry) + 1;
    if (room < 0) names.push(test);
    else messages.push(entry);
  }
  // A failure the report named without a message still has to be repaired.
  const tests = new Set(rows.map(({ test }) => test));
  const lengths = new Set([...tests].map((test) => test.length));
  const listed = failLines(details).filter((line) => !holds(tests, lengths, line));
  const count = tests.size + listed.length;
  return [`${count} failing test${count === 1 ? "" : "s"}. ${whole}`, ...messages,
    ...named([...new Set(names), ...listed], "Also failing, with their messages in that file:")].join("\n");
}

/** The work under review by reference: it is committed in the worker's own worktree. `numstat` is `git diff --numstat`. */
export function committedWork(numstat: string, base: string): string {
  const files = numstat.split("\n").filter(Boolean).map((line) => line.split("\t"));
  const total = (column: 0 | 1) => files.reduce((sum, row) => sum + (Number(row[column]) || 0), 0);
  return [
    `### The work under review (git diff ${base.slice(0, 12)}..HEAD)`,
    `${files.length} file${files.length === 1 ? "" : "s"}, +${total(0)} -${total(1)}. It is committed here: read it with \`git diff ${base}..HEAD\`, or one file with \`-- <path>\` added.`,
    ...files.map(([added, removed, ...path]) => `- ${path.join("\t")} ${added === "-" ? "(binary)" : `+${added} -${removed}`}`),
  ].join("\n");
}
