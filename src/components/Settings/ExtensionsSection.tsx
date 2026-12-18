'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui';
import { useElectronSkills } from '@/hooks/useElectron';
import { SkillsSection, skillAgents } from './SkillsSection';
import { McpSection } from './McpSection';
import type { ToolServerEditing } from './McpSection';

export type ExtensionsTab = 'skills' | 'tools';
export type { ToolServerEditing };

/**
 * Settings > Extensions (design/settings-1812/c6-extensions.pen): one page, two tabs, « Skills & plugins » and
 * « Tool servers ». The page owns `tab` and `editing` so its header can carry the tab's one action and, while a tool
 * server form is open, the form's title (extensionsHeading, ExtensionsHeaderAction).
 */
export function ExtensionsSection({
  tab,
  onTabChange,
  editing,
  onEditingChange,
}: {
  tab: ExtensionsTab;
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

  // The tabs go while a form is open: the header says which form, and its crumb leads back.
  const showTabs = !(tab === 'tools' && editing);

  return (
    <div data-extensions-tab={tab} className="flex flex-col gap-[18px]">
      {showTabs && (
        <div role="tablist" aria-label="Extensions" className="flex gap-0">
          {([['skills', 'Skills & plugins', skillCount], ['tools', 'Tool servers', toolCount]] as const).map(([id, label, count]) => (
            <Button
              key={id}
              role="tab"
              aria-selected={tab === id}
              active={tab === id}
              onClick={() => onTabChange(id)}
              className="-ml-px first:ml-0"
            >
              {label}
              {count !== null && <span className="font-mono text-[11px] text-muted-foreground">{count}</span>}
            </Button>
          ))}
        </div>
      )}
      {tab === 'skills' ? (
        <SkillsSection agents={agents} isLoading={isLoading} />
      ) : (
        <McpSection editing={editing} onEditingChange={onEditingChange} onCountChange={onCountChange} />
      )}
    </div>
  );
}

/** The page title, and the crumb back to the list, for the state the Extensions page is in (frames 6.06, 6.07). */
export function extensionsHeading(tab: ExtensionsTab, editing: ToolServerEditing | null): { title: string; crumb?: string } {
  if (tab !== 'tools' || !editing) return { title: 'Extensions' };
  return { title: editing.mode === 'add' ? 'Add a tool server' : editing.name, crumb: 'Extensions · Tool servers' };
}

/** The header's one action: « Browse and install » on Skills & plugins, « Add a tool server » on Tool servers. */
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
  if (editing) return null;
  return (
    <Button variant="primary" onClick={onAdd}>
      <Plus className="w-3.5 h-3.5" />
      Add a tool server
    </Button>
  );
}
