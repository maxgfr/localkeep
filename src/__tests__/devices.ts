import { IDBFactory } from "fake-indexeddb";
import { sameValue } from "../codec.js";
import { createKeep, type Env } from "../keep.js";
import type { Fetch } from "../remote.js";
import type { Adapter, Keep, KeepOptions, Records } from "../types.js";

export const KEY = `${"A".repeat(42)}A`;

export interface TestDevice {
  data: Records;
  keep: Keep;
  /** Keys told changed, by this tab. */
  told: string[][];
  factory: IDBFactory;
  /** Another tab, or the same page opened again. */
  open(options?: Partial<KeepOptions>, env?: Partial<Env>): Keep;
}

/** An app that keeps its data in a map, as an app with its own store would. */
export function memoryAdapter(data: Records, more: Partial<Adapter> = {}): Adapter {
  return {
    app: "tick",
    schema: 1,
    read: () => new Map([...data].map(([k, v]) => [k, structuredClone(v)])),
    apply({ put, remove, expected }) {
      for (const key of [...put.keys(), ...remove])
        if (expected.has(key) !== data.has(key) || !sameValue(expected.get(key), data.get(key), []))
          return false;
      for (const [key, value] of put) data.set(key, value);
      for (const key of remove) data.delete(key);
      return true;
    },
    ...more,
  };
}

/** The localStorage of one device. */
export function memoryStorage(): Storage {
  const all = new Map<string, string>();
  return {
    get length() {
      return all.size;
    },
    key: (i) => [...all.keys()][i] ?? null,
    getItem: (key) => all.get(key) ?? null,
    setItem: (key, value) => void all.set(key, String(value)),
    removeItem: (key) => void all.delete(key),
    clear: () => all.clear(),
  };
}

/** One lock at a time by name, as the browser's Web Locks. */
export function locks(): Env["locks"] {
  const queues = new Map<string, Promise<unknown>>();
  const held = new Map<string, number>();
  const hold = (name: string, by: number) => held.set(name, (held.get(name) ?? 0) + by);
  return {
    request: (async (name: string, ...args: unknown[]) => {
      const run = args.pop() as (lock: unknown) => unknown;
      const [options = {}] = args as LockOptions[];
      if (options.ifAvailable && (held.get(name) ?? 0) > 0) return run(null);
      const turn = (queues.get(name) ?? Promise.resolve()).then(async () => {
        hold(name, 1);
        try {
          return await run({ name });
        } finally {
          hold(name, -1);
        }
      });
      queues.set(
        name,
        turn.catch(() => {}),
      );
      return turn;
    }) as unknown as LockManager["request"],
  };
}

let clock = Date.parse("2026-12-27T10:00:00Z");
export const now = () => clock;
export const pass = (ms: number) => {
  clock += ms;
};

export function device(
  fetch: Fetch,
  adapter: Partial<Adapter> = {},
  env: Partial<Env> = {},
): TestDevice {
  const data: Records = new Map();
  const factory = new IDBFactory();
  const told: string[][] = [];
  const shared = locks();
  const open = (options: Partial<KeepOptions> = {}, more: Partial<Env> = {}) =>
    createKeep(
      {
        adapter: memoryAdapter(data, adapter),
        onApplied: ({ keys, here }) => {
          if (here) told.push(keys);
        },
        ...options,
      },
      {
        indexedDB: factory,
        locks: shared,
        channel: undefined,
        fetch,
        now: () => clock,
        rest: async () => {},
        online: () => true,
        later: () => () => {},
        ...env,
        ...more,
      },
    );
  return { data, told, factory, open, keep: open() };
}

export const plain = (data: Records) => Object.fromEntries([...data].sort());

/** All that localkeep stores on a device, as text. */
export async function everything(d: TestDevice): Promise<string> {
  const out: string[] = [];
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = d.factory.open("localkeep:tick");
    request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
  });
  for (const store of ["kv", "copies"]) {
    const all = await new Promise<unknown[]>((resolve) => {
      const request = db.transaction(store).objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result);
    });
    for (const value of all)
      out.push(
        JSON.stringify(value, (_, v) =>
          v instanceof Uint8Array || v instanceof ArrayBuffer
            ? Buffer.from(v as Uint8Array).toString("latin1")
            : v instanceof Map
              ? [...v]
              : v,
        ),
      );
  }
  db.close();
  return out.join("\n");
}

export type Row = [store: string, name: string, value: unknown];
/** Another connection, whatever localkeep does with its own. */
export const connect = (d: TestDevice) =>
  new Promise<IDBDatabase>((resolve) => {
    const request = d.factory.open("localkeep:tick");
    request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
  });
export async function rows(d: TestDevice): Promise<Row[]> {
  const db = await connect(d);
  const out: Row[] = [];
  for (const store of db.objectStoreNames) {
    const from = db.transaction(store).objectStore(store);
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve) => {
        request.onsuccess = () => resolve(request.result);
      });
    const [names, values] = await Promise.all([read(from.getAllKeys()), read(from.getAll())]);
    for (const [i, name] of names.entries()) out.push([store, String(name), values[i]]);
  }
  db.close();
  return out;
}
