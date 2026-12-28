import { describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { idbAdapter, joinAdapters, localStorageAdapter } from "../index.js";
import { syncSwitch } from "../switch.js";
import type { Adapter, Keep, Records, SyncResult } from "../types.js";
import { device, KEY, locks, memoryAdapter, memoryStorage, pass, plain } from "./devices.js";
import { type FakeStorage, fakeGithub, fakeS3, STORAGES } from "./fakes.js";

/** What the user does while a sync is at work, in an app that keeps its data in several places. */

const ok = async (result: Promise<SyncResult>) => {
  const r = await result;
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return r;
};
const link = (keep: Keep, s: FakeStorage, auto = false) =>
  ok(keep.configure(s.target, { key: KEY, auto }));

type Task = { id: string; done: boolean };
/** Preferences in localStorage, tasks in IndexedDB. `before` runs before one of them writes, or is read (`read tasks`). */
async function app(s: FakeStorage, before: Record<string, () => unknown> = {}, tasksFirst = false) {
  const storage = memoryStorage();
  const factory = new IDBFactory();
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = factory.open("app", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("tasks", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
  });
  const run = <T>(work: (s: IDBObjectStore) => IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      const tx = db.transaction("tasks", "readwrite");
      const request = work(tx.objectStore("tasks"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  const slow = (name: string, part: Adapter): Adapter => ({
    ...part,
    async read() {
      await before[`read ${name}`]?.();
      return part.read();
    },
    async apply(changes) {
      await before[name]?.();
      const done = await part.apply(changes);
      await before[`wrote ${name}`]?.();
      return done;
    },
  });
  const prefs = localStorageAdapter({ app: "tick", schema: 1, keys: { prefix: "p:" }, storage });
  const tasks = idbAdapter({ app: "tick", schema: 1, open: () => db, stores: ["tasks"] });
  const parts = [
    ["prefs", slow("prefs", prefs)] as const,
    ["tasks", slow("tasks", tasks)] as const,
  ];
  const adapter = joinAdapters("tick", 1, Object.fromEntries(tasksFirst ? parts.reverse() : parts));
  const d = device(s.fetch, adapter);
  return {
    d,
    keep: d.keep,
    storage,
    put: (task: Task) => run((t) => t.put(task)),
    remove: (id: string) => run((t) => t.delete(id)),
    all: async () => ({
      ...Object.fromEntries(
        [...((await prefs.read()) as Records)].map(([key, value]) => [key.slice(2), value]),
      ),
      ...Object.fromEntries((await run<Task[]>((t) => t.getAll())).map((t) => [t.id, t.done])),
    }),
  };
}

describe("while a sync writes in one place, then in another", () => {
  it("the user's own change that is the same as one that comes proves nothing of the others", async () => {
    const s = fakeGithub();
    const before: Record<string, () => unknown> = {};
    const [a, b] = [await app(s), await app(s, before)];
    a.storage.setItem("p:lang", "en");
    await a.put({ id: "one", done: false });
    await link(a.keep, s);
    await link(b.keep, s);
    a.storage.setItem("p:lang", "fr");
    await a.put({ id: "one", done: true });
    await a.put({ id: "two", done: false });
    await ok(a.keep.sync());
    before.tasks = async () => {
      delete before.tasks;
      await b.put({ id: "one", done: true });
    };
    await ok(b.keep.sync());
    const all = { lang: "fr", one: true, two: false };
    expect(await b.all()).toEqual(all);
    const fresh = await app(s);
    await link(fresh.keep, s);
    expect(await fresh.all()).toEqual(all);
    await ok(a.keep.sync());
    expect(await a.all()).toEqual(all);
  });

  it("what is deleted from the first one stays deleted", async () => {
    const s = fakeGithub();
    const before: Record<string, () => unknown> = {};
    const [a, b] = [await app(s), await app(s, before)];
    a.storage.setItem("p:theme", "light");
    await a.put({ id: "one", done: false });
    await link(a.keep, s);
    await link(b.keep, s);
    a.storage.setItem("p:theme", "dark");
    a.storage.setItem("p:draft", "hello");
    await a.put({ id: "one", done: true });
    await ok(a.keep.sync());
    before.tasks = () => {
      expect(b.storage.getItem("p:draft")).toBe("hello");
      b.storage.removeItem("p:draft");
    };
    await ok(b.keep.sync());
    delete before.tasks;
    const all = { theme: "dark", one: true };
    await ok(b.keep.sync());
    expect(await b.all()).toEqual(all);
    await ok(a.keep.sync());
    expect(await a.all()).toEqual(all);
  });
});

describe("just after a sync wrote in one place", () => {
  /** B has the light theme; A made it dark and added a draft, that B's next sync writes in localStorage. */
  const start = async (s: FakeStorage, tasksFirst = false) => {
    const before: Record<string, () => unknown> = {};
    const [a, b] = [await app(s), await app(s, before, tasksFirst)];
    a.storage.setItem("p:theme", "light");
    await a.put({ id: "one", done: false });
    await link(a.keep, s);
    await link(b.keep, s);
    a.storage.setItem("p:theme", "dark");
    a.storage.setItem("p:draft", "hello");
    await ok(a.keep.sync());
    const end = async (all: Record<string, unknown>) => {
      await ok(b.keep.sync());
      expect(await b.all()).toEqual(all);
      await ok(a.keep.sync());
      expect(await a.all()).toEqual(all);
    };
    return { b, before, end };
  };

  for (const [name, make] of STORAGES) {
    it(`what is deleted there while another place is read stays deleted (${name})`, async () => {
      for (const tasksFirst of [true, false]) {
        const { b, before, end } = await start(make(), tasksFirst);
        before["read tasks"] = () => {
          if (b.storage.getItem("p:draft") !== "hello") return;
          delete before["read tasks"];
          b.storage.removeItem("p:draft");
        };
        await ok(b.keep.sync());
        // No other place may be read before the end: then the user does it just after.
        delete before["read tasks"];
        b.storage.removeItem("p:draft");
        await end({ theme: "dark", one: false });
      }
    });

    it(`what is deleted there before that very place is read again stays deleted (${name})`, async () => {
      for (const when of ["wrote prefs", "read prefs"]) {
        const { b, before, end } = await start(make());
        before[when] = () => {
          if (b.storage.getItem("p:draft") !== "hello") return;
          delete before[when];
          b.storage.removeItem("p:draft");
        };
        await ok(b.keep.sync());
        await end({ theme: "dark", one: false });
      }
    });

    it(`a reading that fails once undoes nothing of what the user does next (${name})`, async () => {
      for (const which of ["read prefs", "read tasks"]) {
        const { b, before, end } = await start(make());
        before[which] = () => {
          if (b.storage.getItem("p:draft") !== "hello") return;
          delete before[which];
          throw new Error("busy");
        };
        await b.keep.sync();
        expect(await b.all()).toMatchObject({ theme: "dark", draft: "hello" });
        b.storage.setItem("p:theme", "light");
        b.storage.removeItem("p:draft");
        await end({ theme: "light", one: false });
      }
    });
  }

  it("what could not be looked at again, and is not there, is set aside", async () => {
    const { b, before, end } = await start(fakeGithub());
    before["read prefs"] = () => {
      if (b.storage.getItem("p:draft") !== "hello") return;
      delete before["read prefs"];
      throw new Error("busy");
    };
    expect(await b.keep.sync()).toMatchObject({ error: { code: "data" } });
    b.storage.removeItem("p:draft");
    await end({ theme: "dark", one: false });
    expect(b.keep.state.aside.map(({ key }) => key)).toEqual(["prefs:p:draft"]);
    await b.keep.restoreAside(b.keep.state.aside[0]?.id as string);
    expect(b.storage.getItem("p:draft")).toBe("hello");
  });
});

describe("an adapter that drops what it does not know, joined with another", () => {
  /** `owns`: what it says it keeps, when it says so. */
  const joined = (owns?: Adapter["owns"]) => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    const [prefs, notes]: [Records, Records] = [new Map(), new Map()];
    const own = memoryAdapter(notes, { atomic: true, ...(owns ? { owns } : {}) });
    const adapter = joinAdapters("tick", 1, {
      prefs: memoryAdapter(prefs, { atomic: true }),
      notes: {
        ...own,
        apply: ({ put, ...more }) =>
          own.apply({ ...more, put: new Map([...put].filter(([key]) => key.startsWith("n/"))) }),
      },
    });
    a.data.set("prefs:theme", "dark");
    a.data.set("notes:n/1", "note");
    a.data.set("notes:m/1", "of a later version");
    b.keep = b.open({ adapter });
    return { s, a, b, prefs, notes };
  };

  it("has it deleted nowhere when it does not say what it keeps", async () => {
    const { s, a, b, notes } = joined();
    await link(a.keep, s);
    await link(b.keep, s);
    notes.set("n/2", "mine");
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.data.size).toBe(4);
  });

  it("loses nothing when it says so and is wrong", async () => {
    const { s, a, b } = joined(() => true);
    await link(a.keep, s);
    await link(b.keep, s);
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.keep.state.aside.map(({ key }) => key)).toEqual(["notes:m/1"]);
    await a.keep.restoreAside(a.keep.state.aside[0]?.id as string);
    expect(a.data.get("notes:m/1")).toBe("of a later version");
  });
});

describe("a page that closes just before it writes in the app", () => {
  it("a record the user makes the same tells nothing for sure of the others: none is lost", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    a.data.set("n/1", "old");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("n/2", "b");
    a.data.set("n/3", "c");
    await ok(a.keep.sync());
    b.keep = b.open({ adapter: memoryAdapter(b.data, { atomic: true }) });
    await new Promise<void>((resolve) => {
      const apply = () => {
        resolve();
        return new Promise<never>(() => {});
      };
      const adapter = memoryAdapter(b.data, { atomic: true, apply });
      void b.open({ adapter }, { locks: locks() }).sync();
    });
    b.data.set("n/3", "c");
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual(plain(b.data));
    // Perhaps deleted by the user: set aside, to put back.
    expect(a.keep.state.aside.map(({ key }) => key)).toEqual(["n/2"]);
    await a.keep.restoreAside(a.keep.state.aside[0]?.id as string);
    expect(a.data.get("n/2")).toBe("b");
  });
});

