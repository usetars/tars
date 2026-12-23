'use client';

import { useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, SegmentedControl } from '@/components/ui';
import { tildePath } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { hasPlanMode, noPlanReason } from '@/lib/plan-mode';
import type { AgentPermissionMode } from '@/types/agent';
import type { AgentStatus } from '@/types/electron';

/** Skills in an agent's detail: what it may do without asking, what it was given, and the folder it works in. */
export function DetailSkills({ agent, onAdd, onChanged }: { agent: AgentStatus; onAdd: () => void; onChanged: () => void }) {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const mode: AgentPermissionMode = agent.permissionMode ?? (agent.skipPermissions ? 'auto' : 'normal');

  // The control moves with the agent's record alone, never before it: a refused change keeps showing the mode it runs in.
  const save = async (permissionMode: AgentPermissionMode) => {
    if (permissionMode === mode) return;
    setSaving(true);
    setProblem(null);
    try {
      const answer = await window.electronAPI?.agent?.update({ id: agent.id, permissionMode });
      if (answer?.success) onChanged();
      else setProblem(answer?.error || 'the app did not answer');
    } catch (error) {
      setProblem(ipcReason(error, 'the call failed'));
    }
    setSaving(false);
  };

  const option = (value: AgentPermissionMode, label: string) => ({ value, label, disabled: saving });
  const places = [
    ...(agent.branchName ? [['branch', agent.branchName, agent.branchName]] : []),
    ...(agent.worktreePath ? [['folder', tildePath(agent.worktreePath), agent.worktreePath]] : []),
  ];
  return (
    <div className="flex flex-col gap-6">
      <section aria-label="Permissions" className="flex flex-col gap-2.5">
        <h3 className="text-[14.5px] font-semibold text-foreground">Permissions</h3>
        <SegmentedControl<AgentPermissionMode>
          ariaLabel="Permissions"
          value={mode}
          onChange={value => void save(value)}
          options={[
            hasPlanMode(agent.provider) ? option('plan', 'Plan') : { value: 'plan', label: 'Plan', disabled: true, disabledReason: noPlanReason(agent.provider) },
            option('normal', 'Manual'), option('auto', 'Auto'), option('bypass', 'Bypass'),
          ]}
        />
        {problem && <p role="alert" className="text-[13px] text-text-secondary [overflow-wrap:anywhere]">Not saved: {problem.replace(/[.\s]+$/, '')}.</p>}
      </section>

      <section aria-label="Skills" className="flex flex-col gap-2.5">
        <div className="flex items-center gap-2.5 h-8">
          <h3 className="text-[14.5px] font-semibold text-foreground">Skills</h3>
          <span className="flex-1 font-mono text-[12px] text-text-muted">{agent.skills.length}</span>
          <Button size="sm" onClick={onAdd}><Plus aria-hidden className="w-3.5 h-3.5" />Add</Button>
        </div>
        {agent.skills.length > 0 && (
          <ul className="flex flex-wrap gap-1.5">
            {agent.skills.map(skill => <li key={skill} title={skill} className="max-w-full h-8 px-3.5 leading-[30px] truncate border border-border text-[13.5px] text-text-secondary">{skill}</li>)}
          </ul>
        )}
      </section>

      {places.length > 0 && (
        <section aria-label="Worktree" className="flex flex-col gap-1">
          <h3 className="pb-1 text-[14.5px] font-semibold text-foreground">Worktree</h3>
          <dl>
            {places.map(([word, said, whole]) => (
              <div key={word} className="flex items-center gap-3 h-8 font-mono text-[12.5px]">
                <dt className="w-[120px] shrink-0 text-text-muted">{word}</dt>
                <dd className="min-w-0 truncate text-foreground" title={whole}>{said}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </div>
  );
}
