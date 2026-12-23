'use client';

import { useEffect, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { NewAgentDialog } from '@/components/NewAgentDialog';
import { EFFORT_LEVELS } from '@/components/NewChatModal/logic';
import { AgentMark, Button, DialogShell, Dropdown, useNameTip, type DropdownOption } from '@/components/ui';
import { useModelCatalog } from '@/hooks/useModelCatalog';
import type { useElectronAgents } from '@/hooks/useElectron';
import { ipcReason } from '@/lib/ipc-error';
import type { ProjectLine } from '@/lib/projects-page';
import { computeProviderAvailability, getProviderDef, offeredProviders, providerWord } from '@/lib/providers';
import type { AgentEffort } from '@/types/agent';
import type { AgentProvider, AgentStatus } from '@/types/electron';
import { CloseButton } from './ProjectMenu';

type Fleet = ReturnType<typeof useElectronAgents>;
/** What was changed of a member and is not saved: only the fields somebody touched. */
type Change = { provider?: AgentProvider; model?: string | null; effort?: AgentEffort; removed?: true };

const nameOf = (agent: AgentStatus) => agent.name || agent.id;
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** Which providers can take an agent here, as the New agent dialog works it out; empty until it is known. */
function useAvailability(): Record<string, boolean> {
  const [available, setAvailable] = useState<Record<string, boolean>>({});
  useEffect(() => {
    let left = false;
    Promise.all([window.electronAPI?.cliPaths?.detect(), window.electronAPI?.appSettings?.get(), window.electronAPI?.ollama?.test()])
      .then(([paths, settings, ollama]) => { if (!left) setAvailable(computeProviderAvailability(paths as Record<string, string | undefined> | undefined, settings, ollama?.reachable)); })
      .catch(error => console.error('team: the providers were not read', error));
    return () => { left = true; };
  }, []);
  return available;
}

function Member({ agent, change, available, onChange }: { agent: AgentStatus; change: Change; available: Record<string, boolean>; onChange: (change: Change) => void }) {
  const name = nameOf(agent);
  const provider = change.provider ?? agent.provider ?? 'claude';
  const model = (change.model === undefined ? agent.model : change.model) ?? '';
  const effort = change.effort ?? agent.effort ?? '';
  const { models } = useModelCatalog(provider);
  const { control, tip } = useNameTip<HTMLButtonElement, { onClick: () => void }>({ onClick: () => onChange({ ...change, removed: true }) }, `Remove ${name}`);
  const providers: DropdownOption[] = offeredProviders().filter(p => available[p.id] !== false || p.id === provider).map(p => ({ value: p.id, label: p.label }));
  if (!providers.some(option => option.value === provider)) providers.push({ value: provider, label: getProviderDef(provider)?.label ?? providerWord(provider), disabled: true });
  const choices: DropdownOption[] = [{ value: '', label: 'default' }, ...models.map(m => ({ value: m.id, label: m.name, hint: m.description }))];
  if (!choices.some(option => option.value === model)) choices.push({ value: model, label: model });
  // An agent of a server runs on a model of that server, which this list does not hold: Edit, in Agents, changes both.
  const onServer = !!agent.endpointId;

  return (
    <li data-member={agent.id} className="h-12 flex items-center gap-3 border-b border-border">
      <AgentMark name={name} orchestrator={agent.role === 'orchestrator'} />
      <span className="flex-1 min-w-0 flex items-baseline gap-2.5">
        <span title={name} className="min-w-0 truncate text-[14px] font-medium text-foreground">{name}</span>{' '}
        {agent.role === 'orchestrator' && <span className="shrink-0 text-[13px] text-text-muted">Orchestrator</span>}
      </span>
      {onServer
        ? <span title={agent.model} className="w-[412px] shrink-0 truncate px-3 font-mono text-[12px] text-text-muted">{[providerWord(provider), agent.model].filter(Boolean).join(' · ')}</span>
        : (
          <>
            <Dropdown size="sm" className="w-[180px] shrink-0" ariaLabel={`CLI of ${name}`} value={provider} options={providers} onChange={value => onChange({ ...change, provider: value as AgentProvider, model: value === (agent.provider ?? 'claude') ? undefined : null })} />
            <Dropdown size="sm" className="w-[220px] shrink-0" ariaLabel={`Model of ${name}`} searchable={choices.length > 12} value={model} options={choices} onChange={value => onChange({ ...change, model: value || null })} />
          </>
        )}
      <Dropdown
        size="sm"
        className="w-[140px] shrink-0"
        ariaLabel={`Effort of ${name}`}
        value={effort}
        options={[...(agent.effort ? [] : [{ value: '', label: 'default', disabled: true }]), ...EFFORT_LEVELS.map(level => ({ value: level as string, label: level }))]}
        onChange={value => onChange({ ...change, effort: value as AgentEffort })}
      />
      <button type="button" {...control} className="w-8 h-8 shrink-0 flex items-center justify-center text-text-secondary hover:text-foreground hover:bg-secondary transition-colors"><X aria-hidden className="w-4 h-4" /></button>
      {tip}
    </li>
  );
}

/**
 * A project's team changed at once (8.18): the CLI, the model and the effort of each, who leaves it, who joins it. Only
 * what was touched is saved, one agent after the other, and what was refused stays here with its reason.
 */
export function TeamDialog({ line, fleet, onClose }: { line: ProjectLine; fleet: Fleet; onClose: () => void }) {
  const available = useAvailability();
  const [changes, setChanges] = useState<Record<string, Change>>({});
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string[]>([]);

  const touched = (agent: AgentStatus): Change | null => {
    const { provider, model, effort, removed } = changes[agent.id] ?? {};
    if (removed) return { removed };
    const change: Change = {
      ...(provider !== undefined && provider !== (agent.provider ?? 'claude') && { provider }),
      ...(model !== undefined && (model ?? '') !== (agent.model ?? '') && { model }),
      ...(effort !== undefined && effort !== agent.effort && { effort }),
    };
    return Object.keys(change).length > 0 ? change : null;
  };
  const changed = line.team.filter(agent => touched(agent));
  const leaving = changed.filter(agent => changes[agent.id]?.removed);
  const later = changed.filter(agent => !changes[agent.id]?.removed && (agent.status === 'running' || agent.status === 'waiting'));

  const save = async () => {
    if (leaving.length > 0 && !window.confirm(`Delete ${listed(leaving.map(agent => `"${nameOf(agent)}"`))}? This stops ${leaving.length === 1 ? 'it' : 'them'} and cannot be undone.`)) return;
    setSaving(true);
    setRefused([]);
    const why: string[] = [];
    for (const agent of changed) {
      const change = touched(agent);
      if (!change) continue;
      try {
        if (change.removed) await fleet.removeAgent(agent.id);
        else {
          const answer = await fleet.updateAgent({ id: agent.id, provider: change.provider, model: change.model, effort: change.effort });
          if (!answer?.success) throw new Error(answer?.error || 'Tars did not save it');
        }
        setChanges(all => { const left = { ...all }; delete left[agent.id]; return left; });
      } catch (error) {
        why.push(`${nameOf(agent)}: ${ipcReason(error, 'no reason was given').replace(/[.\s]+$/, '')}.`);
      }
    }
    setSaving(false);
    if (why.length > 0) setRefused(why);
    else onClose();
  };

  if (adding) return <NewAgentDialog projectPath={line.path} onClose={() => { setAdding(false); void fleet.refresh(); }} />;
  const members = line.team.filter(agent => !changes[agent.id]?.removed);
  return (
    <DialogShell
      width={1040}
      title={`Edit the team of ${line.name}`}
      headerRight={<CloseButton onClose={onClose} />}
      onClose={onClose}
      footerRight={(
        <>
          <Button size="lg" onClick={onClose}>Cancel</Button>
          <Button size="lg" variant="primary" busy={saving} onClick={() => { if (changed.length > 0) void save(); else onClose(); }}>Save changes</Button>
        </>
      )}
    >
      <div className="flex flex-col gap-6">
        <div>
          <div className="h-8 flex items-center gap-2">
            <span className="text-[13.5px] font-medium text-foreground">Members</span>
            <span className="font-mono text-[11.5px] text-text-muted">{members.length}</span>
            <span className="flex-1" />
            <Button size="sm" onClick={() => setAdding(true)}><Plus aria-hidden className="w-3.5 h-3.5" />Add a member</Button>
          </div>
          <ul>
            {members.map(agent => <Member key={agent.id} agent={agent} available={available} change={changes[agent.id] ?? {}} onChange={change => setChanges(all => ({ ...all, [agent.id]: change }))} />)}
          </ul>
        </div>
        {later.length > 0 && (
          <p className="flex items-center gap-2.5 text-[14px] text-text-secondary">
            <span aria-hidden className="w-[7px] h-[7px] shrink-0 bg-status-waiting" />
            {listed(later.map(nameOf))} {later.length === 1 ? 'changes once it is' : 'change once they are'} free.
          </p>
        )}
        {refused.length > 0 && <div role="alert" className="text-[13.5px] text-danger [overflow-wrap:anywhere]">{refused.map(text => <p key={text}>{text}</p>)}</div>}
      </div>
    </DialogShell>
  );
}
