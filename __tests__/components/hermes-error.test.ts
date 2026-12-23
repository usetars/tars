import { describe, it, expect } from 'vitest';
import { askHermes, describeHermesFailure, HERMES_ABSENT_TEXT, hostOf, isHermesAbsent, transportWords } from '@/components/KanbanBoard/hermes-error';

/**
 * Kanban is the Hermes board and has no local board to fall back to, so a dead
 * gateway has to explain itself. These lock in the two things that were wrong
 * before: the Electron IPC wrapper leaking on screen, and the gateway address
 * never being named.
 */

const IPC = "Error invoking remote method 'hermes:kanban:board': Error: ";

describe('describeHermesFailure', () => {
  it('names the gateway and the cause when nothing is listening', () => {
    const r = describeHermesFailure(`${IPC}connect ECONNREFUSED 127.0.0.1:9119`, 'http://127.0.0.1:9119');
    expect(r.message).toContain('http://127.0.0.1:9119');
    expect(r.message).toMatch(/not answering/i);
    expect(r.message).not.toContain('invoking remote method');
  });

  it('strips the Electron IPC wrapper off the detail line', () => {
    const r = describeHermesFailure(`${IPC}connect ECONNREFUSED 127.0.0.1:9119`, 'http://127.0.0.1:9119');
    expect(r.detail).toBe('connect ECONNREFUSED 127.0.0.1:9119');
  });

  it('separates a timeout from a refusal', () => {
    const r = describeHermesFailure(`${IPC}timeout`, 'http://100.64.0.1:9119');
    expect(r.message).toMatch(/did not answer in time/i);
    expect(r.message).toContain('http://100.64.0.1:9119');
  });

  it('flags an unresolvable host', () => {
    const r = describeHermesFailure(`${IPC}getaddrinfo ENOTFOUND hermes.example`, 'http://hermes.example:9119');
    expect(r.message).toMatch(/could not be resolved/i);
  });

  it('says the gateway is simply not configured', () => {
    const r = describeHermesFailure(`${IPC}Invalid gateway URL`, null);
    expect(r.message).toMatch(/no hermes gateway is configured/i);
    expect(r.message).not.toContain(' at ');
  });

  it('degrades to a plain sentence for an unknown cause', () => {
    const r = describeHermesFailure(`${IPC}something odd happened`, 'http://127.0.0.1:9119');
    expect(r.message).toBe('Could not reach Hermes at http://127.0.0.1:9119.');
    expect(r.detail).toBe('something odd happened');
  });

  it('omits the address when the base URL is unknown', () => {
    const r = describeHermesFailure(`${IPC}connect ECONNREFUSED 127.0.0.1:9119`, null);
    expect(r.message).not.toContain(' at ');
  });
});

/**
 * The Kanban page with no Hermes at all (2.0.7, H3; frame `First run (2.0.7) · states`, its row `Kanban, with no
 * Hermes gateway`). Main answers `Hermes is not configured. Set it up in Settings.` (hermes-handlers.ts).
 *
 * How it can fail, written before the code:
 * 1. that answer is still shown as a failure, a warning and Retry, when nothing failed: Hermes is a tool apart;
 * 2. a gateway that is configured but down is taken for no Hermes, and the user is not told it went silent;
 * 3. the page does not say the rest of Tars works without it, nor how to have the board.
 */
describe('isHermesAbsent', () => {
  it('reads main\'s not-configured answer as no Hermes, not a failure (1)', () => {
    expect(isHermesAbsent('Hermes is not configured. Set it up in Settings.')).toBe(true);
  });

  it('a configured gateway that fails is not no Hermes (2)', () => {
    expect(isHermesAbsent(`${IPC}connect ECONNREFUSED 127.0.0.1:9119`)).toBe(false);
    expect(isHermesAbsent('Could not read the Hermes board')).toBe(false);
    expect(isHermesAbsent('Hermes session expired: sign in again.')).toBe(false);
  });

  it('says the rest of Tars works without it, and the way to the board (3)', () => {
    expect(HERMES_ABSENT_TEXT).toMatch(/Without it, the rest of Tars works/);
    expect(HERMES_ABSENT_TEXT).toMatch(/install Hermes, start its gateway, then connect it in Settings, Hermes\.$/);
  });
});

