import { emit } from '../host/events';

/**
 * Announce an event to every window of every client (the desktop app's are the main one and the tray panel).
 */
export function broadcastToAllWindows(channel: string, ...args: unknown[]): void {
  emit(channel, args, 'all');
}
