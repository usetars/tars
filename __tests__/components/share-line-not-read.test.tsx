import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { elements, mount, settle, textOf, type Mount } from './hook-runtime';
import { SessionRecordingSection } from '../../src/components/Settings/SessionRecordingSection';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * The line of « Share recordings » (Settings, General) while Tars cannot read the consent or the settings. The words are
 * main's own (services/traces-runtime.ts uploadPersistence), shown as they come.
 *
 * Every way it can fail, written before the code (2026-12-26):
 * L1. The line says Off, as if sharing had been turned off, and nothing says the file is not read.
 * L2. The words are added beside Off, or shown twice, or not in the ink of what waits.
 * L3. Once the file reads, the words stay.
 * L4. Another note of main's, a change not saved yet, takes the line of Off with it.
 */

const OFF = 'Off. Nothing about your sessions leaves this computer.';
let page: Mount<unknown> | null = null;
let upload: Record<string, unknown>;
let changed: () => void;

async function open(state: Record<string, unknown>) {
  upload = { configured: true, registered: false, sentSessions: 0, ...state };
  vi.stubGlobal('window', { electronAPI: { traces: {
    settings: async () => ({ record: true, uploadUrl: 'https://traces.example.invalid' }),
    uploadState: async () => upload,
    onChanged: (heard: () => void) => { changed = heard; return () => {}; },
  } } });
  page = mount(() => SessionRecordingSection());
  await settle();
}

/** The share row's value: its text and its class, one entry each time it is drawn. */
const line = () => elements(page!.result)
  .filter(el => 'data-share-value' in el.props)
  .map(el => ({ text: (el.props.text as string | undefined) ?? textOf(el as ReactNode), ink: String(el.props.className ?? '') }));

afterEach(() => {
  page?.unmount();
  page = null;
  vi.unstubAllGlobals();
});

describe('the share line while something is not read', () => {
  it.each([
    ['the consent', 'Tars cannot read your consent to share (EACCES): nothing is sent for now.'],
    ['the settings', 'Tars cannot read your settings: nothing is shared for now.'],
  ])('L1, L2, L3. %s: its words are the line, alone, until it reads', async (_what, words) => {
    await open({ unsaved: words, unsavedKind: 'unread' });
    expect(line()).toEqual([{ text: words, ink: expect.stringContaining('text-status-waiting') }]);
    upload = { configured: true, registered: false, sentSessions: 0 };
    changed();
    await settle();
    expect(line().map(l => l.text)).toEqual([OFF]);
  });

  it('L4. a change not saved yet leaves the line as it was', async () => {
    await open({ unsaved: 'Tars could not save the settings (ENOSPC)', unsavedKind: 'owed' });
    expect(line().map(l => l.text)).toEqual([OFF]);
  });
});