/** Trims what it is given, and says so. */
const trimming = (data: Records): Adapter => {
  const own = memoryAdapter(data, { atomic: true });
  return {
    ...own,
    async apply(changes) {
      if ((await own.apply(changes)) === false) return false;
      const long = [...changes.put].filter(([, v]) => String(v) !== String(v).trim());
      for (const [key, value] of long) data.set(key, String(value).trim());
      if (long.length > 0) changes.wrote?.();
      return long.length === 0;
    },
  };
};

describe("an adapter that normalizes, joined with another", () => {
  const joined = () => {
    const d = device(fakeGithub().fetch);
    const [names, notes]: [Records, Records] = [new Map(), new Map()];
    const adapter = joinAdapters("tick", 1, {
      names: trimming(names),
      notes: memoryAdapter(notes, { atomic: true }),
    });
    d.keep = d.open({ adapter });
    return { d, names, notes };
  };

  it("takes a whole file in place of its data, once", async () => {
    const [a, b] = [joined(), joined()];
    a.names.set("me", " Alex ");
    a.names.set("you", "Sam");
    a.notes.set("n", "new");
    b.names.set("me", "old");
    b.notes.set("gone", "x");
    const file = await a.d.keep.exportFile();
    expect(await b.d.keep.importFile(file, { mode: "replace" })).toEqual({
      added: 2,
      replaced: 1,
      removed: 1,
      kept: 0,
    });
    expect([plain(b.names), plain(b.notes)]).toEqual([{ me: "Alex", you: "Sam" }, { n: "new" }]);
    expect(b.d.keep.state.copies).toHaveLength(1);
  });

  it("puts a safety copy back, once", async () => {
    const b = joined();
    b.names.set("me", " Alex ");
    b.notes.set("n", "old");
    const a = joined();
    a.names.set("me", "Sam");
    a.notes.set("n", "new");
    await b.d.keep.importFile(await a.d.keep.exportFile(), { mode: "replace" });
    await b.d.keep.restoreCopy(b.d.keep.state.copies[0]?.id as string);
    expect([plain(b.names), plain(b.notes)]).toEqual([{ me: "Alex" }, { n: "old" }]);
    expect(b.d.keep.state.copies).toHaveLength(2);
  });
});

