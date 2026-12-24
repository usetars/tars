'use client';

import { useCallback, useEffect, useState } from 'react';
import { ENDPOINT_HARNESSES } from '@/components/NewChatModal/EndpointFields';
import type { AppSettings } from '@/components/Settings/types';
import { MAX_ACCOUNTS } from '@/lib/claude-accounts';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import { versionNumber } from '@/lib/cli-version';
import { cliById } from '@/lib/clis';
import { ipcReason } from '@/lib/ipc-error';
import { KEY_PROVIDERS } from '@/lib/key-providers';
import { computeProviderAvailability, getProviderDef } from '@/lib/providers';
import { secretIsSet } from '@/lib/secret-settings';
import {
  hermesFacts, keysFacts, ollamaFacts, PROGRAMS, programState, signInFacts,
  type ProgramFacts, type ProgramId, type ProgramState,
} from '@/lib/setup-programs';
import { nothingToRun, oneOf, startingOn, type Runs } from '@/lib/starting-cli';
import type { AgentProvider, ClaudeAccountState, CliKeyState, HermesSessionState, ProgramSignIn } from '@/types/electron';
import { useClaudeAccounts } from './useClaudeAccounts';
import { useCliVersions } from './useCliVersions';
import { useEndpoints } from './useEndpoints';
import { useShownClis } from './useShownClis';

/** The accounts of a program that has them: any program may, and its page then lists them. */
export interface ProgramAccounts {
  rows: Array<{ id: string; name: string; signedIn: boolean | null; use: string }>;
  /** Another can be added, or why not. Absent: this build has one alone. */
  another?: true | string;
}

/** The key of a program that takes one from Tars. */
export interface ProgramKey {
  name: string;
  state: CliKeyState;
  /** What stopped it, or null. */
  save: (patch: { key?: string; envVar?: string }) => Promise<string | null>;
}

export interface KeyProvider {
  id: string;
  name: string;
  /** What reaches it. */
  how: string;
  set: boolean;
  /** Absent: it has no key of its own to give here. */
  save?: (key: string) => Promise<string | null>;
}

type Switch = 'openRouterEnabled' | 'deepSeekEnabled' | 'moonshotEnabled' | 'zhipuEnabled' | 'minimaxEnabled' | 'veniceEnabled' | 'ollamaCloudEnabled';

/** The providers in the frames' order (1.58): the field of the key each has, and its switch in the settings. */
const PROVIDERS: ReadonlyArray<{ id: string; key?: string; on?: Switch; alone?: true }> = [
  { id: 'openrouter', key: 'openRouterApiKey', on: 'openRouterEnabled', alone: true },
  { id: 'deepseek', key: 'deepSeekApiKey', on: 'deepSeekEnabled' },
  { id: 'moonshot', key: 'moonshotApiKey', on: 'moonshotEnabled' },
  { id: 'zhipu', key: 'zhipuApiKey', on: 'zhipuEnabled' },
  { id: 'minimax', key: 'minimaxApiKey', on: 'minimaxEnabled' },
  { id: 'qwen' }, { id: 'mimo' }, { id: 'nvidia' }, { id: 'nous-portal' },
  { id: 'venice', key: 'veniceApiKey', on: 'veniceEnabled', alone: true },
  { id: 'ollama-cloud', key: 'ollamaCloudApiKey', on: 'ollamaCloudEnabled', alone: true },
];

/** The programs named to who has a server of models and nothing to use it: they speak to any such server. */
const FOR_A_SERVER = ['kilo', 'opencode', 'qwen-code'] as const;

const COMMANDS = PROGRAMS.flatMap(p => p.command ? [p.command] : []);

/** The commands the detection does not look for, each asked its version once; null while it is asked. */
function useCommands() {
  const [found, setFound] = useState<Record<string, { version: string | null } | false>>({});
  useEffect(() => {
    let live = true;
    for (const binary of COMMANDS) {
      Promise.resolve(window.electronAPI?.shell?.version(binary)).then(
        r => { if (live) setFound(all => ({ ...all, [binary]: r?.success ? { version: versionNumber(r.output) } : false })); },
        () => { if (live) setFound(all => ({ ...all, [binary]: false })); },
      );
    }
    return () => { live = false; };
  }, []);
  return (binary: string) => {
    const is = found[binary];
    return { installed: is === undefined ? null : !!is, version: is ? is.version : null };
  };
}

