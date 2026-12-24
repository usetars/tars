'use client';

import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { lastPathPart } from '@/lib/display-path';

import type { NewChatModalProps } from './types';
import type { AgentCharacter, AgentProvider, TeamTemplateMember } from '@/types/electron';
import type { AgentPermissionMode, TeamPermissionMode } from '@/types/agent';
import { computeProviderAvailability, getProviderDef } from '@/lib/providers';
import { useElectronAgents } from '@/hooks/useElectron';
import { useElectronTeamTemplates } from '@/hooks/useElectronTeamTemplates';
import { StartingReader } from '@/components/StartingReader';
import { modeOnServer, onStartingRun, onStartingTeam, type Starting } from '@/lib/starting-cli';
import { newAgentDraft } from '@/lib/new-agent-draft';
import { useSkillInstall } from './hooks/useSkillInstall';
import { Button, DialogShell, SegmentedControl, StatusSquare } from '@/components/ui';
import type { SegmentedOption, StatusTone } from '@/components/ui';
import { AgentPanel } from './AgentPanel';
import { TeamPanel } from './TeamPanel';
import SkillInstallTerminal from './SkillInstallTerminal';
import { StartingLack } from './StartingLack';
import { blankMember } from './team-defaults';
import { canSubmitAgent, canSubmitTeam, deployButtonLabel, deployedMemberName } from './logic';
import type { CreationMode } from './types';
import { ReplaceOrchestratorDialog } from './ReplaceOrchestratorDialog';
import type { PendingReplace } from './ReplaceOrchestratorDialog';
import { modeForProvider } from '@/lib/plan-mode';
import { ipcReason } from '@/lib/ipc-error';
import { useEndpoints } from '@/hooks/useEndpoints';
import { runsOnEndpoints } from './EndpointFields';
import type { EndpointChoice } from './EndpointFields';
import { deployOutcome, setupLines } from '@/lib/first-run';
import { ClaudeAccountLoginModal } from '@/components/Settings/ClaudeAccountLoginModal';

const MODE_OPTIONS: SegmentedOption<CreationMode>[] = [
  { value: 'agent', label: 'One agent' },
  { value: 'team', label: 'A team' },
];

/**
 * What an agent is called when the NAME field is left empty. One source for
 * both the field's placeholder and the name actually saved, so the two can
 * never drift apart. It was the character's word (`Robot on tars`) while there
 * was a character to show; the mark beside the field is drawn from this name.
 */
function generatedAgentName(projectPath: string): string {
  const projectName = lastPathPart(projectPath) || 'project';
  return `Agent on ${projectName}`;
}

/**
 * New agent / new team, one modal.
 *
 * The old wizard spent four steps - Project, Model, Tools, Task - getting a
 * folder, a CLI, and a sentence out of the user, which made the common case
 * cost as much as the rare one. This is that same information on one screen,
 * with everything else (skills, effort, permissions, worktree, orchestrator,
 * CLI override) folded into a single Options row that reads out its own
 * contents. A team is the same screen with the header switch flipped: the
 * member table replaces the single set of tiles, and deploying one agent per
 * row replaces the three dialogs (`DeployTeamDialog` plus its inline
 * save/edit/delete team affairs) that used to be the only way to do it.
 */
