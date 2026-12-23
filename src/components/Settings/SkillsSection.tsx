'use client';

import { BrandSpinner } from '@/components/ui';
import { getProviderDef } from '@/lib/providers';
import { ExtensionsBlock, ExtensionsRow } from './ExtensionsBlock';
import { EmptyRows } from './EmptyRows';

/** The program's own name where the registry's label is the company's (the Settings lexicon of 18/12). */
const AGENT_NAMES: Record<string, string> = { claude: 'Claude Code' };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface SkillAgent {
  id: string;
  label: string;
  count: number;
}

/**
 * The coding agents that have skills, most first: the tab's count is their sum, the block lists them (one source, the
 * Design Reviewer's 1 on #958). The coding agents only (a program of their own: requiresCli), never the API providers,
 * which run Claude Code's program and so read its folders, nor Ollama, a model server. Only those with a skill.
 */
export function skillAgents(byProvider: Record<string, string[]>): SkillAgent[] {
  return Object.entries(byProvider)
    .map(([id, list]) => ({ id, def: getProviderDef(id), count: list.length }))
    .filter(a => a.def?.requiresCli && !a.def.retired && a.id !== 'ollama' && a.count > 0)
    .map(a => ({ id: a.id, label: AGENT_NAMES[a.id] ?? a.def?.label ?? a.id, count: a.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * Settings > Extensions > Skills & plugins (15.187 of design/b/settings.pen).
 *
 * A summary (the owner's answer to Q11, 18/12): how many skills each coding agent has. The app's Extensions page
 * lists, searches and installs them; the page header's « Browse and install » goes there. One label per row, no line
 * under it (the owner's rule of 18/12).
 */
export const SkillsSection = ({ agents, isLoading }: { agents: SkillAgent[]; isLoading: boolean }) => {
  return (
    <ExtensionsBlock id="skills" title="Installed">
      {isLoading && agents.length === 0 ? (
        <ExtensionsRow label="Reading your skills" right={<BrandSpinner size={26} label="Reading your skills" />} />
      ) : agents.length === 0 ? (
        <EmptyRows>No skill yet.</EmptyRows>
      ) : (
        agents.map(a => (
          <ExtensionsRow
            key={a.id}
            label={a.label}
            right={<span className="font-mono text-[12px] text-text-muted">{plural(a.count, 'skill')}</span>}
          />
        ))
      )}
    </ExtensionsBlock>
  );
};
