// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DATA_DIR, OVERSEER_FILE, OVERSEER_LEGACY_FILE, PRIVATE_DIR } from '../../../electron/constants';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

// The gateway is a stand-in that is signed in and answers no conversation; every file here is a real one.
const gateway = vi.hoisted(() => ({ jobs: 0 }));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));
vi.mock('../../../electron/services/git-review', () => ({ repoSummary: async () => ({ success: false }) }));
vi.mock('../../../electron/services/hermes-config', () => ({ usableHermesConnection: () => ({ url: 'http://gateway.test', token: 't' }) }));
vi.mock('../../../electron/services/hermes-client', () => ({
  probeHermes: async () => ({ reachable: true, authRequired: false, signedIn: true }),
  createHermesCron: async () => { gateway.jobs++; return { success: false, error: 'no job in this test' }; },
  updateHermesCron: async () => ({ success: false }),
  hermesCronAction: async () => ({ success: false }),
  fetchHermesCronRuns: async () => ({ success: false, runs: [] }),
  fetchHermesSessionMessages: async () => ({ success: false, messages: [] }),
  setHermesModel: async () => ({ success: false }),
}));
vi.mock('../../../electron/services/hermes-session', () => ({
  liveTransportAvailable: () => false,
  conversationRefused: () => false,
  openConversation: async () => { throw new Error('no live transport in this test'); },
}));

/**
 * The super chat's conversation, when its file cannot be read (services/overseer-store.ts). The watch writes that file
 * every few minutes on its own, so nobody has to do anything for a wrong write to happen.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  O1. The file could not be read: the watch's next look, or a message, a setting, a pause or a clear, writes an empty
 *      conversation over it.
 *  O2. It could not be read when a turn began and can be when the turn saves: the turn's empty conversation goes over it.
 *  O3. The refused write goes to the old place instead, in the folder every agent is handed.
 *  O4. A message sent meanwhile is asked to the gateway with no conversation behind it, or fails without saying why.
 *  O5. The watch looks at the fleet although nobody can tell whether it is paused.
 *  O6. Once the file reads, the conversation, its settings or its pause are not what they were.
 *  O7. A file cut in the middle, or emptied, is written over with no copy of it, or although no copy could be made.
 *  O8. The temporary file of a write that was stopped keeps the conversation from being read or saved.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const CONVERSATION = {
  jobId: 'job-1',
  messages: [
    { id: 'm-0', role: 'user', text: 'invented question', action: null, timestamp: '2026-09-01T10:00:00.000Z' },
    { id: 'm-1', role: 'overseer', text: 'invented answer', action: null, timestamp: '2026-09-01T10:00:01.000Z' },
  ],
  previousSnapshot: null, longRunningReported: [], paused: false,
  settings: { watchIntervalMs: 120_000, model: 'invented-model', provider: '', autoActions: [] },
};
const TEXTS = CONVERSATION.messages.map(m => m.text);
const copies = () => fs.readdirSync(PRIVATE_DIR).filter(n => n.startsWith('overseer.json.unreadable-'));
const onDisk = () => JSON.parse(fs.readFileSync(OVERSEER_FILE, 'utf8')) as typeof CONVERSATION;
let giveBack: (() => void) | undefined;

async function start() {
  vi.resetModules();
  const overseer = await import('../../../electron/services/overseer');
  const store = await import('../../../electron/services/overseer-store');
  overseer.migrateOverseerOutOfAgentReach();
  return { ...overseer, loadState: store.loadState, saveState: store.saveState, texts: () => overseer.getOverseerHistory().map(m => m.text) };
}

beforeEach(() => {
  for (const dir of [DATA_DIR, PRIVATE_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(OVERSEER_FILE, JSON.stringify(CONVERSATION, null, 2), { mode: 0o600 });
  gateway.jobs = 0;
  giveBack = undefined;
  for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  giveBack?.();
  vi.restoreAllMocks();
});

/** Everything that writes the conversation, one after the other. */
async function everyWrite(chat: Awaited<ReturnType<typeof start>>) {
  await chat.watchTick();
  chat.pauseOverseerWatch();
  chat.resumeOverseerWatch();
  try { chat.clearOverseerHistory(); } catch { /* refused */ }
  try { chat.setOverseerSettings({ watchIntervalMs: 300_000 }); } catch { /* refused */ }
  return chat.askOverseer('invented, sent meanwhile');
}

