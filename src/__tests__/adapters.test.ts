import { describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { idbAdapter, joinAdapters, localStorageAdapter } from "../adapters.js";
import type { Adapter, Changes, Records } from "../types.js";
import { device, KEY, memoryAdapter, plain } from "./devices.js";
import { fakeGithub } from "./fakes.js";

const database = (factory = new IDBFactory()) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("app", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("notes", { keyPath: "id" }).createIndex("slug", "slug", {
        unique: true,
      });
      db.createObjectStore("out");
      db.createObjectStore("auto", { keyPath: "id", autoIncrement: true });
      db.createObjectStore("log", { autoIncrement: true });
      db.createObjectStore("cache");
    };
    request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
    request.onerror = () => reject(request.error);
  });
const put = (db: IDBDatabase, store: string, value: unknown, key?: IDBValidKey) =>
  new Promise((resolve, reject) => {
    const request = db.transaction(store, "readwrite").objectStore(store).put(value, key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
const idb = (db: IDBDatabase, stores = ["notes", "out", "auto", "log"]) =>
  idbAdapter({
    app: "tick",
    schema: 1,
    open: () => db,
    stores,
    standalone: ["auto", "log"].filter((name) => stores.includes(name)),
  });
const nothing = { put: new Map(), remove: [], expected: new Map() };

describe("idbAdapter", () => {
  it("gives every kind of key back, and writes in line or out of line", async () => {
    const db = await database();
    const keys: IDBValidKey[] = [
      "a/b",
      "~x",
      "1",
      1,
      -0.5,
      Number.POSITIVE_INFINITY,
      new Date(5),
      new Uint8Array([1, 2]).buffer,
      ["x", 1, [new Date(2)]],
    ];
    for (const [i, key] of keys.entries()) await put(db, "out", { i }, key);
    await put(db, "out", undefined, "none");
    await put(db, "notes", { id: "n", slug: "s" });
    await put(db, "cache", 1, "not kept");
    const adapter = idb(db);
    const records = await adapter.read();
    expect(records.size).toBe(keys.length + 2);
    expect(records.has("out/none")).toBe(true);
    expect([...records.keys()]).toContain("notes/n");
    expect([...records.keys()].every((k) => adapter.owns?.(k))).toBe(true);
    expect(adapter.owns?.("cache/x")).toBe(false);

    const other = await database();
    await idb(other).apply({ ...nothing, put: records });
    expect(plain(await idb(other).read())).toEqual(plain(records));
    const removed = await idb(other).apply({
      put: new Map(),
      remove: [...records.keys()],
      expected: records,
    });
    expect(removed).toBe(true);
    expect((await idb(other).read()).size).toBe(0);
  });

  it("writes nothing when a record changed since it was read, appeared or went", async () => {
    const db = await database();
    await put(db, "out", { v: 1 }, "a");
    const adapter = idb(db);
    const change = (expected: Records, key = "out/a") =>
      adapter.apply({
        put: new Map<string, unknown>([
          ["out/z", 1],
          [key, "new"],
        ]),
        remove: [],
        expected,
      });
    expect(await change(new Map([["out/a", { v: 0 }]]))).toBe(false);
    expect(await change(new Map())).toBe(false);
    expect(await change(new Map([["out/b", { v: 1 }]]), "out/b")).toBe(false);
    expect(plain(await adapter.read())).toEqual({ "out/a": { v: 1 } });
    expect(await change(new Map([["out/a", { v: 1 }]]))).toBe(true);
    expect(plain(await adapter.read())).toEqual({ "out/a": "new", "out/z": 1 });
  });

  it("writes all or nothing", async () => {
    const db = await database();
    const adapter = idb(db);
    await put(db, "notes", { id: "1", slug: "same" });
    const two = new Map<string, unknown>([
      ["out/a", 1],
      ["notes/2", { id: "2", slug: "same" }],
    ]);
    await expect(Promise.resolve(adapter.apply({ ...nothing, put: two }))).rejects.toMatchObject({
      name: "ConstraintError",
    });
    // Refused at once: a value without its key.
    const noKey = new Map<string, unknown>([
      ["out/a", 1],
      ["notes/3", { slug: "x" }],
    ]);
    await expect(Promise.resolve(adapter.apply({ ...nothing, put: noKey }))).rejects.toMatchObject({
      name: "DataError",
    });
    expect([...(await adapter.read()).keys()]).toEqual(["notes/1"]);
  });

  it("a unique value passes from one record to another, or is exchanged", async () => {
    const db = await database();
    const adapter = idb(db);
    await put(db, "notes", { id: "x", slug: "u" });
    const before = await adapter.read();
    const change = async (changes: Omit<Changes, "expected">) =>
      adapter.apply({ ...changes, expected: await adapter.read() });
    const moved = { put: new Map([["notes/y", { id: "y", slug: "u" }]]), remove: ["notes/x"] };
    expect(await change(moved)).toBe(true);
    await put(db, "notes", { id: "z", slug: "v" });
    const swapped = new Map([
      ["notes/y", { id: "y", slug: "v" }],
      ["notes/z", { id: "z", slug: "u" }],
    ]);
    expect(await change({ put: swapped, remove: [] })).toBe(true);
    expect(plain(await adapter.read())).toEqual(plain(swapped));
    expect(before.size).toBe(1);
  });

  it("gives everything back when the last of several writings is refused", async () => {
    const db = await database();
    const adapter = idb(db);
    const auto = await put(db, "auto", { text: "first" });
    await put(db, "log", "first");
    await put(db, "notes", { id: "x", slug: "u" });
    await put(db, "notes", { id: "taken", slug: "v" });
    const before = await adapter.read();
    const changes = {
      put: new Map<string, unknown>([
        [`auto/~["n",${auto}]`, { id: auto, text: "second" }],
        ['log/~["n",1]', "second"],
        ["notes/x", { id: "x", slug: "v" }],
      ]),
      remove: [],
      expected: before,
    };
    await expect(Promise.resolve(adapter.apply(changes))).rejects.toMatchObject({
      name: "ConstraintError",
    });
    expect(plain(await adapter.read())).toEqual(plain(before));
    changes.put.delete("notes/x");
    expect(await adapter.apply(changes)).toBe(true);
    const after = await adapter.read();
    expect(after.size).toBe(4);
    expect(after.get(`auto/~["n",${auto}]`)).toEqual({ id: auto, text: "second" });
    expect(after.get('log/~["n",1]')).toBe("second");
  });

  it("never writes a record under another key than its own", async () => {
    const db = await database();
    const adapter = idb(db);
    await put(db, "notes", { id: "2", slug: "mine" });
    // From before the store took its keys from the values.
    const old = new Map<string, unknown>([
      ["out/a", 1],
      ["notes/1", { id: "2", slug: "remote" }],
    ]);
    await expect(Promise.resolve(adapter.apply({ ...nothing, put: old }))).rejects.toMatchObject({
      code: "data",
      message: "notes/1 would be written as notes/2",
    });
    expect(plain(await adapter.read())).toEqual({ "notes/2": { id: "2", slug: "mine" } });
  });

  it("gives up comparing a blob that does not answer, and lets the app write", async () => {
    const db = await database();
    const adapter = idb(db);
    await put(db, "out", { file: new Blob(["a"]) }, "1");
    const expected = await adapter.read();
    const { arrayBuffer } = Blob.prototype;
    const change = { put: new Map([["out/1", "new"]]), remove: [], expected };
    const { now } = Date;
    Blob.prototype.arrayBuffer = () => new Promise(() => {});
    try {
      const control = new AbortController();
      const stopped = Promise.resolve(adapter.apply({ ...change, signal: control.signal }));
      control.abort();
      await expect(stopped).rejects.toMatchObject({ code: "stopped" });
      const waiting = Promise.resolve(adapter.apply(change));
      const later = put(db, "out", "by the app", "2");
      Date.now = () => now() + 60_000;
      await expect(waiting).rejects.toMatchObject({ code: "conflict" });
      await later;
    } finally {
      Date.now = now;
      Blob.prototype.arrayBuffer = arrayBuffer;
    }
    expect([...(await adapter.read()).keys()]).toEqual(["out/1", "out/2"]);
  }, 5_000);

  it("a store that is not there stops everything instead of reading as empty", async () => {
    const db = await database();
    await expect(Promise.resolve(idb(db, ["notes", "later"]).read())).rejects.toMatchObject({
      code: "data",
      message: "no object store later",
    });
    expect(() => idb(db, ["a/b"])).toThrow("cannot contain /");
  });

  it("refuses a store that numbers its records unless it is said whether others name them", async () => {
    const db = await database();
    const said: string[] = [];
    const { error } = console;
    console.error = (...args: unknown[]) => void said.push(args.join(" "));
    const make = (more: { standalone?: string[]; randomIds?: string[] } = {}) =>
      idbAdapter({ app: "tick", schema: 1, open: () => db, stores: ["auto", "log"], ...more });
    try {
      const adapter = make({ standalone: ["log"] });
      // At once, before anything is read.
      while (said.length === 0) await Bun.sleep(1);
      expect(said.join()).toMatch(/auto.*standalone.*randomIds/);
      expect(said.join()).not.toContain("log");
      await expect(Promise.resolve(adapter.read())).rejects.toMatchObject({
        code: "data",
        message: expect.stringContaining("standalone"),
      });
      const declared = make({ standalone: ["log"], randomIds: ["auto"] });
      expect((await declared.read()).size).toBe(0);
      const record = { id: 1, text: "mine" };
      expect(declared.fork?.('auto/~["n",1]', record, 7)).toBeUndefined();
      expect(declared.fork?.('log/~["n",1]', "mine", 7)?.[0]).toBe('log/~["n",7]');
      await Bun.sleep(5);
      expect(said).toHaveLength(1);
      expect(() => make({ standalone: ["other"] })).toThrow("other");
    } finally {
      console.error = error;
    }
  });

  it("a record that moves is never there twice, which a unique index refuses", async () => {
    const s = fakeGithub();
    const make = async (name: string, theme: string) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = new IDBFactory().open("app", 1);
        request.onupgradeneeded = () => {
          const store = { keyPath: "id", autoIncrement: true };
          const people = request.result.createObjectStore("people", store);
          people.createIndex("name", "name", { unique: true });
        };
        request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
      });
      await put(db, "people", { name });
      const settings = new Map<string, unknown>([["theme", theme]]);
      const adapter = joinAdapters("tick", 1, {
        db: idbAdapter({
          app: "tick",
          schema: 1,
          open: () => db,
          stores: ["people"],
          standalone: ["people"],
        }),
        settings: memoryAdapter(settings),
      });
      return { adapter, keep: device(s.fetch).open({ adapter }) };
    };
    const [a, b] = [await make("Alice", "dark"), await make("Bob", "light")];
    for (const { keep } of [a, b])
      expect(await keep.configure(s.target, { key: KEY, auto: false })).toMatchObject({
        status: "done",
      });
    const names = [...(await b.adapter.read()).values()].map(
      (value) => (value as { name?: string }).name,
    );
    expect(names.filter(Boolean).sort()).toEqual(["Alice", "Bob"]);
  });

  it("does not turn the records of one device over to a list of another", async () => {
    const s = fakeGithub();
    const make = async (name: string, more: object) => {
      const factory = new IDBFactory();
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = factory.open("app", 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore("lists", { keyPath: "id", autoIncrement: true });
          request.result.createObjectStore("tasks", { keyPath: "id" });
        };
        request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
      });
      const listId = await put(db, "lists", { name });
      await put(db, "tasks", { id: name, listId });
      const adapter = idbAdapter({
        app: "tick",
        schema: 1,
        open: () => db,
        stores: ["lists", "tasks"],
        ...more,
      });
      return device(s.fetch).open({ adapter });
    };
    const { error } = console;
    console.error = () => {};
    try {
      const keep = await make("Office", {});
      expect(await keep.configure(s.target, { key: KEY })).toMatchObject({
        error: { code: "data", message: expect.stringContaining("lists") },
      });
      expect(s.files.size).toBe(0);
    } finally {
      console.error = error;
    }
    // Said to have ids of the app: both versions of the list stay, and none is numbered again.
    const [a, b] = [
      await make("Groceries", { randomIds: ["lists"] }),
      await make("Office", { randomIds: ["lists"] }),
    ];
    for (const keep of [a, b])
      expect(await keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    expect(b.state.aside).toHaveLength(1);
  });

  it("keeps both of two records the database gave the same number on two devices", async () => {
    const s = fakeGithub();
    const make = async (text: string) => {
      const db = await database();
      await put(db, "auto", { text });
      await put(db, "log", text);
      const d = device(s.fetch);
      const adapter = idb(db);
      return { adapter, keep: d.open({ adapter }) };
    };
    const [a, b] = [await make("by a"), await make("by b")];
    for (const d of [a, b, a])
      expect(await d.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    const texts = async (d: { adapter: Adapter }) =>
      [...(await d.adapter.read()).values()]
        .map((v) => (typeof v === "string" ? v : (v as { text: string }).text))
        .sort();
    for (const d of [a, b]) expect(await texts(d)).toEqual(["by a", "by a", "by b", "by b"]);
    const records = await a.adapter.read();
    for (const [key, value] of records)
      if (key.startsWith("auto/")) expect(key).toBe(`auto/~["n",${(value as { id: number }).id}]`);
    expect(a.keep.state.aside).toEqual([]);
  });
});

