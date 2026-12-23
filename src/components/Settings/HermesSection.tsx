'use client';

import { useEffect, useRef, useState } from 'react';
import type React from 'react';
import { Download } from 'lucide-react';
import { Button, Input, PasswordInput, SegmentedControl, StatusBadge, StatusSquare } from '@/components/ui';
import type { AnyTone } from '@/components/ui';
import { SECRET_MASK } from '@/lib/secret-settings';
import { SettingsRow } from './SettingsRow';
import { StateBlock } from './IntegrationParts';
import type { HermesConnection } from '@/types/electron';

/** A whole address only: an http or https URL with a host, or an SSH host with no space; a local Hermes always. */
function addressComplete(c: HermesConnection): boolean {
  if (c.mode === 'ssh') return /^[^\s]+$/.test(c.ssh?.host?.trim() ?? '');
  if (c.mode !== 'remote' && c.mode !== 'cloud') return true;
  try {
    const u = new URL(c.url?.trim() ?? '');
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

/** Where Hermes runs, three simple choices (the owner's Q8, 18 December): another computer is reached through SSH. */
/**
 * The ports of an SSH connection that are not the defaults, as a value beside its address: `:2222` for the SSH port,
 * `hermes 9200` for Hermes's port there, `9200 → 9300` when the port here differs. No field for them (no Advanced, the
 * owner's series 2), but a saved one still counts, so it shows (the Audit's MOYEN 3 on #957).
 */
export function sshPorts(ssh?: HermesConnection['ssh']): string | null {
  if (!ssh) return null;
  const remote = ssh.remotePort || 9119;
  const local = ssh.localPort || remote;
  const parts: string[] = [];
  if (ssh.port && ssh.port !== 22) parts.push(`:${ssh.port}`);
  if (local !== remote) parts.push(`hermes ${remote} → ${local}`);
  else if (remote !== 9119) parts.push(`hermes ${remote}`);
  return parts.length ? parts.join(' · ') : null;
}

type Place = 'here' | 'other' | 'cloud';
const PLACES: { value: Place; label: string }[] = [
  { value: 'here', label: 'This computer' },
  { value: 'other', label: 'Another computer' },
  { value: 'cloud', label: 'Hermes Cloud' },
];

/**
 * What the Status badge says. A gateway that answered but wants a sign-in is
 * not signed in, not unreachable: the page's result is not a success then, and
 * the badge read that as "unreachable" in the error tone. `needsSignIn` is the
 * test's own answer, the one the Chat keys its `needs_sign_in` on. Frame:
 * `row Status · signed out` (zBCak) in `Settings · Connection`, in the word every program has.
 */
export function gatewayStatus(
  testing: boolean,
  result: { success: boolean } | null,
  needsSignIn: boolean,
): { word: string; tone: AnyTone } {
  if (testing) return { word: 'checking', tone: result ? (result.success ? 'running' : 'error') : 'idle' };
  if (!result) return { word: 'unknown', tone: 'idle' };
  if (needsSignIn) return { word: 'not signed in', tone: 'waiting' };
  return result.success ? { word: 'connected', tone: 'running' } : { word: 'unreachable', tone: 'error' };
}

export const HermesSection = () => {
  const [conn, setConn] = useState<HermesConnection>({ mode: 'local', localPort: 9119, authMode: 'token' });
  const [savedConn, setSavedConn] = useState<string>('');
  const [desktopAvailable, setDesktopAvailable] = useState(false);
  const [gatewayTesting, setGatewayTesting] = useState(false);
  const [gatewayResult, setGatewayResult] = useState<{ success: boolean; message: string; notSaved?: boolean } | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  // Until the first probe lands we do not know whether we are signed in, and
  // "unknown" must not render as "not signed in".
  const [authChecked, setAuthChecked] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  // The last import came without the token Hermes Desktop keeps encrypted. Said
  // until something answers it: a sign-in, a token typed in, another import.
  const [tokenNotImported, setTokenNotImported] = useState(false);
  // The form's token as main hands it: the mask when one is saved, never the
  // token (#466). Replace empties the field; a save with nothing typed keeps it.
  const [replacingToken, setReplacingToken] = useState(false);
  const tokenSaved = conn.token === SECRET_MASK;

  /**
   * Whether we are signed in is not local knowledge: it depends on the gateway
   * and on the session cookie the main process keeps in
   * ~/.tars-private/hermes-session.json. This effect used to read the connection and
   * stop there, so `signedIn` stayed false until the user pressed Test - which
   * is why leaving this section and coming back offered a sign-in form for a
   * gateway Tars was already signed in to. One probe on mount settles it, and
   * `authChecked` holds the row indeterminate until it lands instead of
   * flashing the sign-in form first.
   */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const r = await window.electronAPI?.hermes?.getConnection();
      if (cancelled) return;
      if (!r) { setAuthChecked(true); return; }
      setConn(r.connection);
      // A base URL comes only with a gateway a connection file names. Without
      // one the form shows the default, which is not saved: Save writes it as
      // it stands, the one way a local Hermes on that port is reached.
      setSavedConn(r.baseUrl ? JSON.stringify(r.connection) : '');
      setDesktopAvailable(r.desktopConfigAvailable);
      // Nothing configured to call yet (no connection file that names a
      // gateway, or remote/cloud without a URL): there is no probe to make, so
      // let the row show its normal form.
      if (!r.baseUrl) { setAuthChecked(true); return; }
      await probeGateway(r.connection);
    })();
    return () => { cancelled = true; };
  }, []);

  function patchConn(patch: Partial<HermesConnection>) {
    setConn(prev => ({ ...prev, ...patch }));
    if (patch.token || (patch.mode && patch.mode !== conn.mode)) setTokenNotImported(false);
    setGatewayResult(null);
  }
  function patchSsh(patch: Partial<NonNullable<HermesConnection['ssh']>>) {
    setConn(prev => ({ ...prev, ssh: { host: '', user: '', ...prev.ssh, ...patch } }));
    setGatewayResult(null);
  }

  async function handleImportDesktop() {
    const r = await window.electronAPI?.hermes?.importDesktopConnection();
    if (r?.success && r.connection) {
      setConn(r.connection);
      setSavedConn(JSON.stringify(r.connection));
      setTokenNotImported(!!r.tokenNotImported);
      setGatewayResult({ success: true, message: `Imported from Hermes Desktop - ${r.baseUrl}` });
    } else {
      setGatewayResult({ success: false, message: r?.error || 'Import failed' });
    }
  }

  async function handleSignIn() {
    setSigningIn(true);
    try {
      const r = await window.electronAPI?.hermes?.signIn({ connection: conn, username, password });
      if (r?.success) {
        setNeedsSignIn(false);
        setSignedIn(true);
        setTokenNotImported(false);
        setPassword('');
        setGatewayResult({ success: true, message: `Signed in - Hermes ${r.version ?? ''} ${r.gatewayState ?? ''}`.trim() });
      } else {
        setGatewayResult({ success: false, message: r?.error || 'Sign-in failed' });
      }
    } finally {
      setSigningIn(false);
    }
  }

  // The form as it stands, for a save that waited behind another one (below).
  const connNow = useRef(conn);
  useEffect(() => { connNow.current = conn; }, [conn]);
  const saving = useRef(false);
  const saveAgain = useRef(false);
  const lastSaved = useRef(savedConn);
  useEffect(() => { lastSaved.current = savedConn; }, [savedConn]);

  /**
   * No Save for the block (the page type of 18 December, PR 957's BAS 2): a choice is saved as it is made, a field as it
   * is left or on Enter, the session token by its own Save. Only a whole address is saved (PR 957's BAS 8): an http or
   * https URL with a host, or an SSH host with no space. One save at a time (BAS 9): one asked during another runs once
   * it ends, on the form as it is then, and the answer replaces only what was not typed since. Each save asks Hermes
   * again.
   */
  async function saveConn(target: HermesConnection = connNow.current) {
    if (!addressComplete(target) || JSON.stringify(target) === lastSaved.current) return;
    if (saving.current) { saveAgain.current = true; return; }
    saving.current = true;
    try {
      const r = await window.electronAPI?.hermes?.saveConnection(target);
      if (!r?.success) { setGatewayResult({ success: false, notSaved: true, message: r?.error || 'Tars could not save it.' }); return; }
      // Read back as main hands it: a token typed in comes back as the mask.
      const saved = await window.electronAPI?.hermes?.getConnection();
      const form = saved?.connection ?? target;
      setConn(prev => (JSON.stringify(prev) === JSON.stringify(target) ? form : prev));
      setSavedConn(JSON.stringify(form));
      lastSaved.current = JSON.stringify(form);
      if (target.token && target.token !== SECRET_MASK) setReplacingToken(false);
      await probeGateway(form);
    } finally {
      saving.current = false;
      if (saveAgain.current) { saveAgain.current = false; void saveConn(); }
    }
  }
  /** A field: saved as it is left, or on Enter. */
  const fieldSaves = {
    onBlur: () => { void saveConn(); },
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') void saveConn(); },
  };
  /** A choice: applied and saved at once. */
  function choose(patch: Partial<HermesConnection>) {
    const next = { ...conn, ...patch };
    patchConn(patch);
    void saveConn(next);
  }

  /**
   * The one reading of the gateway, used by the mount probe and by Test, so
   * the two can never disagree about what "signed in" means.
   */
  async function probeGateway(target: HermesConnection) {
    setGatewayTesting(true);
    setGatewayResult(null);
    try {
      const r = await window.electronAPI?.hermes?.testConnection(target);
      if (!r) {
        setSignedIn(false);
        setNeedsSignIn(false);
        setGatewayResult({ success: false, message: 'Electron API unavailable' });
        return;
      }
      // A gateway that answers but demands a sign-in is reachable, not broken:
      // it still reports its version and which sign-in it wants. Keying the
      // early return on `success` swallowed that answer.
      const reachable = !r.error && typeof r.status === 'number' && r.status > 0 && r.status < 500;
      if (!reachable) {
        setSignedIn(false);
        setNeedsSignIn(false);
        setGatewayResult({ success: false, message: `${r.baseUrl || ''} - ${r.error || `HTTP ${r.status}`}` });
        return;
      }
      const bits = [`Hermes ${r.version ?? '?'}`];
      if (r.gatewayState) bits.push(r.gatewayState);
      setNeedsSignIn(!!r.needsSignIn);
      setSignedIn(!!r.signedIn);
      if (r.needsSignIn) bits.push(`sign-in required (${(r.authProviders || []).join(', ') || 'cookie'})`);
      else if (r.authRequired) bits.push('signed in');
      else bits.push('open');
      setGatewayResult({ success: !r.needsSignIn, message: `${r.baseUrl} · ${bits.join(' · ')}` });
    } finally {
      setGatewayTesting(false);
      setAuthChecked(true);
    }
  }

  const handleTestGateway = () => probeGateway(conn);

  // The gateway URL is only typed in for remote and cloud; for local and SSH it falls out of the port.
  const typedUrl = conn.mode === 'remote' || conn.mode === 'cloud';
  const notSetUp = !savedConn && !gatewayResult && authChecked;
  const status = notSetUp ? { word: 'not connected', tone: 'idle' as const }
    : !gatewayTesting && gatewayResult?.notSaved ? { word: 'not saved', tone: 'error' as const }
      : gatewayStatus(gatewayTesting, gatewayResult, needsSignIn);
  const place = conn.mode === 'local' ? 'here' : conn.mode === 'cloud' ? 'cloud' : 'other';
  // Another computer is reached through SSH, its host typed in; Hermes Cloud by its address. Moving to either empties
  // the address of the other place (PR 957's BAS 7), and nothing is saved until the new one is typed.
  const choosePlace = (p: Place) => {
    if (p === place) return;
    if (p === 'here') choose({ mode: 'local' });
    else if (p === 'cloud') choose({ mode: 'cloud', url: '' });
    else choose({ mode: 'ssh', url: '', ssh: { user: '', ...conn.ssh, host: '' } });
  };

  const sshField = (field: 'host' | 'user' | 'keyPath', label: string, placeholder: string, value?: string | null) => (
    <SettingsRow
      label={label}
      control={
        <div className="flex w-[320px] max-w-full items-center justify-end gap-2">
          <Input aria-label={`SSH ${label.toLowerCase()}`} value={conn.ssh?.[field] || ''} {...fieldSaves} onChange={e => patchSsh({ [field]: e.target.value })} placeholder={placeholder} />
          {value && <span data-hermes-ports className="shrink-0 font-mono text-[11px] text-muted-foreground">{value}</span>}
        </div>
      }
    />
  );

  // Frames 15.165 to 15.170 of design/b/settings.pen: where Hermes runs, the rows of that place only, the sign-in when
  // Hermes asks for one, then its state. What it answered, its address and version, is in the state's tip.
  return (
    <>
      {notSetUp && (
        <StateBlock
          tone="idle"
          title="No Hermes yet"
          actions={<>
            {desktopAvailable && <Button variant="primary" onClick={handleImportDesktop}><Download className="w-3.5 h-3.5" />Use Hermes Desktop</Button>}
            <Button variant={desktopAvailable ? 'secondary' : 'primary'} onClick={() => void saveConn()}>Connect</Button>
          </>}
        />
      )}

      <SettingsRow
        label="Where Hermes runs"
        control={<SegmentedControl size="md" className="flex-wrap justify-end" ariaLabel="Where Hermes runs" options={PLACES} value={place} onChange={choosePlace} />}
      />
      {tokenNotImported && (
        <div data-hermes-notice className="py-3 flex items-center gap-3 border-t border-border text-[14px] text-status-waiting">
          <StatusSquare tone="waiting" />Token not imported
        </div>
      )}
      {conn.mode === 'local' && (
        <SettingsRow
          label="Port"
          control={<div className="w-[120px]"><Input type="number" aria-label="Hermes port" value={conn.localPort ?? 9119} {...fieldSaves} onChange={e => patchConn({ localPort: Number(e.target.value) || 9119 })} /></div>}
        />
      )}
      {conn.mode === 'ssh' && (
        <>
          {sshField('host', 'Address', 'vps.example.com', sshPorts(conn.ssh))}
          {sshField('user', 'User', 'root')}
          {sshField('keyPath', 'Private key', '~/.ssh/id_ed25519')}
        </>
      )}
      {typedUrl && (
        <SettingsRow
          label="Address"
          control={
            <div className="w-[380px] max-w-full">
              <Input
                aria-label="Hermes address"
                value={conn.url || ''}
                {...fieldSaves} onChange={e => patchConn({ url: e.target.value })}
                placeholder={conn.mode === 'cloud' ? 'https://gateway.hermes.cloud' : 'http://100.x.y.z:9119'}
              />
            </div>
          }
        />
      )}
      {conn.mode === 'cloud' && (
        <SettingsRow
          label="Organisation"
          control={<div className="w-[240px] max-w-full"><Input aria-label="Hermes organisation" value={conn.org || ''} {...fieldSaves} onChange={e => patchConn({ org: e.target.value })} placeholder="my-org" /></div>}
        />
      )}
      {typedUrl && (conn.authMode || 'token') === 'token' && (tokenSaved && !replacingToken ? (
        <SettingsRow list label="Token" control={<Button size="sm" onClick={() => { setReplacingToken(true); patchConn({ token: '' }); }}>Replace</Button>} />
      ) : (
        <div data-settings-row className="py-3.5 flex flex-col gap-2 border-t border-border">
          <p data-settings-label className="text-[15px] font-medium leading-[1.45] text-foreground">Token</p>
          <div className="flex items-center gap-2.5">
            <PasswordInput
              className="min-w-0 flex-1"
              aria-label="Hermes session token"
              autoComplete="off"
              value={conn.token === SECRET_MASK ? '' : conn.token || ''}
              onChange={e => patchConn({ token: e.target.value })}
              placeholder="Paste a token"
            />
            {replacingToken && (
              <Button onClick={() => { setReplacingToken(false); patchConn({ token: SECRET_MASK }); }}>Cancel</Button>
            )}
            {/* A secret has its own Save, never a save on leaving the field (PR 957's M3). */}
            <Button onClick={() => void saveConn()} disabled={!conn.token || conn.token === SECRET_MASK}>Save</Button>
          </div>
        </div>
      ))}

      {/* Cookie-gated gateways need a real sign-in; the session lives in the main process and is reused for every
          Hermes call (kanban included). The form shows only when Hermes asks for one. */}
      {authChecked && needsSignIn && !signedIn && (
        <form
          aria-label="Sign in to Hermes"
          className="py-[18px] flex flex-col gap-2.5 border-t border-border"
          onSubmit={e => { e.preventDefault(); if (username.trim() && password) void handleSignIn(); }}
        >
          <h3 className="text-[16px] font-semibold text-foreground">Sign in to Hermes</h3>
          <div className="flex flex-wrap items-end gap-3">
            <label className="w-[200px] flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-muted-foreground">User</span>
              <Input value={username} onChange={e => setUsername(e.target.value)} />
            </label>
            <label className="w-[220px] flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-muted-foreground">Password</span>
              <PasswordInput value={password} onChange={e => setPassword(e.target.value)} />
            </label>
            <Button type="submit" variant="primary" disabled={!username.trim() || !password} busy={signingIn} busyLabel="Signing in">Sign in</Button>
          </div>
        </form>
      )}
      {signedIn && (
        <SettingsRow
          label="Signed in"
          control={
            <Button size="sm" onClick={async () => { await window.electronAPI?.hermes?.signOut(conn); setSignedIn(false); setNeedsSignIn(true); setGatewayResult({ success: false, message: 'Signed out' }); }}>
              Sign out
            </Button>
          }
        />
      )}
      <SettingsRow
        label="Status"
        control={
          <div className="flex items-center gap-3">
            <span data-hermes-status title={gatewayTesting ? undefined : gatewayResult?.message}>
              <StatusBadge tone={status.tone}><StatusSquare tone={status.tone} />{status.word}</StatusBadge>
            </span>
            {!notSetUp && <Button size="sm" onClick={handleTestGateway} busy={gatewayTesting} busyLabel="Testing">Test</Button>}
          </div>
        }
      />
    </>
  );
};
