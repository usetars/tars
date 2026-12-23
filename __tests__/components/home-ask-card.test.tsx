import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, settle, elements, ofType, textOf, type Mount } from './hook-runtime';
import PermissionAskNotice from '../../src/components/PermissionAskNotice';
import { AskCard } from '../../src/components/Home/ask-card';
import { Button } from '../../src/components/ui';
import type { AgentStatus } from '../../src/types/electron';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * An ask answered from Home (`PermissionAskNotice`, layout `card`). Frames: 5.01, 5.08, 5.09, 5.26, 5.27 of
 * design/b/shell-home.pen. What each answer sends, a question that changed and one Tars no longer holds are the
 * notice's own, pinned in permission-ask.test.tsx. Written before the code. How the card can fail:
 * 1. Allow once is offered on a call the card does not show whole: more lines than it draws, a line cut at its edge, or
 *    a view main cut. What is allowed must be what was read;
 * 2. Show all opens it and Allow once stays greyed, or it is offered while the whole question is still being read;
 * 3. the lines left are miscounted, or Show all is there with nothing more to show;
 * 4. a file's content is left out: the card reads as its path alone;
 * 5. a withheld call can be allowed, or does not say what was withheld;
 * 6. two cards both carry the orange button;
 * 7. Decline asks for a reason first, or a second press answers twice;
 * 8. a question typed at a CLI's dialog shows its command and not the dialog it decides.
 */

type Ask = NonNullable<AgentStatus['permissionAsk']>;
const agent = (fields: Record<string, string>, o: Partial<Ask> = {}): AgentStatus => ({
  id: 'fe', name: 'Frontend', status: 'waiting', projectPath: '/p', skills: [], output: [], lastActivity: '',
  permissionAsk: { tool: 'Bash', askedAt: '2026-12-22T10:00:00.000Z', until: '2026-12-22T10:30:00.000Z', subject: Object.values(fields)[0], fields, fingerprint: 'view', ...o },
} as unknown as AgentStatus);
const script = Array.from({ length: 10 }, (_, i) => `step ${i + 1}`).join('\n');