describe("records that are each in a place of their own", () => {
  const names = (key: string) => (key.startsWith("n/") ? "notes" : key);
  const make = (more: Partial<Adapter> = {}) => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    const adapter = { ...trimming(b.data), place: names, ...more };
    b.keep = b.open({ adapter });
    return { s, a, b, adapter };
  };

  it("are written one at a time, and what the app makes of each is taken in", async () => {
    const { s, a, b } = make();
    a.data.set("me/1", "Alex");
    a.data.set("me/2", "Sam");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("me/1", " Alex ");
    a.data.set("me/2", "Samuel");
    a.data.set("n/1", "note");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    const all = { "me/1": "Alex", "me/2": "Samuel", "n/1": "note" };
    expect([plain(a.data), plain(b.data)]).toEqual([all, all]);
    const file = await a.keep.exportFile();
    const { b: c } = make();
    c.data.set("me/1", "old");
    a.data.set("me/1", " Alex ");
    expect(await c.keep.importFile(file, { mode: "replace" })).toMatchObject({ replaced: 1 });
    expect(await c.keep.importFile(await a.keep.exportFile(), { mode: "replace" })).toMatchObject({
      replaced: 1,
    });
    expect(plain(c.data)).toEqual(all);
  });

  it("those of one place come together, as an index that refuses two equal ones needs", async () => {
    const together: string[][] = [];
    const { s, a, b } = make({
      apply: (changes) => {
        together.push([...changes.put.keys()]);
        return own.apply(changes);
      },
    });
    const own = memoryAdapter(b.data, { atomic: true });
    a.data.set("n/1", "u");
    a.data.set("n/2", "v");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("n/1", "v");
    a.data.set("n/2", "u");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    expect(together).toEqual([
      ["n/1", "n/2"],
      ["n/1", "n/2"],
    ]);
    expect(plain(b.data)).toEqual({ "n/1": "v", "n/2": "u" });
  });

  it("each tells for itself when the page closes between two of them", async () => {
    let left = 1;
    const { s, a, b, adapter } = make();
    a.data.set("me/1", "Alex");
    a.data.set("me/2", "Sam");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("me/1", "Al");
    a.data.set("me/2", "Samuel");
    await ok(a.keep.sync());
    await new Promise<void>((resolve) => {
      const apply: Adapter["apply"] = (changes) => {
        if (left-- > 0) return adapter.apply(changes);
        resolve();
        return new Promise<never>(() => {});
      };
      void b.open({ adapter: { ...adapter, apply } }, { locks: locks() }).sync();
    });
    expect(plain(b.data)).toEqual({ "me/1": "Al", "me/2": "Sam" });
    b.data.set("me/1", "Alex");
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "me/1": "Alex", "me/2": "Samuel" });
    expect(b.keep.state.aside).toEqual([]);
  });
});

