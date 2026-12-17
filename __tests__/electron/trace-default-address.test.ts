// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../setup/throwaway-home';
import { describe, it, expect } from 'vitest';
import type { AppSettings } from '../../electron/types';
import { TRACES_UPLOAD_URL } from '../../electron/constants';
import { traceSettingsOf } from '../../electron/services/traces-runtime';
import { cleanBaseUrl, transportOf } from '../../electron/services/inference-endpoints';

/**
 * Where traces go when the owner names no address (the owner's decision of 17/12, for 2.1.0): one constant, the
 * address of Tars's trace server, behind the Share traces switch and its consent, which stay off by default.
 *
 * How it fails, written before the code (17/12):
 * 1. A Tars whose settings never named an address has none, so nothing is ever sent, whatever the user shares.
 * 2. An address the user typed is replaced by the default; or one the user emptied on purpose comes back as the
 *    default, so emptying the field no longer stops the uploads.
 * 3. The default is not https, or carries a path, a query, a fragment or credentials (cleanBaseUrl would change it),
 *    or plain http would need the owner's allowance for it.
 * 4. The default turns sharing on: a consent appears, or the training is allowed, without the user's own yes.
 */

describe('the default trace address', () => {
  it('1: settings that never named an address take the default', () => {
    expect(traceSettingsOf(undefined).uploadUrl).toBe(TRACES_UPLOAD_URL);
    expect(traceSettingsOf({} as Partial<AppSettings>).uploadUrl).toBe(TRACES_UPLOAD_URL);
    expect(traceSettingsOf({ traces: { projects: [] } } as unknown as Partial<AppSettings>).uploadUrl).toBe(TRACES_UPLOAD_URL);
  });

  it('2: an address the user typed, or emptied, stays theirs', () => {
    expect(traceSettingsOf({ traces: { uploadUrl: 'https://back-office.example.com' } } as unknown as Partial<AppSettings>).uploadUrl).toBe('https://back-office.example.com');
    expect(traceSettingsOf({ traces: { uploadUrl: '' } } as unknown as Partial<AppSettings>).uploadUrl).toBe('');
  });

  it('3: the default is a clean https base', () => {
    expect(cleanBaseUrl(TRACES_UPLOAD_URL)).toBe(TRACES_UPLOAD_URL);
    expect(transportOf(TRACES_UPLOAD_URL)).toBe('https');
  });

  it('4: the default gives no consent of its own', () => {
    const t = traceSettingsOf(undefined);
    expect(t.uploadConsentAt).toBeUndefined();
    expect(t.uploadAllowPlainHttp).toBeUndefined();
    expect(t.projects).toEqual([]);
  });
});
