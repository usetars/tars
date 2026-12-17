import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scrubValue, type ScrubContext } from '../../electron/services/trace-scrub';
import { personNamesOf, systemNameSources } from '../../electron/services/trace-person-names';

/**
 * What Claude Code adds to a session's first message of its own, masked before a traced session is shared (the Audit's
 * M2 on #932, 17/12): `userEmail: <the signed-in account's address>`, and `gitStatus … Git user: <name>`.
 *
 * How it fails, written before the code (17/12):
 * 1. The address of an account Tars knows leaves: the `oauthAccount.emailAddress` of each Claude config folder
 *    (`~/.claude.json`, and each `~/.claude-accounts/<id>/.claude.json`), or the project's git `user.email`. An address
 *    with a dotted domain was masked already; one with none (`ada.quill@intranet`), or written with other capitals, was
 *    not.
 * 2. The git user's name leaves (`Git user: Cleo Marsh`): it is the account's own name, masked whole and by its parts.
 * 3. Reading them reads anything of a Claude config file but that one field, or writes one, or throws on a folder with
 *    no such file, a file that is not JSON, or one with no account.
 * 4. The same address, in two spellings, takes two numbers; or another address is no longer masked as before.
 */

const HOME = os.homedir();
let dir: string | undefined;
const made: string[] = [];
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); made.push(file); };
afterEach(() => {
  for (const f of made.splice(0)) fs.rmSync(f, { force: true });
  fs.rmSync(path.join(HOME, '.claude-accounts'), { recursive: true, force: true });
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('Claude Code\'s own context in a shared session', () => {
  it('3. reads each Claude account\'s address and the project\'s git user.email, that field only, and writes nothing', async () => {
    put(path.join(HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'ada.quill@intranet', accountUuid: 'u-1' }, primaryApiKey: 'not-read-SECRET-VALUE' }));
    put(path.join(HOME, '.claude-accounts', 'acc2', '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'Bram@Corp-Mail' } }));
    put(path.join(HOME, '.claude-accounts', 'acc3', '.claude.json'), 'not json');
    fs.mkdirSync(path.join(HOME, '.claude-accounts', 'acc4'), { recursive: true });
    const before = made.map(f => fs.statSync(f).mtimeMs);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-context-'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'cleo@lan'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Cleo Marsh'], { cwd: dir });
    const names = await personNamesOf(dir, { ...systemNameSources, login: () => undefined, fullName: async () => undefined });
    expect([...names.emails].sort()).toEqual(['Bram@Corp-Mail', 'ada.quill@intranet', 'cleo@lan']);
    expect(JSON.stringify(names)).not.toContain('not-read-SECRET-VALUE');
    expect(names.own).toContain('Cleo Marsh');
    expect(made.map(f => fs.statSync(f).mtimeMs), 'nothing written').toEqual(before);
  });

  it('1, 2, 4. the first message\'s account address and git user are masked, one number for one address', () => {
    const ctx: ScrubContext = { homeDirs: [HOME], knownSecrets: [], envValues: [], ownNames: ['Cleo Marsh'], ownEmails: ['ada.quill@intranet', 'cleo@lan'] };
    const first = [
      '<system-reminder>',
      '# userEmail',
      'The user\'s email address is ada.quill@intranet.',
      '# gitStatus',
      'Git user: Cleo Marsh',
      'Author: Cleo Marsh <cleo@lan>, also ADA.QUILL@INTRANET, and zoe@example.org',
      '</system-reminder>',
    ].join('\n');
    const out = JSON.stringify(scrubValue({ role: 'user', content: first }, ctx, {}));
    for (const leak of ['ada.quill@intranet', 'ADA.QUILL@INTRANET', 'cleo@lan', 'Cleo Marsh', 'Cleo', 'zoe@example.org']) {
      expect(out, leak).not.toContain(leak);
    }
    // ada.quill@intranet in either spelling is one address: one number.
    const ada = [...out.matchAll(/<EMAIL_(\d+)>/g)].map(m => m[1]);
    expect(ada.length).toBe(4);
    expect(new Set(ada).size, 'ada, cleo and zoe: three addresses').toBe(3);
  });
});
