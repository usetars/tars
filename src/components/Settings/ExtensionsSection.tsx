'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Plus } from 'lucide-react';
import { Button, SegmentedControl } from '@/components/ui';
import { useElectronSkills } from '@/hooks/useElectron';
import { SkillsSection, skillAgents } from './SkillsSection';
import { McpSection } from './McpSection';
import { SettingsCrumb } from './SettingsCrumb';
import type { ToolServerEditing } from './McpSection';

export type ExtensionsTab = 'skills' | 'tools' | 'memory';
export type { ToolServerEditing };

/**
 * Settings > Extensions (15.187 to 15.190 of design/b/settings.pen): « Skills & plugins » and « Tool servers », and
 * « Memory », a page of its own until 3.0.0. The page owns `tab` and `editing`, so that a link opens the right one.
 */
export function ExtensionsSection({
  tab,
  onTabChange,
  editing,
  onEditingChange,
  memory,
}: {
  tab: ExtensionsTab;
  /** The Memory block, which needs the page's settings. */
  memory: ReactNode;
  onTabChange: (tab: ExtensionsTab) => void;
  editing: ToolServerEditing | null;
  onEditingChange: (editing: ToolServerEditing | null) => void;
}) {
  const [toolCount, setToolCount] = useState<number | null>(null);
  const onCountChange = useCallback((n: number | null) => setToolCount(n), []);
  // The tab's count and the block's rows read the same list (the Design Reviewer's 1 on #958).
  const { installedSkillsByProvider, isLoading } = useElectronSkills();
  const agents = skillAgents(installedSkillsByProvider);
  const skillCount = isLoading && agents.length === 0 ? null : agents.reduce((n, a) => n + a.count, 0);

  // The tabs go while a form is open: the crumb says which form, and leads back.
  const showTabs = !(tab === 'tools' && editing);

  return (
    <div data-extensions-tab={tab} className="flex flex-col gap-[26px] max-[692px]:gap-5">
      {editing && !showTabs && (
        <SettingsCrumb
          tab="Tool servers"
          title={editing.mode === 'add' ? 'Add a tool server' : editing.name}
          onBack={() => onEditingChange(null)}
        />
      )}
      {showTabs && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl
            tabs
            size="md"
            ariaLabel="Extensions"
            value={tab}
            onChange={onTabChange}
            options={([['skills', 'Skills & plugins', skillCount], ['tools', 'Tool servers', toolCount], ['memory', 'Memory', null]] as const).map(([id, label, count]) => ({
              value: id,
              label: <>{label}{count !== null && <span className={`ml-2 font-mono text-[12px] ${tab === id ? '' : 'text-text-muted'}`}>{count}</span>}</>,
            }))}
          />
          <ExtensionsHeaderAction tab={tab} editing={editing} onAdd={() => onEditingChange({ mode: 'add' })} />
        </div>
      )}
      {tab === 'memory' ? memory : tab === 'skills' ? (
        <SkillsSection agents={agents} isLoading={isLoading} />
      ) : (
        <McpSection editing={editing} onEditingChange={onEditingChange} onCountChange={onCountChange} />
      )}
    </div>
  );
}

/** The tab's one action, at the right of the tabs: « Browse and install » on Skills & plugins, « Add a tool server » on Tool servers. */
export function ExtensionsHeaderAction({
  tab,
  editing,
  onAdd,
}: {
  tab: ExtensionsTab;
  editing: ToolServerEditing | null;
  onAdd: () => void;
}) {
  const router = useRouter();
  if (tab === 'skills') {
    return (
      <Button variant="primary" onClick={() => router.push('/skills')}>
        <ArrowUpRight className="w-3.5 h-3.5" />
        Browse and install
      </Button>
    );
  }
  if (tab !== 'tools' || editing) return null;
  return (
    <Button variant="primary" onClick={onAdd}>
      <Plus className="w-3.5 h-3.5" />
      Add a tool server
    </Button>
  );
}
