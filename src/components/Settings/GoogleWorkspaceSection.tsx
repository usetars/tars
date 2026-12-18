'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import { Download } from 'lucide-react';
import { Button, StatusBadge, StatusSquare } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import { Advanced, SectionState } from './IntegrationParts';
import TerminalDialog from '@/components/TerminalDialog';
import type { AppSettings } from './types';

interface GoogleWorkspaceSectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void;
  onUpdateLocalSettings: (updates: Partial<AppSettings>) => void;
}

type ServiceAccess = 'none' | 'read' | 'write';

interface AuthStatus {
  authenticated: boolean;
  user: string | null;
  tokenValid: boolean;
  scopes: string[];
  authMethod: string;
  services: Record<string, ServiceAccess>;
}

// Names only. The per-service Google brand colours and lucide glyphs are gone:
// the scopes row is one mono line, not a grid of coloured tiles.
const SERVICE_LABELS: Record<string, string> = {
  gmail: 'gmail',
  drive: 'drive',
  sheets: 'sheets',
  calendar: 'calendar',
  docs: 'docs',
  slides: 'slides',
  tasks: 'tasks',
  chat: 'chat',
  people: 'people',
  forms: 'forms',
  keep: 'keep',
};

const SERVICE_COUNT = Object.keys(SERVICE_LABELS).length;

/** One numbered step: its number, its name, its state in its tone, and what to do. */
function Step({ n, label, tone, state, control }: { n: number; label: string; tone: StatusTone; state: string; control?: React.ReactNode }) {
  return (
    <div data-settings-row className="min-h-[57px] py-[11px] shrink-0 px-4 flex items-center gap-4">
      <span className="w-4 shrink-0 font-mono text-[11px] text-muted-foreground">{n}</span>
      <div className="min-w-0 flex-1">
        <p data-settings-label className="text-[12.5px] leading-tight text-foreground">{label}</p>
        <StatusBadge tone={tone} className="mt-1 font-mono text-[11px]"><StatusSquare tone={tone} />{state}</StatusBadge>
      </div>
      {control && <div className="flex items-center gap-2 shrink-0">{control}</div>}
    </div>
  );
}