/** As the browser's, with room for `room` characters. */
function storage(room = 1_000): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem(k, v) {
      const used = [...data].reduce((n, [key, value]) => n + (key === k ? 0 : value.length), 0);
      if (used + v.length > room) throw new DOMException("full", "QuotaExceededError");
      data.set(k, v);
    },
    removeItem: (k) => data.delete(k),
    clear: () => data.clear(),
  };
}

describe("localStorageAdapter", () => {
  it("keeps the named keys, or a prefix, and nothing else", () => {
    const s = storage();
    for (const key of ["tick:a", "tick:b", "theme", "other"]) s.setItem(key, key);
    const base = { app: "tick", schema: 1, storage: s };
    expect([
      ...(localStorageAdapter({ ...base, keys: { prefix: "tick:" } }).read() as Records).keys(),
    ]).toEqual(["tick:a", "tick:b"]);
    const listed = localStorageAdapter({ ...base, keys: ["theme", "absent"] });
    expect(plain(listed.read() as Records)).toEqual({ theme: "theme" });
    expect(listed.owns?.("other")).toBe(false);
  });

  it("puts everything back when there is no room", () => {
    const s = storage(20);
    s.setItem("a", "12345");
    s.setItem("b", "12345");
    const adapter = localStorageAdapter({
      app: "tick",
      schema: 1,
      keys: ["a", "b", "c"],
      storage: s,
    });
    const expected = adapter.read() as Records;
    const put = new Map([
      ["a", "x"],
      ["c", "x".repeat(30)],
    ]);
    expect(() => adapter.apply({ put, remove: ["b"], expected })).toThrow("full");
    expect(plain(adapter.read() as Records)).toEqual({ a: "12345", b: "12345" });
    expect(adapter.apply({ put: new Map([["a", "x"]]), remove: ["b"], expected: new Map() })).toBe(
      false,
    );
    expect(adapter.apply({ put: new Map([["a", "x"]]), remove: ["b"], expected })).toBe(true);
    expect(plain(adapter.read() as Records)).toEqual({ a: "x" });
  });

  it("two devices that each added to a list in one key keep both", async () => {
    const s = fakeGithub();
    const make = (items: unknown[]) => {
      const local = storage();
      local.setItem("todos", JSON.stringify(items));
      const adapter = localStorageAdapter({
        app: "tick",
        schema: 1,
        keys: ["todos"],
        storage: local,
      });
      const keep = device(s.fetch).open({ adapter });
      const ids = () =>
        JSON.parse(local.getItem("todos") as string).map((t: { id: number }) => t.id);
      const save = (list: unknown[]) => local.setItem("todos", JSON.stringify(list));
      return { keep, ids, save };
    };
    const [a, b] = [make([{ id: 1 }]), make([{ id: 2 }])];
    await a.keep.configure(s.target, { key: KEY });
    await b.keep.configure(s.target, { key: KEY });
    await a.keep.sync();
    expect(a.ids()).toEqual(b.ids());
    expect(a.ids().sort()).toEqual([1, 2]);
    // One deletes, the other adds.
    a.save([{ id: 2 }]);
    b.save([{ id: 1 }, { id: 2 }, { id: 3 }]);
    for (const d of [a, b, a]) expect(await d.keep.sync()).toMatchObject({ status: "done" });
    expect(a.ids()).toEqual([2, 3]);
    expect(b.ids()).toEqual([2, 3]);
    expect(a.keep.state.aside).toEqual([]);
  });
});

