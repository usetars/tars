import type { Session } from 'electron';

/**
 * What Tars's own windows may be granted by the browser: writing to the clipboard, which every Copy button uses
 * (navigator.clipboard.writeText), and nothing else. Nothing in the interface asks for the microphone, the camera, a
 * screen, a place, a device, notifications or the clipboard's reading (checked on 18/12, src/ and electron/).
 *
 * Why (the Audit's M2 on #965): a signed Tars carries the microphone entitlement since 18/12, so that macOS lets the
 * agents' CLIs use it (Claude Code's voice mode). Electron grants every permission a session has no handler for, so
 * without this a page of Tars calling getUserMedia({ audio: true }) would have opened the microphone without a word
 * once the owner allowed Tars. An allowlist, not a list of refusals: a permission Electron adds later is refused
 * until the interface needs it. Failures written first: __tests__/electron/core/window-permissions.test.ts.
 */
const ALLOWED: ReadonlySet<string> = new Set(['clipboard-sanitized-write']);

export function windowPermissionAllowed(permission: string): boolean {
  return ALLOWED.has(permission);
}

/** Answers every permission request and check of the session's pages by the list above, at once. */
export function refuseUnusedPermissions(ses: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>): void {
  ses.setPermissionRequestHandler((_webContents, permission, callback) => callback(windowPermissionAllowed(permission)));
  ses.setPermissionCheckHandler((_webContents, permission) => windowPermissionAllowed(permission));
}
