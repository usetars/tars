'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { CircleX, Copy, Plus, Square, SquareCheck } from 'lucide-react';
import { Button, DialogShell, Input, LoadingState, StatusSquare } from '@/components/ui';
import type { HermesGatewayView } from '@/types/electron';
import { tildify } from '@/lib/claude-accounts';
import {
  allowedProjects, chipsOf, gatewayAddresses, gatewayCaption, notSavedLine, projectPicks,
  type GatewayConnection, type KnownProject,
} from '@/lib/hermes-gateways';

const ERROR = 'text-[12.5px] text-danger';

/**
 * Settings, Agents, Hermes, Hermes connections (15.171 to 15.176 of design/b/settings.pen): every Hermes that hands Tars
 * work, each with its own address and secret key, and the projects it may reach, none until the user allows some. A
 * secret never reaches the page: main shows a new one once in a dialog of its own (add, replace) and copies it on
 * request (copySecret), so 15.174, which draws the key in this window, is main's to show (SECURITY.md).
 */
export function HermesGatewaysSection() {
  const [gateways, setGateways] = useState<HermesGatewayView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [info, setInfo] = useState<GatewayConnection | null>(null);
  const [known, setKnown] = useState<KnownProject[]>([]);

  const read = useCallback(async () => {
    const answer = await window.electronAPI?.hermes?.gateways?.list().catch(() => null);
    setFailed(!answer);
    if (answer) setGateways(answer.gateways);
  }, []);

  useEffect(() => {
    void read();
    window.electronAPI?.hermes?.getConnectionInfo().then(setInfo).catch(() => setInfo(null));
    window.electronAPI?.fs?.listProjects()
      .then((list) => setKnown(list.filter((p) => !p.path.includes('/.worktrees/')).map((p) => ({ path: p.path, name: p.name }))))
      .catch(() => setKnown([]));
  }, [read]);

  return (
    <>
      <div className="flex justify-end pb-6">
        <Button onClick={() => setAdding(true)} disabled={adding}>
          <Plus className="w-3.5 h-3.5" aria-hidden />Add a Hermes connection
        </Button>
      </div>
      {adding && (
        <NewGateway
          onAdded={() => { setAdding(false); void read(); }}
          onCancel={() => setAdding(false)}
        />
      )}
      {failed && (
        <div role="alert" className="py-3.5 flex items-center gap-3 border-t border-border">
          <CircleX className="w-4 h-4 shrink-0 text-danger" aria-hidden />
          <p className="min-w-0 flex-1 text-[16px] leading-[1.45] text-foreground">Could not read your Hermes connections</p>
          <Button size="sm" onClick={() => void read()}>Try again</Button>
        </div>
      )}
      {gateways === null && !failed && <LoadingState loading what="Reading your Hermes connections" />}
      {gateways?.map((gateway) => (
        <GatewayBlock key={gateway.id} gateway={gateway} info={info} known={known} onChanged={read} />
      ))}
    </>
  );
}

