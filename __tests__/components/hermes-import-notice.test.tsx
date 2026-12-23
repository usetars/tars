import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, settle, ofType, textOf, type Mount } from './hook-runtime';
import { HermesSection } from '../../src/components/Settings/HermesSection';
import { Button, PasswordInput, SegmentedControl, StatusSquare, Input } from '../../src/components/ui';
import type { AppSettings } from '../../src/components/Settings/types';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
// The section's Open (Schedules) asks Next's router, which needs no app here (chapter c4, #957).
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

/**
 * Settings > Hermes, the notice under Gateway URL when an import left the token
 * behind. Frame: `row Import · token not imported` (b68ixt) in `Settings ·
 * Connection`, design/tars-redesign.pen. Hermes Desktop keeps the token
 * encrypted with its own safeStorage key when its keychain encryption is on,
 * and Tars cannot read it; the import brought the URL and said "Imported", so
 * the Status row went on to ask for a sign-in nobody had been told about.
 * Written before the notice, as the ways it can fail:
 * 1. an import whose result says the token was not imported shows no notice,
 *    or shows other words than the frame's, or no waiting square;
 * 2. an import that brought its token, or had none to bring, shows the notice;
 * 3. the notice outlives what answers it: a token typed in the field, a
 *    sign-in that succeeds, an import run again that brought the token, or a
 *    change of mode, after which the token field it asks for may be gone;
 * 4. it goes before one of those: on a failed sign-in, or on its own.
 *
 * Since the settings redesign of 18 December (chapter c4, #957) the notice is a state block, "Token not imported", in
 * the waiting tone; the mode is "Where Hermes runs", and the sign-in form shows only once Hermes asks for one.
 * Series 2 (the owner's of 18 December: no Advanced, one label per row, nothing under it): the block has its title
 * and nothing under it, and Hermes Desktop's settings are offered once, by "Use Hermes Desktop" in "No Hermes yet",
 * before anything is set up; "Use them" over a saved gateway is gone. So the section here starts with no gateway
 * saved, and case 3's "an import run again brings the token" has no way left in the window: a second import cannot
 * be asked for once the first has set the gateway (QA's port of 18/12). The sign-in form appears once "Check again"
 * finds a gateway that asks for one.
 * Since 3.0.0 (15.167 and 15.168 of design/b/settings.pen) the notice is a line of the page under Where Hermes runs, and
 * "Check again" is Test.
 */

const TITLE = 'Token not imported';
const REMOTE = { mode: 'remote', url: 'http://box.example:9119', authMode: 'token' };

type El = { type: unknown; props: Record<string, unknown> };
const g = globalThis as unknown as { window?: unknown };

let page: Mount<unknown> | null = null;
afterEach(() => {
  page?.unmount();
  page = null;
  delete g.window;
});

