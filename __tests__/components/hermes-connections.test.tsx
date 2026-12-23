import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, settle, ofType, textOf, type Mount } from './hook-runtime';
import { GatewayBlock, HermesGatewaysSection } from '../../src/components/Settings/HermesGatewaysSection';
import { Button, DialogShell } from '../../src/components/ui';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * The Hermes connections, a page of their own (15.171 to 15.173, 15.175 and 15.176 of design/b/settings.pen). Written
 * before the code, as the ways it can fail:
 * 1. Replace or Remove acts before its window is confirmed, or its window says neither what it is about nor what stops;
 * 2. Cancel acts, or leaves the window open;
 * 3. a refusal is said under a window left open, or not at all;
 * 4. Hermes, the default connection, can be removed;
 * 5. Allow projects is not the accent's button while a connection reaches nothing, or stays so once its list is open;
 * 6. connections that could not be read leave a blank page, as if there were none.
 */

type El = { type: unknown; props: Record<string, unknown> };
const g = globalThis as unknown as { window?: unknown };
let page: Mount<unknown> | null = null;
afterEach(() => {
  page?.unmount();
  page = null;
  delete g.window;
});

const VPS = { id: 'gw-7c41a2', label: 'Ops on the VPS', projects: [] as string[], path: '/api/webhooks/hermes/gw-7c41a2' };
const DEFAULT = { id: 'default', label: 'Hermes', projects: ['/p/atlas-api'], path: '/api/webhooks/hermes' };

const buttons = (root: unknown) => ofType(root as never, Button) as unknown as El[];
const named = (root: unknown, name: string) => buttons(root).find(b => textOf(b.props.children as never).trim() === name);
const press = async (b: El | undefined) => { (b!.props.onClick as () => void)(); await settle(); };

function block(gateway: typeof VPS, answers: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const answer = (name: string) => async () => { calls.push(name); return answers[name] ?? { success: true }; };
  g.window = { electronAPI: { hermes: { gateways: { rotate: answer('rotate'), remove: answer('remove'), copySecret: answer('copySecret'), setProjects: answer('setProjects') } } } };
  page = mount(() => GatewayBlock({ gateway, info: null, known: [{ path: '/p/atlas-api', name: 'atlas-api' }], onChanged: async () => { calls.push('read'); } }));
  return { calls, root: () => page!.result, dialog: () => (ofType(page!.result as never, DialogShell) as unknown as El[])[0] };
}

describe('replacing a key and removing a connection ask in a window (1, 2, 3, 4)', () => {
  it('asks before it replaces the key, and Cancel replaces nothing', async () => {
    const s = block(VPS);
    await press(named(s.root(), 'Replace'));
    expect(s.dialog().props).toMatchObject({ title: 'Replace the secret key?', subtitle: 'The one Hermes holds stops working now.' });
    expect(s.calls).toEqual([]);
    await press(named(s.dialog().props.footerRight, 'Cancel'));
    expect([s.dialog(), s.calls]).toEqual([undefined, []]);
    await press(named(s.root(), 'Replace'));
    await press(named(s.dialog().props.footerRight, 'Replace'));
    expect([s.dialog(), s.calls]).toEqual([undefined, ['rotate']]);
  });

  it('names the connection it removes, then reads the list again', async () => {
    const s = block(VPS);
    await press(named(s.root(), 'Remove'));
    expect(s.dialog().props).toMatchObject({ title: 'Remove Ops on the VPS?', subtitle: 'Its address stops answering now, and its secret key is deleted.' });
    await press(named(s.dialog().props.footerRight, 'Remove'));
    expect([s.dialog(), s.calls]).toEqual([undefined, ['remove', 'read']]);
  });

  it('closes on a refusal and says why on the page', async () => {
    const s = block(VPS, { rotate: { success: false, error: 'the disk is full' } });
    await press(named(s.root(), 'Replace'));
    await press(named(s.dialog().props.footerRight, 'Replace'));
    expect(s.dialog()).toBeUndefined();
    expect(textOf(s.root() as never)).toContain('Not replaced: the disk is full');
  });

  it('never offers to remove the default connection', () => {
    expect(named(block(DEFAULT).root(), 'Remove')).toBeUndefined();
  });
});

describe('the projects a connection reaches (5)', () => {
  it('asks for them in the accent while there is none, until the list is open', async () => {
    const s = block(VPS);
    expect(named(s.root(), 'Allow projects')!.props.variant).toBe('primary');
    await press(named(s.root(), 'Allow projects'));
    expect(named(s.root(), 'Allow projects')!.props.variant).toBe('secondary');
    expect(named(s.root(), 'Save')).toBeDefined();
  });

  it('says Change once it reaches some', () => {
    const s = block(DEFAULT);
    expect(named(s.root(), 'Change')!.props.variant).toBe('secondary');
    expect(named(s.root(), 'Allow projects')).toBeUndefined();
  });
});

describe('connections that could not be read (6)', () => {
  it('are said so, and read again on a press', async () => {
    let refuse = true;
    g.window = { electronAPI: {
      hermes: { getConnectionInfo: async () => null, gateways: { list: async () => { if (refuse) throw new Error('no answer'); return { success: true, gateways: [DEFAULT] }; } } },
      fs: { listProjects: async () => [] },
    } };
    page = mount(() => HermesGatewaysSection());
    await settle();
    expect(textOf(page.result as never)).toContain('Could not read your Hermes connections');
    refuse = false;
    await press(named(page.result, 'Try again'));
    expect(textOf(page.result as never)).not.toContain('Could not read');
    expect(ofType(page.result as never, GatewayBlock)).toHaveLength(1);
  });
});
