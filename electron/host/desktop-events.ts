import { BrowserWindow, Notification } from 'electron';
import { subscribe, type EngineEvent, type EngineNotification } from './events';

/**
 * The desktop app's side of what the engine announces: its windows and the system's notifications. The windows are
 * read at each event, so one closed hears nothing and one opened again hears the next. Called once, by main.ts;
 * returns what ends it.
 */
export function showEngineEvents(mainWindow: () => BrowserWindow | null): () => void {
  return subscribe((event) => {
    if (event.kind === 'notification') show(event, mainWindow);
    else send(event, mainWindow);
  });
}

function send({ channel, args, to }: Extract<EngineEvent, { kind: 'event' }>, mainWindow: () => BrowserWindow | null): void {
  if (to === 'main') {
    const win = mainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
    return;
  }
  // The main window and the tray panel.
  const windows = BrowserWindow.getAllWindows();
  if (channel === 'agent:status' || channel === 'agents:tick') {
    console.log(`[broadcast] ${channel} → ${windows.length} window(s)`);
  }
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  }
}

function show({ title, body, agentId, silent, opens }: EngineNotification, mainWindow: () => BrowserWindow | null): void {
  const notification = new Notification({ title, body, silent });
  if (opens !== false) notification.on('click', () => {
    const win = mainWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    if (agentId) win.webContents.send('agent:focus', { agentId });
  });
  notification.show();
}
