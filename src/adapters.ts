import { sameBlobs, sameValue } from "./codec.js";
import { KeepError } from "./errors.js";
import { mergeJson } from "./merge-json.js";
import type { Adapter, Changes, Records } from "./types.js";

type Hooks = Partial<Pick<Adapter, "merge" | "date" | "label" | "skip" | "migrate">>;

export interface IdbAdapterOptions extends Hooks {
  app: string;
  schema: number;
  /**
   * The app's own connection: only the app knows its version and how to upgrade it. The brick never closes it. Called
   * at each reading and writing.
   */
  open(): Promise<IDBDatabase> | IDBDatabase;
  /** The object stores to keep. Those with `autoIncrement` must be in one of the two lists below. */
  stores: readonly string[];
  /**
   * Stores with `autoIncrement` whose records no other record names. Two devices give the same numbers: a record whose
   * number is taken gets another one, and whatever named it by the old one would name the other device's.
   */
  standalone?: readonly string[];
  /** Stores with `autoIncrement` that the app does not rely on: it gives each record a random id of its own. */
  randomIds?: readonly string[];
}

/** Any valid IndexedDB key as text; strings stay readable. */
function writeKey(key: IDBValidKey): string {
  if (typeof key === "string") return key.startsWith("~") ? `~s${key}` : key;
  return `~${JSON.stringify(packKey(key))}`;
}
type Packed = ["n" | "d", number] | ["s", string] | ["b", number[]] | ["a", Packed[]];
function packKey(key: IDBValidKey): Packed {
  if (typeof key === "number")
    // The two JSON has no word for.
    return ["n", Number.isFinite(key) ? key : (String(key) as unknown as number)];
  if (typeof key === "string") return ["s", key];
  if (Array.isArray(key)) return ["a", key.map(packKey)];
  if (Object.prototype.toString.call(key) === "[object Date]")
    return ["d", (key as Date).getTime()];
  const bytes = ArrayBuffer.isView(key)
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : new Uint8Array(key as ArrayBuffer);
  return ["b", [...bytes]];
}
function readKey(text: string): IDBValidKey {
  if (!text.startsWith("~")) return text;
  return text.startsWith("~s") ? text.slice(2) : unpackKey(JSON.parse(text.slice(1)) as Packed);
}
function unpackKey([type, value]: Packed): IDBValidKey {
  if (type === "n") return Number(value);
  if (type === "d") return new Date(value);
  if (type === "b") return new Uint8Array(value).buffer;
  return type === "a" ? value.map(unpackKey) : value;
}

const split = (key: string): [store: string, id: string] => {
  const at = key.indexOf("/");
  return [key.slice(0, at), key.slice(at + 1)];
};

/** How long the app's database may be held to compare files: a few seconds, and more for what is heavy. */
const COMPARE_MS = 3_000;
const COMPARE_BYTES_PER_MS = 20_000;

const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new KeepError("data", "the transaction was aborted"));
  });

