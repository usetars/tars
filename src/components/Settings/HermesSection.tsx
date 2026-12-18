'use client';

import { useEffect, useState } from 'react';
import type React from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Download, RotateCw } from 'lucide-react';
import { Button, Input, PasswordInput, SegmentedControl, StatusSquare } from '@/components/ui';
import type { AnyTone, StatusTone } from '@/components/ui';
import { relayView } from '@/lib/hermes-relay';
import { SECRET_MASK } from '@/lib/secret-settings';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import { Advanced, GroupCaption, SectionState, StateBlock } from './IntegrationParts';
import type { AppSettings, } from './types';
import type { HermesConnection, HermesRelayStatus } from '@/types/electron';

/** Where Hermes runs, in the map's words: SSH and an address are both "on another computer", the tunnel set in Advanced. */
type Place = 'here' | 'other' | 'cloud';
const PLACES: { value: Place; label: string }[] = [
  { value: 'here', label: 'On this computer' },
  { value: 'other', label: 'On another computer' },
  { value: 'cloud', label: 'Hermes Cloud' },
];

interface HermesSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
  /** Gateways, where each Hermes that hands Tars work has its addresses, its secret and its projects (PR 469). */
  onOpenGateways: () => void;
  /** Settings, Telegram, where the relay's switch is. */
  onOpenTelegram: () => void;
  /** Told after each save of the connection: the Telegram block on the same page reads it again. */
  onSaved?: () => void;
}

const AUTH_MODES = [
  { value: 'token' as const, label: 'Token' },
  { value: 'oauth' as const, label: 'User and password' },
];

/**
 * What the Status badge says. A gateway that answered but wants a sign-in is
 * signed out, not unreachable: the page's result is not a success then, and
 * the badge read that as "unreachable" in the error tone. `needsSignIn` is the
 * test's own answer, the one the Chat keys its `needs_sign_in` on. Frame:
 * `row Status · signed out` (zBCak) in `Settings · Connection`.
 */
export function gatewayStatus(
  testing: boolean,
  result: { success: boolean } | null,
  needsSignIn: boolean,
): { word: string; tone: AnyTone } {
  if (testing) return { word: 'checking', tone: result ? (result.success ? 'running' : 'error') : 'idle' };
  if (!result) return { word: 'unknown', tone: 'idle' };
  if (needsSignIn) return { word: 'signed out', tone: 'waiting' };
  return result.success ? { word: 'connected', tone: 'running' } : { word: 'unreachable', tone: 'error' };
}

