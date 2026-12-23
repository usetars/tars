#!/bin/bash
# Stop hook for Tars (Antigravity CLI, agy): the turn's end.
#
# agy 1.5.27 sends Stop when a turn ends (terminationReason, fullyIdle,
# measured). The turn's answer is not in it: Tars reads it from agy's own
# transcript, in full (services/terminal-answer.ts). This says the turn ended:
# `idle`, as Claude Code's Stop says it, or `error` when agy names one: Stop has
# an `error` field, empty on a turn that went well (measured). What agy writes in
# it on a turn that failed, or was cut by the person, is not measured: a cut
# (`cancel` in terminationReason, or an error that says no more than cancelled)
# is a rest, and so is anything but text.
[ -n "${DOROTHY_AGENT_ID:-}" ] || exit 0
source "$(dirname "${BASH_SOURCE[0]}")/../tars-hook.sh"
# Which CLI posts: agy itself (session-start.sh says why).
TARS_CLI_PID=$(tars_cli_above_shell "$PPID")

INPUT=$(cat)
SESSION_ID=$(echo "$INPUT" | jq -r '.conversationId // empty')

# The Tars that spawned this agent, not whoever happens to own 31415:
# CLAUDE_MGR_API_URL is in the pty environment and follows DOROTHY_API_PORT.
API_URL="${CLAUDE_MGR_API_URL:-http://127.0.0.1:31415}"

echo "[$(date)] AGY STOP hook. AGENT_ID=$DOROTHY_AGENT_ID SESSION_ID=$SESSION_ID" >> "$HOOK_LOG"

# Built by jq: the error is text agy wrote, and a quote in it must not end the JSON early. With no answer of jq's (a
# payload it cannot read), the rest is said as it always was: an end that is lost leaves the agent working for ever.
PAYLOAD=$(printf '%s' "$INPUT" | jq -c --arg agent_id "$DOROTHY_AGENT_ID" --arg session_id "$SESSION_ID" '
  (if (.error | type) == "string" then .error else "" end) as $error
  | ((.terminationReason // "") | tostring | test("cancel"; "i")) as $cut
  | {agent_id: $agent_id, hook: "Stop", session_id: $session_id, status: "idle"}
  | if ($error | test("\\S")) and ($cut | not) and ($error | test("^\\s*(context )?cancell?ed\\W*$"; "i") | not)
    then . + {status: "error", error_kind: "agy_turn_failed", error_message: $error[0:2000]} else . end' 2>/dev/null)
[ -n "$PAYLOAD" ] || PAYLOAD="{\"agent_id\": \"$DOROTHY_AGENT_ID\", \"hook\": \"Stop\", \"session_id\": \"$SESSION_ID\", \"status\": \"idle\"}"

curl -s --max-time 3 -X POST "$API_URL/api/hooks/status" -H @<(tars_auth) \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD" \
  > /dev/null 2>&1

exit 0
