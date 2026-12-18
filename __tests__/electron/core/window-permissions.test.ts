import { describe, it, expect } from 'vitest';
import { windowPermissionAllowed, refuseUnusedPermissions } from '../../../electron/core/window-permissions';

/**
 * What Tars's own windows may be granted by the browser (the Audit's M2 on #965). With the microphone entitlement a
 * signed Tars carries since 18/12, macOS lets Tars ask for the microphone; Electron grants every permission request
 * and check a session has no handler for, so a page of Tars calling getUserMedia({ audio: true }) would have opened
 * it without a word, once the owner allowed Tars for Claude Code's voice mode. The interface itself uses one
 * permission: writing to the clipboard (navigator.clipboard.writeText, src/, 8 calls on 18/12); nothing in src/ or
 * electron/ asks for the microphone, the camera, a screen, a place or a device.
 *
 * Every way it can fail, written before the code (2026-12-18):
 *  W1. The microphone or the camera ('media') is granted to a page of Tars, asked or checked.
 *  W2. Another permission the interface does not use is granted: a screen ('display-capture'), a place, MIDI, a
 *      device (HID, serial, USB), notifications, the clipboard's reading, fullscreen, pointer lock, or one Electron
 *      adds later (unknown names are refused, not granted).
 *  W3. Writing to the clipboard is refused: every Copy button of the interface stops working.
 *  W4. Only the request is answered and not the check (or the reverse): navigator.permissions.query and Electron's
 *      own checks still read "granted".
 *  W5. A request is left unanswered (its callback never called): the page's promise hangs instead of failing.
 */

type RequestHandler = (wc: unknown, permission: string, callback: (granted: boolean) => void, details?: unknown) => void;
type CheckHandler = (wc: unknown, permission: string, origin?: string, details?: unknown) => boolean;

function fakeSession() {
  const held: { request?: RequestHandler; check?: CheckHandler } = {};
  return {
    held,
    setPermissionRequestHandler(h: RequestHandler | null) { held.request = h ?? undefined; },
    setPermissionCheckHandler(h: CheckHandler | null) { held.check = h ?? undefined; },
  };
}

const REFUSED = ['media', 'display-capture', 'geolocation', 'midi', 'midiSysex', 'hid', 'serial', 'usb', 'notifications',
  'clipboard-read', 'fullscreen', 'pointerLock', 'keyboardLock', 'idle-detection', 'speaker-selection', 'fileSystem',
  'openExternal', 'window-management', 'unknown', 'some-permission-of-electron-45'];

describe('the permissions of Tars\'s windows', () => {
  it('W1, W2. refuses the microphone and everything the interface does not use', () => {
    for (const p of REFUSED) expect(windowPermissionAllowed(p), p).toBe(false);
  });

  it('W3. keeps writing to the clipboard', () => {
    expect(windowPermissionAllowed('clipboard-sanitized-write')).toBe(true);
  });

  it('W4, W5. answers both the request, at once, and the check, the same way', () => {
    const s = fakeSession();
    refuseUnusedPermissions(s as never);
    expect(s.held.request).toBeTypeOf('function');
    expect(s.held.check).toBeTypeOf('function');
    for (const p of [...REFUSED, 'clipboard-sanitized-write']) {
      const answers: boolean[] = [];
      s.held.request!(null, p, granted => answers.push(granted), {});
      expect(answers, `request ${p}`).toEqual([windowPermissionAllowed(p)]);
      expect(s.held.check!(null, p, 'app://-', {}), `check ${p}`).toBe(windowPermissionAllowed(p));
    }
  });
});