describe("a sync, an import or a restore that tries again and again", () => {
  it("keeps what was there first, when the app changes the very object it gave", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    a.data.set("me/1", { name: "Imported" });
    a.data.set("n/1", "imported");
    const me = { name: "Original" };
    b.data.set("me/1", me);
    b.data.set("n/1", "original");
    const own = memoryAdapter(b.data, { atomic: true });
    let typed = false;
    b.keep = b.open({
      adapter: {
        ...own,
        place: (key) => key.slice(0, 2),
        read: () => new Map(b.data),
        owns: () => true,
        async apply(changes) {
          const next = changes.put.get("me/1") as typeof me | undefined;
          if (next) {
            Object.assign(me, next);
            if (!typed) b.data.set("n/1", "typed meanwhile");
            typed = true;
            return true;
          }
          return own.apply(changes);
        },
      },
    });
    while (!b.keep.state.ready) await Bun.sleep(1);
    await b.keep.importFile(await a.keep.exportFile(), { mode: "replace" });
    expect(plain(b.data)).toEqual({ "me/1": { name: "Imported" }, "n/1": "imported" });
    b.keep = b.open({ adapter: memoryAdapter(b.data) });
    while (!b.keep.state.ready) await Bun.sleep(1);
    b.data.clear();
    for (const { id } of b.keep.state.copies) await b.keep.restoreCopy(id);
    expect(plain(b.data)).toEqual({ "me/1": { name: "Original" }, "n/1": "typed meanwhile" });
  });

  it("adds one safety copy, of what was there first and of what the user made of it since", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    a.data.set("n/1", "one");
    a.data.set("n/2", "two");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("n/1", "one from a");
    a.data.set("n/2", "two from a");
    await ok(a.keep.sync());
    let times = 0;
    const own = memoryAdapter(b.data, { atomic: true });
    b.keep = b.open({
      adapter: {
        ...own,
        apply: () => {
          if (times++ === 2) b.data.set("n/3", "typed meanwhile");
          return false;
        },
      },
    });
    const file = await a.keep.exportFile();
    for (const work of [
      () => b.keep.sync(),
      () => b.keep.importFile(file, { mode: "replace" }).catch(({ code }) => ({ error: { code } })),
    ]) {
      times = 0;
      const { length } = b.keep.state.copies;
      expect(await work()).toMatchObject({ error: { code: "conflict" } });
      expect(times).toBe(5);
      expect(b.keep.state.copies).toHaveLength(length + 1);
    }
    expect(b.keep.state.copies[0]?.count).toBe(3);
    b.keep = b.open({ adapter: own });
    while (!b.keep.state.ready) await Bun.sleep(1);
    b.data.clear();
    await b.keep.restoreCopy(b.keep.state.copies[0]?.id as string);
    expect(plain(b.data)).toEqual({ "n/1": "one", "n/2": "two", "n/3": "typed meanwhile" });
  });

  it("keeps in another one what the user made of what it had written", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    a.data.set("n/1", "first");
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("n/1", "second");
    await ok(a.keep.sync());
    let times = 0;
    s.before = async (method, path) => {
      if (method !== "PUT" || !path.endsWith("tick.lk") || times++ > 0) return undefined;
      delete s.before;
      a.data.set("n/1", "third, and longer");
      a.data.set("n/2", "x");
      await ok(a.keep.sync());
      b.data.set("n/1", "typed");
      return undefined;
    };
    b.data.set("n/4", "here");
    await ok(b.keep.sync());
    const kept: unknown[] = [];
    for (const { id } of b.keep.state.copies) {
      await b.keep.restoreCopy(id);
      kept.push(b.data.get("n/1"));
    }
    kept.push(...b.keep.state.aside.map(({ key }) => key));
    expect(kept).toContain("first");
    expect(kept.includes("typed") || kept.includes("n/1")).toBe(true);
  });
});

