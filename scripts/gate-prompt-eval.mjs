#!/usr/bin/env node
// Replays recorded reviews against a build's review wording, so a change to that wording is measured before it ships.
//
//   npm run build
//   node scripts/gate-prompt-eval.mjs --cases <cases.json> --out <dir> --label <name> --seat claude:<model> [--build <checkout>] [--only id,id] [--jobs 3] [--rounds 1] [--rescore]
//
// This spends tokens: one review per case and round. --rescore asks nobody: it reads the replies already in --out again. cases.json is a list of
//   { "id", "kind": "catch" | "miss" | "clean", "brief": <recorded review-brief file>, "cwd": <checkout of the reviewed commit>, "defect": <regular expression> }
// A "catch" is a defect the recorded review named, a "miss" one it let through, "clean" a change that was right to approve.
// The seat is told nothing about the case. A defect counts as named only when a finding that BLOCKS matches `defect`;
// every verdict is kept beside the table, because a pattern is a first reading and a person settles the rest.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** The subject of a recorded brief: the task and its diff, without the wording around them. */
export function recordedSubject(brief) {
  const start = brief.indexOf("\n## Task ") + 1;
  const vendor = /Another agent \(vendor: ([^)]*)\)/.exec(brief.slice(0, start))?.[1];
  const nonce = /"nonce" is "([0-9a-f]{8})"/.exec(brief)?.[1];
  const end = nonce === undefined ? -1 : brief.lastIndexOf(`\n\nVERDICT_NONCE: ${nonce}\n`);
  if (start < 1 || vendor === undefined || end < start) throw new Error("not a recorded review brief");
  return { vendor, nonce, subject: brief.slice(start, end) };
}

