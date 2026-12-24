import { describe, expect, it } from 'vitest';
import { projectMoved } from '../../src/lib/project-moved';

/**
 * What this window keeps by project (the order of its tabs, the grid of each, the agents hidden there, the project Home
 * opens on) once the project's folder is somewhere else. Written before the code:
 *
 * 1. One of them keeps the old path: the project loses its place, its grid, or shows an agent the user hid.
 * 2. A project whose name only starts the same is changed.
 * 3. What is kept for the new folder already is written over.
 * 5. A project inside the one that moved is left behind.
 * 4. A value that is not what the window writes, or a storage that refuses, stops the page.
 */

const FROM = '/p/atlas';
const TO = '/q/Atlas API';
const store = (held: Record<string, string>) => ({
  held,
  getItem: (k: string) => held[k] ?? null,
  setItem: (k: string, v: string) => { held[k] = v; },
});

describe('what the window keeps by project', () => {
  it('1, 2. follows the folder, and no other project does', () => {
    const s = store({
      'terminals-project-tab-order': JSON.stringify(['/p/atlas-hermes', FROM]),
      'terminals-grid-layouts': JSON.stringify({ [FROM]: { '2x2': [] }, '/p/atlas-hermes': {}, 'a-tab': {} }),
      'terminals-hidden-agents': JSON.stringify({ [FROM]: ['a1'] }),
      'terminals-tab-manager': JSON.stringify({ customTabs: [{ id: 't', name: FROM }], activeTab: { type: 'project', projectPath: FROM } }),
      'tars-dashboard-board-layout': JSON.stringify({ [FROM]: 'grid' }),
      'tars-home-project': FROM,
      'tars-theme': 'light',
    });
    projectMoved(FROM, TO, s);
    expect(JSON.parse(s.held['terminals-project-tab-order'])).toEqual(['/p/atlas-hermes', TO]);
    expect(JSON.parse(s.held['terminals-grid-layouts'])).toEqual({ [TO]: { '2x2': [] }, '/p/atlas-hermes': {}, 'a-tab': {} });
    expect(JSON.parse(s.held['terminals-hidden-agents'])).toEqual({ [TO]: ['a1'] });
    expect(JSON.parse(s.held['terminals-tab-manager'])).toEqual({ customTabs: [{ id: 't', name: FROM }], activeTab: { type: 'project', projectPath: TO } });
    expect(JSON.parse(s.held['tars-dashboard-board-layout'])).toEqual({ [TO]: 'grid' });
    expect([s.held['tars-home-project'], s.held['tars-theme']]).toEqual([TO, 'light']);
  });

  it('5. what is inside it follows too', () => {
    const s = store({
      'terminals-project-tab-order': JSON.stringify([`${FROM}/api`, FROM, '/p/atlas-hermes/api']),
      'terminals-hidden-agents': JSON.stringify({ [`${FROM}/api`]: ['a1'] }), 'tars-home-project': `${FROM}/api`,
      'terminals-tab-manager': JSON.stringify({ activeTab: { projectPath: `${FROM}/api` } }),
    });
    projectMoved(FROM, TO, s);
    expect(JSON.parse(s.held['terminals-project-tab-order'])).toEqual([`${TO}/api`, TO, '/p/atlas-hermes/api']);
    expect(JSON.parse(s.held['terminals-hidden-agents'])).toEqual({ [`${TO}/api`]: ['a1'] });
    expect([JSON.parse(s.held['terminals-tab-manager']).activeTab.projectPath, s.held['tars-home-project']]).toEqual([`${TO}/api`, `${TO}/api`]);
    const w = store({ 'tars-home-project': 'C:\\p\\atlas\\api' });
    projectMoved('C:\\p\\atlas', 'D:\\new', w);
    expect(w.held['tars-home-project']).toBe('D:\\new\\api');
  });

  it('3. leaves what the new folder has', () => {
    const s = store({ 'terminals-hidden-agents': JSON.stringify({ [FROM]: ['a1'], [TO]: ['a2'] }) });
    projectMoved(FROM, TO, s);
    expect(JSON.parse(s.held['terminals-hidden-agents'])).toEqual({ [TO]: ['a2'] });
  });

  it('4. leaves what it cannot read, and goes on', () => {
    const s = store({ 'terminals-project-tab-order': '{ half', 'terminals-hidden-agents': '[]', 'tars-home-project': FROM });
    projectMoved(FROM, TO, s);
    expect(s.held).toEqual({ 'terminals-project-tab-order': '{ half', 'terminals-hidden-agents': '[]', 'tars-home-project': TO });
    expect(() => projectMoved(FROM, TO, { getItem: () => { throw new Error('refused'); }, setItem: () => undefined })).not.toThrow();
  });
});
