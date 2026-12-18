'use client';

import { useState, useEffect, useCallback } from 'react';
import { Info, Plug, Plus, RefreshCw } from 'lucide-react';
import { BrandSpinner, Button, DialogShell, Input, PanelCaption, PasswordInput } from '@/components/ui';
import { ExtensionsBlock, ExtensionsRow } from './ExtensionsBlock';

export interface ToolServer {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** What the Tool servers tab shows instead of its list: the add form, or one server opened. */
export type ToolServerEditing = { mode: 'add' } | { mode: 'edit'; name: string };

/**
 * Claude Code's list. The IPC names its provider on every call (electron/handlers/mcp-config-handlers.ts), and the
 * frames write « for Claude Code » beside the list, so a user knows which agents get these servers.
 */
const MCP_PROVIDER = 'claude';

/**
 * The names of the servers Tars writes into the same file and the list hides (DOROTHY_MANAGED_MCPS in
 * electron/handlers/mcp-config-handlers.ts): a server added under one would replace Tars's and vanish from the list.
 */
const TARS_NAMES = new Set(['claude-mgr-orchestrator', 'claude-mgr-kanban', 'claude-mgr-vault', 'dorothy-socialdata', 'dorothy-x', 'google-workspace', 'tasmania']);

const commandLine = (s: Pick<ToolServer, 'command' | 'args'>) => [s.command, ...s.args].join(' ').trim();
const keysWord = (n: number) => (n === 0 ? 'no key' : n === 1 ? '1 key' : `${n} keys`);

interface Draft {
  name: string;
  command: string;
  args: string[];
  /** Pairs, not a record: a key being typed may be empty or repeat another for a moment. */
  env: { key: string; value: string }[];
}

const draftOf = (s?: ToolServer): Draft => ({
  name: s?.name ?? '',
  command: s?.command ?? '',
  args: s ? [...s.args] : [],
  env: s ? Object.entries(s.env).map(([key, value]) => ({ key, value })) : [],
});

/** Why the form cannot be saved yet, or null: the primary button's tooltip, never a sentence on the page. */
function draftProblem(d: Draft, servers: ToolServer[], editing: ToolServerEditing): string | null {
  const name = d.name.trim();
  if (!name) return 'Give it a name.';
  if (TARS_NAMES.has(name)) return `${name} is a name Tars uses.`;
  if (!d.command.trim()) return 'Say which program to run.';
  const taken = servers.some(s => s.name === name && !(editing.mode === 'edit' && editing.name === name));
  if (taken) return `A tool server named ${name} already exists.`;
  const keys = d.env.map(e => e.key.trim()).filter(Boolean);
  if (new Set(keys).size !== keys.length) return 'Two keys have the same name.';
  if (d.env.some(e => !e.key.trim() && e.value)) return 'A value has no key name.';
  return null;
}

/**
 * Settings > Extensions > Tool servers (frames 6.04 to 6.09 of design/settings-1812/c6-extensions.pen).
 *
 * The servers a user added to Claude Code themselves; the ones Tars installs stay hidden (the IPC filters them).
 * `editing` comes from the page, whose header carries « Add a tool server » and, while a form is open, its title.
 */
export function McpSection({
  editing,
  onEditingChange,
  onCountChange,
}: {
  editing: ToolServerEditing | null;
  onEditingChange: (editing: ToolServerEditing | null) => void;
  /** The tab's count, once the list is read; null while it cannot be. */
  onCountChange?: (count: number | null) => void;
}) {
  const [servers, setServers] = useState<ToolServer[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);

  const loadServers = useCallback(async () => {
    setLoading(true);
    setReadError(null);
    try {
      const result = await window.electronAPI?.mcp?.list({ provider: MCP_PROVIDER });
      if (result?.error) {
        setReadError(result.error);
        setServers([]);
        onCountChange?.(null);
      } else {
        const list = result?.servers || [];
        setServers(list);
        onCountChange?.(list.length);
      }
    } catch (err) {
      setReadError(String(err));
      setServers([]);
      onCountChange?.(null);
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => {
    loadServers();
  }, [loadServers]);

  if (editing) {
    const server = editing.mode === 'edit' ? servers.find(s => s.name === editing.name) : undefined;
    if (editing.mode === 'edit' && !server && loading) {
      return <ExtensionsRow label="Reading your tool servers" right={<BrandSpinner size={26} label="Reading your tool servers" />} />;
    }
    return (
      <ToolServerForm
        key={editing.mode === 'edit' ? editing.name : 'add'}
        editing={editing}
        server={server}
        servers={servers}
        onDone={async () => {
          onEditingChange(null);
          await loadServers();
        }}
        onCancel={() => onEditingChange(null)}
      />
    );
  }

  const forClaude = <span className="font-mono text-[11px] text-muted-foreground">for Claude Code</span>;

  if (readError) {
    return (
      <ExtensionsBlock id="mcp" title="Your tool servers" right={forClaude}>
        <ExtensionsRow
          lead={<span className="w-2 h-2 bg-status-error" />}
          label="Could not read your tool servers"
          right={<>
            {/* The label only, the reason in the tooltip (the owner's rule of 18/12: no explaining text). */}
            <span title={readError} aria-label={readError} className="inline-flex text-muted-foreground"><Info className="w-3.5 h-3.5" /></span>
            <Button size="sm" onClick={loadServers} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Try again
            </Button>
          </>}
        />
      </ExtensionsBlock>
    );
  }

  if (loading && servers.length === 0) {
    return (
      <ExtensionsBlock id="mcp" title="Your tool servers" right={forClaude}>
        <ExtensionsRow label="Reading your tool servers" right={<BrandSpinner size={26} label="Reading your tool servers" />} />
      </ExtensionsBlock>
    );
  }

  if (servers.length === 0) {
    return (
      <ExtensionsBlock id="mcp" title="Your tool servers" right={forClaude}>
        <div data-tool-servers-empty className="h-[320px] flex flex-col items-center justify-center gap-3">
          <Plug className="w-5 h-5 text-muted-foreground" />
          <p className="text-[13px] text-foreground">No tool servers yet</p>
        </div>
      </ExtensionsBlock>
    );
  }

  return (
    <ExtensionsBlock id="mcp" title="Your tool servers" count={servers.length} right={forClaude}>
      {servers.map(s => (
        <ExtensionsRow
          key={s.name}
          strong
          lead={<Plug className="w-3.5 h-3.5 text-muted-foreground" />}
          label={s.name}
          value={commandLine(s) || 'no program'}
          right={
            <>
              <span className="font-mono text-[11px] text-text-secondary">{keysWord(Object.keys(s.env).length)}</span>
              <Button size="sm" onClick={() => onEditingChange({ mode: 'edit', name: s.name })}>Edit</Button>
            </>
          }
        />
      ))}
    </ExtensionsBlock>
  );
}

function ToolServerForm({
  editing,
  server,
  servers,
  onDone,
  onCancel,
}: {
  editing: ToolServerEditing;
  server?: ToolServer;
  servers: ToolServer[];
  onDone: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftOf(server));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const problem = draftProblem(draft, servers, editing);
  const set = (patch: Partial<Draft>) => setDraft(d => ({ ...d, ...patch }));

  const handleSave = async () => {
    if (problem) return;
    setSaving(true);
    setError(null);
    const name = draft.name.trim();
    try {
      const env: Record<string, string> = {};
      for (const e of draft.env) if (e.key.trim()) env[e.key.trim()] = e.value;
      const result = await window.electronAPI?.mcp?.update({
        provider: MCP_PROVIDER,
        name,
        command: draft.command.trim(),
        args: draft.args.filter(a => a !== ''),
        env,
      });
      if (!result?.success) {
        setError(result?.error || 'Could not save it.');
        return;
      }
      // A rename is a new entry under the new name, then the old one removed: the file is keyed by name.
      if (editing.mode === 'edit' && editing.name !== name) {
        const removed = await window.electronAPI?.mcp?.delete({ provider: MCP_PROVIDER, name: editing.name });
        if (!removed?.success) {
          setError(removed?.error || `Saved as ${name}, but ${editing.name} could not be removed.`);
          return;
        }
      }
      await onDone();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (editing.mode !== 'edit') return;
    setRemoving(true);
    setError(null);
    try {
      const result = await window.electronAPI?.mcp?.delete({ provider: MCP_PROVIDER, name: editing.name });
      if (!result?.success) {
        setError(result?.error || 'Could not remove it.');
        setConfirmRemove(false);
        return;
      }
      setConfirmRemove(false);
      await onDone();
    } catch (err) {
      setError(String(err));
      setConfirmRemove(false);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div data-tool-server-form={editing.mode} className="flex flex-col gap-[22px] border border-border bg-card p-5">
      <div className="flex gap-5">
        <div className="shrink-0 space-y-1">
          <PanelCaption>Name</PanelCaption>
          <Input width="control" value={draft.name} onChange={e => set({ name: e.target.value })} placeholder="calendar" aria-label="Name" />
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <PanelCaption>Program</PanelCaption>
          <Input mono value={draft.command} onChange={e => set({ command: e.target.value })} placeholder="npx" aria-label="Program" />
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center">
          <PanelCaption>Arguments · {draft.args.length}</PanelCaption>
          <Button size="sm" className="ml-auto" onClick={() => set({ args: [...draft.args, ''] })}>
            <Plus className="w-3.5 h-3.5" />
            Add an argument
          </Button>
        </div>
        {draft.args.map((arg, i) => (
          <div key={i} className="flex items-center gap-2.5">
            <Input
              mono
              className="min-w-0 flex-1"
              value={arg}
              aria-label={`Argument ${i + 1}`}
              onChange={e => set({ args: draft.args.map((a, j) => (j === i ? e.target.value : a)) })}
            />
            <Button onClick={() => set({ args: draft.args.filter((_, j) => j !== i) })}>Remove</Button>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center">
          <PanelCaption>Keys and settings · {draft.env.length}</PanelCaption>
          <Button size="sm" className="ml-auto" onClick={() => set({ env: [...draft.env, { key: '', value: '' }] })}>
            <Plus className="w-3.5 h-3.5" />
            Add one
          </Button>
        </div>
        {/* Keyed by position: the key itself is editable, and the value's shown state must survive a rename. */}
        {draft.env.map((e, i) => (
          <div key={i} className="flex items-center gap-2.5">
            <Input
              mono
              width="control"
              className="shrink-0"
              value={e.key}
              placeholder="NAME"
              aria-label={`Key ${i + 1} name`}
              onChange={ev => set({ env: draft.env.map((x, j) => (j === i ? { ...x, key: ev.target.value } : x)) })}
            />
            <PasswordInput
              className="min-w-0 flex-1"
              value={e.value}
              aria-label={`Key ${i + 1} value`}
              onChange={ev => set({ env: draft.env.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)) })}
            />
            <Button onClick={() => set({ env: draft.env.filter((_, j) => j !== i) })}>Remove</Button>
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 pt-4 border-t border-border">
        {editing.mode === 'edit' ? (
          <Button variant="danger" onClick={() => setConfirmRemove(true)} disabled={saving || removing}>Remove this tool server</Button>
        ) : (
          <span className="font-mono text-[11px] text-muted-foreground">for Claude Code</span>
        )}
        {error && <span data-tool-server-error className="min-w-0 truncate text-[11.5px] text-status-error" title={error}>{error}</span>}
        <div className="ml-auto flex items-center gap-2">
          <Button onClick={onCancel} disabled={saving}>Cancel</Button>
          {/* The reason a save waits is the button's tooltip, never a line on the page. */}
          <span title={problem ?? undefined}>
            <Button variant="primary" onClick={handleSave} disabled={!!problem || saving}>
              {saving ? 'Saving' : editing.mode === 'add' ? 'Add the tool server' : 'Save changes'}
            </Button>
          </span>
        </div>
      </div>

      {confirmRemove && editing.mode === 'edit' && (
        <DialogShell
          onClose={() => !removing && setConfirmRemove(false)}
          title={`Remove ${editing.name}?`}
          subtitle={<span className="font-mono text-[11px]">{commandLine(server ?? draft)} · {keysWord(Object.keys(server?.env ?? {}).length)}</span>}
          footerRight={
            <>
              <Button onClick={() => setConfirmRemove(false)} disabled={removing}>Cancel</Button>
              <Button variant="danger" onClick={handleRemove} disabled={removing}>{removing ? 'Removing' : 'Remove'}</Button>
            </>
          }
        />
      )}
    </div>
  );
}
