import { afterEach, describe, expect, it } from 'vitest';
import { dictationApi, modelFacts, modelRow, sizeWords, type DictationModelState, type DictationModelView } from '../../src/lib/dictation';
import { settingsSectionOffered } from '../../src/lib/claude-accounts-offered';

/**
 * What Settings, Integrations, Dictation says of a built-in model (src/lib/dictation.ts): its line of facts, the word of
 * its state, its progress, what went wrong, and what can be asked of it. The states are the engine's (absent, downloading,
 * paused, verifying, installed, damaged, failed).
 *
 * How it fails, written before the code:
 * 1. A size is not the frames': 670,576,784 bytes read "671 MB" or "640 MB", 1,036,613,791 read "1036 MB" or "1 GB".
 * 2. What is received is in another unit than the total ("312 of 1.04 GB"), reads as the whole before the end, or goes
 *    past it.
 * 3. A total of 0, or more received than the total, gives NaN, Infinity or more than 100 %.
 * 4. A model's facts leave out its languages, its size or its licence, or say "1 languages".
 * 5. A state offers what the engine refuses: Download on an installed model, Repair on one that is not damaged, a second
 *    Download while it downloads, anything while the files are being checked.
 * 6. A state leaves the user with nothing to do: a paused or a damaged model with no way on or no way out, a failed one
 *    with no Retry.
 * 7. A refusal's reason is changed, or a state that has none shows one.
 * 8. An interrupted download reads as a failed one, or does not say how far it went.
 * 9. A build whose engine has no dictation offers the section, by its tab or by a link; or reading that throws where there
 *    is no window.
 */

const PARAKEET: DictationModelView = {
  id: 'parakeet', name: 'Parakeet TDT 0.6B v3', languages: Array.from({ length: 25 }, (_, i) => `l${i}`), license: 'CC-BY-4.0',
  attribution: 'NVIDIA Parakeet TDT 0.6B v3', sizeBytes: 670_576_784, state: { kind: 'absent' },
};
const asked = (state: DictationModelState) => modelRow(state).actions;

describe('the words of a dictation model', () => {
  it('1. says a size as the frames do', () => {
    expect([670_576_784, 160_609_290, 1_036_613_791, 999_999_999, 1_000_000_000].map(sizeWords)).toEqual(['670 MB', '160 MB', '1.04 GB', '999 MB', '1.00 GB']);
  });

  it('2. says what is received in the unit of the whole, and the whole only at the end', () => {
    const text = (received: number, total: number) => modelRow({ kind: 'downloading', received, total }).progress?.text;
    expect(text(312_900_000, 670_576_784)).toBe('312 of 670 MB');
    expect(text(312_900_000, 1_036_613_791)).toBe('0.31 of 1.04 GB');
    expect(text(1_036_613_790, 1_036_613_791)).toBe('1.03 of 1.04 GB');
    expect(text(1_036_613_791, 1_036_613_791)).toBe('1.04 of 1.04 GB');
    expect(text(700_000_000, 670_576_784)).toBe('670 of 670 MB');
  });

  it('3. keeps the percent between 0 and 100, whatever the figures', () => {
    const percent = (received: number, total: number) => modelRow({ kind: 'downloading', received, total }).progress?.percent;
    expect([percent(0, 0), percent(5, 0), percent(0, 200), percent(199, 200), percent(200, 200), percent(300, 200)]).toEqual([0, 0, 0, 99, 100, 100]);
  });

  it('4. says the languages, the size and the licence', () => {
    expect(modelFacts(PARAKEET)).toBe('25 languages · 670 MB · CC-BY-4.0');
    expect(modelFacts({ ...PARAKEET, languages: ['en'] })).toBe('1 language · 670 MB · CC-BY-4.0');
  });

  it('5 and 6. offers what can be done from each state, and nothing else', () => {
    expect(asked({ kind: 'absent' })).toEqual(['download']);
    expect(asked({ kind: 'downloading', received: 1, total: 2 })).toEqual(['cancel']);
    expect(asked({ kind: 'paused', received: 1, total: 2 })).toEqual(['resume', 'cancel']);
    expect(asked({ kind: 'verifying' })).toEqual([]);
    expect(asked({ kind: 'installed' })).toEqual(['remove']);
    expect(asked({ kind: 'damaged', why: 'x' })).toEqual(['repair', 'remove']);
    expect(asked({ kind: 'failed', reason: 'x' })).toEqual(['retry']);
  });

  it('7. gives a reason as the engine said it, and none where there is none', () => {
    const reason = 'The disk filled up while downloading Whisper base.';
    expect(modelRow({ kind: 'failed', reason }).reason).toBe(reason);
    expect(modelRow({ kind: 'damaged', why: 'Whisper base has changed on disk.' }).reason).toBe('Whisper base has changed on disk.');
    for (const state of [{ kind: 'absent' }, { kind: 'verifying' }, { kind: 'installed' }, { kind: 'downloading', received: 1, total: 2 }, { kind: 'paused', received: 1, total: 2 }] as DictationModelState[]) {
      expect(modelRow(state).reason, state.kind).toBeNull();
    }
  });

  it('8. says how far an interrupted download went, and does not call it failed', () => {
    const paused = modelRow({ kind: 'paused', received: 312_900_000, total: 670_576_784 });
    expect(paused.word).toBe('paused at 46%');
    expect(paused.tone).not.toBe('error');
    expect(paused.progress).toEqual({ percent: 46, text: '312 of 670 MB' });
    expect(modelRow({ kind: 'failed', reason: 'x' })).toMatchObject({ word: 'download failed', tone: 'error', progress: null });
    expect(modelRow({ kind: 'absent' }).word).toBeNull();
  });
});

describe('a build whose engine has no dictation', () => {
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => { delete g.window; });

  it('9. does not offer the section; one whose engine has it does', () => {
    expect(dictationApi()).toBeUndefined();
    expect(settingsSectionOffered('dictation', 'darwin')).toBe(false);
    g.window = { electronAPI: {} };
    expect(settingsSectionOffered('dictation', 'darwin')).toBe(false);
    g.window = { electronAPI: { dictation: { catalog: async () => [] } } };
    for (const platform of ['darwin', 'linux', 'win32']) expect(settingsSectionOffered('dictation', platform), platform).toBe(true);
  });
});
