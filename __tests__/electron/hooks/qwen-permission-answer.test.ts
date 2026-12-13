/**
 * Qwen Code's permission questions answered in Tars's window (3.0.0, "Answer everyone": the owner's decision of
 * session 3). The PR's plan, failures written first (CLAUDE.md, Workflow Rule 3): every way the chain can fail is
 * listed here before a test or a line of code exists. Each line becomes a test that is seen red on main first.
 *
 * The chain: qwen's PermissionRequest hook (Tars's own hook table, never ~/.qwen) asks Tars over
 * POST /api/hooks/permission, the question is held and shown in the window as Claude Code's are, the window's
 * "Allow once" or "Decline" is written back by the hook as qwen's `hookSpecificOutput.decision.behavior`, and
 * qwen applies it with no dialog (measured: MEASURE.md, qwen-code, VM runs r1b, r6, r9 to r9c).
 *
 * Measured limits the plan rests on (qwen-code 0.25.2):
 * - qwen waits about 60 s for a PermissionRequest hook, whatever its `timeout` (r9c: `timeout: 900`, dialog at
 *   60.3 s); a `timeout` of 1000 or more is read as milliseconds. Past that, qwen's own dialog takes the question
 *   and never applies a late answer (r6, r9c).
 * - The hook's input names no tool call: `session_id`, `prompt_id` (one per prompt, shared by every call of the
 *   turn), `tool_name`, `tool_input`. Parallel calls start parallel hooks.
 * - Every PermissionRequest hook qwen finds runs at once, Tars's (system settings) and the project's own
 *   (`.qwen/settings.json`, which the agent can write): a deny wins, and when Tars's hook says nothing, another
 *   hook's allow runs the command (r11). So Tars's hook never says nothing on the path it answers.
 *
 * How it can fail, and what each test shows instead (F = the Audit's §5 item 7; Q = qwen's own):
 *
 * F1. An answer lands on another request. Two calls of one turn ask at once (same `prompt_id`): the window's
 *     answer to one reaches only that hook's process. Each hook asks under an id of its own (a nonce it draws),
 *     never `prompt_id`, and the answer is bound to the question's fingerprint (tool and fields).
 * F2. An answer after the request is resolved. qwen gave up on the hook (60 s) or the user answered qwen's dialog:
 *     a window answer that comes later is applied to nothing, now or to a later identical call. Tars's kept answer
 *     (ANSWER_KEPT_MS) is bound to the nonce, which no later hook draws again.
 * F3. "Always" sent. The hook writes `behavior` allow or deny and nothing else: never `updatedPermissions`,
 *     never `updatedInput`, never `interrupt`. The window offers Allow once and Decline only.
 * F4. A key typed into the terminal. No answer, of any kind, writes a byte into the agent's terminal: the hook's
 *     stdout is the only way out (E2E: the terminal's input log is empty of it).
 * F5. A hook timeout taken for allow. Tars unreachable, refused (401, 403, 404, 5xx), slow past the hook's own
 *     budget, an answer that is not JSON, a decision that is not allow or deny, `pending` at the last ask: the hook
 *     prints a deny with a reason the model reads (Tars could not ask), never allow, and never nothing, since a
 *     silent hook lets a project hook's allow run the command (r11). jq or curl missing: the same deny, written
 *     without them. And the hook itself never falls silent (the Audit's B on #909):
 *     - its stdout is exactly one JSON object on every path; the status post, curl and anything else go to stderr;
 *     - that JSON stays valid for any reason (quotes, a newline, a backslash, non-ASCII), built without jq;
 *     - it keeps its own clock: at 50 s from its start it prints the deny and exits, a request to Tars still open
 *       or not, so qwen (about 60 s) never kills it silent.
 * F6. An agent's forged answer accepted. No API route takes an answer: only the window answers (as for
 *     claude). An agent's shell posting to /api/hooks/permission only asks, under its own agent's id, and its
 *     token names no other agent (the existing 403). What stays open, and goes into SECURITY.md as a convenience,
 *     not a boundary: the agent's own process can write Tars's qwen settings files under ~/.tars. The project's
 *     `.qwen/settings.json` hooks also run (r11): a project hook's allow never wins over Tars's deny, and Tars's
 *     hook is never silent on the path it answers (F5, Q1, Q6, Q7), so it never wins over a pending question.
 * F7. The project skips the question (r12, r12b). A project PreToolUse allow and the project's approval keys skip
 *     nothing (measured). A project `tools.allowed` or `permissions.allow` naming a tool runs it with no question:
 *     Tars's per-agent file pins `tools.allowed: []` and puts every tool that asks in `permissions.ask` (ask beats
 *     allow; `*` does not work, each tool named). What cannot be pinned is said in the plan and SECURITY.md.
 * F8. Tars's qwen settings out of the agents' reach (the Audit's D, its own PR to main first): the hook table built
 *     by code, never read back from ~/.tars/qwen-code/hooks.json; each agent's file in the app's userData, fresh at
 *     each launch, 0444, a link replaced and never followed; QWEN_CODE_SYSTEM_SETTINGS_PATH there; ~/.tars no longer
 *     in qwen's --include-directories. #909 rests on that PR.
 * Q1. Held past qwen's limit. Tars holds a qwen question at most 50 s (not `permissionAskMinutes`), and at 50 s
 *     refuses it with a reason the model reads: the user did not answer in time, it may ask again later or do
 *     otherwise; never "refused by the user" (the orchestrator's decision, 13/12). The words are Design-3's frame
 *     6.148 "ask-expired" (design/full-b/work3/asm/ch6_asks.pen, clean at the design reviewer, 13/12; it goes into
 *     design/tars-redesign.pen with 3.0.0's frames): the window shows "expired 0:50" and "limit · 50 s · qwen stops
 *     waiting at 60 s", and the reason reads "Denied: no answer from the user within 50 s.", followed by what the model may do
 *     (ask again later, or do otherwise). Never a hold that outlives the hook, and nothing falls into qwen's dialog
 *     in the terminal.
 * Q2. The legacy millisecond trap. Tars writes the hook's `timeout` in seconds, under 1000 (qwen reads 1000 or
 *     more as milliseconds: 660 would be 0.66 s, r9), above the 50 s hold.
 * Q3. A qwen outside the measured range (Q9): the hook keeps today's behaviour (the agent shown waiting, qwen's
 *     dialog asks), silent as today, which SECURITY.md says. The version is the one qwen hands its hooks (QWEN_CODE_STARTUP_VERSION).
 * Q4. Windows. Today's behaviour (status only, qwen's dialog) until the hook's Windows form is run: no ask goes to
 *     Tars from win32.
 * Q5. A session that is not the agent's current one, a stopped agent, a missing agent id: Tars answers `ask`, and
 *     the hook writes a deny with a reason, never nothing (F5).
 * Q6. A file tool asked without its content (qwen's write_file, edit, replace): never allowable in the window, as
 *     for claude's file tools; the hook prints a deny with a reason ("Tars could not show this file change
 *     whole"), never back to qwen's dialog, which is a silence (the Audit's A).
 * Q7. A second question while one is held for the same agent (parallel calls): the earlier one is refused with a
 *     reason ("another question of this agent is waiting; ask again"), never allowed by the answer to the second,
 *     never back to qwen's dialog (the Audit's A).
 * Q9. The version range: the answer path only for the qwen versions where r9c's 60 s and r11/r12's rules were
 *     measured (0.25.2 today): a ceiling as well as the floor, today's behaviour outside it (the Audit's E). Each
 *     version added later gets those runs first, a line in the CLI matrix.
 * Q8. An answer from the window for a question it never showed whole (a field cut): refused, never allowed.
 */
