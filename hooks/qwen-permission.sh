#!/bin/bash
source "$(dirname "${BASH_SOURCE[0]}")/tars-hook.sh"
# Qwen Code's PermissionRequest hook for tars (BAC-906, 2.1.0).
#
# Qwen Code 0.25.2 runs this hook when it would show its permission dialog, and takes the decision it prints
# (hookSpecificOutput.decision.behavior allow or deny, its docs/features/hooks.md). So Tars holds the question as it
# holds the state mod's (POST /api/hooks/permission, services/permission-asks.ts): the worker's lead or the person
# answers it, and nobody answering, Tars refuses it at the delay. The route answers `pending` every 20 s and this asks
# again for the same call, under one id, as the mod does. Anything but allow or deny (Tars hands it back, or cannot be
# reached) leaves Qwen Code's own dialog, told to Tars as permission-request.sh tells it.

INPUT=$(cat)
API_URL="${CLAUDE_MGR_API_URL:-http://127.0.0.1:31415}"
AGENT_ID="${CLAUDE_AGENT_ID:-}"
echo "[$(date)] QWEN_PERMISSION hook. AGENT_ID=${AGENT_ID:-unset}" >> "$HOOK_LOG"

# The question as the route takes it: every field of tool_input as text, the ones that are not text as their JSON and
# named in json_fields; one id for the call, Qwen Code's own when it gives one, else made here once.
ASK=$(printf '%s' "$INPUT" | jq -c --arg agent "$AGENT_ID" '
  (if (.tool_input | type) == "object" then .tool_input else {} end) as $t
  | {agent_id: $agent, session_id: ((.session_id // "") | tostring), tool: ((.tool_name // "") | tostring | .[0:200]),
     tool_use_id: ((.tool_use_id // .tool_call_id // ("qwen-" + (now * 1000 | floor | tostring))) | tostring),
     input: ($t | with_entries(if (.value | type) == "string" then . else .value |= tojson end)),
     json_fields: [$t | to_entries[] | select((.value | type) != "string") | .key]}' 2>/dev/null)

DECISION=""
ANSWER=""
if [ -n "$ASK" ] && [ -n "$AGENT_ID" ]; then
  # The route answers `pending` every 20 s: at most 172 asks of 21 s each, 60.2 minutes at worst and about 57 in fact,
  # inside the 61 minutes Qwen Code gives this hook (qwen-code.ts). A delay the owner set past 57 minutes ends here
  # first: Qwen Code's own dialog then shows, as before 2.1.0.
  for _ in $(seq 1 172); do
    ANSWER=$(printf '%s' "$ASK" | curl -s --max-time 21 -X POST "$API_URL/api/hooks/permission" -H @<(tars_auth) \
      -H "Content-Type: application/json" --data-binary @- 2>/dev/null)
    DECISION=$(printf '%s' "$ANSWER" | jq -r '.decision // empty' 2>/dev/null)
    [ "$DECISION" = "pending" ] || break
  done
fi

if [ "$DECISION" = "allow" ] || [ "$DECISION" = "deny" ]; then
  echo "[$(date)] QWEN_PERMISSION decided: $DECISION" >> "$HOOK_LOG"
  printf '%s' "$ANSWER" | jq -c '{hookSpecificOutput: {hookEventName: "PermissionRequest",
    decision: {behavior: .decision, message: (.reason // ("Tars: " + .decision))}}}'
  exit 0
fi

# Qwen Code's own dialog, as before 2.1.0.
printf '%s' "$INPUT" | bash "$(dirname "${BASH_SOURCE[0]}")/permission-request.sh"
exit 0