export const HermesSection = ({ appSettings, onOpenGateways, onOpenTelegram, onSaved }: HermesSectionProps) => {
  const router = useRouter();
  const [version, setVersion] = useState<string | null>(null);
  const [relayStatus, setRelayStatus] = useState<HermesRelayStatus | null>(null);
  useEffect(() => {
    let live = true;
    window.electronAPI?.hermes?.relayStatus?.().then(st => { if (live) setRelayStatus(st); }).catch(() => undefined);
    const off = window.electronAPI?.hermes?.onRelayStatus?.(st => { if (live) setRelayStatus(st); });
    return () => { live = false; off?.(); };
  }, []);
  const [conn, setConn] = useState<HermesConnection>({ mode: 'local', localPort: 9119, authMode: 'token' });
  const [savedConn, setSavedConn] = useState<string>('');
  const [desktopAvailable, setDesktopAvailable] = useState(false);
  const [gatewayTesting, setGatewayTesting] = useState(false);
  const [gatewayResult, setGatewayResult] = useState<{ success: boolean; message: string } | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  // Until the first probe lands we do not know whether we are signed in, and
  // "unknown" must not render as "signed out".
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
        if (r.version) setVersion(r.version);
        setGatewayResult({ success: true, message: `Signed in - Hermes ${r.version ?? ''} ${r.gatewayState ?? ''}`.trim() });
      } else {
        setGatewayResult({ success: false, message: r?.error || 'Sign-in failed' });
      }
    } finally {
      setSigningIn(false);
    }
  }

  /**
   * No Save for the block (the page type of 18 December, the Audit's BAS 2 on #957): a choice is saved as it is made,
   * a field as it is left or on Enter. An address still empty is not saved: there is nothing to reach yet. Each save
   * asks Hermes again and tells the page, so the Telegram block reads the connection again.
   */
  async function saveConn(target: HermesConnection = conn) {
    if ((target.mode === 'remote' || target.mode === 'cloud') && !target.url?.trim()) return;
    if (target.mode === 'ssh' && !target.ssh?.host?.trim()) return;
    if (JSON.stringify(target) === savedConn) return;
    const r = await window.electronAPI?.hermes?.saveConnection(target);
    if (!r?.success) { setGatewayResult({ success: false, message: `Not saved: ${r?.error || 'Tars could not save it.'}` }); return; }
    // Read back as main hands it: a token typed in comes back as the mask.
    const saved = await window.electronAPI?.hermes?.getConnection();
    const form = saved?.connection ?? target;
    setConn(form);
    setSavedConn(JSON.stringify(form));
    setReplacingToken(false);
    onSaved?.();
    await probeGateway(form);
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
      setVersion(r.version ?? null);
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

  // The gateway URL is only typed in for remote and cloud; for local and SSH it
  // falls out of the port, so the row shows the address Tars will actually call.
  const derivedUrl = conn.mode === 'ssh'
    ? `http://127.0.0.1:${conn.ssh?.localPort ?? conn.ssh?.remotePort ?? 9119}`
    : `http://127.0.0.1:${conn.localPort ?? 9119}`;
  const typedUrl = conn.mode === 'remote' || conn.mode === 'cloud';
  const address = typedUrl ? (conn.url || '') : derivedUrl;

  const { word: statusWord, tone: statusTone } = gatewayStatus(gatewayTesting, gatewayResult, needsSignIn);
  const notSetUp = !savedConn && !gatewayResult && authChecked;
  const unreachable = !gatewayTesting && !!gatewayResult && !gatewayResult.success && !needsSignIn;
  const stateLine = notSetUp
    ? 'not connected'
    : [statusWord === 'unreachable' ? 'does not answer' : statusWord === 'signed out' ? 'answers · sign-in needed' : statusWord,
      signedIn ? 'signed in' : null, version ? `version ${version}` : null].filter(Boolean).join(' · ');
  const relay = relayView(appSettings.hermesRelayEnabled === true ? relayStatus : null);

  const place = conn.mode === 'local' ? 'here' : conn.mode === 'cloud' ? 'cloud' : 'other';
  const choosePlace = (p: Place) => {
    if (p === place) return;
    choose({ mode: p === 'here' ? 'local' : p === 'cloud' ? 'cloud' : 'remote' });
  };

  const checkAgain = (
    <Button size="sm" onClick={handleTestGateway} disabled={gatewayTesting}>
      <RotateCw className="w-3.5 h-3.5" />{gatewayTesting ? 'Checking' : 'Check again'}
    </Button>
  );

  // Frames c4 4.11 to 4.15: the state on top, where Hermes runs in plain words, the sign-in when it asks for one, what
  // goes through Hermes, and the ports, the SSH tunnel and the token in Advanced.
  return (
    <>
      <SectionState
        allows="Hermes, your assistant on Telegram and elsewhere, can give your agents work in the projects each Hermes connection allows."
        tone={notSetUp ? 'idle' : statusTone as StatusTone}
        actions={!notSetUp && checkAgain}
      >
        {stateLine}
      </SectionState>

      {notSetUp && (
        <StateBlock
          tone="idle"
          title="No Hermes yet"
          actions={<>
            {desktopAvailable && <Button variant="primary" onClick={handleImportDesktop}><Download className="w-3.5 h-3.5" />Use Hermes Desktop</Button>}
            <Button variant={desktopAvailable ? 'secondary' : 'primary'} onClick={() => void saveConn()}>Connect</Button>
          </>}
        >
          {desktopAvailable ? 'Hermes Desktop found on this computer.' : 'Say where your Hermes runs below, then connect.'}
        </StateBlock>
      )}
      {unreachable && (
        <StateBlock tone="error" title={`Hermes does not answer at ${address || 'this address'}`}>
          {conn.mode === 'local' ? 'Open Hermes on this computer, then check again.' : 'Is that computer on, and Hermes running there? Then check again.'}
          {' '}Telegram and your Hermes connections wait until it answers.
        </StateBlock>
      )}
      {tokenNotImported && (
        <StateBlock tone="waiting" title="Token not imported">Hermes Desktop keeps it encrypted. Sign in, or paste it in Advanced.</StateBlock>
      )}

      {/* Cookie-gated gateways need a real sign-in; the session lives in the main process and is reused for every
          Hermes call (kanban included). The form shows only when Hermes asks for one. */}
      {authChecked && needsSignIn && !signedIn && (
        <SettingsRow
          label="Sign in to Hermes"
          description="Your password goes to Hermes only. Tars keeps the session, never the password."
          wide
          control={
            <div className="flex items-center gap-2 w-full">
              <Input mono className="min-w-0 flex-1" aria-label="Hermes user" value={username} onChange={e => setUsername(e.target.value)} placeholder="user" />
              <PasswordInput
                className="min-w-0 flex-1"
                aria-label="Hermes password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') handleSignIn(); }}
                placeholder="password"
              />
              <Button variant="primary" onClick={handleSignIn} disabled={signingIn || !username.trim() || !password}>
                {signingIn ? 'Signing in' : 'Sign in'}
              </Button>
            </div>
          }
        />
      )}

      <GroupCaption>Where Hermes runs</GroupCaption>
      <div className="shrink-0 px-4 pb-3">
        <SegmentedControl ariaLabel="Where Hermes runs" options={PLACES} value={place} onChange={choosePlace} />
      </div>
      {typedUrl || conn.mode === 'ssh' ? (
        <SettingsRow
          label="Address"
          wide
          control={conn.mode === 'ssh' ? (
            <Input mono width="control" aria-label="Hermes address" value={conn.ssh?.host || ''} {...fieldSaves} onChange={e => patchSsh({ host: e.target.value })} placeholder="vps.example.com" />
          ) : (
            <Input
              mono
              width="control"
              aria-label="Hermes address"
              value={conn.url || ''}
              {...fieldSaves} onChange={e => patchConn({ url: e.target.value })}
              placeholder={conn.mode === 'cloud' ? 'https://gateway.hermes.cloud' : 'http://100.x.y.z:9119'}
            />
          )}
        />
      ) : (
        <SettingsRow label="Address" description={<span className="font-mono">{derivedUrl}</span>} />
      )}
      {conn.mode === 'cloud' && (
        <SettingsRow
          label="Organisation"
          control={<Input mono width="control" aria-label="Hermes organisation" value={conn.org || ''} {...fieldSaves} onChange={e => patchConn({ org: e.target.value })} placeholder="my-org" />}
        />
      )}
      {signedIn && (
        <SettingsRow
          label="Signed in"
          control={
            <Button size="sm" onClick={async () => { await window.electronAPI?.hermes?.signOut(conn); setSignedIn(false); setNeedsSignIn(true); }}>
              Sign out
            </Button>
          }
        />
      )}

      <GroupCaption>With Hermes</GroupCaption>
      <SettingsRow
        label="Telegram"
        description={<span className="font-mono">{appSettings.hermesRelayEnabled ? `on${relay.word ? ` · ${relay.word}` : ''}` : 'off'}</span>}
        control={<Button size="sm" onClick={onOpenTelegram}>Open<ArrowRight className="w-3.5 h-3.5" /></Button>}
      />
      <SettingsRow
        label="Hermes connections"
        description="each Hermes that may give work to your agents"
        control={<Button size="sm" onClick={onOpenGateways}>Open<ArrowRight className="w-3.5 h-3.5" /></Button>}
      />
      <SettingsRow
        label="Schedules"
        control={<Button size="sm" onClick={() => router.push('/crons')}>Open<ArrowRight className="w-3.5 h-3.5" /></Button>}
      />

      <Advanced openWhen={conn.mode === 'ssh' || replacingToken}>
        {conn.mode === 'local' && (
          <SettingsRow
            label="Port"
            control={<Input mono width="control" type="number" aria-label="Hermes port" value={conn.localPort ?? 9119} {...fieldSaves} onChange={e => patchConn({ localPort: Number(e.target.value) || 9119 })} />}
          />
        )}
        {(conn.mode === 'remote' || conn.mode === 'ssh') && (
          <SettingsRow
            label="Reach it through SSH"
            description="a private tunnel to that computer"
            control={<Toggle enabled={conn.mode === 'ssh'} label="Reach it through SSH" onChange={() => choose({ mode: conn.mode === 'ssh' ? 'remote' : 'ssh' })} />}
          />
        )}
        {conn.mode === 'ssh' && (
          <>
            <SettingsRow
              label="SSH user and port"
              control={
                <div className="flex items-center gap-2 w-full">
                  <Input mono className="min-w-0 flex-1" aria-label="SSH user" value={conn.ssh?.user || ''} {...fieldSaves} onChange={e => patchSsh({ user: e.target.value })} placeholder="root" />
                  <Input mono type="number" className="w-20 shrink-0" aria-label="SSH port" value={conn.ssh?.port ?? 22} {...fieldSaves} onChange={e => patchSsh({ port: Number(e.target.value) || 22 })} />
                </div>
              }
            />
            <SettingsRow
              label="Hermes port there, and here"
              control={
                <div className="flex items-center gap-2 w-full">
                  <Input mono type="number" className="min-w-0 flex-1" aria-label="Hermes port there" value={conn.ssh?.remotePort ?? 9119} {...fieldSaves} onChange={e => patchSsh({ remotePort: Number(e.target.value) || 9119 })} />
                  <Input mono type="number" className="min-w-0 flex-1" aria-label="Port here" value={conn.ssh?.localPort ?? conn.ssh?.remotePort ?? 9119} {...fieldSaves} onChange={e => patchSsh({ localPort: Number(e.target.value) || undefined })} />
                </div>
              }
            />
            <SettingsRow
              label="Private key"
              description="empty: your SSH agent's"
              control={<Input mono width="control" aria-label="SSH private key" value={conn.ssh?.keyPath || ''} {...fieldSaves} onChange={e => patchSsh({ keyPath: e.target.value })} placeholder="~/.ssh/id_ed25519" />}
            />
          </>
        )}
        {typedUrl && (
          <SettingsRow
            label="Sign-in"
            description={(conn.authMode || 'token') === 'oauth' ? 'user and password' : 'a session token'}
            wide
            control={
              <div className="flex items-center gap-2 w-full justify-end">
                <SegmentedControl
                  options={AUTH_MODES}
                  value={(conn.authMode || 'token') as 'token' | 'oauth'}
                  onChange={value => choose({ authMode: value })}
                  ariaLabel="Hermes auth mode"
                />
                {(conn.authMode || 'token') === 'token' && (tokenSaved && !replacingToken ? (
                  <>
                    <span className="flex items-center gap-1.5 text-[11.5px] text-success"><StatusSquare tone="running" />saved</span>
                    <Button size="sm" onClick={() => { setReplacingToken(true); patchConn({ token: '' }); }}>Replace</Button>
                  </>
                ) : (
                  <>
                    <PasswordInput
                      className="min-w-0 flex-1"
                      aria-label="Hermes session token"
                      autoComplete="off"
                      value={conn.token === SECRET_MASK ? '' : conn.token || ''}
                      {...fieldSaves} onChange={e => patchConn({ token: e.target.value })}
                      placeholder="Paste a token"
                    />
                    {replacingToken && (
                      <Button size="sm" onClick={() => { setReplacingToken(false); patchConn({ token: SECRET_MASK }); }}>Cancel</Button>
                    )}
                  </>
                ))}
              </div>
            }
          />
        )}
        {desktopAvailable && !notSetUp && (
          <SettingsRow label="Hermes Desktop's settings" control={<Button size="sm" onClick={handleImportDesktop}>Use them</Button>} />
        )}
      </Advanced>
    </>
  );
};