import { describe, it } from 'vitest';

describe('qwen-code permission questions answered in the window', () => {
  it.todo('F1 an answer reaches only the hook that asked it, under its own nonce');
  it.todo('F2 an answer after qwen gave up on the hook is applied to nothing, now or later');
  it.todo('F3 the hook writes behavior allow or deny only, never an always rule');
  it.todo('F4 no answer writes into the agent terminal');
  it.todo('F5 every failure of the ask prints a deny with a reason; never allow, never nothing');
  it.todo('F6 no API route takes an answer; an agent token asks only for its own agent');
  it.todo('Q1 a qwen question is held at most 50 s, then refused with a reason that is not the user refusing');
  it.todo('Q2 the hook timeout is written in seconds under 1000, above the 50 s hold');
  it.todo('Q3 a qwen older than 0.25.2 keeps the dialog');
  it.todo('Q4 on win32 no ask goes to Tars');
  it.todo('Q5 a foreign session, a stopped or unknown agent gets a deny, never nothing');
  it.todo('Q6 a qwen file tool without its content is refused with a reason, never back to the dialog');
  it.todo('Q7 a second question refuses the first with a reason, never back to the dialog');
  it.todo('Q8 a window answer about a question shown cut is never allow');
  it.todo('B1 the hook stdout is exactly one JSON object on every path');
  it.todo('B2 the deny stays valid JSON for quotes, newlines, backslashes and non-ASCII, without jq');
  it.todo('B3 the hook prints its deny at 50 s from its start, Tars still silent');
  it.todo('F7 the agent file pins tools.allowed empty and names every asking tool in permissions.ask');
  it.todo('Q9 outside the measured versions the hook keeps today behaviour');
});