/**
 * What a page shows when it asks Hermes and gets no board or no list: one of four states, each with its own way out.
 *
 * The ways this can fail, written before the code:
 * 1. a gateway that is off reads as a refusal, or a refusal as a gateway that is off: the page offers the wrong way out;
 * 2. signed out reads as a plain refusal, and nothing offers to sign in;
 * 3. no gateway set up reads as a failure;
 * 4. a rejected call escapes, and the page stays on its loading state for ever;
 * 5. a window whose build has no such call throws instead of saying so;
 * 6. a refusal loses Hermes's own words;
 * 7. a call the engine answers for a gateway that is off, with the bare cause of Node, reads as a refusal in those words.
 */
describe('askHermes', () => {
  const trouble = async (ask: Parameters<typeof askHermes>[0]) => {
    const reply = await askHermes(ask);
    return reply.ok ? null : reply.trouble;
  };

  it('hands back what Hermes answered', async () => {
    expect(await askHermes(async () => ({ success: true, jobs: [1] }))).toEqual({ ok: true, answer: { success: true, jobs: [1] } });
  });

  it('tells a gateway that does not answer from one that refuses (1, 4, 6)', async () => {
    const off = "Error invoking remote method 'hermes:crons:list': Error: connect ECONNREFUSED 127.0.0.1:9119";
    expect(await trouble(() => Promise.reject(new Error(off)))).toEqual({ kind: 'silent', words: 'connection refused' });
    expect(await trouble(async () => ({ success: false, error: 'HTTP 502' }))).toEqual({ kind: 'refused', words: 'HTTP 502' });
  });

  it('reads the bare cause of a gateway that is off as no answer, and a sentence that holds one as said (7)', async () => {
    expect(await trouble(async () => ({ success: false, error: 'connect ECONNREFUSED 127.0.0.1:9119' }))).toEqual({ kind: 'silent', words: 'connection refused' });
    expect(await trouble(async () => ({ success: false, error: 'socket hang up' }))).toEqual({ kind: 'silent', words: 'connection cut' });
    expect(await trouble(async () => ({ success: false, error: 'timeout' }))).toEqual({ kind: 'silent', words: 'no answer in time' });
    const said = 'Hermes did not answer (connect ECONNREFUSED 127.0.0.1:9119). The schedule may have been created: look at the list before you try again.';
    expect(await trouble(async () => ({ success: false, error: said }))).toEqual({ kind: 'refused', words: said });
  });

  it('knows signed out, and no gateway at all (2, 3)', async () => {
    expect((await trouble(async () => ({ success: false, error: 'Unauthorized', needsSignIn: true })))?.kind).toBe('signed-out');
    expect((await trouble(async () => ({ success: false, error: 'Hermes is not configured. Set it up in Settings.' })))?.kind).toBe('absent');
  });

  it('says a call this build does not have, and an answer with no reason (5)', async () => {
    expect((await trouble(() => undefined))?.kind).toBe('refused');
    expect((await trouble(async () => ({ success: false })))?.words).toBeTruthy();
  });
});

describe('the small line under a failure', () => {
  it('names the cause in words, and nothing for one it does not know', () => {
    expect(transportWords('connect ECONNREFUSED 127.0.0.1:9119')).toBe('connection refused');
    expect(transportWords('read ECONNRESET')).toBe('connection cut');
    expect(transportWords('connect ETIMEDOUT 10.0.0.1:9119')).toBe('no answer in time');
    expect(transportWords('getaddrinfo ENOTFOUND box.example')).toBe('host not found');
    expect(transportWords('self-signed certificate')).toBe('certificate refused');
    expect(transportWords('something else')).toBe('');
  });

  it('names the host without its scheme', () => {
    expect(hostOf('http://127.0.0.1:9119')).toBe('127.0.0.1:9119');
    expect(hostOf('https://box.example/hermes/')).toBe('box.example/hermes');
    expect(hostOf(null)).toBe('');
  });
});
