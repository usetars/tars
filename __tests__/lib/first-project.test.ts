import { describe, it, expect } from 'vitest';
import {
  addedSummary, addLabel, foundProjects, middleCut, pickedLine, projectCount, readingLine, rowsBelow,
  sourceChips, takeUpBatches, takeUpAccounts, unreadLine, waitingAccount,
  type ConversationSource, type RecentConversation, type TakeUpResult,
} from '../../src/lib/first-project';

/**
 * What the first project's one screen says of the conversations found (3.0.0, BAC-715; frames `A1` to `A7 · First
 * project` of design/b/first-launch.pen), from main's `conversations` channels.
 *
 * How it can fail, written before the code:
 * 1. A folder is shown twice, or two folders as one; the projects are not in the order of their newest conversation.
 * 2. A conversation nobody can take up (an agent holds it, its folder is gone or refused, its CLI is missing, it is
 *    open elsewhere, its lines are unreadable) is counted as an agent to come, or its folder alone is offered.
 * 3. A conversation of an account Tars does not have is counted as an agent, or is not said as waiting; one whose
 *    account is one of two of the same organisation is left out, or sent with no account, which main refuses.
 * 4. A chosen folder already found is added a second time, or reads "0 agents".
 * 5. "1 agents", "1 projects", or an Add button that names a number while Tars still reads, or none picked.
 * 6. A source that is not on this computer has a chip; Pi, which Tars does not read yet, reads as a failure.
 * 7. A source that could not be read is not named, or shows a path or an error code.
 * 8. "Another Claude account" counts the conversations Tars can already take up.
 * 9. More than 50 conversations go in one call, which main cuts; or one goes twice.
 * 10. What main refused is not said after the add, or the agents are counted as asked and not as made.
 * 11. A long folder loses its end, the part that tells two apart.
 * 12. The rows below the list's foot are counted from the whole list, or a row half shown is counted as hidden.
 * 13. (frame `A8`, added after the screen, before its change.) A refused project vanishes, is counted as added, or shows
 *    main's sentence instead of a short reason; a conversation not resumed is silent.
 * 14. (Added with its change.) A project whose orchestrator could not be made reads as if all went well.
 */

const conv = (over: Partial<RecentConversation> & { id: string }): RecentConversation => ({
  key: `claude:${over.id}`, provider: 'claude', folder: '/Users/you/code/atlas-api', folderExists: true, folderIssue: null,
  title: null, lastActiveAt: '2026-12-20T10:00:00.000Z', model: null, account: { id: 'default', label: 'Work' }, organization: null,
  held: null, openElsewhere: false, cliInstalled: true, ...over,
});
const source = (over: Partial<ConversationSource> & { key: string }): ConversationSource => ({ label: 'Codex', path: '~/.codex/sessions', state: 'read', count: 1, ...over });

describe('the projects found', () => {
  it('one row per folder, the newest conversation first (1)', () => {
    const found = foundProjects([
      conv({ id: 'a', lastActiveAt: '2026-12-01T10:00:00.000Z' }),
      conv({ id: 'b', folder: '/Users/you/code/pier-notes', lastActiveAt: '2026-12-21T10:00:00.000Z' }),
      conv({ id: 'c', lastActiveAt: '2026-12-22T10:00:00.000Z' }),
    ]);
    expect(found.map(p => [p.name, p.keys])).toEqual([['atlas-api', ['claude:a', 'claude:c']], ['pier-notes', ['claude:b']]]);
  });

  it('a conversation nobody can take up is no agent to come, and its folder alone is not offered (2)', () => {
    const refused: Array<Partial<RecentConversation>> = [
      { held: { agentId: '1', name: 'Lead' } }, { folderExists: false }, { folderIssue: 'it is your home folder' },
      { cliInstalled: false }, { openElsewhere: true }, { unreadable: 'line 3' },
    ];
    refused.forEach((over, i) => {
      expect(foundProjects([conv({ id: `r${i}`, ...over })]), JSON.stringify(over)).toEqual([]);
      expect(foundProjects([conv({ id: 'ok' }), conv({ id: `r${i}`, ...over })])[0].keys, JSON.stringify(over)).toEqual(['claude:ok']);
    });
    // Windows cannot tell whether one is open: main decides at the take-up.
    expect(foundProjects([conv({ id: 'w', openElsewhere: null })])).toHaveLength(1);
  });

  it('an account Tars does not have waits, one it cannot tell apart goes on the first (3)', () => {
    const list = [conv({ id: 'a' }), conv({ id: 'b', account: 'unknown' }), conv({ id: 'c', account: 'ambiguous' })];
    const [project] = foundProjects(list);
    expect(project.keys).toEqual(['claude:a', 'claude:c']);
    expect(project.waiting).toBe(1);
    expect(projectCount(project)).toBe('2 agents · 1 waiting');
    expect(takeUpAccounts(list, project.keys)).toEqual({ 'claude:c': 'default' });
    // Codex's have no account at all.
    expect(foundProjects([conv({ id: 'x', provider: 'codex', key: 'codex:x', account: null })])[0].keys).toEqual(['codex:x']);
  });

  it('a chosen folder comes first, once, with no count of its own (4)', () => {
    const found = foundProjects([conv({ id: 'a' })], ['/Users/you/code/new-one', '/Users/you/code/atlas-api/']);
    expect(found.map(p => p.name)).toEqual(['new-one', 'atlas-api']);
    expect(projectCount(found[0])).toBe('');
    expect(projectCount(found[1])).toBe('1 agent');
  });
});