/** A name only: main mints the route and the secret, and shows the secret once in its own dialog (15.172). */
function NewGateway({ onAdded, onCancel }: { onAdded: () => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async () => {
    const label = name.trim();
    if (!label || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await window.electronAPI?.hermes?.gateways?.add({ label });
      if (answer?.success) onAdded();
      else setError(notSavedLine(answer?.error));
    } catch (err) {
      setError(notSavedLine(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="New Hermes connection" className="pb-3.5">
      <form className="flex items-end gap-2.5" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <label className="min-w-0 flex-1 flex flex-col gap-1.5">
          <span className="text-[12.5px] font-medium text-muted-foreground">Name</span>
          <Input
            autoFocus
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}
          />
        </label>
        <Button type="button" onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>Add</Button>
      </form>
      {error && <p role="alert" className={`${ERROR} pt-2`}>{error}</p>}
    </section>
  );
}

/** A line of a connection: its name in a column of its own, what it holds, its buttons. In a narrow window the name is above. */
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-settings-row className="min-h-8 flex items-center gap-2.5 max-[692px]:flex-wrap">
      <span data-settings-label className="w-[180px] max-[692px]:w-full shrink-0 font-mono text-[12px] text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

/** An address, which is no secret: read whole, and the page puts it on the clipboard itself. */
function AddressLine({ label, address, empty }: { label: string; address: string | null; empty: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Line label={label}>
      <span data-gateway-address className={`min-w-0 flex-1 break-all select-text font-mono text-[12.5px] ${address ? 'text-foreground' : 'text-muted-foreground'}`}>{address ?? empty}</span>
      {address && (
        <Button
          size="sm"
          onClick={() => {
            void navigator.clipboard?.writeText(address).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          <Copy className="w-3.5 h-3.5" aria-hidden />{copied ? 'Copied' : 'Copy'}
        </Button>
      )}
    </Line>
  );
}

export function GatewayBlock({ gateway, info, known, onChanged }: {
  gateway: HermesGatewayView;
  info: GatewayConnection | null;
  known: KnownProject[];
  onChanged: () => Promise<void>;
}) {
  const [asking, setAsking] = useState<'replace' | 'remove' | null>(null);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addresses = gatewayAddresses(info, gateway.path);
  const reached = allowedProjects(gateway.projects, known);
  const chips = chipsOf(reached.map((p) => p.name));
  const picks = projectPicks(gateway.projects, known);

  /** One call to main at a time, its refusal said under the connection. */
  const act = async (call: () => Promise<{ success: boolean; error?: string } | undefined>, refused: (error?: string) => string) => {
    setBusy(true);
    setError(null);
    try {
      const answer = await call();
      if (!answer?.success) { setError(refused(answer?.error)); return false; }
      return true;
    } catch (err) {
      setError(refused(err instanceof Error ? err.message : String(err)));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const copySecret = async () => {
    let copiedNow = false;
    const ok = await act(async () => {
      const answer = await window.electronAPI?.hermes?.gateways?.copySecret({ id: gateway.id });
      copiedNow = !!answer?.success && answer.copied;
      return answer;
    }, (e) => (e ? `Not copied: ${e}` : 'Not copied.'));
    if (!ok || !copiedNow) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  // The window closes on the press: main's own dialog shows the new key, and a refusal is said under the connection.
  const replace = async () => {
    setAsking(null);
    await act(async () => window.electronAPI?.hermes?.gateways?.rotate({ id: gateway.id }), (e) => (e ? `Not replaced: ${e}` : 'Not replaced.'));
  };

  const remove = async () => {
    setAsking(null);
    const ok = await act(async () => window.electronAPI?.hermes?.gateways?.remove({ id: gateway.id }), () => 'Not removed: Tars no longer has this connection.');
    if (ok) await onChanged();
  };

  const saveProjects = async () => {
    if (!picked) return;
    const projects = picks.filter((p) => picked.has(p.path)).map((p) => p.path);
    await act(async () => window.electronAPI?.hermes?.gateways?.setProjects({ id: gateway.id, projects }), notSavedLine);
    setPicked(null);
    await onChanged();
  };

  const toggle = (path: string) => setPicked((now) => {
    const next = new Set(now ?? []);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  });

  const openPicks = () => {
    setError(null);
    setPicked(picked ? null : new Set(picks.filter((p) => p.ticked).map((p) => p.path)));
  };

  return (
    <section aria-label={gateway.label}>
      <div className="py-4 flex flex-col gap-2.5 border-t border-border">
        <div className="min-h-8 flex items-center gap-2.5">
          <h3 className="min-w-0 truncate text-[16px] font-semibold text-foreground" title={gateway.label}>{gateway.label}</h3>
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-foreground">{gatewayCaption(gateway)}</span>
          {gateway.id !== 'default' && <Button size="sm" onClick={() => setAsking('remove')} disabled={busy}>Remove</Button>}
        </div>
        <AddressLine label="Address" address={addresses.local} empty="reading…" />
        <AddressLine label="From another computer" address={addresses.tailnet} empty={info ? 'none: Tailscale is off' : 'reading…'} />
        <Line label="Secret key">
          <span className="flex-1" />
          <Button size="sm" aria-label="Copy secret key" disabled={busy} onClick={() => void copySecret()}>{copied ? 'Copied' : 'Copy'}</Button>
          <Button size="sm" disabled={busy} onClick={() => setAsking('replace')}>Replace</Button>
        </Line>
        <Line label="Projects it reaches">
          <div className="min-w-0 flex-1 flex flex-wrap items-center gap-1.5">
            {reached.length === 0 && (
              <span className="flex items-center gap-1.5 font-mono text-[11.5px] text-status-waiting"><StatusSquare tone="waiting" />none</span>
            )}
            {chips.shown.map((name) => (
              <span key={name} className="h-8 max-w-full px-2.5 inline-flex items-center border border-border font-mono text-[13px] text-text-secondary"><span className="truncate">{name}</span></span>
            ))}
            {chips.more > 0 && <span className="font-mono text-[13px] text-muted-foreground">{`+${chips.more}`}</span>}
          </div>
          <Button size="sm" variant={reached.length === 0 && !picked ? 'primary' : 'secondary'} aria-expanded={!!picked} disabled={busy} onClick={openPicks}>
            {reached.length === 0 ? 'Allow projects' : 'Change'}
          </Button>
        </Line>
        {error && <p role="alert" className={ERROR}>{error}</p>}
      </div>

      {picked && (
        <div className="-mb-px py-4 flex flex-col gap-2 border-y border-border">
          <h4 className="text-[15px] font-semibold text-foreground">Projects it reaches</h4>
          {picks.length === 0 && <p className="text-[13.5px] text-muted-foreground">No project yet</p>}
          {picks.map((p) => {
            const on = picked.has(p.path);
            const Box = on ? SquareCheck : Square;
            return (
              <button
                key={p.path}
                type="button"
                role="checkbox"
                aria-checked={on}
                aria-label={p.name}
                onClick={() => toggle(p.path)}
                className="h-9 w-full flex items-center gap-3 text-left hover:bg-secondary transition-colors"
              >
                <Box className={`w-4 h-4 shrink-0 ${on ? 'text-primary' : 'text-muted-foreground'}`} aria-hidden />
                <span className="w-[180px] shrink-0 truncate text-[14.5px] font-medium text-foreground" title={p.name}>{p.name}</span>
                <span className="min-w-0 truncate font-mono text-[11.5px] text-muted-foreground" title={p.path}>{tildify(p.path)}</span>
              </button>
            );
          })}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setPicked(null)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void saveProjects()}>Save</Button>
          </div>
        </div>
      )}

      {asking && (
        <DialogShell
          onClose={() => setAsking(null)}
          width={540}
          title={asking === 'replace' ? 'Replace the secret key?' : `Remove ${gateway.label}?`}
          subtitle={asking === 'replace' ? 'The one Hermes holds stops working now.' : 'Its address stops answering now, and its secret key is deleted.'}
          footerRight={
            <>
              <Button onClick={() => setAsking(null)}>Cancel</Button>
              <Button variant="danger" onClick={() => void (asking === 'replace' ? replace() : remove())}>{asking === 'replace' ? 'Replace' : 'Remove'}</Button>
            </>
          }
        />
      )}
    </section>
  );
}