export const GoogleWorkspaceSection = ({ appSettings, onSaveAppSettings }: GoogleWorkspaceSectionProps) => {
  const [gwsPath, setGwsPath] = useState<string>('');
  const [gcloudPath, setGcloudPath] = useState<string>('');
  const [detecting, setDetecting] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(false);
  const [mcpConfigured, setMcpConfigured] = useState(false);
  const [settingUpMcp, setSettingUpMcp] = useState(false);
  const [showInstallTerminal, setShowInstallTerminal] = useState(false);
  const [installCommand, setInstallCommand] = useState('');
  const [installTitle, setInstallTitle] = useState('');
  const [installType, setInstallType] = useState<'cli' | 'gcloud' | 'skills' | 'auth-setup' | 'auth-login'>('cli');
  const [gwsSkills, setGwsSkills] = useState<string[]>([]);

  // Stable ref so fetchSkills doesn't depend on onSaveAppSettings identity
  const onSaveRef = useRef(onSaveAppSettings);
  // Written in an effect, not during render: a ref assignment during render
  // is unsafe under concurrent rendering, and every reader of this one runs
  // after commit (a callback, a subscription), so the timing is the same.
  useEffect(() => {
    onSaveRef.current = onSaveAppSettings;
  }, [onSaveAppSettings]);

  const fetchSkills = useCallback(async () => {
    if (!window.electronAPI?.gws?.listSkills) return;
    try {
      const skills = await window.electronAPI.gws.listSkills();
      setGwsSkills(skills);
      if (skills.length > 0) {
        onSaveRef.current({ gwsSkillsInstalled: true });
      }
    } catch {
      setGwsSkills([]);
    }
  }, []);

  // `refresh` looks again rather than reading main's cached detection (#144):
  // after an install, the cache still says the CLI is not there.
  const detectAll = useCallback(async (refresh = false) => {
    setDetecting(true);
    try {
      // Use centralized CLI paths detection
      const paths = await window.electronAPI?.cliPaths?.detect(refresh ? { refresh: true } : undefined);
      if (paths) {
        setGwsPath(paths.gws || '');
        setGcloudPath(paths.gcloud || '');
      }
    } catch {
      setGwsPath('');
      setGcloudPath('');
    } finally {
      setDetecting(false);
    }
  }, []);

  const checkAuthStatus = useCallback(async () => {
    if (!window.electronAPI?.gws?.authStatus) return;
    setCheckingAuth(true);
    try {
      const status = await window.electronAPI.gws.authStatus();
      setAuthStatus(status);
    } catch {
      setAuthStatus(null);
    } finally {
      setCheckingAuth(false);
    }
  }, []);

  const fetchMcpStatus = useCallback(async () => {
    if (!window.electronAPI?.gws?.getMcpStatus) return;
    try {
      const result = await window.electronAPI.gws.getMcpStatus();
      setMcpConfigured(result.configured);
    } catch {
      setMcpConfigured(false);
    }
  }, []);

  useEffect(() => {
    detectAll();
    fetchMcpStatus();
    fetchSkills();
  }, [detectAll, fetchMcpStatus, fetchSkills]);

  useEffect(() => {
    if (gwsPath) {
      checkAuthStatus();
    }
  }, [gwsPath, checkAuthStatus]);

  // Build a command with gcloud's bin dir on PATH so gws can find it
  const gwsCommandWithPath = (args: string) => {
    const parts: string[] = [];
    // Prepend gcloud's directory to PATH if detected at a non-standard location
    if (gcloudPath) {
      const gcloudDir = gcloudPath.replace(/\/gcloud$/, '');
      parts.push(`export PATH="${gcloudDir}:$PATH"`);
    }
    // Use full gws path if detected
    const gws = gwsPath || 'gws';
    parts.push(`"${gws}" ${args}`);
    return parts.join(' && ');
  };

  const handleAuthSetup = () => {
    setInstallType('auth-setup');
    setInstallTitle('Google Workspace Auth Setup');
    setInstallCommand(gwsCommandWithPath('auth setup'));
    setShowInstallTerminal(true);
  };

  const handleAuthLogin = () => {
    setInstallType('auth-login');
    setInstallTitle('Google Workspace Auth Login');
    setInstallCommand(gwsCommandWithPath('auth login'));
    setShowInstallTerminal(true);
  };

  const handleInstallGcloud = () => {
    setInstallType('gcloud');
    setInstallTitle('Installing Google Cloud SDK');
    setInstallCommand('brew install google-cloud-sdk');
    setShowInstallTerminal(true);
  };

  const handleInstallCli = () => {
    setInstallType('cli');
    setInstallTitle('Installing gws CLI');
    setInstallCommand('npm install -g @googleworkspace/cli');
    setShowInstallTerminal(true);
  };

  const handleInstallSkills = () => {
    setInstallType('skills');
    setInstallTitle('Installing Agent Skills');
    setInstallCommand('npx skills add https://github.com/googleworkspace/cli');
    setShowInstallTerminal(true);
  };

  const handleInstallComplete = async () => {
    await detectAll(true);
    if (installType === 'skills') {
      await fetchSkills();
    }
    if (installType === 'auth-setup' || installType === 'auth-login') {
      await checkAuthStatus();
    }
  };

  const handleToggleEnabled = async () => {
    const newEnabled = !appSettings.gwsEnabled;
    onSaveAppSettings({ gwsEnabled: newEnabled });

    if (newEnabled) {
      setSettingUpMcp(true);
      try {
        if (window.electronAPI?.gws?.setup) {
          await window.electronAPI.gws.setup();
        }
        setMcpConfigured(true);
      } catch {
        // Ignore
      } finally {
        setSettingUpMcp(false);
      }
    } else {
      try {
        if (window.electronAPI?.gws?.remove) {
          await window.electronAPI.gws.remove();
        }
        setMcpConfigured(false);
      } catch {
        // Ignore
      }
    }
  };

  const authenticated = authStatus?.authenticated ?? false;

  // Every granted scope on one line: `gmail write · drive read`. What used to be
  // an eleven-tile grid with R/W badges is the Scopes row's description now.
  const grantedScopes = authStatus
    ? Object.entries(authStatus.services)
        .filter(([, access]) => access !== 'none')
        .map(([key, access]) => `${SERVICE_LABELS[key] ?? key} ${access}`)
    : [];

  const toolsReady = !!gwsPath && !!gcloudPath;
  // The first step not done is the one with the orange button: one main action at a time.
  const next = detecting ? null : !toolsReady ? 1 : !authenticated ? 2 : !appSettings.gwsEnabled ? 3 : null;
  const services = grantedScopes.length > 0
    ? grantedScopes.map(g => g.split(' ')[0]).join(' · ')
    : 'nothing granted yet';

  const tone: StatusTone = appSettings.gwsEnabled && authenticated ? 'running' : authenticated && authStatus && !authStatus.tokenValid ? 'error' : 'idle';
  const line = detecting
    ? 'looking for the Google tools'
    : appSettings.gwsEnabled && authenticated
      ? `on · ${authStatus?.user || 'your account'}`
      : authenticated ? `off · ${authStatus?.user || 'your account'}` : 'not connected';

  // Frames c4 4.09 and 4.10: numbered steps, each with its state, the scopes and the setup commands in Advanced.
  return (
    <>
      <SectionState tone={tone} allows="Your agents can read your mail and send mail in your name, and read and change your Calendar, Drive, Sheets and Docs, as far as your Google sign-in allows.">{line}</SectionState>

      <Step
        n={1}
        label="Google tools on this computer"
        tone={detecting ? 'idle' : toolsReady ? 'running' : 'idle'}
        state={detecting ? 'looking' : toolsReady ? 'installed' : !gwsPath ? 'not installed' : 'Google Cloud tools missing'}
        control={!detecting && !toolsReady && (
          <Button variant={next === 1 ? 'primary' : 'secondary'} onClick={!gwsPath ? handleInstallCli : handleInstallGcloud}>
            <Download className="w-3.5 h-3.5" />Install
          </Button>
        )}
      />
      <Step
        n={2}
        label="Your Google account"
        tone={authenticated ? (authStatus?.tokenValid ? 'running' : 'error') : 'idle'}
        state={!toolsReady ? 'after step 1' : checkingAuth ? 'checking' : authenticated
          ? `signed in · ${authStatus?.user || 'unknown account'}${authStatus?.tokenValid ? '' : ' · sign-in expired'}`
          : 'not signed in'}
        control={toolsReady && (authenticated ? (
          <Button size="sm" onClick={handleAuthLogin}>Switch account</Button>
        ) : (
          <Button variant={next === 2 ? 'primary' : 'secondary'} onClick={handleAuthLogin}>Sign in with Google</Button>
        ))}
      />
      <Step
        n={3}
        label="Agents can use it"
        tone={appSettings.gwsEnabled && mcpConfigured ? 'running' : 'idle'}
        state={settingUpMcp ? 'turning on' : !authenticated ? 'after step 2' : services}
        control={<Toggle enabled={appSettings.gwsEnabled} label="Agents can use Google Workspace" onChange={handleToggleEnabled} disabled={!authenticated && !appSettings.gwsEnabled} />}
      />
      <Step
        n={4}
        label="Tars skills for Google"
        tone={gwsSkills.length > 0 ? 'running' : 'idle'}
        state={gwsSkills.length > 0 ? `${gwsSkills.length} installed` : 'not installed'}
        control={<Button size="sm" onClick={handleInstallSkills}><Download className="w-3.5 h-3.5" />{gwsSkills.length > 0 ? 'Install more' : 'Install'}</Button>}
      />

      <Advanced>
        <SettingsRow
          label="What agents may use"
          description={grantedScopes.length > 0 ? grantedScopes.join(' · ') : 'nothing granted yet'}
          control={<span className="font-mono text-[11px] text-muted-foreground">{grantedScopes.length} of {SERVICE_COUNT}</span>}
        />
        <SettingsRow
          label="Google sign-in setup"
          description="Makes the Google Cloud project your sign-in needs, once."
          control={<Button size="sm" onClick={handleAuthSetup} disabled={!toolsReady}>Set up</Button>}
        />
        <SettingsRow
          label="Check the account again"
          control={<Button size="sm" onClick={checkAuthStatus} disabled={checkingAuth || !gwsPath}>{checkingAuth ? 'Checking' : 'Check'}</Button>}
        />
      </Advanced>

      {/* Install Dialog - reuses TerminalDialog in command mode */}
      <TerminalDialog
        open={showInstallTerminal}
        repo=""
        title={installTitle}
        command={installCommand}
        onClose={(success) => {
          setShowInstallTerminal(false);
          if (success) handleInstallComplete();
        }}
      />
    </>
  );
};
