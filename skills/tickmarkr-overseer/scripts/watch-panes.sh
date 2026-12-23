#!/usr/bin/env bash
# watch-panes.sh — Herdr overseer watcher.
# Polls worker + orchestrator agent_status via `herdr pane get`, prints ONE wake
# reason to stdout, then exits. Run it via the Bash tool with run_in_background
# so the overseer is re-invoked when it fires. Re-run (re-arm) after every wake.
#
# Usage:
#   watch-panes.sh WORKER_PANE ORCH_PANE [--fast-blocked] [--cap-seconds N] [--settle-seconds N]
#
# Options:
#   --fast-blocked     Wake fast (20s debounce) whenever the WORKER blocks, even
#                      if the orchestrator is working. Use during stretches with
#                      human checkpoints. Without it, a blocked worker gets a 90s
#                      grace window for the orchestrator to handle it first
#                      (takeover rule), and only wakes if BOTH panes are quiet.
#   --cap-seconds N    Watch duration in seconds (default 240).
#   --settle-seconds N Initial sleep before polling (default 60) so a
#                      just-dispatched turn can start without an instant refire.
#
# Wake reasons printed:
#   WORKER_PANE_GONE / ORCH_PANE_GONE   — a pane disappeared
#   ORCH:blocked WORKER:<s>             — orchestrator itself needs input
#   WORKER:blocked ORCH:<s>             — worker blocked (fast-blocked mode)
#   WORKER:<s> ORCH:<s>                 — both quiet: dropped handoff / done
#   PANE_UNREADABLE ...                 — no reliable observation; check the host
#   WATCH_CAP_REACHED ...               — cap hit, no conclusion about the work
set -u
WORKER="${1:?worker pane id required}"
ORCH="${2:?orchestrator pane id required}"
shift 2
FAST_BLOCKED=false
CAP=240   # a backgrounded Bash job is killed at 300s; a longer cap can never be reached (OBS-325)
SETTLE=60
while [ $# -gt 0 ]; do
  case "$1" in
    --fast-blocked) FAST_BLOCKED=true ;;
    --cap-seconds) CAP="${2:-}"; [ "$#" -ge 2 ] || exit 64; shift ;;
    --settle-seconds) SETTLE="${2:-}"; [ "$#" -ge 2 ] || exit 64; shift ;;
    *) exit 64 ;;
  esac
  shift
done

[[ "$CAP" =~ ^(0|[1-9][0-9]{0,8})$ && "$SETTLE" =~ ^(0|[1-9][0-9]{0,8})$ ]] || exit 64
set -o pipefail
get_status() {
  local reply
  reply=$(herdr pane get "$1" 2>/dev/null | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
    if (d.get("error") or {}).get("code") == "pane_not_found":
        print("gone")
    else:
        if d.get("error") or d.get("ok") is False: sys.exit(1)
        r = d["result"]
        s = r.get("pane", r)["agent_status"]
        if s not in ("working", "idle", "done", "blocked"): sys.exit(1)
        print(s)
except (ValueError, TypeError, KeyError, AttributeError): sys.exit(1)') || {
    echo "PANE_UNREADABLE $1 — inspect the host; no conclusion about the pane" >&2
    return 1
  }
  printf '%s\n' "$reply"
}

# Only explicit pane_not_found replies count, and never a transient one.
confirmed_gone() {
  sleep 5
  local status
  status=$(get_status "$1") || exit 1
  [ "$status" = "gone" ]
}

END=$((SECONDS + CAP))
sleep "$SETTLE"
while [ $SECONDS -lt $END ]; do
  WS=$(get_status "$WORKER") || exit 1
  OS=$(get_status "$ORCH") || exit 1
  if [ "$WS" = "gone" ]; then
    confirmed_gone "$WORKER" && { echo "WORKER_PANE_GONE ORCH:$OS"; exit 0; }
    continue
  fi
  if [ "$OS" = "gone" ]; then
    confirmed_gone "$ORCH" && { echo "ORCH_PANE_GONE WORKER:$WS"; exit 0; }
    continue
  fi
  # orchestrator itself stuck on a prompt (debounced)
  if [ "$OS" = "blocked" ]; then
    sleep 15
    OS=$(get_status "$ORCH") || exit 1
    [ "$OS" = "blocked" ] && { echo "ORCH:blocked WORKER:$WS"; exit 0; }
  fi
  # human-checkpoint mode: wake fast on any persisting worker block
  if $FAST_BLOCKED && [ "$WS" = "blocked" ]; then
    sleep 20
    WS=$(get_status "$WORKER") || exit 1
    [ "$WS" = "blocked" ] && { echo "WORKER:blocked ORCH:$OS"; exit 0; }
  fi
  # standard mode: worker needs attention AND orchestrator is not driving
  if [ "$WS" != "working" ]; then
    sleep 90
    WS2=$(get_status "$WORKER") || exit 1
    OS2=$(get_status "$ORCH") || exit 1
    if [ "$WS2" = gone ] || [ "$OS2" = gone ]; then continue; fi
    if [ "$WS2" != "working" ] && [ "$OS2" != "working" ]; then
      echo "WORKER:$WS2 ORCH:$OS2"; exit 0
    fi
  fi
  sleep 20
done
WS=$(get_status "$WORKER") || exit 1
OS=$(get_status "$ORCH") || exit 1
echo "WATCH_CAP_REACHED WORKER:$WS ORCH:$OS"
