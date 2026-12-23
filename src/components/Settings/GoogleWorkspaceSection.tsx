'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { SettingsRow } from './SettingsRow';
import { Toggle } from '@/components/ui/Toggle';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui';
import type { StatusTone } from '@/components/ui';
import { SectionState } from './IntegrationParts';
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

export const GoogleWorkspaceSection = ({ appSettings, onSaveAppSettings }: GoogleWorkspaceSectionProps) => {
  const [gwsPath, setGwsPath] = useState<string>('');
  const [gcloudPath, setGcloudPath] = useState<string>('');
  const [detecting, setDetecting] = useState(true);
  const [authStatus, setAuthStatus] = useState<AuthStatus | null>(null);
  const [, setCheckingAuth] = useState(false);
  const [, setMcpConfigured] = useState(false);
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

  const handleAuthSetupAndLogin = () => {
    setInstallType('auth-login');
    setInstallTitle('Google Workspace Auth Login');
    setInstallCommand(`${gwsCommandWithPath('auth setup')} && ${gwsCommandWithPath('auth login')}`);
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

  const toolsReady = !!gwsPath && !!gcloudPath;
  // The first step not done is the one with the orange button: one main action at a time.
  const next = detecting ? null : !toolsReady ? 1 : !authenticated ? 2 : !appSettings.gwsEnabled ? 3 : null;

  const tone: StatusTone = appSettings.gwsEnabled && authenticated ? 'running' : authenticated && authStatus && !authStatus.tokenValid ? 'error' : 'idle';
  const line = detecting
    ? 'looking for the Google tools'
    : authenticated && authStatus && !authStatus.tokenValid
      ? `sign-in expired · ${authStatus.user || 'your account'}`
      : appSettings.gwsEnabled && authenticated
      ? `on · ${authStatus?.user || 'your account'}`
      : authenticated ? `off · ${authStatus?.user || 'your account'}` : 'not connected';

  // Frames c4 4.09 and 4.10: the state on top, then a row for each thing to do, one label each and nothing under it. The
  // tools' row shows until they are installed; the first sign-in sets up Google's side first (gws auth setup).
  const signIn = authenticated ? handleAuthLogin : handleAuthSetupAndLogin;
  return (
    <>
      <SectionState tone={tone}>{line}</SectionState>

      {!detecting && !toolsReady && (
        <SettingsRow
          label="Google tools"
          control={
            <Button size="sm" variant={next === 1 ? 'primary' : 'secondary'} onClick={!gwsPath ? handleInstallCli : handleInstallGcloud}>
              <Download className="w-3.5 h-3.5" />Install
            </Button>
          }
        />
      )}
      <SettingsRow
        label="Google account"
        control={
          <Button
            size="sm"
            variant={next === 2 ? 'primary' : 'secondary'}
            onClick={signIn}
            disabled={!toolsReady}
            disabledReason={toolsReady ? undefined : 'Install the Google tools first.'}
          >
            {authenticated ? 'Switch account' : 'Sign in with Google'}
          </Button>
        }
      />
      <SettingsRow
        label="Agents can use it"
        control={<Toggle enabled={appSettings.gwsEnabled} label="Agents can use Google Workspace" onChange={handleToggleEnabled} disabled={settingUpMcp || (!authenticated && !appSettings.gwsEnabled)} />}
      />
      <SettingsRow
        label="Tars skills for Google"
        control={<Button size="sm" onClick={handleInstallSkills}><Download className="w-3.5 h-3.5" />{gwsSkills.length > 0 ? 'Install more' : 'Install'}</Button>}
      />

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