describe("a keep that is closed during its first setup", () => {
  it("leaves the flag that has it loaded next time", async () => {
    const kept = new Map<string, string>();
    const given = globalThis.localStorage;
    const flags = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    };
    Object.assign(globalThis, { localStorage: flags });
    try {
      const s = fakeGithub();
      const a = device(s.fetch);
      a.data.set("n/1", 1);
      await link(a.keep, s);
      kept.clear();
      const b = device(s.fetch);
      const { isSetUp } = syncSwitch("tick", () => Promise.reject(new Error("unused")));
      let closing: Promise<void> | undefined;
      const keep: Keep = b.open({
        onApplied: () => {
          closing = keep.close();
        },
      });
      expect(isSetUp()).toBe(false);
      await link(keep, s, true);
      await closing;
      expect(isSetUp()).toBe(true);
      const again = b.open();
      await again.disconnect();
      expect(isSetUp()).toBe(false);
    } finally {
      Object.assign(globalThis, { localStorage: given });
    }
  });
});

describe("a keep closed at once, as when its app locks", () => {
  it("sends nothing more of a setup, which can be finished later", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    a.data.set("n/1", 1);
    let closing: Promise<void> | undefined;
    s.before = (method) => {
      if (method === "GET") closing ??= a.keep.close({ now: true });
      return undefined;
    };
    expect(await a.keep.configure(s.target, { key: KEY })).toMatchObject({
      status: "error",
      error: { code: "stopped" },
    });
    await closing;
    expect(s.files.size).toBe(0);
    delete s.before;
    await link(a.open(), s);
    // Its records had come: it is offered again, and what is here goes nowhere else before.
    const b = device(s.fetch);
    b.data.set("n/2", 2);
    let left: Promise<void> | undefined;
    const keep: Keep = b.open({
      onApplied: () => {
        left = keep.close({ now: true });
      },
    });
    const { length } = s.calls;
    expect(await keep.configure(s.target, { key: KEY })).toMatchObject({ status: "error" });
    await left;
    expect(s.calls.slice(length).filter((c) => c.method === "PUT")).toEqual([]);
    const again = b.open();
    while (!again.state.ready) await Bun.sleep(1);
    expect(again.state).toMatchObject({ suspended: true, target: undefined });
    expect(await again.finishSetup(again.state.unfinished?.id as string)).toMatchObject({
      status: "done",
      wrote: true,
    });
    again.close();
  });
});

