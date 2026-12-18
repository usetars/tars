import { createContext, useContext } from 'react';
import type { SettingsSection } from './types';

/**
 * The block a link or a search last named, and how many times one was named, whether its page was just opened or was
 * already open. `seq` moves on every naming, so naming the same block a second time is seen again.
 */
export interface SettingsTarget { block: SettingsSection | null; seq: number }

export const SettingsTargetContext = createContext<SettingsTarget>({ block: null, seq: 0 });

/** The block the shell was last asked to show (page.tsx provides it). */
export const useSettingsTarget = () => useContext(SettingsTargetContext);
