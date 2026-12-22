import { useEffect, useState } from 'react';
import type { MachineAlertsApi, MachineAlertsView } from '@/lib/machine-alerts';

/** The machine's alerts as main says them; null while it says none, or has no such channel. */
export function useMachineAlerts(): MachineAlertsView | null {
  const [view, setView] = useState<MachineAlertsView | null>(null);
  useEffect(() => {
    const api = (window.electronAPI as unknown as { machineAlerts?: MachineAlertsApi } | undefined)?.machineAlerts;
    if (!api) return;
    let live = true;
    let heard = false;
    const off = api.onChanged(next => { heard = true; setView(next); });
    // A change heard while the first answer was on its way is the later word.
    api.status().then(first => { if (live && !heard) setView(first); }, () => {});
    return () => { live = false; off(); };
  }, []);
  return view;
}