/** The two sentences a re-review's subject carries are wording too: a recorded one is brought to the build's own. */
export function withReReviewWording(subject, { RE_REVIEW_INCREMENT, RE_REVIEW_FULL }) {
  if (RE_REVIEW_FULL === undefined) return subject;
  return subject
    .replace("Review the full diff for regressions, including hunks unchanged by this repair. Any material finding still blocks.", () => RE_REVIEW_FULL)
    .replace(/^(## Incremental diff since the reviewed commit \([0-9a-f]+\)\n)(?=```diff)/m, (heading) => `${heading}${RE_REVIEW_INCREMENT}\n`);
}

/** The earlier findings a recorded re-review had to answer, by every spelling its brief offered. A first review has none. */
export function carriedFindings(subject) {
  const [head] = subject.split(/\n## (?:Diff|Incremental diff since the reviewed commit)\b/, 1);
  const [, block, after = ""] = /\n## Prior materials this attempt must close\n[\s\S]*?\n```text\n([\s\S]*?)\n```\n([\s\S]*)/.exec(head) ?? [];
  const found = (block?.split(/^Finding \d+.*:$/m) ?? []).flatMap((part) => {
    const ids = [...part.matchAll(/^Fingerprint: (.+)$/gm)].map(([, id]) => id);
    return ids.length ? [ids] : [];
  });
  // Each finding's own words follow the block, numbered in the same order.
  let rest = `\n${after.split(/\n## /, 1)[0]}`;
  return found.map((ids, i) => {
    const said = rest.slice(rest.indexOf(`\n${i + 1}. `) + 1);
    const next = i + 1 < found.length ? said.indexOf(`\n\n${i + 2}. `) : -1;
    rest = next === -1 ? said : said.slice(next + 1);
    return { fingerprint: ids[0], observedFingerprints: ids, note: (next === -1 ? said : said.slice(0, next)).trim() };
  });
}

/**
 * What one verdict says about one case, read and decided by the gate's own functions (`gate` is review.ts): a verdict
 * the gate could not read is neither a catch nor an approval, and an earlier finding raised again blocks.
 */
export function scored(entry, parsed, carried, gate) {
  const unread = { outcome: "no-verdict", blocking: [], deferred: [] };
  const { verdict, readable } = gate.readReviewVerdict(parsed ?? null, carried);
  if (!verdict || !readable) return unread;
  const whole = gate.reviewDecision(verdict);
  const reraised = carried.filter((finding) => verdict.reraised?.some((id) => gate.matchClosureId(id, [finding]))).map(({ note }) => note);
  if (whole.inconsistent && !whole.blocking && !reraised.length) return unread;
  const findings = Array.isArray(verdict.findings) ? verdict.findings : undefined;
  const note = (finding) => String(finding?.note ?? finding);
  const blocks = (finding) => gate.reviewDecision({ findings: [finding] }).blocking;
  const issues = () => whole.pass ? [] : verdict.issues.filter((issue) => typeof issue === "string");
  const blocking = [...(findings ? findings.filter(blocks).map(note) : issues()), ...reraised];
  const deferred = (findings ?? []).filter((finding) => !blocks(finding)).map(note);
  const named = (notes) => entry.defect !== undefined && notes.some((text) => new RegExp(entry.defect, "is").test(text));
  const outcome = entry.kind === "clean" ? (whole.pass && !reraised.length ? "approved" : "blocked")
    : named(blocking) ? "caught" : named(deferred) ? "deferred" : blocking.length ? "other" : "missed";
  return { outcome, blocking, deferred };
}

function seatCommand(seat) {
  const [cli, model] = [seat.slice(0, seat.indexOf(":")), seat.slice(seat.indexOf(":") + 1)];
  if (cli === "claude") return ["claude", ["-p", "--model", model, "--effort", "high", "--tools", "Read,Grep,Glob",
    "--allowedTools", "Read,Grep,Glob", "--strict-mcp-config", "--setting-sources", ""]];
  if (cli === "codex") return ["codex", ["exec", "-m", model, "-c", 'model_reasoning_effort="high"', "-s", "read-only", "--ephemeral", "-"]];
  throw new Error(`unknown seat ${seat}: use claude:<model> or codex:<model>`);
}

function ask(seat, prompt, cwd, timeoutMs) {
  const [command, args] = seatCommand(seat);
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => done({ out, err: `${err}${error.message}` }));
    child.on("close", () => done({ out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    cases: { type: "string" }, out: { type: "string" }, label: { type: "string" }, seat: { type: "string" },
    build: { type: "string", default: resolve(import.meta.dirname, "..") }, only: { type: "string" },
    jobs: { type: "string", default: "3" }, rounds: { type: "string", default: "1" }, print: { type: "boolean", default: false },
    rescore: { type: "boolean", default: false },
  } });
  for (const name of ["cases", "out", "label", "seat"]) if (!values[name]) throw new Error(`--${name} is required`);
  const built = (file) => import(pathToFileURL(join(values.build, "dist/gates", file)).href);
  const wording = await built("review-prompt.js");
  // The build under test supplies the wording; this checkout reads every reply, so two builds are scored alike.
  const own = (file) => import(new URL(`../dist/gates/${file}`, import.meta.url).href);
  const [{ extractVerdictJson, withoutReviewExampleEcho }, gate] = [await own("llm.js"), await own("review.js")];
  const score = (entry, reply, { nonce, subject }) =>
    scored(entry, extractVerdictJson(withoutReviewExampleEcho(reply, nonce), nonce), carriedFindings(subject), gate);
  const only = values.only?.split(",");
  const cases = JSON.parse(readFileSync(values.cases, "utf8")).filter(({ id }) => !only || only.includes(id));
  mkdirSync(values.out, { recursive: true });
  const queue = cases.flatMap((entry) => Array.from({ length: Number(values.rounds) }, (_, round) => ({ entry, round: round + 1 })));
  const rows = [];
  await Promise.all(Array.from({ length: Number(values.jobs) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { entry, round } = next;
      const file = join(values.out, [values.label, values.seat.replace(/[^\w.-]/g, "-"), entry.id, round].join("--"));
      if (values.rescore) {
        // A case that was never answered stays in the total: leaving it out would raise the rate.
        const answered = existsSync(`${file}.txt`) && existsSync(`${file}.md`);
        const row = { label: values.label, seat: values.seat, id: entry.id, kind: entry.kind, round, ...(answered
          ? score(entry, readFileSync(`${file}.txt`, "utf8"), recordedSubject(readFileSync(`${file}.md`, "utf8")))
          : { outcome: "no-reply", blocking: [], deferred: [] }) };
        rows.push(row);
        console.log(`${row.outcome.padEnd(10)} ${entry.kind.padEnd(5)} ${entry.id} round ${round} blocking ${row.blocking.length} deferred ${row.deferred.length}`);
        continue;
      }
      const { vendor, nonce: old, subject } = recordedSubject(readFileSync(entry.brief, "utf8"));
      const nonce = randomBytes(4).toString("hex");
      const prompt = wording.reviewPrompt({ nonce, vendor, subject: withReReviewWording(subject, wording).replaceAll(old, nonce) });
      writeFileSync(`${file}.md`, prompt);
      if (values.print) continue;
      const started = Date.now();
      const { out, err } = await ask(values.seat, prompt, entry.cwd, 20 * 60_000);
      writeFileSync(`${file}.txt`, out);
      if (!out) writeFileSync(`${file}.err`, err);
      const row = { label: values.label, seat: values.seat, id: entry.id, kind: entry.kind, round, seconds: Math.round((Date.now() - started) / 1000),
        promptBytes: Buffer.byteLength(prompt), ...score(entry, out, recordedSubject(prompt)) };
      rows.push(row);
      appendFileSync(join(values.out, "results.jsonl"), `${JSON.stringify(row)}\n`);
      console.log(`${row.outcome.padEnd(10)} ${entry.kind.padEnd(5)} ${entry.id} round ${round} ${row.seconds}s blocking ${row.blocking.length} deferred ${row.deferred.length}`);
    }
  }));
  const count = (kind, outcome) => rows.filter((row) => row.kind === kind && row.outcome === outcome).length;
  const total = (kind) => rows.filter((row) => row.kind === kind).length;
  console.log(`${values.label} ${values.seat}: catches kept ${count("catch", "caught")}/${total("catch")}, misses now caught ${count("miss", "caught")}/${total("miss")}, clean approved ${count("clean", "approved")}/${total("clean")}`);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) await main();