describe('an ask on Home', () => {
  const answerPermission = vi.fn();
  const permissionQuestion = vi.fn();
  const g = globalThis as unknown as { window?: unknown };
  let card: Mount<ReturnType<typeof PermissionAskNotice>>;
  const show = (a: AgentStatus, primary = true) => {
    card = mount(() => PermissionAskNotice({ agent: a, layout: 'card', card: { mark: null, name: 'Frontend', what: 'asks to run a command', primary } }));
  };
  /** What the card draws: the notice hands AskCard all it worked out. */
  const drawn = () => AskCard(ofType(card.result, AskCard)[0].props as unknown as Parameters<typeof AskCard>[0]);
  const button = (word: string) => ofType(drawn(), Button).find(b => textOf(b).includes(word));
  const allow = () => button('Allow once');
  const greyed = () => !!allow()?.props.disabledReason;
  /** The browser measures the lines: every one drawn whole, or one cut at the card's edge. */
  const measured = (whole: boolean) => {
    const call = elements(drawn()).find(el => (el.props as Record<string, unknown>)['data-ask-call'] !== undefined)!;
    const line = (cut: boolean) => ({ scrollWidth: cut ? 900 : 300, clientWidth: 400 });
    (call.props.ref as (el: unknown) => void)({ children: [line(false), line(!whole)], scrollWidth: 400, clientWidth: 400 });
  };

  beforeEach(() => {
    answerPermission.mockReset().mockResolvedValue({ success: true });
    permissionQuestion.mockReset();
    g.window = { electronAPI: { agent: { answerPermission, permissionQuestion } } };
  });
  afterEach(() => { card.unmount(); delete g.window; });

  it('offers Allow once on a call it shows whole, naming its fingerprint (1, 3)', async () => {
    show(agent({ command: 'npm run e2e' }));
    expect(greyed()).toBe(true);
    measured(true);
    expect(greyed()).toBe(false);
    expect(button('Show all')).toBeUndefined();
    (allow()!.props.onClick as () => void)();
    await settle();
    expect(answerPermission).toHaveBeenCalledWith('fe', 'allow', undefined, 'view');
  });

  it('greys it on a line cut at the edge, until Show all (1, 2)', () => {
    show(agent({ command: `echo ${'x'.repeat(400)}` }));
    measured(false);
    expect(greyed()).toBe(true);
    (button('Show all')!.props.onClick as () => void)();
    expect(greyed()).toBe(false);
    expect(button('Show less')).toBeDefined();
  });

  it('shows three lines of ten and says so, and Show less greys Allow once again (1, 3)', () => {
    show(agent({ command: script }));
    measured(true);
    expect(textOf(drawn())).toContain('10 lines · 7 more');
    expect(textOf(drawn())).not.toContain('step 4');
    expect(greyed()).toBe(true);
    (button('Show all')!.props.onClick as () => void)();
    expect(textOf(drawn())).toContain('step 10');
    expect(greyed()).toBe(false);
    (button('Show less')!.props.onClick as () => void)();
    measured(true);
    expect(greyed()).toBe(true);
  });

  it('reads the whole question before Allow once when main cut the view (1, 2)', async () => {
    let answer!: (value: unknown) => void;
    permissionQuestion.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    show(agent({ command: 'short' }, { cut: [{ field: 'command', length: 5000 }], fingerprint: undefined }));
    measured(true);
    expect(greyed()).toBe(true);
    (button('Show all')!.props.onClick as () => void)();
    await settle();
    expect(greyed()).toBe(true);
    answer({ success: true, question: { tool: 'Bash', askedAt: '2026-12-22T10:00:00.000Z', until: '', subject: script, fields: { command: script }, jsonFields: [], fingerprint: 'whole' } });
    await settle();
    expect(greyed()).toBe(false);
    (allow()!.props.onClick as () => void)();
    await settle();
    expect(answerPermission).toHaveBeenCalledWith('fe', 'allow', undefined, 'whole');
  });

  it('shows what a file would hold, and an empty one as empty (4)', () => {
    show(agent({ file_path: '/p/a.ts', content: 'export {}' }, { tool: 'Write' }));
    expect(textOf(drawn())).toContain('/p/a.ts');
    expect(textOf(drawn())).toContain('export {}');
    card.unmount();
    show(agent({ file_path: '/p/a.ts', content: '' }, { tool: 'Write' }));
    expect(textOf(drawn())).toContain('content: empty');
  });

  it('never allows a withheld call, and says what was withheld (5)', () => {
    show(agent({ file_path: '/h/.ssh/config' }, { tool: 'Write', withheld: true, withheldWhy: 'content: under ~/.ssh' }));
    expect(allow()).toBeUndefined();
    expect(button('Show all')).toBeUndefined();
    expect(button('Decline')).toBeDefined();
    expect(textOf(drawn())).toContain('withheld');
    expect(textOf(drawn())).toContain('content: under ~/.ssh');
  });

  it('is orange on the first card alone (6)', () => {
    show(agent({ command: 'ls' }));
    expect(allow()!.props.variant).toBe('primary');
    card.unmount();
    show(agent({ command: 'ls' }), false);
    expect(allow()!.props.variant).toBeUndefined();
  });

  it('declines at once, and once (7)', async () => {
    show(agent({ command: 'ls' }));
    const press = button('Decline')!.props.onClick as () => void;
    press();
    (button('Decline')!.props.onClick as () => void)();
    await settle();
    expect(answerPermission).toHaveBeenCalledTimes(1);
    expect(answerPermission).toHaveBeenCalledWith('fe', 'deny', undefined, 'view');
  });

  it('shows the dialog a typed answer decides (8)', () => {
    show(agent({ command: 'ls' }, { answerVia: 'typed', screen: 'Allow codex to run\n  ls -la /p ?\n\n' }));
    expect(textOf(drawn())).toContain('ls -la /p ?');
  });

  it('does not take a dialog\'s screen for the whole of a question main cut (1, 2, 8)', () => {
    permissionQuestion.mockReturnValue(new Promise(() => {}));
    show(agent({ command: 'ls' }, { answerVia: 'typed', screen: 'Allow codex to run ls ?', cut: [{ field: 'command', length: 5000 }], fingerprint: undefined }));
    measured(true);
    expect(greyed()).toBe(true);
    (button('Show all')!.props.onClick as () => void)();
    expect(greyed()).toBe(true);
  });
});
