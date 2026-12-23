/**
 * Where a Tars update is: one state for the sidebar's line and Settings' row, moved by what main says and by what is
 * pressed (src/hooks/useUpdateFlow.ts). Nothing at all is `null`.
 */
export interface UpdateFlow {
  at: 'available' | 'downloading' | 'stopped' | 'ready' | 'restarting' | 'refused';
  version: string;
  /** What is downloaded, 0 to 100, kept where it stopped. */
  percent: number;
  /** Why it stopped, in words. */
  reason?: string;
  /** A release with no in-app download: the page to open instead. */
  downloadPage?: string;
  /** The release's own page, when main names it. */
  releasePage?: string;
}

export type UpdateEvent =
  | { type: 'offered'; version: string; downloadPage?: string; releasePage?: string }
  | { type: 'current' }
  | { type: 'start' }
  | { type: 'progress'; percent: number }
  | { type: 'downloaded' }
  | { type: 'stopped'; reason: string }
  | { type: 'restart' }
  | { type: 'refused' };

const whole = (percent: number) => Math.min(100, Math.max(0, Math.floor(percent) || 0));

export function nextUpdate(flow: UpdateFlow | null, event: UpdateEvent): UpdateFlow | null {
  if (event.type === 'offered') {
    // The check runs every half hour: the version already known says nothing new, and what is under way ends first.
    if (flow && (flow.version === event.version || flow.at === 'downloading' || flow.at === 'restarting')) return flow;
    const { version, downloadPage, releasePage } = event;
    return { at: 'available', version, percent: 0, ...(downloadPage && { downloadPage }), ...(releasePage && { releasePage }) };
  }
  if (!flow) return null;
  const { at } = flow;
  const rest = { ...flow, reason: undefined };
  switch (event.type) {
    case 'current':
      return at === 'available' || at === 'stopped' ? null : flow;
    case 'start':
      return at === 'available' || at === 'stopped' ? { ...rest, at: 'downloading', percent: 0 } : flow;
    case 'progress':
      return at === 'available' || at === 'downloading' ? { ...rest, at: 'downloading', percent: whole(event.percent) } : flow;
    case 'downloaded':
      return at === 'restarting' ? flow : { ...rest, at: 'ready', percent: 100 };
    case 'stopped':
      return at === 'downloading' ? { ...rest, at: 'stopped', reason: event.reason } : flow;
    case 'restart':
      return at === 'ready' || at === 'refused' ? { ...rest, at: 'restarting' } : flow;
    case 'refused':
      return at === 'restarting' ? { ...rest, at: 'refused' } : flow;
  }
}

const NETWORK = /net::ERR_(?!CERT)|ENOTFOUND|ETIMEDOUT|ECONN|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up/;

/** Why a download stopped, in words: what Electron rejects with carries its call's name, a code and at times a stack. */
export function updateReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (NETWORK.test(raw)) return 'github.com did not answer';
  if (raw.includes('ENOSPC')) return 'the disk is full';
  if (/checksum mismatch/i.test(raw)) return 'the file arrived damaged';
  const line = raw.replace(/^Error invoking remote method '[^']*': /, '').replace(/^\w*Error: /, '').split('\n')[0].trim();
  return line || 'the download failed';
}
