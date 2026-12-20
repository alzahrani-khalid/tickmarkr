#!/bin/sh
case "$1" in
  --version)
    printf '%s\n' --version >> "$FREEHAND_PROBE_LOG"
    printf '%s\n' 'freehand 0.1.5'
    ;;
  --help)
    printf '%s\n' --help >> "$FREEHAND_PROBE_LOG"
    printf 'usage: freehand [--provider {%s}]\n' "${FREEHAND_PROVIDERS:-openai-responses,openai-chat,anthropic,copilot}"
    printf '%s\n' '  --model SESSION_MODEL' '  --effort EFFORT' '  --api-base API_BASE' '  --api-key-env API_KEY_ENV' '  -p TASK' '  --json'
    ;;
  models)
    [ "$2" = --provider ] || exit 2
    printf 'models --provider %s\n' "$3" >> "$FREEHAND_PROBE_LOG"
    [ -n "$FREEHAND_LISTS" ] || exit 1
    if [ "$3" = openai-responses ] && [ "$FREEHAND_EXPECT_ISOLATED_RESPONSES" = 1 ]; then
      /usr/bin/grep -q 'fixture-azure-key' "$FREEHAND_HOME/auth.json" || exit 1
      /usr/bin/grep -q 'fixture-plan-token' "$FREEHAND_HOME/auth.json" && exit 1
    fi
    /bin/cat "$FREEHAND_LISTS/$3" 2>/dev/null
    ;;
  status)
    printf '%s\n' status >> "$FREEHAND_PROBE_LOG"
    if [ "${FREEHAND_CHATGPT:-$FREEHAND_STATUS}" = 0 ]; then
      printf '%s\n' 'Signed in with ChatGPT as freehand-test@example.invalid'
    else
      printf '%s\n' 'Not signed in with ChatGPT'
    fi
    exit "$FREEHAND_STATUS"
    ;;
  *)
    printf '%s\0' "$@" > "$FREEHAND_CAPTURE_ARGV"
    /bin/cat > "$FREEHAND_CAPTURE_STDIN"
    ;;
esac