describe("joinAdapters", () => {
  it("keeps each part's records apart, hooks included", async () => {
    const one: Records = new Map([["k", 1]]);
    const two: Records = new Map([["k", "x"]]);
    const joined = joinAdapters("tick", 3, {
      notes: memoryAdapter(one, { atomic: true, label: (k) => `note ${k}` }),
      prefs: memoryAdapter(two, {
        atomic: true,
        skip: (k) => k === "cache",
        owns: (k) => k !== "new",
        migrate: (_, v) => `${v}!`,
        fork: (k, v) => [`${k}2`, v],
      }),
    });
    expect(joined).toMatchObject({ app: "tick", schema: 3, atomic: true });
    expect(plain(await joined.read())).toEqual({ "notes:k": 1, "prefs:k": "x" });
    expect(joined.label?.("notes:k", 1)).toBe("note k");
    expect(joined.label?.("prefs:k", 1)).toBeUndefined();
    expect([joined.skip?.("prefs:cache"), joined.skip?.("notes:cache")]).toEqual([true, false]);
    // `notes` does not tell which it keeps.
    expect(["notes:new", "prefs:new", "gone:k", "k"].map((k) => joined.owns?.(k))).toEqual([
      undefined,
      false,
      false,
      false,
    ]);
    expect([joined.migrate?.("prefs:k", "v", 1), joined.migrate?.("notes:k", 5, 1)]).toEqual([
      "v!",
      5,
    ]);
    expect(joined.fork?.("prefs:k", 1, 9)).toEqual(["prefs:k2", 1]);
    const expected = await joined.read();
    expect(
      await joined.apply({ put: new Map([["notes:k", 2]]), remove: ["prefs:k"], expected }),
    ).toBe(true);
    expect([one.get("k"), two.size]).toEqual([2, 0]);
    expect(await joined.apply({ put: new Map([["notes:k", 3]]), remove: [], expected })).toBe(
      false,
    );
    expect(() => joinAdapters("tick", 1, { "a:b": memoryAdapter(one) })).toThrow();
  });

  it("reads one place alone, however deep it is", async () => {
    const reads: string[] = [];
    const part = (name: string) =>
      memoryAdapter(new Map(), {
        read: () => {
          reads.push(name);
          return new Map([["k", name]]);
        },
      });
    const inner = joinAdapters("tick", 1, { b: part("b"), c: part("c") });
    const joined = joinAdapters("tick", 1, { a: part("a"), more: inner });
    expect(joined.place?.("more:c:k")).toBe("more:c:");
    expect(plain(await joined.read("more:c:"))).toEqual({ "more:c:k": "c" });
    expect(plain(await joined.read(joined.place?.("a:k")))).toEqual({ "a:k": "a" });
    expect(reads).toEqual(["c", "a"]);
    expect((await joined.read()).size).toBe(3);
  });
});