/** Everything in some object stores of an IndexedDB database. Record keys are `store/key`. */
export function idbAdapter(options: IdbAdapterOptions): Adapter {
  const { app, schema, open, stores, standalone = [], randomIds = [], ...hooks } = options;
  if (stores.some((s) => s.includes("/")))
    throw new KeepError("invalid", "an object store's name cannot contain /");
  const declared = [...standalone, ...randomIds];
  const unknown = declared.find((s) => !stores.includes(s));
  if (unknown !== undefined) throw new KeepError("invalid", `${unknown} is not one of the stores`);
  /** A store that is not there must stop everything: read as empty, its records would look deleted. */
  const check = (db: IDBDatabase, names: readonly string[]) => {
    const missing = names.find((name) => !db.objectStoreNames.contains(name));
    if (missing !== undefined) throw new KeepError("data", `no object store ${missing}`);
  };
  /** Which records name which is not written in a database: only the app can tell. */
  const checkNumbers = (tx: IDBTransaction) => {
    const open = stores.filter((s) => !declared.includes(s) && tx.objectStore(s).autoIncrement);
    if (open.length > 0)
      throw new KeepError(
        "data",
        `object store ${open.join(", ")}: the database numbers its records (autoIncrement), so two devices give the ` +
          "same number to different ones. If no other record refers to them, list it in `standalone`. If some do, give " +
          "them random ids (crypto.randomUUID()) and list it in `randomIds`, or leave it out of `stores`.",
      );
  };
  // Said as soon as the app starts, not the day someone turns sync on.
  void (async () => {
    const db = await open();
    check(db, stores);
    checkNumbers(db.transaction([...stores], "readonly"));
  })().catch((error) => {
    // Any other failure is told by the reading that meets it.
    if (error instanceof KeepError) console.error(`localkeep: ${error.message}`);
  });
  /** The key path of those whose records may get another number. */
  const generated = new Map<string, string | undefined>();

  return {
    ...hooks,
    app,
    schema,
    atomic: true,
    owns: (key) => stores.includes(split(key)[0]),
    async read() {
      const db = await open();
      const records: Records = new Map();
      check(db, stores);
      const tx = db.transaction([...stores], "readonly");
      checkNumbers(tx);
      const done = finished(tx);
      for (const name of stores) {
        const store = tx.objectStore(name);
        if (standalone.includes(name))
          generated.set(name, typeof store.keyPath === "string" ? store.keyPath : undefined);
        const keys = store.getAllKeys();
        const values = store.getAll();
        values.onsuccess = () => {
          for (const [i, key] of keys.result.entries())
            records.set(`${name}/${writeKey(key)}`, values.result[i]);
        };
      }
      await done;
      return records;
    },
    async apply({ put, remove, expected, signal }: Changes) {
      const db = await open();
      const keys = [...put.keys(), ...remove];
      const names = [...new Set(keys.map((key) => split(key)[0]))];
      check(db, names);
      const tx = db.transaction(names, "readwrite");
      const done = finished(tx);
      let changed = false;
      let failure: unknown;
      let left = keys.length;
      const blobs: [Blob, Blob][] = [];
      const write = () => {
        // Room first: an index may allow a value once only, and it passes from one record to another.
        for (const key of keys) {
          const [name, id] = split(key);
          if (expected.has(key)) tx.objectStore(name).delete(readKey(id));
        }
        for (const [key, value] of put) {
          const [name, id] = split(key);
          const store = tx.objectStore(name);
          const done = store.keyPath === null ? store.put(value, readKey(id)) : store.put(value);
          done.onsuccess = () => {
            const at = writeKey(done.result);
            // The value names another record, which nobody compared nor copied.
            if (at !== id) stop(new KeepError("data", `${key} would be written as ${name}/${at}`));
          };
        }
      };
      /** Nothing of it may stay. */
      const stop = (error: unknown) => {
        if (failure) return;
        failure = error;
        tx.abort();
      };
      const guarded = (work: () => void) => {
        try {
          work();
        } catch (error) {
          // Refused at once: a value without its key.
          stop(error);
        }
      };
      /**
       * The contents of the blobs are compared before the transaction ends, so that nobody writes in between: it stays
       * open as long as it is asked something. The app cannot write either meanwhile: not for long, then.
       */
      const compareBlobs = () => {
        let same: boolean | undefined;
        sameBlobs(blobs).then(
          (result) => {
            same = result;
          },
          () => {
            // Gone, or not readable now: nothing is replaced on a guess.
            same = false;
          },
        );
        const [name, id] = split(keys[0] as string);
        const size = blobs.reduce((n, [blob]) => n + blob.size, 0);
        const until = Date.now() + COMPARE_MS + size / COMPARE_BYTES_PER_MS;
        const wait = () => {
          if (signal?.aborted) return stop(new KeepError("stopped"));
          if (Date.now() > until)
            return stop(new KeepError("conflict", "a file took too long to read"));
          tx.objectStore(name).getKey(readKey(id)).onsuccess = () => {
            if (same === undefined) return wait();
            changed = !same;
            guarded(same ? write : () => tx.abort());
          };
        };
        wait();
      };
      for (const key of keys) {
        const [name, id] = split(key);
        // A cursor tells a stored `undefined` from nothing.
        const found = tx.objectStore(name).openCursor(readKey(id));
        found.onsuccess = () => {
          if (changed || failure) return;
          const now = found.result;
          if (
            (now !== null) !== expected.has(key) ||
            (now && !sameValue(now.value, expected.get(key), blobs))
          )
            changed = true;
          left--;
          if (changed) tx.abort();
          else if (left === 0) guarded(blobs.length > 0 ? compareBlobs : write);
        };
      }
      try {
        await done;
      } catch (error) {
        if (changed) return false;
        throw failure ?? error;
      }
      return true;
    },
    fork(key, value, seed) {
      const [name] = split(key);
      if (!generated.has(name)) return undefined;
      const path = generated.get(name);
      const next = `${name}/${writeKey(seed)}`;
      if (path === undefined) return [next, value];
      if (path.includes(".") || typeof value !== "object" || value === null) return undefined;
      return [next, { ...value, [path]: seed }];
    },
  };
}

export interface LocalStorageAdapterOptions extends Hooks {
  app: string;
  schema: number;
  /** The keys to keep: a list, or what they all start with. */
  keys: readonly string[] | { prefix: string };
  storage?: Storage;
}

