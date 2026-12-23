#!/bin/bash
# watch-journal.sh — wake on a run's TERMINAL and DECISION events, print one reason, and exit.
#
# Follow the newest run ID with a journal, not directory mtime. Only NEW,
# newline-terminated rows after arming can wake us. This watcher does not
# replace watch-parks.sh and its acknowledged cursor across re-arms.
#
# usage: watch-journal.sh <runs-dir> [poll-s] [cap-s] [events-csv]
#   <runs-dir>    e.g. .tickmarkr/runs — tracks the NEWEST run directory, so it follows a resume or a
#                 fresh run without being re-aimed.
#   [events-csv]  default `run-end,task-human,task-failed,consult-verdict` — the four the overseer skill
#                 names. Narrow it only when you have a reason; a watcher on fewer events is less coverage
#                 wearing the same name.
#
# Prints ONE wake reason and exits. RE-ARM AFTER EVERY WAKE — the gap between a wake and its re-arm is
# unwatched, and its width is however long the reader stays busy.

set -u
RUNS="${1:?runs dir required (e.g. .tickmarkr/runs)}"
POLL="${2:-20}"
CAP="${3:-28800}"
EVENTS="${4:-run-end,task-human,task-failed,consult-verdict}"

# Validate raw input. Stripping whitespace would turn a typo such as
# "run end" into a syntactically legal name that never wakes the watcher.
case "$EVENTS" in
  *[!a-z0-9,-]*|''|*,,*|,*|*,)
    echo "watch-journal.sh: events must be a comma-separated list of [a-z0-9-] names with no spaces, got '$EVENTS'" >&2
    exit 64 ;;
esac
[[ "$CAP" =~ ^[1-9][0-9]{0,8}$ && "$POLL" =~ ^[1-9][0-9]{0,8}$ ]] || { echo 'watch-journal.sh: expected positive poll and cap seconds' >&2; exit 64; }

