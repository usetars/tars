import { create } from 'zustand';
import type { ReviewAsked } from '@/lib/review-repositories';

/**
 * The small amount of UI state that is genuinely global.
 *
 * This file used to be 436 lines: a full in-memory domain model - agents,
 * tasks, projects, skills, entities, chats, their CRUD actions and four
 * selectors - seeded with sample data ("E-Commerce Platform", "Dashboard
 * Analytics", eight invented skills). None of it was ever read. Every
 * `useStore()` call site in the app destructures from the members below,
 * and the real data comes from IPC hooks in `src/hooks/`, not from here.
 *
 * The sample data shipped in the bundle, which is the part worth avoiding: a
 * store seeded with fake projects is one wrong selector away from showing them
 * to a user.
 *
 * Keep this file small. State that belongs to one screen belongs in that
 * screen; state that comes from the main process belongs in a hook over IPC.
 */
interface UiState {
  /** Dark is the launch default; ClientLayout persists this to `tars-theme`. Settings, Preferences,
   *  Appearance sets it. */
  darkMode: boolean;
  /** Badge on the Vault nav row, kept live by a main-process event so it is
   *  correct even when VaultView is not mounted. */
  vaultUnreadCount: number;
  /** The Load window card's view, set by its head's switch and by what opens the card at Projects. */
  loadView: 'window' | 'projects';
  /** A page of More asked to open from outside the sidebar (a project page's Load agents card), or null for the card open
   *  to go: NewShell does it. */
  moreRequest: { page: string | null; at: number } | null;
  /** What Review was asked to open on (an agent's folder), until it has. */
  reviewAsked: ReviewAsked | null;

  setDarkMode: (dark: boolean) => void;
  setVaultUnreadCount: (count: number) => void;
  setLoadView: (view: 'window' | 'projects') => void;
  requestMore: (page: string | null) => void;
  /** Opens Review on a folder. */
  requestReview: (asked: ReviewAsked) => void;
  clearReviewAsked: () => void;
}

export const useStore = create<UiState>((set) => ({
  darkMode: true,
  vaultUnreadCount: 0,
  loadView: 'window',
  moreRequest: null,
  reviewAsked: null,

  setDarkMode: (dark) => set({ darkMode: dark }),
  setVaultUnreadCount: (count) => set({ vaultUnreadCount: count }),
  setLoadView: (view) => set({ loadView: view }),
  requestMore: (page) => set({ moreRequest: { page, at: Date.now() } }),
  requestReview: (asked) => set({ reviewAsked: asked, moreRequest: { page: 'review', at: Date.now() } }),
  clearReviewAsked: () => set({ reviewAsked: null }),
}));
