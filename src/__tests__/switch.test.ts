import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { syncSwitch } from "../switch.js";
import type { Keep } from "../types.js";
import { device, everything, KEY, locks, type TestDevice } from "./devices.js";
import { fakeGithub } from "./fakes.js";

const given = { localStorage: globalThis.localStorage, indexedDB: globalThis.indexedDB };
let kept: Map<string, string>;
beforeEach(() => {
  kept = new Map();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  Object.assign(globalThis, { localStorage: storage, indexedDB: new IDBFactory() });
});
afterEach(() => void Object.assign(globalThis, given));

/** An app whose module that uses localkeep is loaded on demand. */
const app = (d: TestDevice, keep: Keep = d.keep) => {
  let loads = 0;
  let broken = false;
  const breaks = (on: boolean) => {
    broken = on;
  };
  const sync = syncSwitch("tick", async () => {
    loads++;
    if (broken) throw new Error("chunk not found");
    return { keep };
  });
  return { sync, loads: () => loads, breaks };
};

describe("the switch", () => {
  it("tells whether localkeep has something to do here, without loading it", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    const { sync, loads } = app(d);
    expect(sync.isSetUp()).toBe(false);
    s.before = (method) => (method === "PUT" ? new Response("{}", { status: 500 }) : undefined);
    await d.keep.configure(s.target, { key: KEY });
    // A setup that did not end: its key is here only.
    expect(sync.isSetUp()).toBe(true);
    await d.keep.forgetSetup(d.keep.state.unfinished?.id as string);
    expect(sync.isSetUp()).toBe(false);
    delete s.before;
    await d.keep.configure(s.target, { key: KEY });
    expect(sync.isSetUp()).toBe(true);
    d.keep.close();
    expect(sync.isSetUp()).toBe(true);
    const again = d.open();
    await again.disconnect();
    expect(sync.isSetUp()).toBe(false);
    expect(loads()).toBe(0);
  });

  it("loads once, and again after a failure; a change before that asks for nothing", async () => {
    const d = device(fakeGithub().fetch);
    let changes = 0;
    const keep = { changed: () => changes++, forget: () => d.keep.forget() } as unknown as Keep;
    const { sync, loads, breaks } = app(d, keep);
    sync.changed();
    expect(loads()).toBe(0);
    breaks(true);
    await expect(sync.load()).rejects.toThrow("chunk");
    breaks(false);
    expect((await sync.load()).keep).toBe(keep);
    await sync.load();
    expect(loads()).toBe(2);
    sync.changed();
    await Bun.sleep(0);
    expect(changes).toBe(1);
  });

  it("loads the module in a tab already open once another one has set sync up, and sends what is typed there", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    const events = new EventTarget();
    const { addEventListener } = globalThis;
    Object.assign(globalThis, { addEventListener: events.addEventListener.bind(events) });
    const due: (() => void)[] = [];
    const later = (run: () => void) => {
      due.push(run);
      return () => {};
    };
    const tab = () => {
      let loads = 0;
      const { load: _, ...sync } = syncSwitch("tick", async () => {
        loads++;
        const keep = d.open({}, { later });
        return { keep };
      });
      return { sync, loads: () => loads };
    };
    try {
      const [told, typing] = [tab(), tab()];
      const event = (newValue: string | null, key = "localkeep:tick") =>
        void events.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
      event(null);
      event("1", "localkeep:other");
      told.sync.changed();
      await Bun.sleep(1);
      expect(told.loads()).toBe(0);
      await d.keep.configure(s.target, { key: KEY });
      typing.sync.changed();
      expect([told.loads(), typing.loads()]).toEqual([0, 1]);
      d.data.set("n/1", 2);
      event("1");
      await Bun.sleep(20);
      expect([told.loads(), typing.loads()]).toEqual([1, 1]);
      for (let run = due.shift(); run; run = due.shift()) run();
      await Bun.sleep(50);
      const other = device(s.fetch);
      await other.keep.configure(s.target, { key: KEY });
      expect(other.data.get("n/1")).toBe(2);
    } finally {
      Object.assign(globalThis, { addEventListener });
    }
  });

  it("forgets everything before the app erases its data, and the storage keeps its backup", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", "kept there");
    const { sync } = app(d);
    await d.keep.configure(s.target, { key: KEY });
    d.data.set("n/1", "changed");
    const other = device(s.fetch);
    await other.keep.configure(s.target, { key: KEY });
    other.data.set("n/1", "elsewhere");
    await other.keep.sync();
    d.data.set("n/1", "here");
    await d.keep.sync();
    expect(d.keep.state.copies.length + d.keep.state.aside.length).toBeGreaterThan(0);
    const before = new Map(s.files);
    await sync.forget();
    d.data.clear();
    expect(sync.isSetUp()).toBe(false);
    expect(d.keep.state).toMatchObject({ copies: [], aside: [] });
    expect(d.keep.state.target).toBeUndefined();
    expect(await everything(d)).toBe("");
    expect(s.files).toEqual(before);
    expect(await d.keep.sync()).toMatchObject({ error: { code: "invalid" } });
    // It starts again as new.
    expect(await d.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    expect(d.data.has("n/1")).toBe(true);
  });

  it("forgets even settings that cannot be read, and without its module", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    await d.keep.configure(s.target, { key: KEY });
    const { decrypt } = crypto.subtle;
    crypto.subtle.decrypt = async () => {
      throw new DOMException("", "OperationError");
    };
    try {
      await app(d).sync.forget();
    } finally {
      crypto.subtle.decrypt = decrypt;
    }
    expect(await d.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });

    Object.assign(globalThis, { indexedDB: d.factory });
    const { sync, breaks } = app(d);
    breaks(true);
    await sync.forget();
    expect(sync.isSetUp()).toBe(false);
    expect(await everything(d)).toBe("");
  });

  /** Another tab that lets go of nothing: an older build, or one the browser froze. */
  const held = async (d: TestDevice) => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = d.factory.open("localkeep:tick");
      request.onsuccess = () => resolve(request.result);
    });
    const names = (store: string) =>
      new Promise<IDBValidKey[]>((resolve) => {
        const request = db.transaction(store).objectStore(store).getAllKeys();
        request.onsuccess = () => resolve(request.result);
      });
    return { db, left: async () => [...(await names("kv")), ...(await names("copies"))] };
  };

  it("leaves nothing with its module, even while another tab holds the database", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", "mine");
    await d.keep.configure(s.target, { key: KEY });
    const { db, left } = await held(d);
    expect(await left()).not.toEqual([]);
    await app(d).sync.forget();
    expect(await left()).toEqual([]);
    db.close();
  });

  it("leaves nothing without its module, even while another tab holds the database", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", "mine");
    await d.keep.configure(s.target, { key: KEY });
    const { db, left } = await held(d);
    Object.assign(globalThis, { indexedDB: d.factory });
    const { sync, breaks } = app(d);
    breaks(true);
    await sync.forget();
    expect(await left()).toEqual([]);
    expect(sync.isSetUp()).toBe(false);
    // Nothing waits for that tab: asked again, or set up again, all goes on.
    await sync.forget();
    expect(await d.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    db.close();
  });

  it("says when it could not forget, with its module or without", async () => {
    for (const broken of [true, false]) {
      const s = fakeGithub();
      const d = device(s.fetch);
      await d.keep.configure(s.target, { key: KEY });
      const { db, left } = await held(d);
      const store = Object.getPrototypeOf(db.transaction("kv").objectStore("kv"));
      Object.assign(globalThis, { indexedDB: d.factory });
      const { sync, breaks } = app(d);
      const { clear } = store;
      breaks(broken);
      store.clear = () => {
        throw new DOMException("", "UnknownError");
      };
      try {
        await expect(sync.forget()).rejects.toBeDefined();
      } finally {
        store.clear = clear;
      }
      expect(sync.isSetUp()).toBe(true);
      expect(await left()).toContain("settings");
      // Nothing is left waiting for the other tab to let go of the database.
      const late = Bun.sleep(500).then(() => "late");
      expect(await Promise.race([sync.forget().then(() => "done"), late])).toBe("done");
      expect(await left()).not.toContain("settings");
      expect(sync.isSetUp()).toBe(false);
      db.close();
    }
  });

  it("knows again that sync is set up after a sync, whatever the app did to its localStorage", async () => {
    const s = fakeGithub();
    const other = device(s.fetch);
    other.data.set("n/1", 1);
    await other.keep.configure(s.target, { key: KEY });
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    await d.keep.configure(s.target, { key: KEY });
    const { sync } = app(d);
    kept.clear();
    expect(sync.isSetUp()).toBe(false);
    expect(await d.keep.sync()).toMatchObject({ status: "done", wrote: false });
    expect(sync.isSetUp()).toBe(true);
    kept.clear();
    d.data.clear();
    expect(await d.keep.sync()).toMatchObject({ status: "question", question: { empty: true } });
    expect(await d.keep.answer("keep")).toMatchObject({ status: "done" });
    expect(sync.isSetUp()).toBe(true);
    await d.keep.disconnect();
    expect(sync.isSetUp()).toBe(false);
  });

  it("has nothing to forget in a browser without databases, with its module or without", async () => {
    Object.assign(globalThis, { indexedDB: undefined });
    const d = device(fakeGithub().fetch, {}, { indexedDB: undefined });
    await d.keep.forget();
    await app(d).sync.forget();
    d.keep.close();
  });

  it("makes no database to forget where there is none", async () => {
    const d = device(fakeGithub().fetch);
    const factory = new IDBFactory();
    Object.assign(globalThis, { indexedDB: factory });
    const { sync, breaks } = app(d);
    breaks(true);
    await sync.forget();
    expect(await factory.databases()).toEqual([]);
  });

  it("forgets without its module, whatever another tab is writing", async () => {
    const s = fakeGithub();
    const shared = locks();
    const d = device(s.fetch, {}, { locks: shared });
    await d.keep.configure(s.target, { key: KEY });
    const { decrypt } = crypto.subtle;
    let go = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    let reads = 0;
    crypto.subtle.decrypt = (async (...args: Parameters<typeof decrypt>) => {
      const plain = await decrypt.apply(crypto.subtle, args);
      if (++reads === 2) await gate;
      return plain;
    }) as typeof decrypt;
    const before = Object.getOwnPropertyDescriptor(navigator, "locks");
    Object.defineProperty(navigator, "locks", { value: shared, configurable: true });
    Object.assign(globalThis, { indexedDB: d.factory });
    try {
      const auto = d.keep.setAuto(false).catch(() => {});
      while (reads < 2) await Bun.sleep(1);
      const { sync, breaks } = app(d);
      breaks(true);
      const forgotten = sync.forget();
      await Bun.sleep(20);
      go();
      await Promise.all([auto, forgotten]);
    } finally {
      crypto.subtle.decrypt = decrypt;
      if (before) Object.defineProperty(navigator, "locks", before);
      else Reflect.deleteProperty(navigator, "locks");
    }
    const fresh = d.open();
    while (!fresh.state.ready) await Bun.sleep(1);
    expect(fresh.state.target).toBeUndefined();
    expect(await fresh.readKey()).toBeUndefined();
  });
});