/**
 * Some keys of localStorage, as text. A text that holds JSON is merged by `mergeJson` unless `merge` is given: two
 * devices that each added an item to the same list keep both.
 */
export function localStorageAdapter(options: LocalStorageAdapterOptions): Adapter {
  const { app, schema, keys, storage, ...hooks } = options;
  const at = () => storage ?? localStorage;
  const owns = (key: string) =>
    "prefix" in keys ? key.startsWith(keys.prefix) : keys.includes(key);
  return {
    merge: (_key, base, local, remote) => mergeJson(base, local, remote),
    ...hooks,
    app,
    schema,
    atomic: true,
    owns,
    read() {
      const s = at();
      const records: Records = new Map();
      for (let i = 0; i < s.length; i++) {
        const key = s.key(i);
        if (key !== null && owns(key)) records.set(key, s.getItem(key));
      }
      return records;
    },
    apply({ put, remove, expected }) {
      const s = at();
      const all = [...put.keys(), ...remove];
      const before = all.map((key) => [key, s.getItem(key)] as const);
      if (before.some(([key, now]) => now !== (expected.get(key) ?? null))) return false;
      try {
        // Room first.
        for (const key of remove) s.removeItem(key);
        for (const [key, value] of put) s.setItem(key, String(value));
      } catch (error) {
        for (const key of all) s.removeItem(key);
        for (const [key, value] of before) if (value !== null) s.setItem(key, value);
        throw error;
      }
      return true;
    },
  };
}

/**
 * Several adapters as one, for an app that keeps its data in more than one place. Each one's records go under its name
 * (`settings:theme`); they are written one adapter after the other.
 */
export function joinAdapters(
  app: string,
  schema: number,
  parts: Readonly<Record<string, Adapter>>,
): Adapter {
  const names = Object.keys(parts);
  if (names.some((n) => n.includes(":")))
    throw new KeepError("invalid", "an adapter's name cannot contain :");
  const find = (key: string): [Adapter | undefined, string, string] => {
    const colon = key.indexOf(":");
    const name = key.slice(0, colon);
    return [Object.hasOwn(parts, name) ? parts[name] : undefined, key.slice(colon + 1), name];
  };
  const on =
    <A extends unknown[], R>(use: (part: Adapter, key: string, ...more: A) => R) =>
    (key: string, ...more: A): R | undefined => {
      const [part, own] = find(key);
      return part && use(part, own, ...more);
    };
  const pick = (records: Records, name: string): Records =>
    new Map(
      [...records].flatMap(([key, value]) => {
        const [, own, of] = find(key);
        return of === name ? [[own, value] as const] : [];
      }),
    );
  return {
    app,
    schema,
    atomic: names.every((name) => parts[name]?.atomic),
    place(key) {
      const [part, own, name] = find(key);
      return `${name}:${part?.place?.(own) ?? ""}`;
    },
    owns: (key) => find(key)[0] !== undefined && on((p, own) => p.owns?.(own))(key),
    skip: (key) => on((p, own) => p.skip?.(own) ?? false)(key) ?? false,
    merge: on((p, own, base: unknown, local: unknown, remote: unknown) =>
      p.merge?.(own, base, local, remote),
    ),
    date: on((p, own, value: unknown) => p.date?.(own, value)),
    label: on((p, own, value: unknown) => p.label?.(own, value)),
    // An adapter without `migrate` has nothing to change; `undefined` could be a value.
    migrate: on((p, own, value: unknown, from: number) =>
      p.migrate ? p.migrate(own, value, from) : value,
    ),
    fork(key, value, seed) {
      const [part, own, name] = find(key);
      const next = part?.fork?.(own, value, seed);
      return next && [`${name}:${next[0]}`, next[1]];
    },
    async read(place) {
      const records: Records = new Map();
      const [, within, only] = find(place ?? "");
      for (const name of place === undefined ? names : [only])
        for (const [key, value] of await (parts[name] as Adapter).read(within || undefined))
          records.set(`${name}:${key}`, value);
      return records;
    },
    async apply({ put, remove, expected, signal, wrote }) {
      for (const name of names) {
        const mine = {
          put: pick(put, name),
          remove: remove.flatMap((key) => (find(key)[2] === name ? [find(key)[1]] : [])),
          expected: pick(expected, name),
          signal,
          wrote,
        };
        if (mine.put.size === 0 && mine.remove.length === 0) continue;
        // What was written before stays: the next sync finds it equal on both sides.
        if ((await (parts[name] as Adapter).apply(mine)) === false) return false;
        wrote?.();
      }
      return true;
    },
  };
}
