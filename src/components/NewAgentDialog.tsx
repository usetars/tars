'use client';

import type { ComponentProps } from 'react';
import dynamic from 'next/dynamic';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { ipcReason } from '@/lib/ipc-error';

const NewChatModal = dynamic(() => import('@/components/NewChatModal'), { ssr: false });

/** The New agent dialog with what makes the agent, for whoever opens it over a page: Home and the search. */
export function NewAgentDialog({ projectPath, orchestrator, onClose }: {
  projectPath?: string;
  orchestrator?: boolean;
  onClose: () => void;
}) {
  const { createAgent, startAgent } = useElectronAgents();
  const { projects, openFolderDialog } = useElectronFS();

  const submit: ComponentProps<typeof NewChatModal>['onSubmit'] = async (path, skills, prompt, model, worktree, character, name, secondaryProjectPath, permissionMode, provider, localModel, obsidianVaultPaths, effort, role, cliPath, endpoint) => {
    try {
      const picked = provider !== 'local' && model && model !== 'default' ? model : undefined;
      const agent = await createAgent({ projectPath: path, skills, worktree, character, name, secondaryProjectPath, permissionMode, effort, provider, model: picked, localModel, obsidianVaultPaths, role, cliPath, endpointId: endpoint?.endpointId ?? undefined, traces: endpoint?.traces });
      if (prompt) await startAgent(agent.id, prompt, { model: picked, provider, localModel });
      onClose();
    } catch (error) {
      return { error: ipcReason(error, 'no reason was given') };
    }
  };

  return <NewChatModal open onClose={onClose} onSubmit={submit} projects={projects.map(p => ({ path: p.path, name: p.name }))} onBrowseFolder={openFolderDialog} initialProjectPath={projectPath} initialOrchestrator={orchestrator} />;
}