describe("settings saved again in one tab", () => {
  const start = async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    a.data.set("n/1", 1);
    await link(a.keep, s, true);
    const other = a.open();
    while (!other.state.ready) await Bun.sleep(1);
    a.data.set("n/1", 2);
    let go = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    const sending = new Promise<void>((resolve) => {
      s.before = async (method, path) => {
        if (method !== "PUT" || !path.endsWith("tick.lk")) return undefined;
        delete s.before;
        resolve();
        await gate;
        return undefined;
      };
    });
    return { s, a, other, sending, go: () => go() };
  };

  it("leave automatic syncs off when another tab has turned them off meanwhile", async () => {
    const { s, a, other, sending, go } = await start();
    const saved = a.keep.configure(s.target, { key: KEY });
    await sending;
    await other.setAuto(false);
    go();
    await ok(saved);
    const fresh = a.open();
    while (!fresh.state.ready) await Bun.sleep(1);
    expect([a.keep.state.auto, fresh.state.auto]).toEqual([false, false]);
  });

  it("leave them off too when that was while it waited for its turn, or before it was finished", async () => {
    const { s, a, other, sending, go } = await start();
    const first = a.keep.sync();
    await sending;
    const saved = a.keep.configure(s.target, { key: KEY });
    await other.setAuto(false);
    go();
    await Promise.all([ok(first), ok(saved)]);
    expect(a.keep.state.auto).toBe(false);
    await a.keep.setAuto(true);
    const elsewhere = { ...s.target, folder: "elsewhere" } as typeof s.target;
    s.before = (method, path) =>
      method === "PUT" && path.endsWith("tick.lk") ? new Response("", { status: 500 }) : undefined;
    expect(await a.keep.configure(elsewhere, { key: KEY })).toMatchObject({ status: "error" });
    delete s.before;
    await other.setAuto(false);
    await ok(a.keep.finishSetup(a.keep.state.unfinished?.id as string));
    expect(a.keep.state.auto).toBe(false);
  });

  it("turn them on again when that is what was asked last", async () => {
    const { s, a, other, sending, go } = await start();
    go();
    await other.setAuto(false);
    const saved = a.keep.configure(s.target, { key: KEY });
    await sending;
    await ok(saved);
    expect(a.keep.state.auto).toBe(true);
  });
});

describe("what is edited while another storage is set up", () => {
  it("is sent by itself once that has ended, from any tab", async () => {
    const s = fakeS3();
    const at = (folder: string) => ({ ...s.target, folder }) as typeof s.target;
    const work = device(s.fetch);
    work.data.set("w/1", "work");
    await ok(work.keep.configure(at("work"), { key: KEY }));
    for (const which of ["the same tab", "another tab"]) {
      const folder = `home ${which}`;
      const timers: (() => void)[][] = [[], []];
      const later = (tab: number) => (run: () => void) => {
        timers[tab]?.push(run);
        return () => {
          timers[tab] = (timers[tab] ?? []).filter((t) => t !== run);
        };
      };
      const ports: BroadcastChannel[] = [];
      const channel = () => {
        const port = {
          postMessage: (data: unknown) => {
            for (const p of ports)
              if (p !== port) queueMicrotask(() => p.onmessage?.({ data } as MessageEvent));
          },
          close: () => {},
        } as unknown as BroadcastChannel;
        ports.push(port);
        return port;
      };
      const d = device(s.fetch);
      d.keep.close();
      d.data.set("p/1", "personal");
      const tabs = [0, 1].map((tab) => d.open({}, { later: later(tab), channel }));
      const [one, two] = tabs as [Keep, Keep];
      await ok(one.configure(at(folder), { key: `${"B".repeat(42)}A`, auto: true }));
      await ok(two.sync());
      while (!two.state.auto || two.state.syncing) await Bun.sleep(1);
      for (const tab of [0, 1]) timers[tab] = [];
      pass(3_600_000);
      const mine = which === "the same tab" ? 0 : 1;
      s.before = async (method, path) => {
        if (method !== "PUT" || !path.endsWith("work/tick.lk")) return undefined;
        delete s.before;
        expect(d.data.get("w/1")).toBe("work");
        d.data.set("p/1", `edited in ${which}`);
        tabs[mine]?.changed();
        for (const run of timers[mine]?.splice(0) ?? []) run();
        await Bun.sleep(20);
        return undefined;
      };
      await ok(one.configure(at("work"), { key: KEY }));
      await Bun.sleep(20);
      expect(timers[mine]).toHaveLength(1);
      for (const run of timers[mine]?.splice(0) ?? []) run();
      await Bun.sleep(50);
      const fresh = device(s.fetch);
      await ok(fresh.keep.configure(at("work"), { key: KEY, auto: false }));
      expect(fresh.data.get("p/1")).toBe(`edited in ${which}`);
      for (const tab of tabs) tab.close();
      await ok(work.keep.sync());
      work.data.delete("p/1");
      await ok(work.keep.sync());
    }
  });
});

