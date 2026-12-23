/**
 * What the engine announces (3.0.0, E1b): it says what happened and does not know who shows it.
 *
 * The desktop app subscribes (desktop-events.ts) and does what the engine used to do to its windows; a client with no
 * window subscribes the same way. Any number of them hear every event, once, in the order it was announced, before the
 * call that announced it returns: a request's answer never overtakes the event that came before it.
 *
 * Nothing is kept for a subscriber that comes later: like a window that opens, it reads the state first.
 */
export type EngineEvent =
  | {
    readonly kind: 'event';
    readonly channel: string;
    readonly args: readonly unknown[];
    /** 'main': for the main window alone, never the tray panel (a terminal's bytes). 'all': for every one of them. */
    readonly to: 'all' | 'main';
  }
  | ({ readonly kind: 'notification' } & EngineNotification);

/** What the user is told outside the window. */
export interface EngineNotification {
  readonly title: string;
  readonly body: string;
  /** The agent it is about, which its click opens. */
  readonly agentId?: string;
  /** Without the system's sound: Tars plays its own. */
  readonly silent: boolean;
  /** false when its click opens nothing; otherwise it opens Tars, on the agent when it names one. */
  readonly opens?: false;
}

/**
 * Called with each event, in turn. It must hand its work over at once: while it runs, the engine waits. What it returns
 * is never waited for. It changes nothing of what it is given, and copies what it keeps.
 */
export type EngineSubscriber = (event: EngineEvent) => void | Promise<void>;

interface Subscription {
  hear: EngineSubscriber;
  active: boolean;
  /** What it last failed on, said once until it works again: a terminal announces hundreds of events a second. */
  failing: Set<string>;
}

let subscriptions: Subscription[] = [];
const waiting: { event: EngineEvent; to: Subscription[] }[] = [];
let delivering = false;

/** Hears every event announced from now on, until the function returned is called. */
export function subscribe(hear: EngineSubscriber): () => void {
  const subscription: Subscription = { hear, active: true, failing: new Set() };
  subscriptions = [...subscriptions, subscription];
  return () => {
    subscription.active = false;
    subscriptions = subscriptions.filter(s => s !== subscription);
  };
}

export function emit(channel: string, args: readonly unknown[], to: 'all' | 'main'): void {
  announce({ kind: 'event', channel, args, to });
}

export function notify(notification: EngineNotification): void {
  announce({ kind: 'notification', ...notification });
}

function announce(event: EngineEvent): void {
  waiting.push({ event, to: subscriptions });
  // Announced by a subscriber while it handles another: it leaves after that one, so that all hear the same order.
  if (delivering) return;
  delivering = true;
  try {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      for (const subscription of next.to) if (subscription.active) deliver(subscription, next.event);
    }
  } finally {
    delivering = false;
  }
}

function deliver(subscription: Subscription, event: EngineEvent): void {
  // The channel, never what the event carries: a terminal's text is not for the log.
  const name = event.kind === 'event' ? event.channel : 'a notification';
  const failed = (err: unknown) => {
    if (subscription.failing.has(name)) return;
    subscription.failing.add(name);
    console.error(`[events] a subscriber failed on ${name}:`, err);
  };
  try {
    const done = subscription.hear(event);
    if (done) done.then(() => { subscription.failing.delete(name); }, failed);
    else subscription.failing.delete(name);
  } catch (err) {
    failed(err);
  }
}
