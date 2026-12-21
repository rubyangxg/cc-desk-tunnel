import { useEffect, useMemo } from 'react';
import { profileKey } from './connections.ts';

// Unsent text is the user's work: it is kept per session and written to disk shortly after every edit,
// so switching sessions, closing the window or a crash does not lose it.
export type Drafts = Record<string, string>;
const storageKey = 'proxy-drafts';
const delay = 300;

function clean(value: unknown): Drafts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => {
      return typeof entry[1] === 'string' && entry[1] !== '';
    }),
  );
}
async function load(profileId: string): Promise<Drafts> {
  try {
    if (window.desktop) return clean(await window.desktop.loadDrafts(profileId));
    return clean(JSON.parse(localStorage.getItem(profileKey(storageKey, profileId)) ?? '{}'));
  } catch {
    return {};
  }
}
function store(drafts: Drafts, profileId: string) {
  if (window.desktop) void window.desktop.saveDrafts(drafts, profileId).catch(() => {});
  else localStorage.setItem(profileKey(storageKey, profileId), JSON.stringify(drafts));
}

// Keep drafts for the lifetime of this window. Only the composer subscribes: typing
// should not redraw a whole conversation, even when all its steps are open.
function createDrafts(profileId = 'default') {
  let drafts: Drafts = {};
  let loaded = false;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const get = (id: string) => drafts[id] ?? '';
  const flush = () => {
    if (pending === undefined) return;
    clearTimeout(pending);
    pending = undefined;
    store(drafts, profileId);
  };
  const changed = () => {
    if (loaded) {
      clearTimeout(pending);
      pending = setTimeout(flush, delay);
    }
    for (const listener of listeners) listener();
  };
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(id: string, text: string | ((current: string) => string)) {
      const value = typeof text === 'string' ? text : text(get(id));
      // Keep even a deletion until load finishes, or a saved draft could reappear.
      if (value || !loaded) drafts[id] = value;
      else delete drafts[id];
      changed();
    },
    restore(saved: Drafts) {
      drafts = clean({ ...saved, ...drafts });
      loaded = true;
      changed();
    },
    flush,
  };
}
export type DraftStore = ReturnType<typeof createDrafts>;

export function useDrafts(profileId = 'default') {
  const drafts = useMemo(() => createDrafts(profileId), [profileId]);
  useEffect(() => {
    let current = true;
    void load(profileId).then((saved) => {
      if (current) drafts.restore(saved);
    });
    window.addEventListener('pagehide', drafts.flush);
    return () => {
      current = false;
      window.removeEventListener('pagehide', drafts.flush);
      drafts.flush();
    };
  }, [drafts, profileId]);
  return drafts;
}