/** Each program's sign-in, as main says it: now, then at each change. null: main says none. */
function useSignIns(): Partial<Record<ProgramId, ProgramSignIn>> | null {
  const [known, setKnown] = useState<Partial<Record<ProgramId, ProgramSignIn>> | null>({});
  useEffect(() => {
    const api = window.electronAPI?.programs;
    let live = true;
    const off = api?.onChanged(p => setKnown(all => all && { ...all, [p.id]: p }));
    Promise.resolve(api?.signIns()).then(
      // What came while the list was on its way is newer than it.
      list => { if (live) setKnown(all => list ? { ...Object.fromEntries(list.map(p => [p.id, p])), ...all } : null); },
      err => { console.error('setup: the sign-ins were not read', err); if (live) setKnown(null); },
    );
    return () => { live = false; off?.(); };
  }, []);
  return known;
}

function useHermesSession(): HermesSessionState | null {
  const [session, setSession] = useState<HermesSessionState | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.hermes;
    if (!api?.sessionState) return;
    let live = true;
    api.sessionState().then(s => { if (live) setSession(s); }, () => { /* Not read: what the command says decides. */ });
    const off = api.onSessionState?.(s => setSession(s));
    return () => { live = false; off?.(); };
  }, []);
  return session;
}

function useOllama(): { reachable: boolean; models?: string[] } | null {
  const [is, setIs] = useState<{ reachable: boolean; models?: string[] } | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve(window.electronAPI?.ollama?.test()).then(
      r => { if (live) setIs({ reachable: !!r?.reachable, models: r?.models?.filter(m => !/embed/i.test(m)) }); },
      () => { if (live) setIs({ reachable: false }); },
    );
    return () => { live = false; };
  }, []);
  return is;
}

/** How long a program that does not answer holds back what a new agent opens on. */
const STARTING_WAIT_MS = 10_000;

function useTimeUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setUp(true), STARTING_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  return up;
}

const useOf = (a: ClaudeAccountState) => [
  a.fiveHour && `5h ${Math.round(a.fiveHour.usedPercentage)}%`, a.sevenDay && `week ${Math.round(a.sevenDay.usedPercentage)}%`,
].filter(Boolean).join(' · ');

/**
 * What this computer has of each program of the assistant's Agents step, in the one shape of lib/setup-programs.ts. Where
 * each fact comes from is said here and nowhere else: a source that starts to answer for one more program (its sign-in, its
 * accounts, an install under way) is added here, and its row and its page follow.
 */