/** The section with Hermes Desktop found, its import answering `imports` in turn. */
async function section(imports: Array<Record<string, unknown>>, signIn: { success: boolean; error?: string } = { success: true }) {
  const queue = [...imports];
  g.window = {
    electronAPI: {
      hermes: {
        // Nothing set up yet (no base URL): "No Hermes yet" offers Hermes Desktop's settings.
        getConnection: async () => ({ connection: { mode: 'local', localPort: 9119, authMode: 'token' }, baseUrl: '', desktopConfigAvailable: true }),
        // A gateway that answers and asks for a sign-in: the form the notice points to is offered.
        testConnection: async () => ({ baseUrl: 'http://127.0.0.1:9119', status: 401, needsSignIn: true, authProviders: ['basic'] }),
        saveConnection: async () => ({ success: true }),
        getConnectionInfo: async () => null,
        importDesktopConnection: async () => queue.shift(),
        signIn: async () => signIn,
      },
    },
  };
  const settings = {} as unknown as AppSettings;
  page = mount(() => HermesSection({ appSettings: settings, onSaveAppSettings: () => {}, onUpdateLocalSettings: () => {} }));
  await settle();
  const button = (...words: string[]) => (ofType(page!.result, Button) as unknown as El[]).find(b => words.includes(textOf(b.props.children as never)))!;
  return {
    notice: () => (ofType(page!.result, 'div' as never) as unknown as El[]).find(el => 'data-hermes-notice' in el.props) ?? null,
    importIt: async () => { (button('Use Hermes Desktop').props.onClick as () => Promise<void>)(); await settle(); },
    /** Whether "No Hermes yet" still offers Hermes Desktop's settings. */
    importOffered: () => !!button('Use Hermes Desktop'),
    checkAgain: async () => { (button('Test').props.onClick as () => Promise<void>)(); await settle(); },
    typeToken: (value: string) => {
      const field = (ofType(page!.result, PasswordInput) as unknown as El[]).find(p => p.props['aria-label'] === 'Hermes session token')!;
      (field.props.onChange as (e: unknown) => void)({ target: { value } });
      page!.rerender();
    },
    pickPlace: (place: string) => {
      const control = (ofType(page!.result, SegmentedControl) as unknown as El[]).find(c => c.props.ariaLabel === 'Where Hermes runs')!;
      (control.props.onChange as (m: string) => void)(place);
      page!.rerender();
    },
    signIn: async () => {
      // The form's own fields are named by their visible labels, the page's others by an aria-label.
      for (const [field, value] of [[Input, 'sam'], [PasswordInput, 'pass']] as const) {
        const own = (ofType(page!.result, field) as unknown as El[]).find(f => !f.props['aria-label'])!;
        (own.props.onChange as (e: unknown) => void)({ target: { value } });
        page!.rerender();
      }
      ((ofType(page!.result, 'form' as never) as unknown as El[])[0].props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
      await settle();
    },
  };
}

const notImported = { success: true, connection: REMOTE, baseUrl: REMOTE.url, tokenNotImported: true };
const imported = { success: true, connection: { ...REMOTE, token: 'tok' }, baseUrl: REMOTE.url };

describe('the notice that an import left the token behind', () => {
  it('shows the frame\'s words, in the waiting tone, when the token was not imported (1)', async () => {
    const s = await section([notImported]);
    expect(s.notice()).toBeNull();
    await s.importIt();
    const notice = s.notice();
    expect(notice).not.toBeNull();
    expect((ofType(notice as never, StatusSquare) as unknown as El[])[0].props.tone).toBe('waiting');
    expect(textOf(notice as never)).toBe(TITLE);
  });

  it('is not shown for an import that brought its token, or had none (2)', async () => {
    for (const answer of [imported, { success: true, connection: REMOTE, baseUrl: REMOTE.url, tokenNotImported: false }]) {
      const s = await section([answer]);
      await s.importIt();
      expect(s.notice()).toBeNull();
      page!.unmount();
      page = null;
    }
  });

  it('goes once a token is typed (3)', async () => {
    const s = await section([notImported]);
    await s.importIt();
    s.typeToken('pasted');
    expect(s.notice()).toBeNull();
  });

  it('goes once a sign-in succeeds, and stays after one that fails (3, 4)', async () => {
    const failed = await section([notImported], { success: false, error: 'bad password' });
    await failed.importIt();
    await failed.checkAgain();
    await failed.signIn();
    expect(failed.notice()).not.toBeNull();
    page!.unmount();

    const s = await section([notImported]);
    await s.importIt();
    await s.checkAgain();
    await s.signIn();
    expect(s.notice()).toBeNull();
  });

  it('goes when the mode changes (3)', async () => {
    const s = await section([notImported]);
    await s.importIt();
    s.pickPlace('here');
    expect(s.notice()).toBeNull();
  });

  // Series 2: "an import run again brings the token" (case 3) has no way in the window any more. What stands in its
  // place: once an import has set the gateway, no second import is offered, so the notice cannot be left over by one.
  it('offers no second import once one has set the gateway (3, series 2)', async () => {
    const s = await section([notImported]);
    expect(s.importOffered()).toBe(true);
    await s.importIt();
    expect(s.notice()).not.toBeNull();
    expect(s.importOffered()).toBe(false);
  });
});
