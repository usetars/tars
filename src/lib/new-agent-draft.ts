import type { TeamTemplateMember } from '@/types/electron';

/** What was written in New agent or New team when "Your agents" was pressed: the next opening starts from it. */
export interface NewAgentDraft {
  /** Written in "Add an orchestrator": it goes back there, and nowhere else. */
  orchestrator: boolean;
  name: string;
  prompt: string;
  projectPath: string;
  brief: string;
  team: { id: string; members: TeamTemplateMember[]; selected: number[] } | null;
}

let kept: NewAgentDraft | null = null;

/** In this window's memory alone. Read as often as it is asked, until the form that shows it is closed or sent. */
export const newAgentDraft = {
  keep: (draft: NewAgentDraft) => { kept = draft; },
  read: (orchestrator: boolean) => kept?.orchestrator === orchestrator ? kept : null,
  drop: () => { kept = null; },
};
