import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { Shield, ShieldOff } from 'lucide-react';
import { mount, elements, ofType, textOf, type Mount } from './hook-runtime';
import { AgentOptionsBody } from '../../src/components/NewChatModal/AgentOptionsBody';
import { TeamOptionsBody } from '../../src/components/NewChatModal/TeamOptionsBody';
import { AgentDialogSidebar } from '../../src/components/AgentWorld/AgentDialogSidebar';
import TerminalPanelHeader from '../../src/components/TerminalsView/components/TerminalPanelHeader';
import { TemplateFactRows } from '../../src/components/Templates/TemplateReview';
import { SegmentedControl } from '../../src/components/ui';
import { templateFacts } from '../../src/lib/template-review';
import { NEVER_ASKS, asksFirst, neverAsksLine } from '../../src/lib/plan-mode';
import { PROVIDER_REGISTRY } from '../../src/lib/providers';
import { getAllProviders } from '../../electron/providers';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getAppPath: () => process.cwd(), isPackaged: false } }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * The window says what manual does on the program chosen: Amp, OpenCode and Pi act without a question, whatever the mode. Frame:
 * `nazMcT`, design/tars-redesign.pen.
 *
 * Every way it can fail, written before the code:
 * 1. a program of the registry has no answer to "does it ask first", or Amp, OpenCode or Pi is said to;
 * 2. manual on one of the three still promises a question, in New agent, New team, an agent's window, its panel's header or an
 *    imported template;
 * 3. it is said in a tooltip alone, which nobody has to open;
 * 4. it is said of a program that asks, or in auto or bypass, or a screen of Claude Code changes;
 * 5. in an agent's window it hides an error or "Saving…";
 * 6. in a team, one member that never asks is not told of, or the others are said not to ask either.
 */
type El = { type: unknown; props: Record<string, unknown> };
type Option = { value: string; title?: string };
let page: Mount<unknown> | null = null;
beforeEach(() => { vi.stubGlobal('window', Object.assign(new EventTarget(), { electronAPI: {} })); });
afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });

const show = (body: () => unknown): Mount<unknown> => { page?.unmount(); page = mount(body); return page; };
const said = (m: Mount<unknown>) => elements(m.result).map((e) => textOf(e.props.children as never).trim());
const manual = (m: Mount<unknown>) => (ofType(m.result, SegmentedControl) as unknown as El[])
  .flatMap((c) => c.props.options as Option[]).find((o) => o.value === 'normal');
const none = () => {};

const newAgent = (provider: string | undefined, permissionMode: string) => show(() => AgentOptionsBody({
  skills: [], skillDescriptions: new Map(), selectedSkills: [], onToggleSkill: none, effort: 'medium', onEffortChange: none,
  permissionMode: permissionMode as never, onPermissionModeChange: none, isOrchestrator: false, onOrchestratorToggle: none,
  cliPath: '', onCliPathChange: none, provider,
}));
const newTeam = (providers: string[], permissionOverride: string) => show(() => TeamOptionsBody({
  permissionOverride: permissionOverride as never, onPermissionOverride: none, startOnDeploy: false, onToggleStartOnDeploy: none, providers,
}));
const Sidebar = (AgentDialogSidebar as unknown as { type: (props: Record<string, unknown>) => unknown }).type;
const agentWindow = (provider: string, editPermissionMode: string, more = {}) => show(() => Sidebar({
  agent: { id: 'a1', name: 'Planner', provider, skills: [], permissionMode: editPermissionMode }, projectPath: '/work', expandedPanels: new Set(),
  onTogglePanel: none, gitBranch: '', availableProjects: [], editPermissionMode, isSavingSettings: false, onSavePermissionMode: none, ...more,
}));
const header = (provider: string, permissionMode: string) => show(() => TerminalPanelHeader({
  agent: { id: 'a1', name: 'Planner', status: 'running', projectPath: '/work', skills: [], output: [], provider, permissionMode, cliRunning: true },
  isFullscreen: false, isBroadcasting: false, tabType: 'project', onStart: none, onStop: none, onFullscreen: none, onExitFullscreen: none,
  onClear: none, onRemove: none, onContextMenu: none,
} as never));
const titles = (m: Mount<unknown>) => elements(m.result).map((e) => e.props.title).filter(Boolean);
const review = (provider: string, permissionMode: 'normal' | 'auto' | 'bypass') => show(() => TemplateFactRows({ facts: templateFacts({ displayName: 'T', provider, permissionMode }) }));