describe('the words around the list', () => {
  it('counts what is picked, and one is not a plural (5)', () => {
    expect(pickedLine(4, 3)).toBe('last 30 days · 3 of 4 picked');
    expect(addLabel(4, false)).toBe('Add 4 projects');
    expect(addLabel(1, false)).toBe('Add 1 project');
    expect(addLabel(0, false)).toBe('Add projects');
    expect(addLabel(4, true)).toBe('Add projects');
  });

  it('a chip for each source of this computer, never Pi (6)', () => {
    const chips = sourceChips([
      source({ key: 'claude:default', label: 'Claude Code · Work' }), source({ key: 'codex', state: 'absent' }),
      source({ key: 'pi', label: 'Pi', state: 'unreadable', code: 'ENOTSUP' }),
    ]);
    expect(chips).toEqual([{ key: 'claude:default', label: 'Claude Code · Work', state: 'read' }]);
  });

  it('names what is being read, and what could not be, in words (7)', () => {
    expect(readingLine([{ key: 'codex', label: 'Codex', state: 'reading' }])).toBe('reading Codex');
    expect(readingLine([{ key: 'a', label: 'Claude Code · Work', state: 'reading' }, { key: 'codex', label: 'Codex', state: 'reading' }])).toBe('reading Claude Code · Work and Codex');
    expect(unreadLine([source({ key: 'codex', state: 'unreadable', code: 'EACCES', error: 'Codex: ~/.codex/sessions could not be read (EACCES).' })])).toBe('Codex could not be read · permission denied');
    expect(unreadLine([source({ key: 'codex', state: 'unreadable', code: 'EIO' })])).toBe('Codex could not be read');
    expect(unreadLine([source({ key: 'pi', label: 'Pi', state: 'unreadable', code: 'ENOTSUP' }), source({ key: 'codex' })])).toBeNull();
    expect(unreadLine([source({ key: 'a', label: 'Claude Code', state: 'unreadable', code: 'EACCES' }), source({ key: 'codex', state: 'unreadable', code: 'EIO' })])).toBe('Claude Code and Codex could not be read');
  });

  it('another Claude account is said with its own conversations alone (8)', () => {
    expect(waitingAccount([conv({ id: 'a' })])).toBeNull();
    expect(waitingAccount([conv({ id: 'a' }), conv({ id: 'b', account: 'unknown' })])).toBe('Another Claude account · 1 conversation');
    // Its folder is gone: signing in would bring nothing.
    expect(waitingAccount([conv({ id: 'b', account: 'unknown', folderExists: false })])).toBeNull();
    expect(waitingAccount(Array.from({ length: 6 }, (_, i) => conv({ id: `${i}`, account: 'unknown' })))).toBe('Another Claude account · 6 conversations');
  });

});

