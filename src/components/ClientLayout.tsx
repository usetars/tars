'use client';

import { useStore } from '@/store';
import { useEffect, useState, useCallback } from 'react';
import { usePathname } from 'next/navigation';
import NewShell from '@/components/NewShell/NewShell';
import { useOpenPageFromMain } from '@/hooks/useOpenPageFromMain';
import { followUpdates } from '@/hooks/useUpdateFlow';
import { Splash } from '@/components/Splash';
import { followErrorReportsSetting } from '@/lib/error-reports';

const VAULT_READ_DOCS_KEY = 'vault-read-docs';
/** Kept in sync with the pre-hydration script in app/layout.tsx. */
const THEME_KEY = 'tars-theme';

function loadVaultReadDocs(): Set<string> {
  try {
    const stored = localStorage.getItem(VAULT_READ_DOCS_KEY);
    if (stored) return new Set(JSON.parse(stored));
    return new Set();
  } catch {
    return new Set();
  }
}

export default function ClientLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  // Tray panel is a standalone Electron popup - render without sidebar/chrome
  if (pathname?.startsWith('/tray-panel')) {
    return <>{children}</>;
  }

  return <ClientLayoutInner>{children}</ClientLayoutInner>;
}

function ClientLayoutInner({ children }: { children: React.ReactNode }) {
  // The setup assistant has the whole window (3.0.0, frames 1.19 to 1.86): no sidebar, the rest of the layout kept.
  const bare = usePathname()?.startsWith('/setup');
  const { darkMode, setDarkMode, setVaultUnreadCount } = useStore();

  // The splash belongs to the first paint, so it renders on both sides of
  // hydration. It used to be gated on a sessionStorage flag read inside this
  // initializer, and that is why nobody ever saw it: the initializer wrote the
  // flag during the hydration render, the splash node it returned had no match
  // in the prerendered HTML, hydration failed (React #418), and the client
  // re-render React falls back to re-ran the initializer, read the flag it had
  // just written, and returned false. The splash mounted, marked itself shown,
  // and was thrown away before a single frame of it painted. Starting at true
  // on both sides removes the mismatch and the need for the flag; only a real
  // document load reaches here, since client-side navigation keeps this layout
  // mounted.
  const [showSplash, setShowSplash] = useState(true);
  const dismissSplash = useCallback(() => setShowSplash(false), []);

  // An update of Tars, followed for the sidebar's line and Settings' row.
  useEffect(() => followUpdates(), []);

  // Error reports, the window's half: started only if Settings has them on
  // (src/lib/error-reports.ts); the switch starts them itself when turned on.
  useEffect(() => { void followErrorReportsSetting(window.electronAPI); }, []);

  // The page the main process opens: the macOS menu's Settings... (Cmd+comma),
  // and only a route the hook knows (src/hooks/useOpenPageFromMain.ts).
  useOpenPageFromMain();

  // Initialize dark mode from localStorage on mount. Dark is the launch
  // default: only an explicit 'light' pref moves off it. The old
  // 'dorothy-dark-mode' key is deliberately not migrated - it carries the
  // previous brand, and a stale 'false' in it used to open the app light.
  useEffect(() => {
    if (localStorage.getItem(THEME_KEY) === 'light') setDarkMode(false);
  }, [setDarkMode]);

  // Sync dark class on <html> and persist to localStorage
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem(THEME_KEY, darkMode ? 'dark' : 'light');
  }, [darkMode]);

  // Global vault unread badge: listen for new documents even when VaultView is not mounted
  useEffect(() => {
    if (typeof window === 'undefined' || !window.electronAPI?.vault) return;

    // Compute initial unread count on app start
    const initUnread = async () => {
      try {
        const result = await window.electronAPI!.vault!.listDocuments();
        if (result?.documents) {
          const readIds = loadVaultReadDocs();
          // If localStorage key doesn't exist yet (first ever load), don't show badges
          if (localStorage.getItem(VAULT_READ_DOCS_KEY) === null) return;
          const unread = result.documents.filter((d: { id: string }) => !readIds.has(d.id)).length;
          setVaultUnreadCount(unread);
        }
      } catch {
        // Ignore
      }
    };
    initUnread();

    // Listen for real-time document creation - increment unread
    const unsub = window.electronAPI!.vault!.onDocumentCreated(() => {
      setVaultUnreadCount(useStore.getState().vaultUnreadCount + 1);
    });

    return unsub;
  }, [setVaultUnreadCount]);

  return (
    <div className="app-shell min-h-screen bg-bg-primary relative">
      {showSplash && <Splash onDone={dismissSplash} />}
      {/* The shell, the only one since 3.0.0 (JeanBrasse, 26/11): the frames `Shell · <page>` and
          `Shell · <page> card`. The classic shell went with its switch. */}
      {bare ? children : <NewShell>{children}</NewShell>}
    </div>
  );
}
