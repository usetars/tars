#!/bin/bash
# grok's hooks for Tars (2.1.0): `tars-grok.sh <event>`, as Tars's hooks file in $GROK_HOME/hooks/tars.json names them.
#
# grok 2.0.21 sends its hooks its own camelCase fields with Claude Code's snake_case aliases beside them (session_id,
# prompt, last_assistant_message, error, notification_type), measured on 2026-12-17 in the test sandbox. So each event
# goes to the script Tars has for Claude Code, once what differs is read as Claude Code says it:
# - a session's source is `new` or `load`, where Claude Code says `startup` or `resume`;
# - grok sends Stop twice: at a turn's end (`reason: end_turn`, with the answer) and when its session closes
#   (`reason: shutdown`, no answer), which is no turn's end;
# - the background work a Stop names comes as `backgroundTasks` and `sessionCrons`, with no snake_case alias;
# - a sub-agent fires its own hooks, with its own session and a `subagentType`: they are not the agent's;
# - a turn cut with Ctrl+C sends StopCancelled, which Claude Code has not: the turn ended, with no answer.
# grok's hooks cannot name the CLI that runs them (its sandbox hides the process table from them): no CLI pid is sent,
# and the route takes the session Tars started this agent on, and no other (core/launch-session.ts).
#
# Tars's hooks file is in grok's folder: a grok the user runs by hand, outside Tars, runs it too, and has no agent id.
# It posts nothing.
EVENT=${1:-}
[ -n "${CLAUDE_AGENT_ID:-}" ] || exit 0
unset CLAUDE_PID
INPUT=$(cat)
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -z "$(printf '%s' "$INPUT" | jq -r '(.subagentType // .subagent_type // empty) | tostring')" ] || exit 0

case "$EVENT" in
  session-start)
    INPUT=$(printf '%s' "$INPUT" | jq -c '.source = ({"new": "startup", "load": "resume"}[.source // ""] // .source)') ;;
  on-stop)
    [ "$(printf '%s' "$INPUT" | jq -r '.reason // empty')" = "end_turn" ] || exit 0
    INPUT=$(printf '%s' "$INPUT" | jq -c '.background_tasks = (.backgroundTasks // .background_tasks) | .session_crons = (.sessionCrons // .session_crons)') ;;
  user-prompt-submit)
    export TARS_GROK_HOOK=1 ;;
  stop-failure|notification) ;;
  turn-cancelled)
    source "$HERE/../tars-hook.sh"
    SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // .sessionId // empty')
    PROMPT_ID=$(printf '%s' "$INPUT" | jq -r '.prompt_id // .promptId // empty')
    API_URL="${CLAUDE_MGR_API_URL:-http://127.0.0.1:31415}"
    echo "[$(date)] GROK STOP_CANCELLED hook. AGENT_ID=$CLAUDE_AGENT_ID SESSION_ID=$SESSION_ID" >> "$HOOK_LOG"
    TURN_KEY=""
    if [ -n "$PROMPT_ID" ]; then
      TURN_KEY=", \"turn_key\": $(printf '%s' "$PROMPT_ID" | jq -Rs .)"
    fi
    curl -s --max-time 3 -X POST "$API_URL/api/hooks/status" -H @<(tars_auth) -H "Content-Type: application/json" \
      -d "{\"agent_id\": \"$CLAUDE_AGENT_ID\", \"hook\": \"StopCancelled\", \"session_id\": \"$SESSION_ID\", \"status\": \"idle\"$TURN_KEY}" > /dev/null 2>&1
    exit 0 ;;
  *) exit 0 ;;
esac
printf '%s' "$INPUT" | exec bash "$HERE/../$EVENT.sh"
