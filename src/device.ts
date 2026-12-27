import type { Sealed, Vault } from "./at-rest.js";
import { fromUtf8, hex, utf8 } from "./bytes.js";
import type { Source, Tree } from "./codec.js";
import { KeepError } from "./errors.js";
import type { Question, SafetyCopy, Skipped, Target } from "./types.js";
import type { Mark } from "./versions.js";

/**
 * What the brick itself remembers in this browser, in a database of its own: the settings (sealed), what was last
 * synced with each storage, the safety copies.
 */
export interface Config {
  target: Target;
  key: string;
  auto: boolean;
  /** The storage proved that it refuses to replace a version it was not told. */
  checked: boolean;
  /**
   * The last time the user turned automatic syncs on or off, as a random name; in a setup, the one before it was asked
   * for: any other since is a newer choice than its `auto`.
   */
  turned?: string | undefined;
}

/** Settings not in use, kept for their key: a setup that was not finished, or what was in use before another key. */
export interface Setup extends Config {
  id: string;
  left?: boolean;
  /**
   * It wrote in the app what it found on its storage: until it ends or is given up, nothing goes from here to the one in
   * use, which would be given all that.
   */
  applied?: boolean;
}
export interface Settings {
  /** Undefined when sync is off. */
  config?: Config | undefined;
  /** The last one first. */
  setups: Setup[];
}

/** The last version of the file this device took in, and the hash of each record in it. */
export interface Base {
  rev: number;
  tip: string;
  hashes: Map<string, string>;
  /** Those of `hashes` that the app left out then: not there once it keeps them again, they were not deleted. */
  left?: ReadonlySet<string>;
  /** The sealed file itself: gives a merge the version both sides started from. */
  file: Uint8Array | undefined;
}

/** A writing whose answer did not come: the base once it has arrived, and the version it was to replace. */
export interface Sent extends Base {
  after: string;
}

export interface StoredAside {
  id: string;
  key: string;
  label: string;
  at: number;
  /** The shape the version is in: the app's schema when it was set aside. */
  schema: number;
  tree: Tree;
}

/** Where a large content is on the storage. */
export interface Place {
  name: string;
  size: number;
}

export interface Pending {
  /** Set aside here, not in the file yet. Written down before the app's data changes. */
  add: {
    item: StoredAside;
    parts: Map<string, Source>;
    /** Where the contents are that could not be read then. */
    places: Map<string, Place>;
  }[];
  /** Dismissed or restored here, still in the file. */
  drop: string[];
}

/**
 * Written before the app's data changes in one place, with what each record was and must become: a page that closes in
 * between is told, at the next sync, from one that closed just after.
 */
export interface Journal {
  /** What this device has taken in once the app has written. */
  base: Base;
  /** Hashes of the app's record before and after, and in the base before; undefined when there is none. */
  touched: Map<string, { before?: string; after?: string; base?: string }>;
  /** The app writes all of them or none. */
  whole: boolean;
}

/** The same, where each record says by itself which changes it holds. */
export interface Marking {
  /** Hashes of the app's record before and after, and the version it is then. */
  touched: Map<string, { before?: string; after?: string; mark: Mark }>;
  whole: boolean;
}

/** A version of the file, sealed: what a record was in it may be what two devices went on from. */
export interface Step {
  tip: string;
  file: Uint8Array;
  /** This device wrote it. */
  own: boolean;
}

/** What the user was asked, and has not answered. */
export interface Asked {
  question: Question;
  plan: Plan;
  /**
   * The records of this question and of those before it, since the last sync that came to its end: none is deleted on
   * either side without an answer. One that was not to be deleted any more may be again, the storage put back for one.
   */
  unanswered: Set<string>;
}
/** The deletions a question is about: which records, in which version, against which version of which file. */
export interface Plan {
  /** What the storage and its key are remembered under. */
  target: string;
  tip: string;
  here: Map<string, string>;
  there: Map<string, string>;
}

export interface Meta {
  last?: Date;
  skipped?: Skipped[];
  aside?: Pick<StoredAside, "id" | "key" | "label" | "at">[];
}

/** Copies kept whatever their age, and at most when they are recent. */
const COPIES = 20;
const COPIES_MAX = 100;
const RECENT_MS = 7 * 86_400_000;

const wait = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export interface Device {
  /** Rejects with `local` when there are some and they cannot be read. */
  settings(): Promise<Settings>;
  setSettings(settings: Settings): Promise<void>;
  get<T>(key: string): Promise<T | undefined>;
  /** What is stored under a name that starts so. */
  all<T>(prefix: string): Promise<[name: string, value: T][]>;
  /** `undefined` deletes. */
  set(key: string, value: unknown): Promise<void>;
  /** All of it or nothing. */
  write(entries: Record<string, unknown>): Promise<void>;
  copies(): Promise<SafetyCopy[]>;
  copy(id: string): Promise<Map<string, unknown> | undefined>;
  addCopy(about: SafetyCopy, records: Map<string, unknown>): Promise<void>;
  /** The folder chosen under this id: only the browser can store what gives access to it, so it is never sealed. */
  folder(id: string): Promise<FileSystemDirectoryHandle | undefined>;
  /** The id of this folder, a new one when it was never chosen here. */
  folderId(handle: FileSystemDirectoryHandle): Promise<string>;
  /** Forgets everything. */
  erase(): Promise<void>;
  close(): void;
}