const SILENT = ['amp', 'opencode', 'pi'];
const ASKING = ['claude', 'codex', 'deepseek', 'kilo', 'gemini', 'grok'];

describe('which programs ask first', () => {
  it('every provider answers, and Amp, OpenCode and Pi alone do not ask (1)', () => {
    const ids = new Set([...PROVIDER_REGISTRY.map((p) => p.id), ...getAllProviders().map((p) => p.id)]);
    expect([...ids].filter((id) => typeof asksFirst(id) !== 'boolean')).toEqual([]);
    expect([...ids].filter((id) => !asksFirst(id)).sort()).toEqual(SILENT);
    // Launched as Claude Code.
    for (const id of [undefined, null, 'local']) expect(asksFirst(id), String(id)).toBe(true);
  });

  it('an id nobody answered for is not said to ask (1)', () => {
    expect(asksFirst('a-program-added-later')).toBeUndefined();
  });
});

describe('manual on a program that never asks', () => {
  it('New agent: a line under the choice, and the tooltip (2, 3)', () => {
    for (const id of SILENT) {
      const m = newAgent(id, 'normal');
      expect(said(m), id).toContain(NEVER_ASKS);
      expect(manual(m)?.title, id).toBe(NEVER_ASKS);
      for (const mode of ['auto', 'bypass']) expect(said(newAgent(id, mode)), `${id} ${mode}`).not.toContain(NEVER_ASKS);
    }
    for (const id of [...ASKING, undefined]) {
      const m = newAgent(id, 'normal');
      expect(said(m).join(' '), id).not.toContain('Never asks');
      expect(manual(m)?.title, id).toBe('Asks before each tool');
    }
  });

  it('New team: the line, naming the programs when the others ask (2, 3, 6)', () => {
    expect(said(newTeam(['amp', 'pi'], 'normal'))).toContain(NEVER_ASKS);
    const mixed = newTeam(['claude', 'amp', 'codex', 'amp', 'pi'], 'normal');
    expect(said(mixed)).toContain(`${NEVER_ASKS}: Amp, Pi`);
    expect(manual(mixed)?.title).toBe(`${NEVER_ASKS}: Amp, Pi`);
    for (const m of [newTeam(['claude', 'codex'], 'normal'), newTeam([], 'normal')]) {
      expect(said(m).join(' ')).not.toContain('Never asks');
      expect(manual(m)?.title).toBe('Asks before each tool');
    }
    expect(said(newTeam(['amp'], 'bypass')).join(' ')).not.toContain('Never asks');
  });

  it("an agent's window: the line, after an error and Saving… (2, 3, 5)", () => {
    const usual = 'Changes take effect on the next task.';
    const m = agentWindow('pi', 'normal');
    expect(said(m)).toContain(NEVER_ASKS);
    expect(said(m)).not.toContain(usual);
    expect(manual(m)?.title).toBe(NEVER_ASKS);
    expect(said(agentWindow('pi', 'normal', { isSavingSettings: true }))).toContain('Saving…');
    expect(said(agentWindow('pi', 'normal', { permissionError: 'Not saved.' }))).toContain('Not saved.');
    for (const [id, mode] of [['pi', 'bypass'], ['claude', 'normal'], ['codex', 'normal']]) {
      const other = agentWindow(id, mode);
      expect(said(other), `${id} ${mode}`).toContain(usual);
      expect(said(other), `${id} ${mode}`).not.toContain(NEVER_ASKS);
    }
    expect(manual(agentWindow('claude', 'normal'))).not.toHaveProperty('title');
  });

  it("the panel's header: bypass's mark, with the words (2)", () => {
    for (const id of SILENT) {
      const m = header(id, 'normal');
      expect(titles(m), id).toContain(NEVER_ASKS);
      expect(ofType(m.result, ShieldOff), id).toHaveLength(1);
      expect(ofType(m.result, Shield), id).toHaveLength(0);
    }
    const claude = header('claude', 'normal');
    expect(titles(claude)).toContain('Normal mode - asks for permissions');
    expect(ofType(claude.result, Shield)).toHaveLength(1);
    expect(ofType(claude.result, ShieldOff)).toHaveLength(0);
  });

  it('an imported template says it too (2)', () => {
    for (const id of SILENT) expect(said(review(id, 'normal')), id).toContain(NEVER_ASKS);
    expect(said(review('amp', 'auto'))).toContain('Run freely');
    expect(said(review('claude', 'normal'))).toContain('Ask each time');
  });

  it('the line is none when every program asks (4)', () => {
    expect(neverAsksLine(ASKING)).toBeNull();
  });
});