export default function NewChatModal({
  open,
  onClose,
  onSubmit,
  onUpdate,
  onTeamDeployed,
  editAgent,
  projects,
  onBrowseFolder,
  // `installedSkills` is still accepted (all three call sites pass it) but
  // unused: the picker now reads `allInstalledSkills` plus the per-provider
  // map fetched below, same as before this rewrite.
  allInstalledSkills = [],
  onRefreshSkills,
  initialProjectPath,
  initialOrchestrator,
  initialMode,
  teamOnly,
  setup,
  onMembers,
  // `initialStep`, `onManageTemplates` and `existingSuperAgent` are still
  // accepted by the props type but no longer read - see types.ts for why each
  // one lost its home in the one-screen redesign.
}: NewChatModalProps) {
  const isEditMode = !!editAgent;
  const [mode, setMode] = useState<CreationMode>(initialMode || 'agent');

  /* ── shared: project, availability ───────────────────────────────── */
  const [projectPath, setProjectPath] = useState<string>(initialProjectPath || '');
  const [favoriteProjects, setFavoriteProjects] = useState<string[]>([]);
  const [hiddenProjects, setHiddenProjects] = useState<string[]>([]);
  const [defaultProjectPath, setDefaultProjectPath] = useState<string>('');
  const [installedProviders, setInstalledProviders] = useState<Record<string, boolean>>({ claude: true, codex: true, gemini: true, grok: true });

  /* ── agent mode ───────────────────────────────────────────────────── */
  const [provider, setProvider] = useState<AgentProvider>('claude');
  const [model, setModel] = useState<string>('default');
  const [cliPath, setCliPath] = useState('');
  // What a new agent opens on here (lib/starting-cli.ts), decided once per opening; null until it is looked for.
  const [starting, setStarting] = useState<Starting | null>(null);
  // While something is missing it is read on: a sign-in ends it.
  const readStarting = useCallback((next: Starting) => setStarting(prev => prev && !prev.pending && !prev.lack ? prev : next), []);
  const startingRun = starting?.run ?? null;
  // What it runs is picked here before the answer comes: the pick stands.
  const pick = useCallback(() => setStarting(prev => prev?.pending ? { pending: false, run: null } : prev), []);
  // Kept in the agent's data and carried through an edit, but drawn nowhere:
  // an agent is shown by the mark its name draws.
  const [character, setCharacter] = useState<AgentCharacter>('robot');
  // Edited through the NAME field the frame draws at the top of the panel.
  // Left empty it falls back to the generated `Agent on <project>` below,
  // which is also what the field shows as its placeholder.
  const [agentName, setAgentName] = useState('');
  const skipNextSkillsClear = useRef(false);

  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [installedSkillsByProvider, setInstalledSkillsByProvider] = useState<Record<string, string[]>>({});

  const [prompt, setPrompt] = useState('');
  // Why the main process refused the last save of an agent's settings, or its creation; the dialog stays open with what was chosen.
  const [saveRefusal, setSaveRefusal] = useState<string | null>(null);
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>('auto');
  const [effort, setEffort] = useState<'low' | 'medium' | 'high' | 'xhigh' | 'max'>('medium');
  const [isOrchestrator, setIsOrchestrator] = useState(false);
  const [agentOptionsOpen, setAgentOptionsOpen] = useState(false);
  // A save that gives the orchestrator role to an agent while another agent of
  // the same project holds it is asked first (ReplaceOrchestratorDialog), and
  // the answer goes ahead with the save it interrupted.
  const [pendingReplace, setPendingReplace] = useState<PendingReplace | null>(null);
  // The model server an open harness runs on (its traces flag kept as loaded: no switch here); why a save would be refused.
  const [endpointChoice, setEndpointChoice] = useState<EndpointChoice>({ endpointId: null, traces: false });
  const [endpointBlocked, setEndpointBlocked] = useState<string | null>(null);
  const { endpoints, harnesses } = useEndpoints();

  const handleRefreshSkills = useCallback(() => {
    onRefreshSkills?.();
    window.electronAPI?.skill?.listInstalledAll().then((byProvider) => {
      if (byProvider) setInstalledSkillsByProvider(byProvider);
    });
  }, [onRefreshSkills]);
  const skillInstall = useSkillInstall(handleRefreshSkills);

  // The skills this agent can actually reach: what the provider has on disk,
  // plus anything already selected (edit mode can carry a skill the provider
  // no longer reports).
  const availableSkills = useMemo(() => {
    const byName = new Map<string, string>();
    for (const name of installedSkillsByProvider[provider] ?? []) byName.set(name.toLowerCase(), name);
    for (const s of allInstalledSkills) if (!byName.has(s.name.toLowerCase())) byName.set(s.name.toLowerCase(), s.name);
    for (const name of selectedSkills) if (!byName.has(name.toLowerCase())) byName.set(name.toLowerCase(), name);
    return [...byName.values()].sort((a, b) => a.localeCompare(b));
  }, [installedSkillsByProvider, provider, allInstalledSkills, selectedSkills]);

  // The one-line description under each skill's name in the picker - lost if
  // this isn't carried alongside the bare name list above, since
  // `installedSkillsByProvider` only ever reports names.
  const skillDescriptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of allInstalledSkills) if (s.description) map.set(s.name.toLowerCase(), s.description);
    return map;
  }, [allInstalledSkills]);

  /* ── team mode ────────────────────────────────────────────────────── */
  const { agents: existingAgents } = useElectronAgents();
  const { teams } = useElectronTeamTemplates();
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const [editedMembers, setEditedMembers] = useState<TeamTemplateMember[]>([]);
  const [selectedMemberIdx, setSelectedMemberIdx] = useState<Set<number>>(new Set());
  const [teamBrief, setTeamBrief] = useState('');
  const [teamOptionsOpen, setTeamOptionsOpen] = useState(false);
  const [teamPermissionOverride, setTeamPermissionOverride] = useState<TeamPermissionMode>('auto');
  const [startOnDeploy, setStartOnDeploy] = useState(true);
  const [deploying, setDeploying] = useState(false);
  const [deployErrors, setDeployErrors] = useState<string[]>([]);
  // Main's words for a member not made, in the tooltip of its short line.
  const [deployReason, setDeployReason] = useState<string | null>(null);
  // The deploy's answer: its tone, its way on (a plain folder, a signed-out Claude), and whether the team is made.
  const [deployTone, setDeployTone] = useState<StatusTone>('error');
  const [deployOffer, setDeployOffer] = useState<'repository' | 'signed-out' | null>(null);
  const [deployed, setDeployed] = useState(false);
  const [signingIn, setSigningIn] = useState(false);

  const rosterOnRun = useRef(false);
  // Loading a preset replaces the working roster with a fresh copy of its
  // members - editing them here never writes back to the saved team.
  const loadTeam = useCallback((id: string) => {
    setSelectedTeamId(id);
    const team = teams.find(t => t.id === id);
    const members = team ? onStartingTeam(team, startingRun).members.map(m => ({ ...m })) : [];
    rosterOnRun.current = !!startingRun;
    setEditedMembers(members);
    setSelectedMemberIdx(new Set(members.map((_, i) => i)));
    setTeamPermissionOverride(members[0]?.permissionMode ?? 'auto');
  }, [teams, startingRun]);
  // The roster shown before the answer came moves to it: its members still as the built-in has them.
  useEffect(() => {
    if (!startingRun || rosterOnRun.current || !teams.find(t => t.id === selectedTeamId)?.builtin) return;
    rosterOnRun.current = true;
    setEditedMembers(prev => prev.map(m => m.provider === 'claude' && !m.model ? onStartingRun(m, startingRun) : m));
  }, [startingRun, teams, selectedTeamId]);

  // Whether the team's folder is a git repository, as `git branch` answers for it: a member's worktree needs one.
  const [plainFolder, setPlainFolder] = useState(false);
  useEffect(() => {
    setPlainFolder(false);
    if (mode !== 'team' || !projectPath) return;
    let live = true;
    void window.electronAPI?.shell?.branch(projectPath)
      .then(r => { if (live) setPlainFolder(!(r?.success && r.output?.trim())); })
      .catch(() => { if (live) setPlainFolder(true); });
    return () => { live = false; };
  }, [mode, projectPath]);

  // The team half opens with a roster already in view rather than an empty
  // table waiting for a pick - one team exists on every install (the built-in
  // full project team), so there is always something to default to.
  useEffect(() => {
    if (mode === 'team' && !selectedTeamId && teams.length > 0) loadTeam(teams[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, teams]);

  const patchMember = useCallback((i: number, patch: Partial<TeamTemplateMember>) => {
    setEditedMembers(prev => prev.map((m, idx) => idx === i ? { ...m, ...patch } : m));
  }, []);
  const toggleMemberSelected = useCallback((i: number) => {
    setSelectedMemberIdx(prev => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i); else next.add(i);
      return next;
    });
  }, []);
  const removeMember = useCallback((i: number) => {
    setEditedMembers(prev => prev.filter((_, idx) => idx !== i));
    setSelectedMemberIdx(prev => new Set(Array.from(prev).filter(x => x !== i).map(x => (x > i ? x - 1 : x))));
  }, []);
  const addMember = useCallback(() => {
    setEditedMembers(prev => {
      const next = [...prev, blankMember(prev.length, startingRun ?? { provider: prev.at(-1)?.provider ?? 'claude' })];
      setSelectedMemberIdx(sel => new Set([...sel, next.length - 1]));
      return next;
    });
  }, [startingRun]);
  const applyPermissionOverride = useCallback((mode: TeamPermissionMode) => {
    setTeamPermissionOverride(mode);
    setEditedMembers(prev => prev.map(m => ({ ...m, permissionMode: mode })));
  }, []);

  /* ── reset / prepopulate on open ─────────────────────────────────── */
  useEffect(() => {
    if (!open) { setStarting(null); return; }
    // Same guard as the model catalogue's in ProviderAndModel: the answers
    // below are asynchronous, and one belonging to a previous opening must not
    // land in this one.
    let cancelled = false;
    setMode(isEditMode ? 'agent' : (initialMode || 'agent'));
    setSaveRefusal(null);

    if (editAgent) {
      setProjectPath(editAgent.projectPath);
      setSelectedSkills(editAgent.skills || []);
      setPrompt(editAgent.savedPrompt || '');
      setModel(editAgent.model || 'default');
      setCharacter(editAgent.character || 'robot');
      setAgentName(editAgent.name || '');
      setPermissionMode(editAgent.permissionMode ?? (editAgent.skipPermissions ? 'auto' : 'normal'));
      setEffort(editAgent.effort || 'medium');
      if ((editAgent.provider || 'claude') !== provider) skipNextSkillsClear.current = true;
      setProvider(editAgent.provider || 'claude');
      setIsOrchestrator(editAgent.role === 'orchestrator');
      setCliPath(editAgent.cliPath || '');
      setEndpointChoice({ endpointId: editAgent.endpointId ?? null, traces: editAgent.traces === true });
    } else {
      const draft = newAgentDraft.read(!!initialOrchestrator);
      setProjectPath(initialProjectPath || draft?.projectPath || '');
      setSelectedSkills([]);
      setPrompt(draft?.prompt ?? '');
      setPermissionMode('auto');
      setEffort('medium');
      setProvider('claude');
      setModel('default');
      setCliPath('');
      setEndpointChoice({ endpointId: null, traces: false });

      if (initialOrchestrator) {
        setCharacter('wizard');
        setAgentName(draft?.name ?? 'Orchestrator');
        setPermissionMode('bypass');
        setIsOrchestrator(true);
      } else {
        setCharacter('robot');
        setAgentName(draft?.name ?? '');
        setIsOrchestrator(false);
      }
      if (draft) setTeamBrief(draft.brief);
      if (draft?.team) {
        const { id, members, selected } = draft.team;
        setSelectedTeamId(id);
        setEditedMembers(members);
        setSelectedMemberIdx(new Set(selected));
        setTeamPermissionOverride(members[0]?.permissionMode ?? 'auto');
        // It moves to what can run by now, as a roster shown before the answer does.
        rosterOnRun.current = false;
      }
    }
    setAgentOptionsOpen(false);
    setTeamOptionsOpen(false);
    setDeployErrors([]);
    setPendingReplace(null);

    window.electronAPI?.appSettings?.get().then((settings) => {
      if (cancelled) return;
      if (Array.isArray(settings?.favoriteProjects)) setFavoriteProjects(settings.favoriteProjects);
      if (Array.isArray(settings?.hiddenProjects)) setHiddenProjects(settings.hiddenProjects);
      if (settings?.defaultProjectPath) {
        const fallback = settings.defaultProjectPath;
        setDefaultProjectPath(fallback);
        // Only fills a field still empty. The main process is usually busy, so
        // this answer often arrives after the user has already picked a folder,
        // and writing it unconditionally put the whole team back to work in the
        // pre-selected project instead of the chosen one.
        if (!initialProjectPath && !editAgent) setProjectPath(prev => prev || fallback);
      }
    });

    Promise.all([
      window.electronAPI?.cliPaths?.detect(),
      window.electronAPI?.appSettings?.get(),
      window.electronAPI?.ollama?.test(),
    ]).then(([paths, settings, ollama]) => {
      if (cancelled) return;
      setInstalledProviders(computeProviderAvailability(
        paths as Record<string, string | undefined> | undefined,
        settings,
        ollama?.reachable,
      ));
    });

    window.electronAPI?.skill?.listInstalledAll().then((byProvider) => {
      if (cancelled) return;
      if (byProvider) setInstalledSkillsByProvider(byProvider);
    });

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialProjectPath, editAgent, initialOrchestrator, initialMode]);

  // A new agent opens on it.
  useEffect(() => {
    if (!open || isEditMode || !startingRun) return;
    const { provider: on, model: its, endpointId } = startingRun;
    // A server of models is offered here to the programs that run on one (EndpointFields).
    if (endpointId && !runsOnEndpoints(on)) return;
    setProvider(on);
    setModel(its ?? getProviderDef(on)?.defaultModel ?? 'default');
    setEndpointChoice({ endpointId: endpointId ?? null, traces: false });
    setPermissionMode(mode => modeOnServer(modeForProvider(mode, on), on, endpointId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, startingRun, initialProjectPath, editAgent, initialOrchestrator, initialMode]);

  // Clear selected skills when the USER changes provider - not when edit-mode
  // prepopulation does (that would wipe the agent's saved skills on open).
  const previousProvider = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousProvider.current;
    previousProvider.current = provider;
    if (previous === null) return;
    if (skipNextSkillsClear.current) { skipNextSkillsClear.current = false; return; }
    setSelectedSkills([]);
  }, [provider]);

  const toggleSkill = useCallback((skillName: string) => {
    setSelectedSkills((prev) => prev.includes(skillName) ? prev.filter((s) => s !== skillName) : [...prev, skillName]);
  }, []);

  /* ── one orchestrator per project ────────────────────────────────── */
  // The other orchestrator of the project an agent is saved into, read from the
  // main process at the moment of saving rather than from this dialog's copy of
  // the fleet: a role can change hands elsewhere, and nothing pushes it here.
  const currentOrchestrator = useCallback(async (inProject: string, selfId?: string) => {
    const fleet = (await window.electronAPI?.agent?.list()) ?? existingAgents;
    return fleet.find(a => a.projectPath === inProject && a.role === 'orchestrator' && a.id !== selfId) ?? null;
  }, [existingAgents]);

  /* ── submit: one agent ───────────────────────────────────────────── */
  const [isSubmitting, setIsSubmitting] = useState(false);
  const commitAgent = useCallback(async () => {
    const agentCharacter = character;
    const finalName = agentName.trim() || generatedAgentName(projectPath);

    setIsSubmitting(true);
    try {
      if (isEditMode && editAgent && onUpdate) {
        setSaveRefusal(null);
        const result = await onUpdate(editAgent.id, {
          projectPath,
          skills: selectedSkills,
          permissionMode,
          effort: effort || undefined,
          name: finalName,
          character: agentCharacter,
          model: (model && model !== 'default') ? model : null,
          provider,
          savedPrompt: prompt.trim() || null,
          role: isOrchestrator ? 'orchestrator' : 'worker',
          cliPath: cliPath || null,
          endpointId: runsOnEndpoints(provider) ? endpointChoice.endpointId : null,
          traces: endpointChoice.traces,
        });
        if (result === false) return;
        if (result && typeof result === 'object' && 'error' in result) {
          setSaveRefusal(result.error);
          return;
        }
        onClose();
        return;
      }

      const finalPrompt = prompt.trim()
        || (selectedSkills.length > 0 ? `Use the following skills: ${selectedSkills.join(', ')}` : '');

      setSaveRefusal(null);
      const result = await onSubmit(projectPath, selectedSkills, finalPrompt, model, undefined, agentCharacter, finalName, undefined, permissionMode, provider, undefined, undefined, effort, isOrchestrator ? 'orchestrator' : 'worker', cliPath || undefined,
        { endpointId: runsOnEndpoints(provider) ? endpointChoice.endpointId : null, traces: endpointChoice.traces });
      if (result === false) return;
      if (result && typeof result === 'object' && 'error' in result) {
        setSaveRefusal(result.error);
        return;
      }

      newAgentDraft.drop();
      setProjectPath('');
      setSelectedSkills([]);
      setPrompt('');
      setCharacter('robot');
      setAgentName('');
      setPermissionMode('auto');
      setEffort('medium');
      setProvider('claude');
      setModel('default');
      setCliPath('');
      setEndpointChoice({ endpointId: null, traces: false });
      setAgentOptionsOpen(false);
    } finally {
      setIsSubmitting(false);
    }
  }, [projectPath, prompt, selectedSkills, model, permissionMode, effort, provider, cliPath, agentName, character, onSubmit, isEditMode, editAgent, onUpdate, onClose, isOrchestrator, endpointChoice]);

  // Switching the toggle on, creating with it on and moving an orchestrator into
  // another project all end here: the project is the one the dialog now names.
  const handleSubmitAgent = useCallback(async () => {
    if (!canSubmitAgent({ projectPath, useWorktree: false, branchName: '' }) || endpointBlocked) return;
    if (isOrchestrator) {
      // Busy while it looks, as it is while it saves: a second click in
      // between would otherwise save twice.
      setIsSubmitting(true);
      let holder: Awaited<ReturnType<typeof currentOrchestrator>>;
      try {
        holder = await currentOrchestrator(projectPath, editAgent?.id);
      } finally {
        setIsSubmitting(false);
      }
      if (holder) {
        setPendingReplace({
          kind: isEditMode ? 'edit' : 'create',
          holder: holder.name || holder.id,
          newcomer: agentName.trim() || generatedAgentName(projectPath),
          project: lastPathPart(projectPath) || projectPath,
        });
        return;
      }
    }
    await commitAgent();
  }, [projectPath, isOrchestrator, currentOrchestrator, editAgent, isEditMode, agentName, commitAgent, endpointBlocked]);

  /* ── submit: a team ──────────────────────────────────────────────── */
  const selectedMembers = useMemo(
    () => editedMembers.filter((_, i) => selectedMemberIdx.has(i)),
    [editedMembers, selectedMemberIdx],
  );
  // The first run's AGENTS.md preview follows the team this Deploy would deploy.
  useEffect(() => {
    if (open && mode === 'team') onMembers?.(selectedMembers);
  }, [open, mode, selectedMembers, onMembers]);

  // The whole team in one call (PR 584's teams.deploy): every member made or none, the orchestrator last and started
  // after its team, each member's role saved by main. The answer says what the window shows (src/lib/first-run.ts).
  const commitTeam = useCallback(async (opts?: { signedOutOk?: boolean }) => {
    const deploy = window.electronAPI?.teams?.deploy;
    if (!deploy) return;
    setDeploying(true);
    setDeployErrors([]);
    setDeployReason(null);
    setDeployOffer(null);
    let answer: Awaited<ReturnType<typeof deploy>>;
    try {
      // A folder that is not a git repository: the team is deployed in the folder itself, its members asking for no
      // worktree, said nowhere (the owner's rule, no git word in the agent form). Found only by main's answer: once
      // more, in the folder itself, without a word.
      const send = (plain: boolean) => deploy({
        projectPath,
        members: plain ? selectedMembers.map(m => ({ ...m, worktreeBranch: undefined })) : selectedMembers,
        brief: teamBrief.trim() || undefined, startOnDeploy, signedOutOk: opts?.signedOutOk, setup,
      });
      answer = await send(plainFolder);
      if (!answer.success && answer.code === 'not-a-repository' && !plainFolder) {
        setPlainFolder(true);
        answer = await send(true);
      }
    } catch (err) {
      setDeploying(false);
      setDeployTone('error');
      setDeployErrors([ipcReason(err, 'The team could not be deployed.')]);
      return;
    }
    setDeploying(false);
    const outcome = deployOutcome(answer, { brief: teamBrief, lead: selectedMembers.find(m => m.role === 'orchestrator')?.name });
    // A step of the first run's setup list that did not hold, in main's words; it never stops the deploy itself.
    const missed = setupLines(answer.setup).filter(l => l.tone === 'error').map(l => l.text);
    if (answer.success) {
      newAgentDraft.drop();
      if (answer.agentIds.length > 0) onTeamDeployed?.(answer.agentIds);
      // Said before it closes: what it skipped or did not start.
      if (outcome.lines.length === 0 && missed.length === 0) { onClose(); return; }
      setDeployed(true);
    }
    setDeployOffer(outcome.offer);
    setDeployTone(answer.success && missed.length ? 'waiting' : outcome.tone);
    setDeployReason(outcome.reason ?? null);
    setDeployErrors(outcome.reason ? outcome.lines : [...missed, ...outcome.lines]);
  }, [projectPath, plainFolder, selectedMembers, teamBrief, startOnDeploy, onTeamDeployed, onClose, setup]);

  // A team with an orchestrator member, deployed into a project that already
  // has one, takes the role from it. Not when that member is the orchestrator
  // already there: the deploy skips a member deployed before, so nothing
  // changes hands.
  const handleDeployTeam = useCallback(async () => {
    if (!canSubmitTeam({ projectPath, selectedCount: selectedMembers.length })) return;
    const lead = selectedMembers.find(m => m.role === 'orchestrator');
    if (lead) {
      const projectName = lastPathPart(projectPath) || 'project';
      const leadName = deployedMemberName(lead.name, projectPath);
      setDeploying(true);
      let holder: Awaited<ReturnType<typeof currentOrchestrator>>;
      try {
        holder = await currentOrchestrator(projectPath);
      } finally {
        setDeploying(false);
      }
      if (holder && holder.name !== leadName) {
        setPendingReplace({ kind: 'team', holder: holder.name || holder.id, newcomer: leadName, project: projectName });
        return;
      }
    }
    await commitTeam();
  }, [projectPath, selectedMembers, currentOrchestrator, commitTeam]);

  const confirmReplace = useCallback(async () => {
    const pending = pendingReplace;
    setPendingReplace(null);
    if (!pending) return;
    if (pending.kind === 'team') await commitTeam();
    else await commitAgent();
  }, [pendingReplace, commitTeam, commitAgent]);

  // Closed by the user, it leaves nothing for the next one.
  const close = isEditMode ? onClose : () => { newAgentDraft.drop(); onClose(); };
  const leaveForPrograms = () => {
    newAgentDraft.keep({
      orchestrator: !!initialOrchestrator, name: agentName, prompt, projectPath, brief: teamBrief,
      team: selectedTeamId ? { id: selectedTeamId, members: editedMembers, selected: [...selectedMemberIdx] } : null,
    });
    onClose();
  };

  // Nothing here can run an agent, but for a CLI named by its path: what is missing, in place of a refusal.
  const lack = !isEditMode && !(mode === 'agent' && cliPath) ? starting?.lack ?? null : null;
  const canStartAgent = canSubmitAgent({ projectPath, useWorktree: false, branchName: '' }) && !endpointBlocked && !lack && (isEditMode || !starting?.pending);
  const canDeployTeam = canSubmitTeam({ projectPath, selectedCount: selectedMembers.length }) && !deploying && !deployed && !lack && !starting?.pending;

  if (!open) return null;

  const width = mode === 'team' ? 920 : 760;

  return (
    <>
      {!isEditMode && <StartingReader onRead={readStarting} />}
      <DialogShell
        // Both dialogs close on Escape through the window. While the question
        // is open, Escape answers it and leaves this one as it was.
        onClose={pendingReplace ? () => setPendingReplace(null) : close}
        width={width}
        title={isEditMode ? 'Edit agent' : mode === 'team' ? 'New team' : 'New agent'}
        subtitle={isEditMode
          ? 'Everything about this agent, on one screen.'
          // No git word in the agent form (the owner, Q4): a team says nothing under its title.
          : mode === 'team'
            ? undefined
            : 'A folder, a CLI, and what you want done.'}
        headerRight={!isEditMode && !teamOnly && (
          <SegmentedControl size="md" ariaLabel="Creation mode" options={MODE_OPTIONS} value={mode} onChange={setMode} />
        )}
        className="[&_button:not(:disabled)]:cursor-pointer"
        footerLeft={
          isEditMode
            ? saveRefusal && (
              // One short word, main's reason in its tooltip (frame `Overlay · Edit agent · not saved`).
              <p role="alert" className="text-xs text-status-error" title={saveRefusal.trim()}>
                Not saved
              </p>
            )
            : lack
              ? <StartingLack lack={lack} onLeave={leaveForPrograms} />
            : mode === 'team'
              ? undefined
              // A create main refused, a worktree git could not make say: the dialog stays open with what was chosen.
              // Frame: `Overlay · New agent · not created`.
              : saveRefusal
                ? (
                  // One short word, main's reason in its tooltip (frame `Overlay · New agent · not created`).
                  <p role="alert" className="text-xs text-status-error" title={saveRefusal.trim()}>
                    Not created
                  </p>
                )
                : <span className="text-xs text-muted-foreground">It starts as soon as you create it.</span>
        }
        footerRight={
          <>
            <Button variant="ghost" onClick={close}>Cancel</Button>
            {mode === 'team' && !isEditMode ? (
              <Button variant="primary" onClick={handleDeployTeam} disabled={!canDeployTeam} busy={deploying} busyLabel="Deploying">
                {deployButtonLabel(selectedMembers.length)}
              </Button>
            ) : (
              <Button variant="primary" onClick={handleSubmitAgent} disabled={!canStartAgent} busy={isSubmitting} busyLabel={isEditMode ? 'Saving' : 'Creating'}>
                {isEditMode ? 'Save changes' : 'Create and start'}
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-5">
          {deployErrors.length > 0 && (deployTone === 'error' ? (
            <div data-deploy-answer="error" className="border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-xs text-danger space-y-0.5">
              {deployErrors.map((e, i) => <p key={i} title={deployReason ?? undefined}>{e}</p>)}
            </div>
          ) : (
            // What the deploy says that is no failure (frame `First run (2.0.7) · states`, its row `deploy answers`).
            <div data-deploy-answer={deployTone} className="flex flex-col gap-2 px-3.5 py-3 border border-border bg-card">
              {deployErrors.map((e, i) => (
                <p key={i} className={`flex items-start gap-2 text-xs ${i === 0 ? 'text-foreground' : 'text-text-muted pl-4'}`}>
                  {i === 0 && <span className="mt-[5px]"><StatusSquare tone={deployTone} /></span>}
                  {e}
                </p>
              ))}
              {deployOffer === 'signed-out' && (
                <div className="flex items-center gap-1.5">
                  <Button size="sm" className="font-mono lowercase" onClick={() => setSigningIn(true)}>sign in</Button>
                  <Button size="sm" className="font-mono lowercase" disabled={deploying} onClick={() => { void commitTeam({ signedOutOk: true }); }}>deploy anyway</Button>
                </div>
              )}
            </div>
          ))}
          {signingIn && <ClaudeAccountLoginModal accountId="default" onClose={() => setSigningIn(false)} />}

          {mode === 'agent' || isEditMode ? (
            <AgentPanel
              name={agentName}
              onNameChange={setAgentName}
              namePlaceholder={generatedAgentName(projectPath)}
              projects={projects}
              projectPath={projectPath}
              onSelectProject={setProjectPath}
              onBrowseFolder={onBrowseFolder}
              favoriteProjects={favoriteProjects}
              hiddenProjects={hiddenProjects}
              defaultProjectPath={defaultProjectPath}
              provider={provider}
              ownProvider={editAgent?.provider}
              onProviderChange={(next) => {
                pick();
                setProvider(next);
                // Only the five open harnesses run on an endpoint: another provider runs on its own account.
                if (!runsOnEndpoints(next)) setEndpointChoice({ endpointId: null, traces: false });
                // Plan runs on Claude Code only: another CLI keeps manual (frame: Permissions · plan mode · states).
                setPermissionMode(mode => modeForProvider(mode, next));
              }}
              model={model}
              onModelChange={next => { pick(); setModel(next); }}
              installedProviders={installedProviders}
              prompt={prompt}
              onPromptChange={setPrompt}
              optionsOpen={agentOptionsOpen}
              onToggleOptions={() => setAgentOptionsOpen(v => !v)}
              skills={availableSkills}
              skillDescriptions={skillDescriptions}
              selectedSkills={selectedSkills}
              onToggleSkill={toggleSkill}
              effort={effort}
              onEffortChange={setEffort}
              permissionMode={permissionMode}
              onPermissionModeChange={setPermissionMode}
              isOrchestrator={isOrchestrator}
              onOrchestratorToggle={setIsOrchestrator}
              editing={isEditMode}
              cliPath={cliPath}
              onCliPathChange={setCliPath}
              endpointChoice={endpointChoice}
              onEndpointChoiceChange={setEndpointChoice}
              onEndpointBlocked={setEndpointBlocked}
              endpoints={endpoints}
              harnesses={harnesses}
            />
          ) : (
            <>
            <TeamPanel
              projects={projects}
              projectPath={projectPath}
              onSelectProject={setProjectPath}
              teams={teams}
              selectedTeamId={selectedTeamId}
              onSelectTeam={loadTeam}
              members={editedMembers}
              selected={selectedMemberIdx}
              onToggleSelect={toggleMemberSelected}
              onPatchMember={patchMember}
              onRemoveMember={removeMember}
              onAddMember={addMember}
              availability={installedProviders}
              brief={teamBrief}
              onBriefChange={setTeamBrief}
              optionsOpen={teamOptionsOpen}
              onToggleOptions={() => setTeamOptionsOpen(v => !v)}
              permissionOverride={teamPermissionOverride}
              onPermissionOverride={applyPermissionOverride}
              startOnDeploy={startOnDeploy}
              onToggleStartOnDeploy={() => setStartOnDeploy(v => !v)}
            />
            </>
          )}
        </div>
      </DialogShell>

      {pendingReplace && (
        <ReplaceOrchestratorDialog
          pending={pendingReplace}
          onCancel={() => setPendingReplace(null)}
          onReplace={confirmReplace}
        />
      )}

      {/* Skill installation terminal - its own overlay, lifted above the
          dialog's z-70 the same way the old wizard did. */}
      <div className="relative z-[80]">
        <SkillInstallTerminal
          show={skillInstall.showInstallTerminal}
          installingSkill={skillInstall.installingSkill}
          installComplete={skillInstall.installComplete}
          installExitCode={skillInstall.installExitCode}
          terminalRef={skillInstall.terminalRef}
          onClose={skillInstall.closeInstallTerminal}
        />
      </div>
    </>
  );
}
