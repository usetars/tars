/**
 * The test files whose every test is skipped on a CI system, each for a reason known before the run.
 *
 * Read by scripts/check-test-parts.mjs, which refuses a file that played no test unless it is named here for the system
 * it ran on. A name kept for nothing is refused too: the file plays there again, or it is gone. A file that skips some
 * of its tests and plays the others has no place here: its skipped tests are counted, and said.
 */
export const SKIPPED_WHOLE = [
  {
    on: ['linux', 'windows'],
    why: 'needs a real Claude Code or a real Hermes, which no CI machine has',
    files: [
      '__tests__/electron/claude-accounts/real-claude-bypass.test.ts',
      '__tests__/electron/services/hermes-kanban-board-live.test.ts',
      '__tests__/electron/services/kanban-hermes-live.test.ts',
    ],
  },
  {
    on: ['linux'],
    why: 'holds what only Windows does: ConPTY, .cmd shims, access lists, a file another program holds open',
    files: [
      '__tests__/electron/core/version-probe-windows.test.ts',
      '__tests__/electron/core/windows-terminal-tree.test.ts',
      '__tests__/electron/platform/git-planted.test.ts',
      '__tests__/electron/platform/launch-pty.test.ts',
      '__tests__/electron/platform/psmodulepath-spawn.test.ts',
      '__tests__/electron/services/acp-exited-root.test.ts',
      '__tests__/electron/services/claude-projects-home.test.ts',
      '__tests__/electron/services/claude-projects-windows.test.ts',
      '__tests__/electron/services/cli-updater-scenarios-windows.test.ts',
      '__tests__/electron/services/cli-updater-scratch-held.test.ts',
      '__tests__/electron/services/cli-updater-windows.test.ts',
      '__tests__/electron/services/held-file-deletes.test.ts',
      '__tests__/electron/services/held-vault-attachments.test.ts',
    ],
  },
  {
    on: ['windows'],
    why: 'several Claude accounts are off on a Windows build (claudeAccountsNotPorted)',
    files: [
      '__tests__/electron/claude-accounts/auth.test.ts',
      '__tests__/electron/claude-accounts/guards.test.ts',
      '__tests__/electron/claude-accounts/launch.test.ts',
      '__tests__/electron/claude-accounts/provision.test.ts',
      '__tests__/electron/claude-accounts/switching.test.ts',
      '__tests__/electron/handlers/claude-accounts-handlers.test.ts',
      '__tests__/electron/handlers/usage-account-counters.test.ts',
    ],
  },
  {
    on: ['windows'],
    why: 'the .sh hooks and the bash status line: Windows runs their Node twins, which have tests of their own (shHooksNotShipped)',
    files: [
      '__tests__/electron/utils/statusline-account.test.ts',
      '__tests__/electron/utils/statusline-accounts.test.ts',
      '__tests__/electron/utils/statusline-gnu-stat.test.ts',
      '__tests__/electron/utils/statusline-lock-takeover.test.ts',
      '__tests__/electron/utils/statusline-lock.test.ts',
      '__tests__/electron/utils/statusline-token-stats.test.ts',
      '__tests__/hooks/hook-checks-the-instance.test.ts',
      '__tests__/hooks/hook-reads-check-the-instance.test.ts',
      '__tests__/hooks/hook-registration.test.ts',
      '__tests__/hooks/notification-text.test.ts',
      '__tests__/hooks/on-stop-pending.test.ts',
      '__tests__/hooks/permission-request-input.test.ts',
      '__tests__/hooks/permission-request-opened-at.test.ts',
      '__tests__/hooks/user-prompt-submit-retry.test.ts',
    ],
  },
  {
    on: ['windows'],
    why: 'needs a POSIX system: a shell the CLI is typed into, signals and process groups, permission bits, .sh stand-ins',
    files: [
      '__tests__/electron/core/agent-remove-born.test.ts',
      '__tests__/electron/core/cli-running-real-terminal.test.ts',
      '__tests__/electron/core/held-exec-deaf-child.test.ts',
      '__tests__/electron/core/pty-spawn.test.ts',
      '__tests__/electron/core/task-typed-into-bash.test.ts',
      '__tests__/electron/handlers/vault-project-watch.test.ts',
      '__tests__/electron/providers/exec-into-cli.test.ts',
      '__tests__/electron/services/cli-updater-qwen.test.ts',
      '__tests__/electron/services/cli-updater-scratch-cleanup.test.ts',
      '__tests__/electron/services/memory-legacy-folder.test.ts',
      '__tests__/scripts/sandbox-sh.test.ts',
    ],
  },
];