interface Folder {
  id: string;
  handle: FileSystemDirectoryHandle;
}
const FOLDERS = "folders";
/** There only when the database was made with a key at rest: tells whether another one is this one. */
const MARK = "at-rest";
const OTHER = "this database was made with another `atRest`, or without: `forget()` starts again";

/** With `atRest`, all that is stored is sealed under that key; without, the settings only, under one of the browser's. */
export function openDevice(app: string, factory: IDBFactory, atRest?: CryptoKey): Device {
  const { name: kind, length } = (atRest?.algorithm ?? {}) as Partial<AesKeyAlgorithm>;
  if (atRest && (kind !== "AES-GCM" || length !== 256))
    throw new KeepError("invalid", "atRest must be an AES-GCM key of 256 bits");
  const name = `localkeep:${app}`;
  let opened: Promise<IDBDatabase> | undefined;
  let closed = false;

  const open = () => {
    if (closed) throw new KeepError("stopped");
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("kv");
        request.result.createObjectStore("copies");
      };
      request.onsuccess = () => {
        const db = request.result;
        // The app erases every database: this one must not hold it back.
        db.onversionchange = () => {
          db.close();
          opened = undefined;
        };
        db.onclose = () => {
          opened = undefined;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };

  type Stores = Record<"kv" | "copies", IDBObjectStore>;
  /** Runs in one transaction; resolves once it is on disk. */
  async function raw<T>(mode: IDBTransactionMode, work: (s: Stores) => Promise<T>): Promise<T> {
    const start = async () => (await open()).transaction(["kv", "copies"], mode);
    const tx = await start().catch((error) => {
      // The connection was closed by the browser in between.
      if ((error as Error)?.name !== "InvalidStateError") throw error;
      opened = undefined;
      return start();
    });
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new KeepError("local"));
    });
    done.catch(() => {});
    const result = await work({ kv: tx.objectStore("kv"), copies: tx.objectStore("copies") });
    await done;
    return result;
  }

  let making: Promise<{ vault: Vault; mark: Sealed }> | undefined;
  const sealing = (key: CryptoKey) => {
    making ??= import("./at-rest.js")
      .then(async ({ openVault }) => {
        const vault = await openVault(app, key);
        return { vault, mark: await vault.seal(MARK, MARK, true) };
      })
      .catch((error) => {
        making = undefined;
        throw error;
      });
    return making;
  };
  /** The mark this key opened. */
  let proven = "";
  /** The same, once the database is known to be of this key, or empty: nothing is read or written before. */
  async function run<T>(mode: IDBTransactionMode, work: (s: Stores) => Promise<T>): Promise<T> {
    const own = atRest && (await sealing(atRest));
    for (;;) {
      const [found, result] = await raw(mode, async (s): Promise<[Sealed?, T?]> => {
        const mark = (await wait(s.kv.get(MARK))) as Sealed | undefined;
        if (!own && mark) throw new KeepError("local", OTHER);
        if (own && mark && String(mark.iv) !== proven) return [mark];
        if (own && !mark) {
          const there = (await wait(s.kv.count())) + (await wait(s.copies.count()));
          if (there > 0) throw new KeepError("local", OTHER);
          if (mode === "readwrite") await wait(s.kv.put(own.mark, MARK));
        }
        return [undefined, await work(s)];
      });
      if (!own || !found) return result as T;
      await own.vault.open(MARK, found).catch(() => {
        throw new KeepError("local", OTHER);
      });
      proven = String(found.iv);
    }
  }

  const vault = async () => atRest && (await sealing(atRest)).vault;
  const placeOf = async (name: string) => (await vault())?.place(name) ?? name;
  const sealed = async (place: string, name: string, value: unknown) =>
    (await vault())?.seal(place, name, value) ?? value;
  const unsealed = async <T>(place: string, value: unknown): Promise<[string, T]> =>
    ((await (await vault())?.open(place, value as Sealed)) ?? [place, value]) as [string, T];

  const get = async <T>(name: string): Promise<T | undefined> => {
    const place = await placeOf(name);
    const value = await run("readonly", (s) => wait(s.kv.get(place)));
    return value === undefined ? undefined : (await unsealed<T>(place, value))[1];
  };
  const write = async (entries: Record<string, unknown>) => {
    const rows = await Promise.all(
      Object.entries(entries).map(async ([name, value]): Promise<[string, unknown]> => {
        const place = await placeOf(name);
        return [place, value === undefined ? undefined : await sealed(place, name, value)];
      }),
    );
    await run("readwrite", (s) =>
      Promise.all(
        rows.map(([place, value]) =>
          value === undefined ? wait(s.kv.delete(place)) : wait(s.kv.put(value, place)),
        ),
      ),
    );
  };

  const set = (key: string, value: unknown) => write({ [key]: value });
  const all = async <T>(prefix: string) => {
    const from = (await (await vault())?.group(prefix)) ?? prefix;
    const rows = await run("readonly", async ({ kv }) => {
      const places = ((await wait(kv.getAllKeys())) as string[]).filter((n) => n.startsWith(from));
      return Promise.all(
        places.map(async (n): Promise<[string, unknown]> => [n, await wait(kv.get(n))]),
      );
    });
    return Promise.all(rows.map(([place, value]) => unsealed<T>(place, value)));
  };

  const folders = async () =>
    ((await run("readonly", ({ kv }) => wait(kv.get(FOLDERS)))) ?? []) as Folder[];

  const storedKey = () => get<CryptoKey>("device-key");
  /** Never leaves the browser's storage: the settings cannot be read from a copy of this database. */
  async function deviceKey(): Promise<CryptoKey> {
    const stored = await storedKey();
    if (stored) return stored;
    const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    // Another tab may have made one in between: the first one stays.
    return run("readwrite", async ({ kv }) => {
      const first = await wait(kv.get("device-key") as IDBRequest<CryptoKey | undefined>);
      if (first) return first;
      await wait(kv.put(made, "device-key"));
      return made;
    });
  }
  const aad = utf8(`localkeep/v1/settings/${app}`);

  return {
    get,
    all,
    set,
    write,
    async settings() {
      if (atRest) return (await get<Settings>("settings")) ?? { setups: [] };
      const sealed = await get<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }>("settings");
      if (!sealed) return { setups: [] };
      const key = await storedKey();
      try {
        if (!key) throw new Error("the key of this device is gone");
        const how = { name: "AES-GCM", iv: sealed.iv, additionalData: aad };
        const plain = await crypto.subtle.decrypt(how, key, sealed.data);
        return JSON.parse(fromUtf8(new Uint8Array(plain))) as Settings;
      } catch (error) {
        // Perhaps for a moment only. Taken for none, they would be written over, with keys that are nowhere else.
        throw new KeepError("local", String(error));
      }
    },
    async setSettings(settings) {
      try {
        if (atRest) return await set("settings", settings);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const how = { name: "AES-GCM", iv, additionalData: aad };
        const plain = utf8(JSON.stringify(settings));
        const data = await crypto.subtle.encrypt(how, await deviceKey(), plain);
        await set("settings", { iv, data });
      } catch (error) {
        throw new KeepError("local", String(error));
      }
    },
    copies: async () => (await get<SafetyCopy[]>("copies")) ?? [],
    async copy(id) {
      const value = await run("readonly", (s) => wait(s.copies.get(id)));
      const place = `copies/${id}`;
      return value === undefined
        ? undefined
        : (await unsealed<Map<string, unknown>>(place, value))[1];
    },
    async addCopy(about, records) {
      const older = await this.copies();
      const drop = (id: string) => run("readwrite", (s) => wait(s.copies.delete(id)));
      const copy = await sealed(`copies/${about.id}`, about.id, records);
      for (;;) {
        try {
          await run("readwrite", (s) => wait(s.copies.put(copy, about.id)));
          break;
        } catch (error) {
          // No room: the oldest copies give way. Without any left, the caller replaces nothing.
          const last = (error as Error)?.name === "QuotaExceededError" && older.pop();
          if (!last) throw error;
          await drop(last.id);
          await set("copies", older);
        }
      }
      const list = [about, ...older.filter((c) => c.id !== about.id)].filter(
        (c, i) => i < COPIES || (i < COPIES_MAX && about.at.getTime() - c.at.getTime() < RECENT_MS),
      );
      await set("copies", list);
      const known = new Set(list.map((c) => c.id));
      for (const id of await run("readonly", (s) => wait(s.copies.getAllKeys())))
        if (!known.has(id as string)) await drop(id as string);
    },
    folder: async (id) => (await folders()).find((f) => f.id === id)?.handle,
    async folderId(handle) {
      for (const one of await folders()) if (await handle.isSameEntry(one.handle)) return one.id;
      const id = hex(crypto.getRandomValues(new Uint8Array(8)));
      await run("readwrite", async ({ kv }) => {
        const now = ((await wait(kv.get(FOLDERS))) ?? []) as Folder[];
        await wait(kv.put([...now, { id, handle }], FOLDERS));
      });
      return id;
    },
    async erase() {
      // A browser without any database holds nothing: what the user erases must go on.
      if (!factory) return;
      // Whatever key it was made with.
      await raw("readwrite", ({ kv, copies }) =>
        Promise.all([kv, copies].map((s) => wait(s.clear()))),
      );
    },
    close() {
      closed = true;
      opened?.then((db) => db.close()).catch(() => {});
      opened = undefined;
    },
  };
}
