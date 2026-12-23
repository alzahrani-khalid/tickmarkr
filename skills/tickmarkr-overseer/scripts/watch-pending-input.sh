#!/bin/bash
# watch-pending-input.sh — wake when a seat is IDLE with UNSUBMITTED TEXT in its input box.
#
# The third quiet state, and the two standard watchers are both blind to it:
#   blocked-state  (`herdr agent wait --until blocked`)  — the seat is NOT blocked, it is idle
#   artifact       (`watch-artifacts.sh`)                — no file appears, and none ever will
# A seat in this state reports `done`, holds live work in its own prompt, and does nothing forever.
#
# Measured 2026-08-07, twice in one hour on one orchestrator: `❯ classify worker-dead-held, then author
# the fresh-run spec` and `❯ dry-compile ships too — add it as T13`, each sitting unsubmitted while the
# seat read `done`. Both were found only because a supervising seat happened to read the pane. An Enter
# swallowed by bracketed paste produces exactly this, and so does a draft the seat never sent.
#
# Prints ONE wake reason and exits. Re-arm after every wake.
#
# usage: watch-pending-input.sh <agent-name-or-pane> [poll-s] [cap-s] [confirm-polls]

set -u
TARGET="${1:?agent name or pane id required}"
POLL="${2:-30}"
CAP="${3:-14400}"
CONFIRM="${4:-2}"        # consecutive polls before waking — a draft mid-typing is not a stall

# The path/target is shared evidence, not ownership. Record the arming seat and this exact process so
# stand-down can retire only what that seat armed, without a pgrep pattern that catches its partner.
PID_DIR="${TKR_STATE_DIR:-.tickmarkr}/overseer/pids"
PID_SEAT=$(printf '%s' "${TKR_ARMING_SEAT:-unattributed}" | sed 's/[^A-Za-z0-9_-]/_/g')
PID_FILE="$PID_DIR/${PID_SEAT}-watch-pending-input-$$.pid"
mkdir -p "$PID_DIR" && (umask 077; printf '%s\n' "$$" > "$PID_FILE") || {
  echo "watch-pending-input: cannot record pid under $PID_DIR" >&2; exit 73;
}
clear_pid() { rm -f "$PID_FILE"; }
trap clear_pid EXIT

# Observation only. A visible row can be a wrapped prefix, autosuggest, a
# stale transcript line or the operator typing. It never authorizes a send.
[[ "$POLL" =~ ^[1-9][0-9]{0,8}$ && "$CAP" =~ ^(0|[1-9][0-9]{0,8})$ && "$CONFIRM" =~ ^[1-9][0-9]{0,8}$ ]] || exit 64
set -o pipefail
status_of() {
  herdr agent get "$TARGET" 2>/dev/null | python3 -c '
import json, sys
try:
    obj = json.load(sys.stdin)
    if obj.get("error") or obj.get("ok") is False: sys.exit(1)
    result = obj["result"]
    state = result.get("agent", result)["agent_status"]
    if state not in ("idle", "done", "working", "blocked"): sys.exit(1)
    print(state)
except (KeyError, ValueError, TypeError, AttributeError): sys.exit(1)'
}

# Compare successive observations of the LAST prompt. Never mistake transcript
# text for an additional draft. Discard dim-only suggestion text; mixed styling
# may contain a real edit. The result is used for comparison, never echoed.
pending_text() {
  herdr agent read "$TARGET" --source visible --lines 14 --format ansi 2>/dev/null | python3 -c '
import re, sys
sgr = re.compile(r"\x1b\[([0-9;]*)m")
for line in reversed(sys.stdin.read().splitlines()):
    plain = sgr.sub("", line).lstrip()
    if not plain.startswith(("❯", "›")): continue
    if not plain[1:].strip(): sys.exit(0)
    payload = line.split(plain[0], 1)[1]
    dim, start = False, 0
    for m in sgr.finditer(payload):
        if not dim and payload[start:m.start()].strip(): break
        for code in m.group(1).split(";"):
            if code in ("", "0", "22"): dim = False
            elif code == "2": dim = True
        start = m.end()
    else:
        if dim or not payload[start:].strip():
            print("ghost")
            sys.exit(0)
    print("draft:" + plain[1:].strip())
    sys.exit(0)
sys.exit(1)'
}

unreadable() {
  echo "PENDING_INPUT_UNREADABLE $TARGET — inspect the active prompt; no input was sent"
  exit 1
}

if [ "${TKR_AUTO_SUPERSEDE:-0}" = 1 ]; then
  echo 'TKR_AUTO_SUPERSEDE is retired: this watcher only reports pending input.'
fi
streak=0
previous=""
elapsed=0
while [ "$elapsed" -lt "$CAP" ]; do
  sleep "$POLL" || exit 1
  elapsed=$((elapsed + POLL))
  S=$(status_of) || unreadable
  case "$S" in
    idle|done) T=$(pending_text) || unreadable ;;
    *) T="" ;;
  esac
  if [[ "$T" != draft:* ]]; then
    streak=0
    previous=""
    continue
  fi
  if [ "$T" != "$previous" ]; then streak=0; fi
  previous="$T"
  streak=$((streak + 1))
  if [ "$streak" -ge "$CONFIRM" ]; then
    echo "PENDING_INPUT $TARGET status=$S sustained=$((streak * POLL))s"
    echo '  Inspect the full draft and its owner in the pane. Do not submit or overwrite it.'
    exit 0
  fi
done

S=$(status_of) || unreadable
FINAL=$(pending_text) || unreadable
echo "WATCH_CAP_REACHED $TARGET status=$S — no sustained pending input in ${CAP}s"
case "$FINAL" in
  ghost) echo '  final read: autosuggest ghost ignored (dim SGR)' ;;
  draft:*) echo '  final read (UNSUSTAINED — present at cap, not confirmed across polls); inspect the pane' ;;
  *) echo '  final read: input box appears empty' ;;
esac
