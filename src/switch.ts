import type { Keep } from "./types.js";

/**
 * For an app to know, when it starts, whether localkeep has something to do, without loading it: nothing is imported
 * here, and no database is opened. The keep itself notes it.
 */
const flag = (app: string) => `localkeep:${app}`;

/**
 * What a keep notes when it starts, whenever its settings change and after each sync: the app may have emptied its
 * localStorage since. Without one, sync runs once the panel was opened.
 */
export function noteSetUp(app: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(flag(app), "1");
    else localStorage.removeItem(flag(app));
  } catch {
    // Refused, or full
  }
}

export interface Switch<Loaded> {
  /** Sync is on here, or a setup did not end: `load()` when the app starts. */
  isSetUp(): boolean;
  /** The app's module, loaded once; a failure is not kept, the next call tries again. */
  load(): Promise<Loaded>;
  /** After each write of the app. Loads the module when another tab has set sync up; does nothing while it is off. */
  changed(): void;
  /**
   * Before the app erases everything. No sync runs any more, in any tab, and nothing is left here of the settings, the
   * keys and the safety copies, even when the module cannot be loaded, or another tab holds the database. Rejects when
   * something is left: the app then erases nothing, and says so.
   */
  forget(): Promise<void>;
}

/** `load` imports the module of the app that makes its keep, and exports it as `keep`. */
export function syncSwitch<Loaded extends { keep: Pick<Keep, "changed" | "forget"> }>(
  app: string,
  load: () => Promise<Loaded>,
): Switch<Loaded> {
  let loading: Promise<Loaded> | undefined;
  const isSetUp = () => {
    try {
      return localStorage.getItem(flag(app)) !== null;
    } catch {
      return false;
    }
  };
  const once = () => {
    loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return loading;
  };
  /** Another tab may have set sync up since this one started. */
  const changed = () => {
    if (loading || isSetUp())
      once()
        .then(({ keep }) => keep.changed())
        .catch(() => {});
  };
  // What was typed here before the module came is not known to it.
  globalThis.addEventListener?.("storage", (event) => {
    const { key, newValue } = event as StorageEvent;
    if (key === flag(app) && newValue !== null) changed();
  });
  const name = `localkeep:${app}`;
  /**
   * An ordinary writing: it waits for no other tab to close the database. Never deleted: as long as another tab holds
   * it, it could no longer be opened.
   */
  const empty = () =>
    new Promise<void>((resolve, reject) => {
      // A browser without any database holds nothing.
      if (!globalThis.indexedDB) return resolve();
      const request = indexedDB.open(name);
      let none = false;
      request.onupgradeneeded = () => {
        none = true;
        request.transaction?.abort();
      };
      request.onerror = () => (none ? resolve() : reject(request.error));
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction([...db.objectStoreNames], "readwrite");
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
          for (const store of db.objectStoreNames) tx.objectStore(store).clear();
        } catch (error) {
          reject(error);
        } finally {
          db.close();
        }
      };
    });
  /** What `keep.forget()` does: no other tab may be writing what is erased, the settings above all. */
  const erase = async () => {
    const tabs = typeof BroadcastChannel === "function" ? new BroadcastChannel(name) : undefined;
    const locks = globalThis.navigator?.locks;
    try {
      tabs?.postMessage({ type: "stop", all: true });
      await (locks ? locks.request(name, () => locks.request(`${name}:settings`, empty)) : empty());
      tabs?.postMessage({ type: "state", forgot: true });
    } finally {
      tabs?.close();
    }
  };
  return {
    isSetUp,
    load: once,
    changed,
    async forget() {
      try {
        if (loading || isSetUp()) return await (await once()).keep.forget();
      } catch {
        // Offline, or the app was updated since: done without it.
      }
      await erase();
      noteSetUp(app, false);
    },
  };
}