describe('(a) the rights of the file refused for a moment', () => {
  it('O1, O3, O4, O5, O6. nothing writes over it, a message says why it was not sent, and all is there once it reads', async () => {
    const before = fs.readFileSync(OVERSEER_FILE);
    giveBack = refuseToRead(OVERSEER_FILE);
    const chat = await start();
    const answer = await everyWrite(chat);
    expect(answer).toMatchObject({ ok: false, reason: 'error' });
    expect((answer as { error: string }).error).toMatch(/cannot read overseer\.json/);
    expect(gateway.jobs).toBe(0);
    expect(fs.existsSync(OVERSEER_LEGACY_FILE), 'written where every agent reads').toBe(false);
    expect(copies()).toEqual([]);
    giveBack();
    giveBack = undefined;
    expect(fs.readFileSync(OVERSEER_FILE).equals(before)).toBe(true);
    expect(chat.texts()).toEqual(TEXTS);
    expect(chat.getOverseerSettings()).toMatchObject({ watchIntervalMs: 120_000, model: 'invented-model' });
    expect(chat.isOverseerWatchPaused()).toBe(false);
  });

  it('O2. unread when a turn began, readable when it saves: that turn writes nothing over it', async () => {
    const before = fs.readFileSync(OVERSEER_FILE);
    giveBack = refuseToRead(OVERSEER_FILE);
    const chat = await start();
    const state = chat.loadState();
    giveBack();
    giveBack = undefined;
    state.messages.push({ id: 'm-9', role: 'overseer', text: 'invented, of that turn', action: null, timestamp: '2026-09-01T11:00:00.000Z' });
    chat.saveState(state);
    expect(fs.readFileSync(OVERSEER_FILE).equals(before)).toBe(true);
    // The next one reads it first, and is saved.
    chat.setOverseerSettings({ watchIntervalMs: 300_000 });
    expect(onDisk().messages.map(m => m.text)).toEqual(TEXTS);
    expect(onDisk().settings.watchIntervalMs).toBe(300_000);
  });

  it('O1. a setting, a pause and a clear answered as refused, with the reason where the window has a place for it', async () => {
    giveBack = refuseToRead(OVERSEER_FILE);
    const chat = await start();
    expect(() => chat.setOverseerSettings({ watchIntervalMs: 300_000 })).toThrow(/cannot read overseer\.json/);
    expect(() => chat.clearOverseerHistory()).toThrow(/cannot read overseer\.json/);
  });
});

describe.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('(%s) the conversation %s', (_letter, _how, damage) => {
  it('O7. is copied byte for byte, once, before the watch writes it', async () => {
    const bytes = damage(OVERSEER_FILE);
    const chat = await start();
    await chat.watchTick();
    await chat.watchTick();
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(PRIVATE_DIR, copies()[0])).equals(bytes)).toBe(true);
    expect(onDisk().messages).toEqual([]);
  });
});

it.runIf(!onWindows)('(b) O7. a conversation cut in the middle is not written over when no copy of it can be made', async () => {
  const bytes = cutInTheMiddle(OVERSEER_FILE);
  const chat = await start();
  // A folder that takes a file and does not say what it holds: no copy can be made there, though a write would hold.
  fs.chmodSync(PRIVATE_DIR, 0o300);
  let lists = true;
  try { fs.readdirSync(PRIVATE_DIR); } catch { lists = false; }
  try { await chat.watchTick(); } finally { fs.chmodSync(PRIVATE_DIR, 0o700); }
  expect(lists, 'the folder still lists: this test proves nothing here').toBe(false);
  expect(fs.readFileSync(OVERSEER_FILE).equals(bytes)).toBe(true);
  expect(fs.existsSync(OVERSEER_LEGACY_FILE)).toBe(false);
});

it('(d) O8. half a file under the temporary name changes nothing', async () => {
  interruptedWrite(OVERSEER_FILE, JSON.stringify({ messages: [] }));
  const chat = await start();
  expect(chat.texts()).toEqual(TEXTS);
  chat.setOverseerSettings({ watchIntervalMs: 300_000 });
  expect(onDisk().messages.map(m => m.text)).toEqual(TEXTS);
  expect(copies()).toEqual([]);
});

describe('(e) the conversation another program holds open', () => {
  it.runIf(onWindows)(`${WINDOWS_ONLY}O1, O3, O6. nothing writes over it, and all is there once it is let go`, async () => {
    const before = fs.readFileSync(OVERSEER_FILE);
    const letGo = await heldByAnotherProgram(OVERSEER_FILE);
    const chat = await start();
    try {
      expect(await everyWrite(chat)).toMatchObject({ ok: false });
      expect(fs.existsSync(OVERSEER_LEGACY_FILE)).toBe(false);
    } finally {
      await letGo();
    }
    expect(fs.readFileSync(OVERSEER_FILE).equals(before)).toBe(true);
    expect(chat.texts()).toEqual(TEXTS);
  }, 60_000);
});