describe('the add', () => {
  it('50 conversations a call, each once (9)', () => {
    const keys = Array.from({ length: 120 }, (_, i) => `claude:${i}`);
    const batches = takeUpBatches([...keys, 'claude:3']);
    expect(batches.map(b => b.length)).toEqual([50, 50, 20]);
    expect(batches.flat()).toEqual(keys);
  });

  it('counts the agents made, and says what main refused (10)', () => {
    const results: TakeUpResult[] = [
      { key: 'claude:a', success: true, agentId: '1', name: 'atlas-api 2026-12-20' },
      { key: 'claude:b', success: false, code: 'open-elsewhere', error: 'It is open in another terminal: close it there first.' },
    ];
    const [project] = foundProjects([conv({ id: 'a' }), conv({ id: 'b' })]);
    expect(addedSummary([project], results)).toEqual({
      line: '1 project · 1 agent',
      rows: [{ folder: project.folder, name: 'atlas-api', refused: false, partial: true, word: '1 agent · 1 not resumed', why: 'It is open in another terminal: close it there first.' }],
    });
    // The same reason twice is said once; none of them resumed is said too.
    const [two] = foundProjects([conv({ id: 'b' }), conv({ id: 'd' })]);
    expect(addedSummary([two], [results[1], { ...results[1], key: 'claude:d' }]).rows[0]).toMatchObject({ partial: true, word: '2 not resumed', why: 'It is open in another terminal: close it there first.' });
  });

  it('a project main refused stays in the list with its reason, and is not counted (13)', () => {
    const picked = foundProjects([conv({ id: 'a' })], ['/Users/you/dotfiles', '/Users/you/.ssh', '/Users/you/odd']);
    const refused = [
      { folder: '/Users/you/dotfiles', error: 'Folder not found' },
      { folder: '/Users/you/.ssh', error: "A folder of credentials or of Tars's own cannot be a project" },
      { folder: '/Users/you/odd', error: 'EIO: i/o error, write' },
    ];
    const { line, rows } = addedSummary(picked, [{ key: 'claude:a', success: true, agentId: '1', name: 'x' }], refused);
    expect(line).toBe('1 project · 1 agent');
    expect(rows).toHaveLength(4);
    expect(Object.fromEntries(rows.map(r => [r.name, [r.refused, r.word]]))).toEqual({
      'atlas-api': [false, '1 agent'], dotfiles: [true, 'not found'], '.ssh': [true, 'not allowed'], odd: [true, 'not added'],
    });
    expect(rows.find(r => r.name === 'odd')?.why).toBe('EIO: i/o error, write');
  });

  it('a project left without its orchestrator is added, and its row says so (14)', () => {
    const picked = foundProjects([conv({ id: 'a' })], ['/Users/you/code/new-one']);
    const none = picked.map(p => ({ folder: p.folder, error: 'Claude Code is not installed.' }));
    const { line, rows } = addedSummary(picked, [{ key: 'claude:a', success: true, agentId: '1', name: 'x' }], [], none);
    expect(line).toBe('2 projects · 1 agent');
    expect(rows.map(r => [r.name, r.refused, r.partial, r.word, r.why])).toEqual([
      ['atlas-api', false, true, '1 agent · no orchestrator', 'Claude Code is not installed.'],
      ['new-one', false, true, 'no orchestrator', 'Claude Code is not installed.'],
    ]);
  });

  it('a project with no conversation is added with no count (10)', () => {
    const [project] = foundProjects([], ['/Users/you/code/new-one']);
    expect(addedSummary([project], [])).toEqual({ line: '1 project', rows: [{ folder: project.folder, name: 'new-one', refused: false, partial: false, word: '', why: '' }] });
  });
});

describe('the list', () => {
  it('a long folder keeps its two ends (11)', () => {
    expect(middleCut('~/code/atlas-api', 37)).toBe('~/code/atlas-api');
    const cut = middleCut('~/code/clients/harbor/customer-onboarding-service-v2-migration', 37);
    expect(cut).toHaveLength(37);
    expect(cut.startsWith('~/code/clients/')).toBe(true);
    expect(cut.endsWith('-v2-migration')).toBe(true);
  });

  it('counts the rows under its foot, one half shown is not hidden (12)', () => {
    expect(rowsBelow({ rows: 38, rowHeight: 50, scrollTop: 0, height: 500 })).toBe(28);
    expect(rowsBelow({ rows: 38, rowHeight: 50, scrollTop: 25, height: 500 })).toBe(27);
    expect(rowsBelow({ rows: 38, rowHeight: 50, scrollTop: 1400, height: 500 })).toBe(0);
    expect(rowsBelow({ rows: 4, rowHeight: 50, scrollTop: 0, height: 500 })).toBe(0);
  });
});
