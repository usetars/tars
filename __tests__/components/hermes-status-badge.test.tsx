import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, settle, ofType, textOf, type Mount } from './hook-runtime';
import { HermesSection, gatewayStatus } from '../../src/components/Settings/HermesSection';
import { Button, SegmentedControl, StatusBadge } from '../../src/components/ui';
import type { AppSettings } from '../../src/components/Settings/types';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
// The section's Open (Schedules) asks Next's router, which needs no app here (chapter c4, #957).
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

/**
 * Settings > Hermes, the Status badge, for a gateway that answers but wants a
 * sign-in. Frame: `row Status · signed out` (zBCak) in `Settings · Connection`,
 * drawn in #264, in `$status-waiting`, dot and word; since 3.0.0 its word is the one every program has, "not signed in".
 *
 * The badge read `gatewayResult.success`, which the page sets to false for a
 * gateway that wants a sign-in, so it said "unreachable" in the error colour
 * for a gateway that had just answered with its version. The Chat tells the two
 * apart from the same IPC answer, `testConnection().needsSignIn`
 * (`needs_sign_in` in its GatewayState); so does the badge now.
 *
 * Written before the change, as the ways it can fail:
 * 1. a gateway that answers and wants a sign-in reads "unreachable", or in the
 *    error tone, or the word and the dot disagree on the tone;
 * 2. a gateway that does not answer stops reading "unreachable" in the error tone;
 * 3. a signed-in or open gateway stops reading "connected" in the running tone;
 * 4. "checking" while a probe runs, and "unknown" before any probe or after an
 *    edit to the form, are lost;
 * 5. signing out leaves the badge on "connected".
 *
 * Since the settings redesign of 18 December (chapter c4, #957) the badge is the page's state line (SectionState):
 * one tone for its square and its words, which say "answers · sign-in needed", "does not answer" or "connected",
 * then "signed in" and the version when they are known. gatewayStatus still decides the word and the tone.
 *
 * Since 3.0.0 (15.165 to 15.170 of design/b/settings.pen) it is the page's Status row again, one word; what Hermes
 * answered, its version with it, is in the word's tip. Written before the change:
 * 6. the version, or the reason it does not answer, is nowhere;
 * 7. a connection that could not be saved reads "unreachable", as if Hermes had been asked.
 */

describe('the status the badge reads', () => {
  it('is not signed in, in the waiting tone, for a gateway that wants a sign-in (1)', () => {
    expect(gatewayStatus(false, { success: false }, true)).toEqual({ word: 'not signed in', tone: 'waiting' });
  });

  it('is unreachable, in the error tone, for a gateway that does not answer (2)', () => {
    expect(gatewayStatus(false, { success: false }, false)).toEqual({ word: 'unreachable', tone: 'error' });
  });

  it('is connected, in the running tone, for a gateway that lets Tars in (3)', () => {
    expect(gatewayStatus(false, { success: true }, false)).toEqual({ word: 'connected', tone: 'running' });
  });

  it('is checking during a probe, and unknown with nothing probed (4)', () => {
    expect(gatewayStatus(true, null, false).word).toBe('checking');
    expect(gatewayStatus(true, { success: false }, true).word).toBe('checking');
    expect(gatewayStatus(false, null, false)).toEqual({ word: 'unknown', tone: 'idle' });
    // An edit clears the result: whatever the last probe said about signing in is no longer known.
    expect(gatewayStatus(false, null, true)).toEqual({ word: 'unknown', tone: 'idle' });
  });
});

type El = { type: unknown; props: Record<string, unknown> };
const g = globalThis as unknown as { window?: unknown };

let page: Mount<unknown> | null = null;
afterEach(() => {
  page?.unmount();
  page = null;
  delete g.window;
});

const REMOTE = { mode: 'remote', url: 'http://box.example:9119', authMode: 'oauth' };

/** The section on a saved remote connection, the gateway answering `test`. */
async function section(test: Record<string, unknown>, save: Record<string, unknown> = { success: true }) {
  g.window = {
    electronAPI: {
      hermes: {
        getConnection: async () => ({ connection: REMOTE, baseUrl: REMOTE.url, desktopConfigAvailable: false }),
        getConnectionInfo: async () => null,
        testConnection: async () => test,
        saveConnection: async () => save,
        signOut: async () => ({ success: true }),
      },
    },
  };
  page = mount(() => HermesSection({ appSettings: {} as unknown as AppSettings, onSaveAppSettings: () => {}, onUpdateLocalSettings: () => {} }));
  await settle();
  return {
    place: async (to: string) => {
      const control = (ofType(page!.result, SegmentedControl) as unknown as El[])[0];
      (control.props.onChange as (p: string) => void)(to);
      await settle();
    },
    badge: () => {
      const state = (ofType(page!.result, StatusBadge) as unknown as El[])[0];
      const tip = (ofType(page!.result, 'span' as never) as unknown as El[]).find(e => 'data-hermes-status' in e.props)!.props.title;
      return { word: textOf(state.props.children as never), tone: state.props.tone, tip };
    },
    signOut: async () => {
      const button = (ofType(page!.result, Button) as unknown as El[]).find(b => textOf(b.props.children as never).trim() === 'Sign out')!;
      await (button.props.onClick as () => Promise<void>)();
      page!.rerender();
    },
  };
}

const ANSWERS = { baseUrl: REMOTE.url, status: 200, version: '0.20.0', authRequired: true, authProviders: ['basic'] };

describe('the badge on the page', () => {
  it('reads not signed in, in the waiting tone, when the gateway wants a sign-in (1)', async () => {
    const s = await section({ ...ANSWERS, success: false, signedIn: false, needsSignIn: true });
    expect(s.badge()).toEqual({ word: 'not signed in', tone: 'waiting', tip: 'http://box.example:9119 · Hermes 0.20.0 · sign-in required (basic)' });
  });

  it('reads unreachable in the error tone when the gateway does not answer (2)', async () => {
    const s = await section({ success: false, baseUrl: REMOTE.url, error: 'connect ECONNREFUSED' });
    expect(s.badge()).toEqual({ word: 'unreachable', tone: 'error', tip: 'http://box.example:9119 - connect ECONNREFUSED' });
  });

  it('reads not saved, with the reason, when the connection could not be saved (7)', async () => {
    const s = await section({ ...ANSWERS, success: true, signedIn: true, needsSignIn: false }, { success: false, error: 'the disk is full' });
    await s.place('here');
    expect(s.badge()).toEqual({ word: 'not saved', tone: 'error', tip: 'the disk is full' });
  });

  it('reads connected when signed in, then not signed in once the user signs out (3, 5)', async () => {
    const s = await section({ ...ANSWERS, success: true, signedIn: true, needsSignIn: false });
    expect(s.badge()).toEqual({ word: 'connected', tone: 'running', tip: 'http://box.example:9119 · Hermes 0.20.0 · signed in' });
    await s.signOut();
    expect(s.badge()).toEqual({ word: 'not signed in', tone: 'waiting', tip: 'Signed out' });
  });
});