describe("an app whose store goes through JSON", () => {
  it("has edited nothing when a merge leaves a property undefined", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    const b = device(s.fetch);
    const merge = (_: string, _base: unknown, l: unknown, r: unknown) => ({
      ...(l as object),
      ...(r as object),
      tags: undefined,
    });
    const own = memoryAdapter(b.data, { atomic: true, merge });
    b.keep = b.open({
      adapter: {
        ...own,
        async apply(changes) {
          if ((await own.apply(changes)) === false) return false;
          for (const [key, value] of changes.put)
            b.data.set(key, JSON.parse(JSON.stringify(value)));
          return true;
        },
      },
    });
    a.data.set("card/1", { name: "one" });
    a.data.set("card/2", { name: "two" });
    await link(a.keep, s);
    await link(b.keep, s);
    a.data.set("card/1", { name: "one", shop: "x" });
    b.data.set("card/1", { name: "one", note: "y" });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.data.get("card/1")).toStrictEqual({ name: "one", note: "y", shop: "x" });
    a.data.delete("card/1");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect([plain(a.data), plain(b.data)]).toEqual([
      { "card/2": { name: "two" } },
      { "card/2": { name: "two" } },
    ]);
  });
});

describe("a database that another tab does not let go", () => {
  it("can be opened as soon as it was forgotten without the module", async () => {
    const s = fakeS3();
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    await link(d.keep, s);
    d.keep.close();
    const held = await new Promise<IDBDatabase>((resolve) => {
      const request = d.factory.open("localkeep:tick");
      request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
    });
    const given = globalThis.indexedDB;
    Object.assign(globalThis, { indexedDB: d.factory });
    const late = Bun.sleep(500).then(() => "late");
    try {
      const forget = () => syncSwitch("tick", () => Promise.reject(new Error("offline"))).forget();
      await forget();
      expect(await Promise.race([forget().then(() => "done"), late])).toBe("done");
      expect(await Promise.race([link(d.open(), s).then(() => "done"), late])).toBe("done");
    } finally {
      held.close();
      Object.assign(globalThis, { indexedDB: given });
    }
  });
});

describe("a vault that locks while its first setup runs", () => {
  it("leaves a setup to finish, and nothing lost", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    a.data.set("n/1", "there");
    await link(a.keep, s);
    const atRest = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    for (const at of ["read", "apply"] as const) {
      const b = device(s.fetch);
      b.data.set("n/2", "here");
      b.keep.close();
      let locked = false;
      const own = memoryAdapter(b.data, { atomic: true });
      const open = <T>(work: () => T) => {
        if (locked) throw new Error("locked");
        return work();
      };
      const make = () =>
        b.open(
          {
            atRest,
            adapter: {
              ...own,
              read: () => open(own.read),
              apply: (changes) => open(() => own.apply(changes)),
            },
          },
          { locks: locks() },
        );
      const keep = make();
      let closing: Promise<void> | undefined;
      s.before = (method) => {
        // The storage is checked after the app was read, and before it is written.
        if (!closing && method === (at === "read" ? "GET" : "DELETE")) {
          locked = true;
          closing = keep.close();
        }
        return undefined;
      };
      const result = await keep.configure(s.target, { key: KEY });
      await closing;
      delete s.before;
      expect(result.status).toBe("error");
      locked = false;
      const again = make();
      while (!again.state.ready) await Bun.sleep(1);
      const { unfinished } = again.state;
      if (unfinished) await ok(again.finishSetup(unfinished.id));
      else await link(again, s);
      expect(plain(b.data)).toEqual({ "n/1": "there", "n/2": "here" });
      again.close();
      await ok(a.keep.sync());
      a.data.delete("n/2");
      await ok(a.keep.sync());
    }
  });
});
