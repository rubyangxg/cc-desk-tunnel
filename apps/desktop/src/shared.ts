import { useSyncExternalStore } from 'react';
import type { Session } from '@cc-desk-tunnel/protocol';

// What all of this computer's connections have in common. Each connection is a window of its own with its own
// profile (see electron/connections.cjs); these values are also shared between the service workspaces
// kept alive in the same window.
// What all of this computer's connections have in common. Each connection is a window of its own with its own
// profile (see electron/connections.cjs); these values are also shared between the service workspaces
// kept alive in the same window.
export type Connection = {
  id: string;
  name: string;
  // Optional display helpers when a service publishes an identity.
  label?: string;
  identity?: import('@cc-desk-tunnel/protocol').ServiceIdentity;
};
export type ListedConnection = Connection & { current: boolean; open: boolean };

// A running session of a connection and the folder on this computer it works in.
export type Run = { id: string; folder: string };
// How many of this computer's sessions quitting the program ends: at work, or waiting for the plan quota to go on.
export type Ending = { working: number; waiting: number };
export type Shared = {
  projects?: unknown;
  prefs?: unknown;
  connections: Connection[];
  // What the other connections have running now, by their names.
  busy: { name: string; runs: Run[] }[];
};

const desktop = typeof window === 'undefined' ? undefined : window.desktop;
const boot = desktop?.boot;
const values: Shared = { connections: [], busy: [], ...boot?.shared };
const listeners = new Set<() => void>();
const changes = new Set<(key: keyof Shared, value: unknown) => void>();
function changed(key: keyof Shared, value: unknown) {
  for (const listener of listeners) listener();
  for (const listener of changes) listener(key, value);
}
desktop?.onSharedChanged((key, value) => {
  values[key] = value as never;
  changed(key, value);
});
function onShared(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
// Notify all mounted service workspaces, including changes from another desktop window.
export function onSharedChange<K extends keyof Shared>(key: K, take: (value: Shared[K]) => void) {
  const listener = (changed: keyof Shared, value: unknown) => {
    if (changed === key) take(value as Shared[K]);
  };
  changes.add(listener);
  return () => {
    changes.delete(listener);
  };
}
export const shared = <K extends keyof Shared>(key: K) => values[key];
export const useShared = <K extends keyof Shared>(key: K) =>
  useSyncExternalStore(onShared, () => values[key]);
export function saveShared(key: 'prefs' | 'projects', value: unknown) {
  if (JSON.stringify(values[key]) === JSON.stringify(value)) return;
  values[key] = value;
  changed(key, value);
  void desktop?.saveShared(key, value).catch(() => {});
}
// The first connection had these values to itself before they were shared, and brings them along.
export function shareOnce(key: 'prefs' | 'projects', value: unknown) {
  if (boot?.connection === '' && values[key] === undefined) saveShared(key, value);
}
// The connection's name, once there are several to tell apart.
export function useConnectionName() {
  const connections = useShared('connections');
  return connections.length > 1
    ? (connections.find((entry) => entry.id === boot?.connection)?.name ?? '')
    : '';
}

// Of the sessions of this computer, those that stop once it leaves the service. One open in a terminal is held by that
// terminal's own connection. Whether something else keeps the computer connected is not known here.
export function endedByLeaving(sessions: Session[]): Ending {
  const own = sessions.filter((session) => session.activeRun?.surface !== 'terminal');
  return {
    working: own.filter((session) => session.activeRun).length,
    waiting: own.filter((session) => !session.activeRun && session.usageLimit?.continues).length,
  };
}

// The same, counting the sessions personal keeps waiting for the quota inside their run (the account pool's
// `quotaWaits`) as waiting rather than at work.
export function endingOf(
  sessions: Session[],
  quotaWaits: readonly { sessionId: string }[],
): Ending {
  const waiting = new Set(quotaWaits.map((wait) => wait.sessionId));
  const own = sessions.filter(
    (session) => session.activeRun?.surface !== 'terminal' && waiting.has(session.id),
  );
  const ended = endedByLeaving(sessions.filter((session) => !own.includes(session)));
  return { working: ended.working, waiting: ended.waiting + own.length };
}