# Keep a byte cursor for the next poll, and physical line numbers for --park.
# Treat a short read or truncated journal as lost coverage, not an empty scan.
scan() {
  node - "$RUNS" "$EVENTS" "$1" <<'NODE'
const fs = require("fs"), { join } = require("path");
const [dir, events, cursor] = process.argv.slice(2);
const [last, at, line] = cursor.split(" ");
const fail = msg => { console.error(`WATCH_ERROR — ${msg}; no coverage until re-armed`); process.exit(66); };
const clean = v => typeof v !== "string" ? "" : v.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, c => {
  const h = c.charCodeAt(0).toString(16);
  return c < "\x80" ? "\\x" + h.padStart(2, "0") : "\\u" + h.padStart(4, "0");
}).replace(/\s+/g, " ").trim();
function report(row, run, n) {
  const { event, taskId, ts, data: d } = row;
  if (event === "run-end") {
    const names = ["done", "failed", "human", "blocked", "pending"];
    const valid = d?.runId === run && names.every(k => Array.isArray(d[k]) && d[k].every(id => typeof id === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(id))) &&
      [undefined, false, true].includes(d.fatal) && ["passed", "failed"].includes(d.tipVerify);
    const fatal = d?.fatal === true ? `${clean(d.phase)} failed: ${clean(d.error).slice(0,160)}` : "";
    // Legacy rows can omit the disposition. An unknown explicit disposition
    // or an unenacted approval contradicts completion, even with a good tip.
    const complete = valid && !fatal && d.tipVerify === "passed" && names.slice(1).every(k => !d[k].length)
      && [undefined, "complete"].includes(d.approvalDisposition)
      && (d.outstandingApprovals === undefined || (Array.isArray(d.outstandingApprovals) && !d.outstandingApprovals.length));
    const tip = ["passed", "failed"].includes(d?.tipVerify) ? d.tipVerify : "unknown";
    console.log(`RUN_END ${run} — ${complete ? "EXECUTION COMPLETE" : "NOT GREEN"} (${fatal ? `fatal: ${fatal}; ` : ""}tipVerify=${tip})`);
    console.log("  " + names.map(k => `${k}=[${Array.isArray(d?.[k]) ? d[k].map(x => JSON.stringify(clean(x))).join(",") : "unknown"}]`).join(" "));
    if (fatal) console.log(`  the run CRASHED (${fatal}) — a fatal run-end is never green`);
    else if (complete) console.log(`  not yet green: read CURRENT \`tickmarkr status ${run}\`; only \`outstanding 0\` is green`);
    else console.log(valid ? "  Inspect the task buckets, approvals and tip result." : "  Missing or inconsistent run-end data; check current status.");
    return;
  }
  if (event === "task-human" || event === "task-failed") {
    const park = event === "task-human";
    console.log(`${park ? "TASK_HUMAN" : "TASK_FAILED"} ${clean(taskId)} — ${run}`);
    console.log("  " + clean(park ? d?.reason : d?.error).slice(0,160));
    if (typeof taskId === "string" && /^[A-Za-z][A-Za-z0-9_-]*$/.test(taskId) && typeof ts === "string" &&
        /^[0-9T:.+Z-]+$/.test(ts) && Number.isFinite(Date.parse(ts))) {
      console.log(`  Read the evidence before deciding: \`tickmarkr approve ${run} ${taskId}${park ? "" : " --recheck"} --park ${n}@${ts}\` (this event only).`);
    } else console.log("  Missing task or park identity; read current status before deciding.");
  } else if (event === "consult-verdict") {
    console.log(`CONSULT_VERDICT ${clean(taskId)} action=${clean(d?.action)} — ${run}\n  ${clean(d?.notes).slice(0,160)}`);
  } else console.log(`JOURNAL_EVENT ${event} — ${run} line ${n}`);
}
function poll() {
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { if (e.code !== "ENOENT") fail(e.code); }
  for (const run of files.filter(id => /^run-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)).sort().reverse()) {
    let fd;
    try { fd = fs.openSync(join(dir, run, "journal.jsonl"), "r"); }
    catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") continue; fail(e.code); }
    const size = fs.fstatSync(fd).size;
    let offset = last === run ? Number(at) : 0, n = last === run ? Number(line) : 0;
    if (offset > size || last > run) fail("journal moved backwards");
    const bytes = Buffer.alloc(size - offset);
    let start = 0;
    while (start < bytes.length) {
      const got = fs.readSync(fd, bytes, start, bytes.length - start, offset + start);
      if (!got) fail("short journal read");
      start += got;
    }
    fs.closeSync(fd);
    start = 0;
    const wanted = new Set(events.split(","));
    for (let end; (end = bytes.indexOf(10, start)) >= 0; start = end + 1) {
      n++;
      if (last === "arm") continue;
      const text = bytes.toString("utf8", start, end);
      if (!text.trim()) continue;
      let row;
      try { row = JSON.parse(text); } catch { fail(`malformed ${run} line ${n}: NOT GREEN`); }
      if (typeof row?.event !== "string") fail(`invalid ${run} line ${n}: NOT GREEN`);
      if (wanted.has(row.event)) return report(row, run, n);
    }
    return console.log(`${run} ${offset + start} ${n}`);
  }
  if (last.startsWith("run-")) fail("journal disappeared");
  console.log("none 0 0");
}
poll();
NODE
}

cursor=$(scan arm) || exit $?
elapsed=0
while [ "$elapsed" -lt "$CAP" ]; do
  sleep "$POLL" || exit 66
  elapsed=$((elapsed + POLL))
  result=$(scan "$cursor") || exit $?
  case "$result" in
    run-*|none\ *) cursor="$result" ;;
    '') echo 'WATCH_ERROR — no scan result' >&2; exit 66 ;;
    *) printf '%s\n' "$result"; exit 0 ;;
  esac
done
echo "WATCH_CAP_REACHED — no ${EVENTS} in ${CAP}s (newest: ${cursor%% *})"