export function useSetupPrograms() {
  const { versions } = useCliVersions();
  const { keys, readKeys, agents } = useShownClis();
  const { view } = useClaudeAccounts();
  const { endpoints, harnesses } = useEndpoints();
  const command = useCommands();
  const signIns = useSignIns();
  const session = useHermesSession();
  const ollama = useOllama();
  const timeUp = useTimeUp();
  const [settings, setSettings] = useState<Partial<AppSettings> | null>(null);
  const readSettings = useCallback(async () => {
    try {
      setSettings((await window.electronAPI?.appSettings?.get() ?? null) as unknown as Partial<AppSettings> | null);
    } catch (err) {
      console.error('setup: the settings were not read', err);
    }
  }, []);
  useEffect(() => { void readSettings(); }, [readSettings]);
  // Read after hydration, as the bridge is.
  const [accountsOffered, setAccountsOffered] = useState(false);
  useEffect(() => setAccountsOffered(settingsSectionOffered('claude-accounts')), []);

  // Which program has accounts Tars can read, and what they say: the only one to answer today is Claude Code's.
  const claudeAccounts = view?.accounts ?? [];
  const accounts: Partial<Record<ProgramId, ProgramAccounts>> = {
    claude: {
      rows: claudeAccounts.map(a => ({ id: a.id, name: a.label, signedIn: a.signedIn, use: useOf(a) })),
      another: !accountsOffered ? undefined : claudeAccounts.length >= MAX_ACCOUNTS ? `${MAX_ACCOUNTS} accounts at most` : true,
    },
  };

  const keyOf = (id: ProgramId) => keys?.find(k => k.id === cliById(id)?.keyId);
  const cliFacts = (id: ProgramId): ProgramFacts => {
    const is = versions[id];
    const found = !is || is.loading ? null : !!is.path;
    return { found, version: is?.version ?? null, ...(signIns ? signInFacts(signIns[id]) : { connected: null }) };
  };
  const claude = cliFacts('claude').found;
  const has = (id: string) => !!versions[id]?.path;

  // A provider's key; and a server of one's own, approved, with a program here that runs on it.
  const own = PROVIDERS.filter(p => p.key && p.on && settings?.[p.on] && secretIsSet(settings, p.key));
  const named = own.map(p => getProviderDef(p.id)?.label ?? p.id);
  const servers = (endpoints ?? []).filter(e => e.approved && e.models.length > 0);
  // One that failed its tool calls on a server here is not offered there, by main either.
  const onServer = [...new Set<AgentProvider>([...ENDPOINT_HARNESSES, 'claude'])].filter(id => !harnesses.some(h => h.harness === id && h.toolCalls === 'failed'));
  const server = servers.length > 0 && onServer.some(has);
  const looked = onServer.every(id => { const is = versions[id]; return !!is && !is.loading; });
  const needs = servers.length > 0 && !server && looked ? FOR_A_SERVER.filter(id => onServer.includes(id)).map(id => getProviderDef(id)?.label ?? id) : [];

  const factsOf = (id: ProgramId): ProgramFacts => {
    const asked = PROGRAMS.find(p => p.id === id)?.command;
    if (id === 'hermes') return hermesFacts({ ...command('hermes'), session: session?.session ?? 'none', sessionVersion: session?.version });
    if (id === 'ollama') return ollamaFacts({ ...command('ollama'), running: ollama && ollama.reachable, claude, models: ollama?.models?.length });
    if (id === 'keys') return keysFacts({ named, server, claude, needs: needs.length ? `needs ${oneOf(needs)}` : undefined });
    if (asked) { const { installed, version } = command(asked); return { found: installed, version, connected: null }; }
    return cliFacts(id);
  };
  const facts = Object.fromEntries(PROGRAMS.map(p => [p.id, factsOf(p.id)])) as Record<ProgramId, ProgramFacts>;
  const states = Object.fromEntries(PROGRAMS.map(p => [p.id, programState(facts[p.id])])) as Record<ProgramId, ProgramState>;

  // What each of them starts on, for the ones that are not a program of their own.
  const pulled = ollama?.models ?? [];
  const usual = getProviderDef('ollama')?.defaultModel ?? '';
  const ollamaModel = pulled.find(m => m === usual || m.startsWith(`${usual}:`)) ?? pulled[0];
  const reached = computeProviderAvailability(null, settings);
  const runs: Runs = {
    ollama: ollamaModel ? [{ provider: 'ollama', model: ollamaModel }] : [],
    keys: [
      // Its own key first, then what OpenRouter's reaches.
      ...(claude ? [...own.map(p => p.id), ...KEY_PROVIDERS.map(p => p.id).filter(id => reached[id] && !own.some(p => p.id === id))] : [])
        .map(id => ({ provider: id as AgentProvider, model: getProviderDef(id)?.defaultModel })),
      ...servers.flatMap(e => onServer.filter(has).map(id => ({ provider: id, endpointId: e.id, model: e.models[0] }))),
    ],
  };
  // The keys and the servers say "none" until they are read.
  const keysRead = settings !== null && endpoints !== null && claude !== null;
  const found = startingOn(keysRead ? states : { ...states, keys: { kind: 'checking' } }, runs, agents, !timeUp);
  const starting = { ...found, lack: nothingToRun(states, found, needs.length ? { name: servers[0].name, needs } : null) };

  const programKey = (id: ProgramId): ProgramKey | undefined => {
    const state = keyOf(id);
    if (!state) return undefined;
    return {
      name: cliById(id)?.name ?? id,
      state,
      save: async patch => {
        try {
          const r = await window.electronAPI?.cliKeys?.set(state.id, patch);
          if (!r?.success) return `Not saved: ${r?.error || 'Tars could not save it.'}`;
          await readKeys();
          return null;
        } catch (err) {
          return `Not saved: ${ipcReason(err, 'Tars could not save it.')}`;
        }
      },
    };
  };

  const providers: KeyProvider[] = [
    ...PROVIDERS.map(({ id, key, on, alone }): KeyProvider => ({
      id,
      name: getProviderDef(id)?.label ?? id,
      how: !key ? "through OpenRouter's key" : alone ? 'its own key' : "its key, or OpenRouter's",
      set: own.some(p => p.id === id),
      save: key && on ? async value => {
        try {
          const kept = await window.electronAPI?.secrets?.set(key, value);
          if (!kept?.success) return `Not saved: ${kept?.error || 'Tars could not save it.'}`;
          const updates: Partial<AppSettings> = {};
          updates[on] = true;
          const turned = await window.electronAPI?.appSettings?.save(updates);
          if (!turned?.success) return `Not saved: ${turned?.error || 'Tars could not save it.'}`;
          return null;
        } catch (err) {
          return `Not saved: ${ipcReason(err, 'Tars could not save it.')}`;
        } finally {
          await readSettings();
        }
      } : undefined,
    })),
    { id: 'custom', name: 'Custom', how: 'a base URL, a model, a key', set: server },
  ];

  return { facts, states, starting, accounts, programKey, providers, keysSet: named.length + (server ? 1 : 0) };
}
