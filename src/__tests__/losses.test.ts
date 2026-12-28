import { afterEach, describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { idbAdapter, joinAdapters } from "../adapters.js";
import { mergeJson } from "../merge-json.js";
import { LIMITS } from "../remote.js";
import type { Adapter, Changes, Keep, Records, SyncResult } from "../types.js";
import {
  device,
  everything,
  KEY,
  locks,
  memoryAdapter,
  pass,
  plain,
  type TestDevice,
} from "./devices.js";
import { type FakeStorage, fakeGitea, fakeGithub, fakeS3, STORAGES } from "./fakes.js";

const EVERY = STORAGES.map(([, make]) => make);

/** Ways to lose data that an independent review found, one by one. */

const FILE = "localkeep/tick.lk";
const DAY = 86_400_000;
const ok = async (result: Promise<SyncResult>) => {
  const r = await result;
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return r;
};
const set = (d: { data: Map<string, unknown> }, records: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(records)) d.data.set(key, value);
};
const big = (seed: number, size = 70_000) => new Uint8Array(size).fill(seed);
const parts = (s: FakeStorage) => [...s.files.keys()].filter((p) => p.includes(".parts/"));
const link = (d: TestDevice, s: FakeStorage, keep: Keep = d.keep) =>
  ok(keep.configure(s.target, { key: KEY, auto: false }));
/** The storage does what it is asked, and its answer never comes. */
const deaf = (s: FakeStorage, d: TestDevice, match: (method: string, path: string) => boolean) =>
  d.open(
    {},
    {
      fetch: async (url, init) => {
        const answer = await s.fetch(url, init);
        const { method, path } = s.about(url, init);
        if (match(method, path)) throw new TypeError("lost");
        return answer;
      },
    },
  );
/** A sync whose first reading comes from before the last writings, as some storages answer for a while. */
const older = async (d: TestDevice, s: FakeStorage, before: FakeStorage["files"]) => {
  let first = true;
  const keep = d.open(
    {},
    {
      fetch: async (url, init) => {
        const { method, path } = s.about(url, init);
        if (!first || method !== "GET" || !path.endsWith(".lk")) return s.fetch(url, init);
        first = false;
        const now = new Map(s.files);
        const show = (files: FakeStorage["files"]) => {
          s.files.clear();
          for (const [path, file] of files) s.files.set(path, file);
        };
        show(before);
        const answer = await s.fetch(url, init);
        show(now);
        return answer;
      },
    },
  );
  await ok(keep.sync());
  keep.close();
};
/** The page goes away at this moment: what it was doing never ends, and its lock is free again. */
const never = () => new Promise<never>(() => {});

describe("large contents", () => {
  it("in use are never deleted, even when the answer to the main writing was lost", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": 1 });
    await link(a, s);
    await link(b, s);
    set(a, { "f/1": big(1) });
    const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    expect(await keep.sync()).toMatchObject({ status: "error" });
    keep.close();
    await ok(b.keep.sync());
    b.data.delete("f/1");
    await ok(b.keep.sync());
    // Written again, or kept, by the first one.
    set(a, { "f/1": big(1), "f/2": big(1) });
    await ok(a.keep.sync());
    for (let i = 0; i < 3; i++) {
      pass(31 * DAY);
      await ok(a.keep.sync());
    }
    const fresh = device(s.fetch);
    await link(fresh, s);
    expect(fresh.keep.state.skipped).toEqual([]);
    expect(fresh.data.get("f/2")).toEqual(big(1));
  });

  it("that cannot be read for a while keep their place", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "f/1": big(1) });
    await link(a, s);
    a.keep.close();
    s.before = (method, path) =>
      method === "GET" && path.includes(".parts/")
        ? new Response("{}", { status: 404 })
        : undefined;
    set(b, { "n/1": 1 });
    await link(b, s);
    expect(b.keep.state.skipped).toMatchObject([{ key: "f/1", reason: "missing" }]);
    delete s.before;
    for (let i = 0; i < 3; i++) {
      pass(31 * DAY);
      await ok(b.keep.sync());
    }
    expect(b.data.get("f/1")).toEqual(big(1));
    expect(b.keep.state.skipped).toEqual([]);
    expect(parts(s)).toHaveLength(1);
  });

  it("taken out of the file, then needed again, are no longer on the way out", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "f/1": "old", "n/1": 1 });
    await link(a, s);
    await link(b, s);
    set(b, { "f/1": big(2) });
    await ok(b.keep.sync());
    // The first one cannot read what it has to set aside, then cannot write.
    let writes = false;
    const failing = a.open(
      {},
      {
        fetch: async (url, init) => {
          const { pathname } = new URL(url);
          if (init.method === "GET" && pathname.includes(".parts/"))
            return new Response("{}", { status: 404 });
          if (init.method === "PUT" && !writes) return new Response("{}", { status: 500 });
          return s.fetch(url, init);
        },
      },
    );
    set(a, { "f/1": "mine" });
    expect(await failing.sync()).toMatchObject({ error: { code: "server" } });
    b.data.delete("f/1");
    await ok(b.keep.sync());
    writes = true;
    await ok(failing.sync());
    failing.close();
    for (let i = 0; i < 3; i++) {
      pass(31 * DAY);
      await ok(b.keep.sync());
    }
    const [item] = b.keep.state.aside;
    await b.keep.restoreAside(item?.id as string);
    expect(b.data.get("f/1")).toEqual(big(2));
  });

  it("the size limit holds back both of two records that share a new key, without end", async () => {
    const { total } = LIMITS.github;
    LIMITS.github.total = 100_000;
    try {
      const s = fakeGithub();
      let forks = 0;
      const fork: Adapter["fork"] = (key, value, seed) => {
        if (++forks > 50) throw new Error("no end");
        return [`${key}-${seed}`, value];
      };
      const [a, b] = [device(s.fetch, { fork }), device(s.fetch, { fork })];
      set(a, { "f/1": big(1) });
      set(b, { "f/1": big(2) });
      await link(a, s);
      await link(b, s);
      expect(b.keep.state.skipped).toMatchObject([{ key: "f/1", reason: "total" }]);
      expect(b.data.get("f/1")).toEqual(big(2));
      await ok(a.keep.sync());
      expect(a.data.get("f/1")).toEqual(big(1));
    } finally {
      LIMITS.github.total = total;
    }
  });
});

describe("what the app refuses, and the user asked for", () => {
  /** One that says no to what it cannot read, as a write that does the rest or as `false`. */
  const wary = (data: Map<string, unknown>, says: boolean, forgets: boolean): Adapter => {
    const own = memoryAdapter(data);
    const refused = new Set<string>();
    return {
      ...own,
      owns: (key) => (refused.has(key) ? undefined : true),
      skip: (key) => refused.has(key),
      read() {
        if (forgets) refused.clear();
        return own.read();
      },
      apply({ put, ...rest }) {
        const fine = new Map([...put].filter(([, value]) => value !== "bad"));
        for (const key of put.keys()) if (!fine.has(key)) refused.add(key);
        if (says && fine.size < put.size) return false;
        return own.apply({ ...rest, put: fine });
      },
    };
  };

  for (const [says, forgets] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const) {
    const how = `${says ? "said" : "left out"}${forgets ? ", and forgotten" : ""}`;
    it(`a version set aside stays there, ${how}`, async () => {
      const s = fakeGithub();
      const date = (_: string, value: unknown) => (value === "good" ? 2 : 1);
      const [a, b] = [device(s.fetch, { date }), device(s.fetch)];
      set(a, { "n/1": "bad" });
      await link(a, s);
      set(b, { "n/1": "good" });
      const keep = b.open({ adapter: { ...wary(b.data, says, forgets), date } });
      await link(b, s, keep);
      const [aside] = keep.state.aside;
      expect(aside?.key).toBe("n/1");
      await expect(keep.restoreAside(aside?.id as string)).rejects.toMatchObject({
        code: "version",
      });
      const again = b.open(
        { adapter: { ...wary(b.data, says, forgets), date } },
        { locks: locks() },
      );
      await ok(again.sync());
      const fresh = device(s.fetch);
      await link(fresh, s);
      expect(plain(fresh.data)).toEqual({ "n/1": "good" });
      expect(fresh.keep.state.aside.map(({ id }) => id)).toEqual([aside?.id as string]);
      await fresh.keep.restoreAside(aside?.id as string);
      expect(plain(fresh.data)).toEqual({ "n/1": "bad" });
    });

    it(`an import and a safety copy say so, ${how}`, async () => {
      const [a, b] = [device(fakeGithub().fetch), device(fakeGithub().fetch)];
      set(a, { "n/1": "bad", "n/2": "new", "n/3": "bad" });
      const file = await a.keep.exportFile();
      set(b, { "n/1": "good", "n/2": "old" });
      const keep = b.open({ adapter: wary(b.data, says, forgets) });
      expect(await keep.importFile(file, { mode: "replace" })).toEqual({
        added: 0,
        replaced: 1,
        removed: 0,
        kept: 0,
        refused: 2,
      });
      expect(plain(b.data)).toEqual({ "n/1": "good", "n/2": "new" });

      const c = device(fakeGithub().fetch);
      set(c, { "n/1": "bad", "n/2": "one" });
      const other = device(fakeGithub().fetch);
      set(other, { "n/1": "good", "n/2": "two" });
      await c.keep.importFile(await other.keep.exportFile(), { mode: "replace" });
      const later = c.open({ adapter: wary(c.data, says, forgets) });
      while (!later.state.ready) await Bun.sleep(1);
      await expect(later.restoreCopy(c.keep.state.copies[0]?.id as string)).rejects.toMatchObject({
        code: "version",
        message: "n/1",
      });
      expect(plain(c.data)).toEqual({ "n/1": "good", "n/2": "one" });
    });
  }
});

describe("records that have to move", () => {
  it("one that moved before is not taken for the one that moves now", async () => {
    const s = fakeGithub();
    const fork: Adapter["fork"] = (_, value, seed) => [`n/${seed}`, value];
    const [a, b] = [device(s.fetch, { fork }), device(s.fetch, { fork })];
    set(a, { "n/1": "alice" });
    set(b, { "n/1": "bob" });
    await link(a, s);
    await link(b, s);
    await ok(a.keep.sync());
    a.data.delete("n/1");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    set(a, { "n/1": "carol" });
    set(b, { "n/1": "bob" });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    expect([...b.data.values()].sort()).toEqual(["bob", "carol"]);
    expect(b.keep.state.aside).toHaveLength(1);
  });

  for (const [name, make] of STORAGES) {
    it(`two that hold the same both stay, through ${name}`, async () => {
      const s = make();
      const fork: Adapter["fork"] = (_, value, seed) => [`n/${seed}`, value];
      const [a, b] = [device(s.fetch, { fork }), device(s.fetch, { fork })];
      set(a, { "n/1": "bob", "n/2": "dan" });
      set(b, { "n/1": "alice", "n/2": "alice" });
      await link(a, s);
      await link(b, s);
      await ok(a.keep.sync());
      await ok(b.keep.sync());
      for (const { data, keep } of [a, b]) {
        expect([...data.values()].sort()).toEqual(["alice", "alice", "bob", "dan"]);
        expect(keep.state.aside).toEqual([]);
      }
    });

    it(`the page closes after the first place is written, through ${name}`, async () => {
      for (const flip of [false, true]) {
        const s = make();
        const more: Partial<Adapter> = {
          fork: (key, value, seed) => [`${key === "n/1" ? "n" : "m"}/${seed}`, value],
          place: (key) => key[0] ?? "",
        };
        const a = device(s.fetch, more);
        const b = device(s.fetch, more);
        const [one, two] = flip ? [b, a] : [a, b];
        await link(a, s);
        await link(b, s);
        set(one, { "n/1": "alice", "n/2": "carol" });
        set(two, { "n/1": "bob", "n/2": "dan" });
        await ok(a.keep.sync());
        const store = memoryAdapter(b.data, more);
        let left = 1;
        const closing = b.open({
          adapter: {
            ...store,
            atomic: true,
            apply: (changes) => (left-- > 0 ? store.apply(changes) : new Promise(() => {})),
          },
        });
        void closing.sync();
        while (left >= 0) await new Promise((resolve) => setTimeout(resolve, 1));
        const again = b.open({}, { locks: locks() });
        await ok(again.sync());
        await ok(a.keep.sync());
        await ok(again.sync());
        for (const { data } of [a, b])
          expect([...data.values()].sort()).toEqual(["alice", "bob", "carol", "dan"]);
      }
    });

    it(`one moves to a key that is taken, and that one moves too, through ${name}`, async () => {
      const s = make();
      const more: Partial<Adapter> = {
        fork: (key, value) => [key === "a/1" ? "b/1" : "b/2", value],
        place: (key) => key[0] ?? "",
      };
      const a = device(s.fetch, more);
      const b = device(s.fetch, more);
      await link(a, s);
      await link(b, s);
      set(a, { "a/1": "alice", "b/1": "bob" });
      set(b, { "a/1": "carol", "b/1": "dan" });
      await ok(a.keep.sync());
      const store = memoryAdapter(b.data, more);
      let left = 1;
      const closing = b.open({
        adapter: {
          ...store,
          atomic: true,
          apply: (changes) => (left-- > 0 ? store.apply(changes) : new Promise(() => {})),
        },
      });
      void closing.sync();
      while (left >= 0) await new Promise((resolve) => setTimeout(resolve, 1));
      const again = b.open({}, { locks: locks() });
      await ok(again.sync());
      await ok(a.keep.sync());
      const all = [...a.data.values(), ...a.keep.state.aside.map(({ key }) => key)].sort();
      expect(all).toEqual(["alice", "b/1", "bob", "dan"]);
    });
  }
});

describe("what comes and the app cannot read yet", () => {
  it("is not written over by what is here when the app forgets that it refused it", async () => {
    for (const [, make] of STORAGES) {
      const s = make();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      const store = memoryAdapter(b.data);
      const refused = new Set<string>();
      const keep = b.open({
        adapter: {
          ...store,
          skip: (key) => refused.has(key),
          read() {
            refused.clear();
            return store.read();
          },
          apply({ put, ...rest }) {
            if (put.get("n/1") === "bad") refused.add("n/1");
            return store.apply({
              ...rest,
              put: new Map([...put].filter(([key]) => !refused.has(key))),
            });
          },
        },
      });
      set(a, { "n/1": "old" });
      await link(a, s);
      await link(b, s, keep);
      set(a, { "n/1": "bad", "n/2": "new" });
      await ok(a.keep.sync());
      expect(await keep.sync()).toMatchObject({ status: "done", applied: 1 });
      await ok(keep.sync());
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual({ "n/1": "bad", "n/2": "new" });
      expect(plain(b.data)).toEqual({ "n/1": "old", "n/2": "new" });
    }
  });

  for (const [name, make] of [...STORAGES])
    it(`waits, and makes no second record of it, through ${name}`, async () => {
      const s = make();
      const refused = new Set<string>();
      const isBad = (value: unknown) => (value as { bad?: boolean } | undefined)?.bad === true;
      const fork: Adapter["fork"] = (key, value, seed) => [`${key}-${seed}`, value];
      const a = device(s.fetch, { fork });
      const b = device(s.fetch);
      const store = memoryAdapter(b.data);
      const keep = b.open({
        adapter: {
          ...store,
          fork,
          owns: (key) => (refused.has(key) ? undefined : true),
          skip: (key) => refused.has(key),
          apply({ put, ...rest }) {
            const read = new Map([...put].filter(([, value]) => !isBad(value)));
            for (const key of put.keys()) if (!read.has(key)) refused.add(key);
            return store.apply({ ...rest, put: read });
          },
        },
      });
      /** The app forgets that it refused, or not before it was shut. */
      const sync = async (goesOn = false) => {
        await ok(keep.sync());
        if (!goesOn) refused.clear();
      };
      set(a, { "n/1": { v: 1 }, "n/2": { v: 1 } });
      await link(a, s);
      await link(b, s, keep);
      set(a, { "n/1": { v: 2, bad: true } });
      await ok(a.keep.sync());
      for (let i = 0; i < 6; i++) await sync(i % 3 < 2);
      expect(plain(b.data)).toEqual({ "n/1": { v: 1 }, "n/2": { v: 1 } });
      expect(keep.state.aside).toEqual([]);
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual({ "n/1": { v: 2, bad: true }, "n/2": { v: 1 } });
      set(a, { "n/1": { v: 3 } });
      await ok(a.keep.sync());
      await sync();
      expect(plain(b.data)).toEqual({ "n/1": { v: 3 }, "n/2": { v: 1 } });
      expect(keep.state.aside).toEqual([]);
      // Deleted there while refused here: gone from both.
      set(a, { "n/1": { v: 4, bad: true } });
      await ok(a.keep.sync());
      await sync(true);
      await sync();
      a.data.delete("n/1");
      await ok(a.keep.sync());
      await sync();
      await ok(a.keep.sync());
      expect([plain(a.data), plain(b.data)]).toEqual([{ "n/2": { v: 1 } }, { "n/2": { v: 1 } }]);
    });
});

describe("a setup that was interrupted", () => {
  it("goes on with the same key, and never mixes two", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "f/1": big(1) });
    s.before = (method, path) =>
      method === "PUT" && path.endsWith(".lk") ? new Response("", { status: 500 }) : undefined;
    expect(await a.keep.configure(s.target)).toMatchObject({ error: { code: "server" } });
    expect(parts(s)).toHaveLength(1);
    delete s.before;
    await ok(a.keep.configure(s.target));
    const b = device(s.fetch);
    await ok(b.keep.useSetupCode(await a.keep.setupCode()));
    expect(b.keep.state.skipped).toEqual([]);
    expect(b.data.get("f/1")).toEqual(big(1));
  });

  it("does not take the contents another key sealed", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "f/1": big(1) });
    s.before = (method, path) =>
      method === "PUT" && path.endsWith(".lk") ? new Response("", { status: 500 }) : undefined;
    expect(await a.keep.configure(s.target)).toMatchObject({ error: { code: "server" } });
    delete s.before;
    // The key of another app this time.
    await link(a, s);
    const b = device(s.fetch);
    await link(b, s);
    expect(b.data.get("f/1")).toEqual(big(1));
  });

  it("whose file was written is not a file nobody can open", async () => {
    for (const make of EVERY) {
      const s = make();
      const a = device(s.fetch);
      set(a, { "n/1": 1 });
      const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
      expect(await keep.configure(s.target)).toMatchObject({ status: "error" });
      expect(s.files.has(FILE)).toBe(true);
      keep.close();
      // The page was opened again.
      const again = a.open();
      await ok(again.configure(s.target));
      expect(await again.readKey()).toBeDefined();
    }
  });

  it("is shown, and can be finished or given up", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    await keep.configure({ ...s.target, secretAccessKey: "very-secret" } as typeof s.target);
    keep.close();
    expect(JSON.stringify(await everything(a))).not.toContain("very-secret");
    const again = a.open();
    await again.readKey();
    expect(again.state).toMatchObject({
      target: undefined,
      unfinished: { kind: "s3", name: "s3.example.com/b/localkeep" },
    });
    await ok(again.finishSetup(again.state.unfinished?.id as string));
    expect(again.state).toMatchObject({ target: { kind: "s3" }, unfinished: undefined });
    // The file is the one of the first try, and opens with its key.
    const b = device(s.fetch);
    await ok(b.keep.useSetupCode(await again.setupCode()));
    expect(plain(b.data)).toEqual({ "n/1": 1 });

    const other = fakeGithub();
    const c = device(other.fetch);
    set(c, { "n/1": 1 });
    const stopped = deaf(other, c, (method, path) => method === "PUT" && path.endsWith(".lk"));
    await stopped.configure(other.target);
    expect(stopped.state.unfinished).toBeDefined();
    const { id } = stopped.state.unfinished as { id: string };
    await stopped.forgetSetup(id);
    expect(stopped.state.unfinished).toBeUndefined();
    expect(await stopped.finishSetup(id)).toMatchObject({ status: "error" });
    expect(c.data.get("n/1")).toBe(1);
  });
});

describe("a storage that ignores conditions", () => {
  it("is found out before anything of the app is touched on it", async () => {
    const s = fakeS3({ loose: true });
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": 1 });
    set(b, { "n/2": 2 });
    const written: string[] = [];
    s.before = (method, path) => {
      if (method !== "GET") written.push(path);
      return undefined;
    };
    for (const d of [a, b])
      expect(await d.keep.configure(s.target)).toMatchObject({ error: { code: "unsafe" } });
    expect(written.filter((path) => path.endsWith("tick.lk"))).toEqual([]);
    expect([...s.files.keys()]).toEqual([]);
  });
});

describe("what is told deleted", () => {
  it("not what this version of the app only starts to keep", async () => {
    for (const before of [
      { owns: (key: string) => key.startsWith("n/") },
      { skip: (key: string) => key.startsWith("m/") },
    ]) {
      const s = fakeGithub();
      const [a, b] = [device(s.fetch), device(s.fetch, before)];
      set(a, { "n/1": 1, "m/1": "a note" });
      await link(a, s);
      await link(b, s);
      expect(plain(b.data)).toEqual({ "n/1": 1 });
      b.keep.close();
      const updated = b.open({ adapter: memoryAdapter(b.data) });
      await ok(updated.sync());
      expect(plain(b.data)).toEqual({ "n/1": 1, "m/1": "a note" });
      await ok(a.keep.sync());
      expect(a.data.size).toBe(2);
    }
  });

  it("not what an app without owns() put aside without a word", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1, "m/1": "a note" });
    await link(a, s);
    const b = device(s.fetch);
    const own = memoryAdapter(b.data);
    const keep = b.open({
      adapter: {
        ...own,
        apply: ({ put, ...more }) =>
          own.apply({ ...more, put: new Map([...put].filter(([k]) => k.startsWith("n/"))) }),
      },
    });
    await link(b, s, keep);
    set(b, { "n/2": 2 });
    await ok(keep.sync());
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": 1, "n/2": 2, "m/1": "a note" });
  });

  it("not what a history that cannot be followed lacks", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await link(a, s);
    const old = s.files.get(FILE)?.bytes as Uint8Array;
    set(a, { "n/2": "added" });
    await ok(a.keep.sync());
    s.files.set(FILE, { bytes: old, version: "restored" });
    const b = device(s.fetch);
    await link(b, s);
    for (let i = 0; i < 101; i++) {
      set(b, { "n/3": i });
      await ok(b.keep.sync());
    }
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": 1, "n/2": "added", "n/3": 100 });
  });

  it("the answer covers the records that were shown, and no others", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    const all = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n/${i}`, i]));
    set(a, all);
    await link(a, s);
    for (let i = 0; i < 5; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { there: 5 } });
    // These come back, five others go.
    set(a, all);
    for (let i = 5; i < 10; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.answer("remove")).toMatchObject({
      status: "question",
      question: { there: 5, labels: ["n/5", "n/6", "n/7", "n/8", "n/9"] },
    });
    // The same records, in a file that changed meanwhile.
    const b = device(s.fetch);
    set(b, { "m/1": 1 });
    await link(b, s);
    expect(await a.keep.answer("remove")).toMatchObject({ status: "question" });
    await ok(a.keep.answer("remove"));
    expect(Object.keys(plain(a.data)).sort()).toEqual(["m/1", "n/0", "n/1", "n/2", "n/3", "n/4"]);
  });

  it("bringing back what was deleted leaves the rest to an ordinary merge", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n/${i}`, i])));
    await link(a, s);
    await link(b, s);
    set(b, { "n/9": "edited", "n/10": "added" });
    await ok(b.keep.sync());
    for (let i = 0; i < 5; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    await ok(a.keep.answer("keep"));
    expect(a.data.get("n/9")).toBe("edited");
    expect(a.data.size).toBe(11);
    expect(a.keep.state.aside).toEqual([]);
  });

  it("two tabs of a browser without Web Locks never sync at once: neither does", async () => {
    const s = fakeGithub();
    const a = device(s.fetch, {}, { locks: undefined });
    set(a, { "n/1": 1 });
    expect(await a.keep.configure(s.target, { key: KEY })).toMatchObject({
      error: { code: "unsupported" },
    });
    expect(s.calls).toEqual([]);
    // Files and safety copies need no lock.
    const file = await a.keep.exportFile();
    set(a, { "n/1": 2 });
    expect(await a.keep.importFile(file, { mode: "replace" })).toMatchObject({ replaced: 1 });
    await a.keep.restoreCopy(a.keep.state.copies[0]?.id as string);
    expect(plain(a.data)).toEqual({ "n/1": 2 });
  });
});

describe("a page that closes in the middle", () => {
  it("knows its own writing again when its answer was lost", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await link(a, s);
    const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    set(a, { "n/1": "one", "n/2": "two" });
    expect(await keep.sync()).toMatchObject({ status: "error" });
    keep.close();
    set(a, { "n/1": "uno" });
    a.data.delete("n/2");
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "uno" });
    expect(a.keep.state.aside).toEqual([]);
  });

  it("knows it again even after the storage gave an older answer", async () => {
    for (const make of EVERY)
      for (const late of ["nothing", "the version before"]) {
        const s = make();
        const n = (v: unknown) => (v as { n?: number } | undefined)?.n ?? 0;
        const merge: Adapter["merge"] = (_, base, l, r) =>
          base ? { n: n(l) + n(r) - n(base) } : undefined;
        const a = device(s.fetch, { merge });
        set(a, { "n/1": { n: 0 } });
        await link(a, s);
        const before = new Map(s.files);
        set(a, { "n/1": { n: 1 } });
        const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
        expect(await keep.sync()).toMatchObject({ status: "error" });
        keep.close();
        set(a, { "n/1": { n: 11 } });
        await older(a, s, late === "nothing" ? new Map() : before);
        expect([late, a.data.get("n/1")]).toEqual([late, { n: 11 }]);
      }
  });

  it("merges nothing twice after a writing refused for having read an older file", async () => {
    for (const make of EVERY) {
      const s = make();
      const n = (v: unknown) => (v as { n?: number } | undefined)?.n ?? 0;
      const merge: Adapter["merge"] = (_, base, l, r) =>
        base ? { n: n(l) + n(r) - n(base) } : undefined;
      const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
      set(a, { "n/1": { n: 0 }, "n/2": 2 });
      await link(a, s);
      const before = new Map(s.files);
      set(a, { "n/1": { n: 1 } });
      await ok(a.keep.sync());
      await link(b, s);
      expect(b.data.get("n/1")).toEqual({ n: 1 });
      set(b, { "n/1": { n: 11 } });
      b.data.delete("n/2");
      await older(b, s, before);
      expect(b.data.get("n/1")).toEqual({ n: 11 });
    }
  });

  it("leaves no tab showing what an import replaced", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": 1 });
    await link(a, s);
    set(b, { "n/1": 2 });
    const backup = await b.keep.exportFile();
    const own = memoryAdapter(a.data);
    let gone = () => {};
    const closing = new Promise<void>((resolve) => {
      gone = resolve;
    });
    const page = a.open(
      {
        adapter: {
          ...own,
          async apply(changes) {
            own.apply(changes);
            gone();
            return never();
          },
        },
      },
      { locks: locks() },
    );
    void page.importFile(backup, { mode: "replace" });
    await closing;
    expect(a.data.get("n/1")).toBe(2);
    a.told.length = 0;
    await ok(a.keep.sync());
    expect(a.told).toEqual([["n/1"]]);
    a.told.length = 0;
    await ok(a.keep.sync());
    expect(a.told).toEqual([]);
  });

  it("does not merge twice what it had just written in the app", async () => {
    const s = fakeGithub();
    const n = (v: unknown) => (v as { n?: number } | undefined)?.n ?? 0;
    const merge: Adapter["merge"] = (_, base, l, r) => ({ n: n(l) + n(r) - n(base) });
    const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
    set(a, { "n/1": { n: 0 }, "n/2": 0 });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": { n: 10 } });
    await ok(a.keep.sync());
    set(b, { "n/1": { n: 1 } });
    const own = memoryAdapter(b.data, { merge });
    let gone = () => {};
    const closing = new Promise<void>((resolve) => {
      gone = resolve;
    });
    const page = b.open(
      {
        adapter: {
          ...own,
          async apply(changes) {
            own.apply(changes);
            gone();
            return never();
          },
        },
      },
      { locks: locks() },
    );
    void page.sync();
    await closing;
    expect(b.data.get("n/1")).toEqual({ n: 11 });
    await ok(b.keep.sync());
    expect(b.data.get("n/1")).toEqual({ n: 11 });
    await ok(a.keep.sync());
    expect(a.data.get("n/1")).toEqual({ n: 11 });
  });

  it("does not merge twice what the user changed again before it came back", async () => {
    const s = fakeGithub();
    const n = (v: unknown) => (v as { n?: number } | undefined)?.n ?? 0;
    const merge: Adapter["merge"] = (_, base, l, r) => ({ n: n(l) + n(r) - n(base) });
    // The first sync of all too, which has no version in common.
    for (const first of [false, true]) {
      s.files.clear();
      const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
      set(a, { "n/1": { n: first ? 10 : 0 } });
      await link(a, s);
      if (!first) {
        await link(b, s);
        set(a, { "n/1": { n: 10 } });
        await ok(a.keep.sync());
      }
      set(b, { "n/1": { n: 1 } });
      const own = memoryAdapter(b.data, { merge });
      let gone = () => {};
      const closing = new Promise<void>((resolve) => {
        gone = resolve;
      });
      const page = b.open(
        {
          adapter: {
            ...own,
            apply(changes) {
              own.apply(changes);
              gone();
              return never();
            },
          },
        },
        { locks: locks() },
      );
      void (first ? page.configure(s.target, { key: KEY, auto: false }) : page.sync());
      await closing;
      expect(b.data.get("n/1")).toEqual({ n: 11 });
      set(b, { "n/1": { n: 12 } });
      // Nor when the sync that finds it does not end.
      s.before = (method) => (method === "PUT" ? new Response("{}", { status: 500 }) : undefined);
      await b.keep.configure(s.target, { key: KEY, auto: false });
      delete s.before;
      await ok(b.keep.configure(s.target, { key: KEY, auto: false }));
      expect(b.data.get("n/1")).toEqual({ n: 12 });
      // What the other device had is not lost either.
      expect(b.keep.state.aside).toHaveLength(1);
    }
  });

  it("never adds up what it took twice, even when the storage then answers with an older version", async () => {
    const s = fakeGithub();
    const n = (v: unknown) => (v as { n?: number } | undefined)?.n ?? 0;
    const merge: Adapter["merge"] = (_, base, l, r) => ({ n: n(l) + n(r) - n(base) });
    const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
    set(a, { "n/1": { n: 0 } });
    await link(a, s);
    await link(b, s);
    set(a, { "n/9": "new" });
    await ok(a.keep.sync());
    const before = new Map(s.files);
    set(a, { "n/1": { n: 10 } });
    await ok(a.keep.sync());
    set(b, { "n/1": { n: 1 } });
    let gone = () => {};
    const closing = new Promise<void>((resolve) => {
      gone = resolve;
    });
    // The app writes in two places, and only has the time for the first.
    const page = b.open(
      {
        adapter: {
          ...memoryAdapter(b.data, { merge }),
          apply({ put }) {
            set(b, { "n/1": put.get("n/1") });
            gone();
            return never();
          },
        },
      },
      { locks: locks() },
    );
    void page.sync();
    await closing;
    expect(plain(b.data)).toEqual({ "n/1": { n: 11 } });
    set(b, { "n/1": { n: 12 } });
    await older(b, s, before);
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/1": { n: 12 }, "n/9": "new" });
    expect(b.keep.state.aside.length).toBeGreaterThan(0);
  });

  it("merges as if nothing had happened when it had written nothing in the app", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": 1, "n/2": 2 });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "by a" });
    a.data.delete("n/2");
    await ok(a.keep.sync());
    let gone = () => {};
    const closing = new Promise<void>((resolve) => {
      gone = resolve;
    });
    const page = b.open(
      {
        adapter: {
          ...memoryAdapter(b.data),
          apply() {
            gone();
            return never();
          },
        },
      },
      { locks: locks() },
    );
    void page.sync();
    await closing;
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/1": "by a" });
    expect(b.keep.state.aside).toEqual([]);
  });
});

describe("versions that lose", () => {
  it("are all kept, however many", async () => {
    const s = fakeGithub();
    const date = (_: string, v: unknown) => (v as { at: number }).at;
    const [a, b] = [device(s.fetch, { date }), device(s.fetch, { date })];
    for (let i = 0; i < 130; i++) {
      set(a, { [`n/${i}`]: { at: 1, by: "a" } });
      set(b, { [`n/${i}`]: { at: 2, by: "b" } });
    }
    await link(a, s);
    await link(b, s);
    expect(b.keep.state.aside).toHaveLength(130);
    // After three months only the last hundred stay, once something else is written.
    pass(91 * DAY);
    set(b, { "n/x": { at: 3 } });
    await ok(b.keep.sync());
    expect(b.keep.state.aside).toHaveLength(100);
  });

  it("are set aside again when the storage was put back to an older version", async () => {
    for (const large of [false, true]) {
      const s = fakeGithub();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      set(a, { "n/1": 1 });
      await link(a, s);
      set(b, { "n/2": 2 });
      await link(b, s);
      await ok(a.keep.sync());
      const older = new Map(s.files);
      set(a, { "n/1": large ? big(1) : "a" });
      set(b, { "n/1": large ? big(2) : "b" });
      await ok(a.keep.sync());
      await ok(b.keep.sync());
      await ok(a.keep.sync());
      const [lost] = a.keep.state.aside;
      s.files.clear();
      for (const [path, file] of older) s.files.set(path, file);
      await ok(a.keep.sync());
      expect(a.keep.state.aside.map((x) => x.id)).toContain(lost?.id as string);
      const before = a.data.get("n/1");
      if (!large) {
        await a.keep.restoreAside(lost?.id as string);
        expect(a.data.get("n/1")).toBe(before === "a" ? "b" : "a");
      }
    }
  });

  it("again after having been dismissed, are set aside again", async () => {
    const s = fakeGithub();
    const date = (_: string, v: unknown) => (v as { at: number }).at;
    const [a, b] = [device(s.fetch, { date }), device(s.fetch, { date })];
    set(a, { "n/1": { at: 1 } });
    await link(a, s);
    await link(b, s);
    const conflict = async (at: number) => {
      set(a, { "n/1": { at: 5 } });
      set(b, { "n/1": { at } });
      await ok(b.keep.sync());
      await ok(a.keep.sync());
      expect(a.keep.state.aside).toHaveLength(1);
    };
    await conflict(9);
    // Dismissed, then the very same version loses once more before the dismissal is sent.
    await a.keep.dismissAside(a.keep.state.aside[0]?.id as string);
    await conflict(10);
  });
});

describe("safety copies and what was set aside", () => {
  const migrate: Adapter["migrate"] = (_, v) => ({ title: (v as { name: string }).name });
  it("come back in today's shape, and only what the app keeps", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": { name: "x" }, "secret/1": { name: "s" } });
    const file = await a.keep.exportFile();
    set(a, { "n/1": { name: "y" }, "secret/1": { name: "t" } });
    await a.keep.importFile(file, { mode: "replace" });
    a.keep.close();
    set(a, { "n/1": { title: "z" }, "secret/1": "today" });
    const updated = a.open({
      adapter: memoryAdapter(a.data, {
        schema: 2,
        migrate,
        skip: (key) => key.startsWith("secret/"),
      }),
    });
    await updated.readKey();
    await updated.restoreCopy(updated.state.copies[0]?.id as string);
    expect(plain(a.data)).toEqual({ "n/1": { title: "y" }, "secret/1": "today" });
  });

  it("the same for a version set aside", async () => {
    const s = fakeGithub();
    const date = (_: string, v: unknown) => ((v as { name?: string }).name === "won" ? 2 : 1);
    const [a, b] = [device(s.fetch, { date }), device(s.fetch, { date })];
    set(a, { "n/1": { name: "lost" }, "m/1": { name: "lost" } });
    set(b, { "n/1": { name: "won" }, "m/1": { name: "won" } });
    await link(a, s);
    await link(b, s);
    b.keep.close();
    for (const key of ["n/1", "m/1"]) set(b, { [key]: { title: "won" } });
    const updated = b.open({
      adapter: memoryAdapter(b.data, {
        schema: 2,
        migrate,
        owns: (key) => key.startsWith("n/"),
        read: () => new Map([...b.data].filter(([k]) => k.startsWith("n/"))),
      }),
    });
    await updated.readKey();
    const of = (key: string) => updated.state.aside.find((x) => x.key === key)?.id as string;
    await updated.restoreAside(of("n/1"));
    expect(b.data.get("n/1")).toEqual({ title: "lost" });
    await expect(updated.restoreAside(of("m/1"))).rejects.toMatchObject({ code: "version" });
    expect(b.data.get("m/1")).toEqual({ title: "won" });
  });
});

describe("IndexedDB", () => {
  it("tells apart two blobs of the same size and type in the transaction that writes", async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = new IDBFactory().open("app", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("files");
      request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
      request.onerror = () => reject(request.error);
    });
    const put = (value: unknown) =>
      new Promise((resolve, reject) => {
        const request = db.transaction("files", "readwrite").objectStore("files").put(value, "1");
        request.onsuccess = resolve;
        request.onerror = reject;
      });
    const adapter = idbAdapter({ app: "tick", schema: 1, open: () => db, stores: ["files"] });
    const text = async () => {
      const value = (await adapter.read()).get("files/1") as { file: Blob } | undefined;
      return value?.file.text();
    };
    await put({ file: new Blob(["old"], { type: "text/plain" }) });
    const expected = await adapter.read();
    await put({ file: new Blob(["new"], { type: "text/plain" }) });
    const nothing = { put: new Map(), remove: [] };
    expect(await adapter.apply({ ...nothing, remove: ["files/1"], expected })).toBe(false);
    expect(await text()).toBe("new");
    const now = await adapter.read();
    const next = new Map([["files/1", { file: new Blob(["third"]) }]]);
    expect(await adapter.apply({ ...nothing, put: next, expected: now })).toBe(true);
    expect(await text()).toBe("third");
  });
});

describe("the keys of the storages", () => {
  /** Another folder of the same storage. */
  const at = (s: FakeStorage, folder: string) => ({ ...s.target, folder }) as typeof s.target;
  const keyOf = (n: number) => `${String.fromCharCode(66 + n).repeat(42)}A`;
  const written = (s: FakeStorage) => [...s.files.keys()].filter((p) => p.endsWith("/tick.lk"));

  it("another tab turns automatic syncs on or off while a storage is set up", async () => {
    for (const change of [(k: Keep) => k.setAuto(false), (k: Keep) => k.pause()]) {
      const s = fakeGithub();
      const a = device(s.fetch);
      set(a, { "n/1": 1 });
      await ok(a.keep.configure(at(s, "one"), { key: keyOf(1) }));
      const other = a.open();
      await other.readKey();
      // This tab has read the settings and is about to write them when the other one takes a new storage.
      const { encrypt } = crypto.subtle;
      let done: Promise<unknown> | undefined;
      crypto.subtle.encrypt = async (...args) => {
        crypto.subtle.encrypt = encrypt;
        done = other.configure(at(s, "two"), { key: keyOf(2) });
        await Promise.race([done, Bun.sleep(100)]);
        return encrypt.apply(crypto.subtle, args);
      };
      await change(a.keep);
      crypto.subtle.encrypt = encrypt;
      await done;
      // Stopped by the other tab, or done: never a file without its key.
      if (written(s).includes("two/tick.lk"))
        await ok(a.keep.configure(at(s, "two"), { auto: false }));
    }
  });

  it("the user forgets the setup that was shown, not the one another tab has just started", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    const deafTab = () => deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    await deafTab().configure(at(s, "b"), { key: keyOf(1) });
    const user = a.open();
    await user.readKey();
    const shown = user.state.unfinished as { id: string; name: string };
    expect(shown.name).toBe("me/data/b");
    let forgotten: Promise<void> | undefined;
    s.before = (method, path) => {
      if (method === "PUT" && path.endsWith("c/tick.lk")) forgotten ??= user.forgetSetup(shown.id);
      return undefined;
    };
    await deafTab().configure(at(s, "c"), { key: keyOf(2) });
    delete s.before;
    await forgotten;
    expect(written(s)).toContain("c/tick.lk");
    expect(user.state.unfinished?.name).toBe("me/data/c");
    await ok(user.configure(at(s, "c")));
    expect(user.state.unfinished).toBeUndefined();
  });

  it("no unfinished setup is dropped without a word when there are many", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    for (let i = 0; i < 24; i++)
      expect(await keep.configure(at(s, `f${i}`), { key: keyOf(i) })).toMatchObject({
        error: { code: i < 20 ? "network" : "unfinished" },
      });
    keep.close();
    const folders = written(s).map((path) => path.split("/")[0] as string);
    expect(folders.length).toBeGreaterThan(10);
    expect(folders).toHaveLength(20);
    for (const folder of folders) await ok(a.keep.configure(at(s, folder)));
  });

  it("a new storage takes the key of the one before, which still opens it", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await ok(a.keep.configure(at(s, "one")));
    const key = await a.keep.readKey();
    await ok(a.keep.configure(at(s, "two")));
    expect(await a.keep.readKey()).toBe(key as string);
  });

  it("a sync that waited uses the settings of now, not those of when it was asked", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await ok(a.keep.configure(at(s, "one"), { key: keyOf(1) }));
    const other = a.open();
    await other.readKey();
    let asked: Promise<SyncResult> | undefined;
    s.before = (method, path) => {
      if (method === "PUT") asked ??= other.sync();
      // Deleted by another device before the turn of the sync that waits.
      else if (asked && path.endsWith(".lk")) s.files.clear();
      return undefined;
    };
    s.files.clear();
    // The same place, with another key.
    await ok(a.keep.configure(at(s, "one"), { key: keyOf(2) }));
    await asked;
    delete s.before;
    await ok(a.keep.sync());
    const b = device(s.fetch);
    await ok(b.keep.useSetupCode(await a.keep.setupCode()));
    expect(b.data.get("n/1")).toBe(1);
  });
});

describe("disconnecting", () => {
  it("never means another storage than the one this tab shows", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await link(a, s);
    const other = a.open();
    await ok(other.configure({ ...s.target, folder: "elsewhere" }, { auto: false }));
    // Nothing told this tab yet.
    expect(a.keep.state.target?.name).toBe("me/data/localkeep");
    await expect(a.keep.disconnect()).rejects.toMatchObject({ code: "conflict" });
    expect(await other.readKey()).toBe(KEY);
    // Now it shows it.
    await a.keep.disconnect();
    expect(await other.readKey()).toBeUndefined();
    other.close();
  });

  it("nor one that this tab shows only once its turn comes", async () => {
    const s = fakeGithub();
    const shared = { locks: locks(), channel: (name: string) => new BroadcastChannel(name) };
    const a = device(s.fetch);
    const [tab, other] = [a.open({}, shared), a.open({}, shared)];
    while (!tab.state.ready || !other.state.ready) await Bun.sleep(1);
    await ok(other.configure(s.target, { key: KEY, auto: false }));
    let free = () => {};
    const gate = new Promise<void>((resolve) => {
      free = resolve;
    });
    const held = shared.locks?.request("localkeep:tick", {}, () => gate);
    expect(tab.state.target).toBeUndefined();
    const asked = tab.disconnect().catch((error) => error.code);
    while (!tab.state.target) await Bun.sleep(1);
    free();
    await held;
    expect(await asked).toBe("conflict");
    expect(await other.readKey()).toBe(KEY);
    tab.close();
    other.close();
  });

  it("deletes nothing on the storage", async () => {
    for (const make of EVERY) {
      const s = make();
      const a = device(s.fetch);
      set(a, { "f/1": big(1) });
      await link(a, s);
      const before = new Map(s.files);
      const { length } = s.calls;
      await a.keep.disconnect();
      expect(s.files).toEqual(before);
      expect(s.calls).toHaveLength(length);
      expect(a.data.size).toBe(1);
    }
  });
});

describe("a storage put back to an older version", () => {
  it("does not pass for what the user went back to since", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": "one", "n/2": 1 });
    await link(a, s);
    const before = new Map(s.files);
    set(a, { "n/1": "two" });
    a.data.delete("n/2");
    await ok(a.keep.sync());
    set(a, { "n/1": "one" });
    await older(a, s, before);
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "one" });
    expect(a.keep.state.aside.map(({ key }) => key)).toEqual(["n/1"]);
  });

  it("gets a content again before the last device that has it sets it aside", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "f/1": big(1) });
    await link(a, s);
    // The storage loses it, and its author replaces it: nobody looks for it.
    for (const path of parts(s)) s.files.delete(path);
    set(a, { "f/1": "mine" });
    await ok(a.keep.sync());
    const b = device(s.fetch);
    set(b, { "f/1": big(1) });
    await link(b, s);
    await ok(a.keep.sync());
    const [aside] = a.keep.state.aside;
    const other = a.data.get("f/1");
    await a.keep.restoreAside(aside?.id as string);
    expect([other, a.data.get("f/1")]).toContainEqual(big(1));
  });

  it("keeps the attachments that version needs", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "f/1": big(1), "n/1": 1 });
    await link(a, s);
    const older = new Map(s.files);
    a.data.delete("f/1");
    await ok(a.keep.sync());
    pass(31 * DAY);
    set(a, { "n/1": 2 });
    await ok(a.keep.sync());
    const later = new Map(s.files);
    const back = (files: typeof older) => {
      for (const [path, file] of files) s.files.set(path, file);
    };
    back(older);
    let seen = false;
    const keep = a.open(
      {},
      {
        fetch: async (url, init) => {
          // This device still reads the later version once.
          if (init.method === "GET" && url.endsWith(".lk") && !seen) {
            seen = true;
            back(later);
            const answer = await s.fetch(url, init);
            back(older);
            return answer;
          }
          return s.fetch(url, init);
        },
      },
    );
    await keep.sync();
    const b = device(s.fetch);
    await link(b, s);
    expect(b.keep.state.skipped).toEqual([]);
    expect(b.data.get("f/1")).toEqual(big(1));
  });

  it("gives back what was set aside, however many versions were written since", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": 1 });
    await link(a, s);
    await link(b, s);
    const older = s.files.get(FILE) as { bytes: Uint8Array; version: string };
    set(a, { "n/1": "a" });
    set(b, { "n/1": "b" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    const [lost] = a.keep.state.aside;
    expect(lost).toBeDefined();
    s.files.set(FILE, older);
    const c = device(s.fetch);
    await link(c, s);
    for (let i = 0; i < 1_001; i++) {
      c.data.set("n/2", i);
      await ok(c.keep.sync());
    }
    await ok(a.keep.sync());
    expect(a.keep.state.aside.map((x) => x.id)).toContain(lost?.id as string);
  }, 60_000);
});

describe("records with several attachments", () => {
  it("are repaired whole", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "f/1": [big(1), big(2)] });
    await link(a, s);
    for (const path of parts(s)) s.files.delete(path);
    const b = device(s.fetch);
    await link(b, s);
    expect(b.keep.state.skipped).toMatchObject([{ key: "f/1", reason: "missing" }]);
    await ok(a.keep.sync());
    const c = device(s.fetch);
    await link(c, s);
    expect(c.data.get("f/1")).toEqual([big(1), big(2)]);
  });
});

describe("an answer", () => {
  it("covers no other deletion, even a single one", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    const all = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`n/${i}`, i]));
    set(a, all);
    await link(a, s);
    for (let i = 0; i < 5; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    set(a, all);
    a.data.delete("n/9");
    expect(await a.keep.answer("remove")).toMatchObject({
      status: "question",
      question: { there: 1, labels: ["n/9"] },
    });
    await ok(a.keep.answer("remove"));
    const b = device(s.fetch);
    await link(b, s);
    expect(b.data.size).toBe(9);
  });
});

describe("an app that writes in several places", () => {
  it("is told what was written before a failure half-way", async () => {
    for (const fail of [
      () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      () => false,
    ]) {
      const s = fakeGithub();
      const source = device(s.fetch);
      set(source, { "x:n/1": 1, "y:n/1": 1 });
      await link(source, s);
      const [x, y]: Map<string, unknown>[] = [new Map(), new Map()];
      const adapter = joinAdapters("tick", 1, {
        x: memoryAdapter(x as Map<string, unknown>),
        y: { ...memoryAdapter(y as Map<string, unknown>), apply: fail },
      });
      const told: string[] = [];
      const keep = source.open(
        { adapter, onApplied: ({ keys }) => void told.push(...keys) },
        { indexedDB: new IDBFactory(), locks: locks() },
      );
      expect(await keep.configure(s.target, { key: KEY })).toMatchObject({ status: "error" });
      expect(x?.get("n/1")).toBe(1);
      expect(told).toContain("x:n/1");
      keep.close();
    }
  });
});

describe("a setup with another storage", () => {
  const at = (s: FakeStorage, folder: string) => ({ ...s.target, folder }) as typeof s.target;
  const [HOME, WORK] = [`${"B".repeat(42)}A`, `${"C".repeat(42)}A`];
  /** The records of the work storage are here, and the setup did not end. */
  const half = async () => {
    const s = fakeS3();
    const colleague = device(s.fetch);
    set(colleague, { "w/1": "work" });
    await ok(colleague.keep.configure(at(s, "work"), { key: WORK }));
    const a = device(s.fetch);
    set(a, { "p/1": "personal" });
    await ok(a.keep.configure(at(s, "home"), { key: HOME }));
    s.before = (method, path) =>
      method === "PUT" && path.endsWith("work/tick.lk")
        ? new Response("", { status: 500 })
        : undefined;
    expect(await a.keep.configure(at(s, "work"), { key: WORK })).toMatchObject({
      error: { code: "server" },
    });
    expect(a.data.get("w/1")).toBe("work");
    delete s.before;
    const home = async () => {
      const fresh = device(s.fetch);
      await ok(fresh.keep.configure(at(s, "home"), { key: HOME, auto: false }));
      return plain(fresh.data);
    };
    return { s, a, home };
  };

  it("that did not end sends nothing to the one before, even in a page opened again", async () => {
    const { a, home } = await half();
    expect(a.keep.state).toMatchObject({
      suspended: true,
      target: { name: "s3.example.com/b/home" },
    });
    a.keep.close();
    pass(DAY);
    const tab = a.open();
    while (!tab.state.ready || tab.state.syncing) await Bun.sleep(1);
    await Bun.sleep(20);
    expect(await tab.sync()).toMatchObject({ error: { code: "unfinished" } });
    expect(await home()).toEqual({ "p/1": "personal" });
    // It ends: the one before is no longer in use.
    await ok(tab.finishSetup(tab.state.unfinished?.id as string));
    expect(tab.state).toMatchObject({
      suspended: false,
      target: { name: "s3.example.com/b/work" },
    });
    await ok(tab.sync());
    expect(await home()).toEqual({ "p/1": "personal" });
  });

  it("goes back to the one before once the user gives it up", async () => {
    const { a, home } = await half();
    await a.keep.forgetSetup(a.keep.state.unfinished?.id as string);
    expect(a.keep.state.suspended).toBe(false);
    await ok(a.keep.sync());
    expect(await home()).toEqual({ "p/1": "personal", "w/1": "work" });
  });

  it("stays on hold when the setup is tried again and stops before it writes", async () => {
    const { s, a } = await half();
    s.before = () => new Response("", { status: 500 });
    expect(await a.keep.finishSetup(a.keep.state.unfinished?.id as string)).toMatchObject({
      error: { code: "server" },
    });
    delete s.before;
    expect(await a.keep.sync()).toMatchObject({ error: { code: "unfinished" } });
  });

  it("holds back the one in use even when its settings are saved again", async () => {
    const { s, a, home } = await half();
    const { length } = s.calls;
    for (const options of [{ key: HOME }, {}])
      expect(await a.keep.configure(at(s, "home"), options)).toMatchObject({
        error: { code: "unfinished" },
      });
    // Other credentials for the same place change nothing to it.
    const other = { ...at(s, "home"), region: "eu" } as typeof s.target;
    expect(await a.keep.configure(other, { key: HOME })).toMatchObject({ status: "error" });
    expect(s.calls).toHaveLength(length);
    expect(a.keep.state).toMatchObject({
      suspended: true,
      target: { name: "s3.example.com/b/home" },
      unfinished: { name: "s3.example.com/b/work" },
    });
    expect(await home()).toEqual({ "p/1": "personal" });
    await ok(a.keep.finishSetup(a.keep.state.unfinished?.id as string));
  });

  it("keeps what it brought from any other, the one in use disconnected or not", async () => {
    const { s, a, home } = await half();
    await a.keep.disconnect();
    expect(a.keep.state).toMatchObject({ suspended: true, target: undefined });
    const { length } = s.calls;
    for (const [folder, options] of [
      ["home", { key: HOME }],
      ["home", {}],
      ["third", {}],
      ["third", { key: WORK }],
      ["work", { key: HOME }],
    ] as const)
      expect(await a.keep.configure(at(s, folder), options)).toMatchObject({
        error: { code: "unfinished" },
      });
    expect(s.calls).toHaveLength(length);
    expect(await home()).toEqual({ "p/1": "personal" });
    await ok(a.keep.finishSetup(a.keep.state.unfinished?.id as string));
    expect(a.keep.state).toMatchObject({
      suspended: false,
      target: { name: "s3.example.com/b/work" },
    });
    expect(await home()).toEqual({ "p/1": "personal" });
  });

  it("keeps it too when it was the first one, until the user gives it up", async () => {
    const s = fakeS3();
    const colleague = device(s.fetch);
    set(colleague, { "w/1": "work" });
    await ok(colleague.keep.configure(at(s, "work"), { key: WORK }));
    const a = device(s.fetch);
    set(a, { "p/1": "personal" });
    s.before = (method, path) =>
      method === "PUT" && path.endsWith("tick.lk") ? new Response("", { status: 500 }) : undefined;
    expect(await a.keep.configure(at(s, "work"), { key: WORK })).toMatchObject({
      error: { code: "server" },
    });
    delete s.before;
    expect(await a.keep.configure(at(s, "home"), { key: HOME })).toMatchObject({
      error: { code: "unfinished" },
    });
    expect([...s.files.keys()].filter((path) => path.startsWith("home"))).toEqual([]);
    await a.keep.forgetSetup(a.keep.state.unfinished?.id as string);
    expect(a.keep.state).toMatchObject({ suspended: false, unfinished: undefined });
    await ok(a.keep.configure(at(s, "home"), { key: HOME }));
  });

  it("whose records the app refused changes nothing for the one in use, unless some had come", async () => {
    for (const atomic of [true, false])
      for (const answer of ["false", "throw"]) {
        const s = fakeS3();
        const colleague = device(s.fetch);
        set(colleague, { "w/1": "work", "v/1": "work" });
        await ok(colleague.keep.configure(at(s, "work"), { key: WORK }));
        const data: Records = new Map([["p/1", "personal"]]);
        const usual = memoryAdapter(data);
        let refuse = (_: Changes) => true;
        const a = device(s.fetch, {
          atomic,
          read: usual.read,
          place: (key) => key.charAt(0),
          apply(changes) {
            if (!refuse(changes)) return usual.apply(changes);
            if (answer === "throw") throw new Error("refused");
            return false;
          },
        });
        await ok(a.keep.configure(at(s, "home"), { key: HOME, auto: false }));
        expect(await a.keep.configure(at(s, "work"), { key: WORK })).toMatchObject({
          status: "error",
        });
        expect([...data.keys()]).toEqual(["p/1"]);
        // One that rejects without comparing in its own transaction may have written.
        const unsure = !atomic && answer === "throw";
        expect(a.keep.state.suspended).toBe(unsure);
        if (unsure) continue;
        await ok(a.keep.sync());
        // Refused again, and again once one place was written.
        let first = true;
        refuse = () => {
          const now = first;
          first = false;
          return !now;
        };
        expect(await a.keep.configure(at(s, "work"), { key: WORK })).toMatchObject({
          status: "error",
        });
        expect(data.size).toBe(2);
        expect(a.keep.state.suspended).toBe(true);
        refuse = () => true;
        const id = a.keep.state.unfinished?.id as string;
        expect(await a.keep.finishSetup(id)).toMatchObject({ status: "error" });
        expect(a.keep.state.suspended).toBe(true);
        refuse = () => false;
        await ok(a.keep.finishSetup(id));
        expect(data.size).toBe(3);
        expect(a.keep.state.suspended).toBe(false);
      }
  });

  it("that wrote nothing here changes nothing for the one in use", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "p/1": 1 });
    await ok(a.keep.configure(at(s, "home"), { key: HOME, auto: false }));
    s.before = (method) => (method === "PUT" ? new Response("", { status: 500 }) : undefined);
    expect(await a.keep.configure(at(s, "work"), { key: WORK })).toMatchObject({
      error: { code: "server" },
    });
    delete s.before;
    expect(a.keep.state.suspended).toBe(false);
    await ok(a.keep.sync());
  });
});

describe("a question nobody answered", () => {
  const gone = async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/x": 1 });
    await link(a, s);
    a.data.clear();
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { empty: true } });
    const there = async () => {
      const fresh = device(s.fetch);
      await link(fresh, s);
      return plain(fresh.data);
    };
    return { s, a, there };
  };

  it("stands whatever is written meanwhile, in a page opened again too", async () => {
    const { a, there } = await gone();
    set(a, { "n/y": 2, "n/z": 3 });
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { there: 1 } });
    expect(await there()).toEqual({ "n/x": 1 });
    a.keep.close();
    const tab = a.open();
    while (!tab.state.ready) await Bun.sleep(1);
    expect(tab.state.question).toMatchObject({ there: 1, labels: ["n/x"] });
    set(a, { "n/w": 4 });
    expect(await tab.sync()).toMatchObject({ status: "question" });
    expect(await there()).toEqual({ "n/x": 1 });
    // Any tab can answer.
    const second = a.open();
    while (!second.state.ready) await Bun.sleep(1);
    await ok(second.answer("remove"));
    expect(await there()).toEqual({ "n/w": 4, "n/y": 2, "n/z": 3 });
    expect(second.state.question).toBeUndefined();
    await ok(second.sync());
  });

  it("stands when the app changes the shape of its records", async () => {
    const { a, there } = await gone();
    set(a, { "n/y": 2, "n/z": 3 });
    a.keep.close();
    const tab = a.open({
      adapter: memoryAdapter(a.data, { schema: 2, migrate: (_key, value) => `v${value}` }),
    });
    expect(await tab.sync()).toMatchObject({ status: "question", question: { there: 1 } });
    expect(await there()).toEqual({ "n/x": 1 });
  });

  it("stands for what a later one was not about", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    for (let i = 0; i < 7; i++) set(a, { [`n/${i}`]: i });
    await link(a, s);
    a.data.clear();
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { there: 7 } });
    set(a, { "n/0": "again" });
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { there: 6 } });
    a.data.delete("n/0");
    await ok(a.keep.answer("keep"));
    expect(a.data.size).toBe(7);
    // Neither does it go when the answer is about others only.
    a.data.clear();
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    set(a, { "n/0": "again" });
    expect(await a.keep.sync()).toMatchObject({ status: "question", question: { there: 6 } });
    a.data.delete("n/0");
    expect(await a.keep.answer("remove")).toMatchObject({
      status: "question",
      question: { there: 7 },
    });
    await ok(a.keep.answer("remove"));
    expect(a.data.size).toBe(0);
  });

  it("about what others deleted stands too", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    for (let i = 0; i < 6; i++) set(a, { [`n/${i}`]: i });
    set(a, { "n/kept": 1 });
    await link(a, s);
    await link(b, s);
    for (let i = 0; i < 6; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    await ok(a.keep.answer("remove"));
    expect(await b.keep.sync()).toMatchObject({ status: "question", question: { here: 6 } });
    for (let i = 0; i < 60; i++) set(b, { [`m/${i}`]: i });
    expect(await b.keep.sync()).toMatchObject({ status: "question", question: { here: 6 } });
    expect(b.data.get("n/3")).toBe(3);
    await ok(b.keep.answer("keep"));
    expect(b.data.size).toBe(67);
    await ok(a.keep.sync());
    expect(a.data.get("n/3")).toBe(3);
  });

  it("goes with the deletions, and is not asked again about one of later", async () => {
    const { a, there } = await gone();
    set(a, { "n/x": 1, "n/y": 2, "n/z": 3 });
    await ok(a.keep.sync());
    expect(a.keep.state.question).toBeUndefined();
    a.data.delete("n/x");
    await ok(a.keep.sync());
    expect(await there()).toEqual({ "n/y": 2, "n/z": 3 });
  });

  it("goes when another device wrote that record since", async () => {
    const { s, a, there } = await gone();
    const b = device(s.fetch);
    await link(b, s);
    set(b, { "n/x": "again" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.keep.state.question).toBeUndefined();
    expect(plain(a.data)).toEqual({ "n/x": "again" });
    expect(await there()).toEqual({ "n/x": "again" });
  });
});

describe("a page that closed after writing in the app, then", () => {
  /** What is here comes from another device; the page closed before it wrote that down. */
  const half = async (
    make: (data: Map<string, unknown>) => Adapter = (data) => memoryAdapter(data),
  ) => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    b.keep.close();
    b.keep = b.open({ adapter: make(b.data) });
    set(a, { "n/1": "old", "n/2": "old" });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "new", "n/2": "new" });
    await ok(a.keep.sync());
    let shut = () => {};
    const closing = new Promise<void>((resolve) => {
      shut = resolve;
    });
    const own = make(b.data);
    const adapter: Adapter = {
      ...own,
      async apply(changes) {
        await own.apply(changes);
        shut();
        return never();
      },
    };
    void b.open({ adapter }, { locks: locks() }).sync();
    await closing;
    expect(plain(b.data)).toEqual({ "n/1": "new", "n/2": "new" });
    return { s, a, b };
  };

  it("a safety copy that is put back stays", async () => {
    const { a, b } = await half();
    await b.keep.pause();
    await b.keep.restoreCopy(b.keep.state.copies[0]?.id as string);
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/1": "old", "n/2": "old" });
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "old", "n/2": "old" });
    expect(b.keep.state.aside).toEqual([]);
  });

  it("so does a file that is imported", async () => {
    const { a, b } = await half();
    const c = device(fakeGithub().fetch);
    set(c, { "n/1": "old", "n/2": "old" });
    await b.keep.importFile(await c.keep.exportFile(), { mode: "replace" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "old", "n/2": "old" });
  });

  it("so does what the user goes back to once the app is open again", async () => {
    const { a, b } = await half();
    b.keep.close();
    const page = b.open();
    while (!page.state.ready) await Bun.sleep(1);
    await Bun.sleep(20);
    set(b, { "n/1": "old", "n/2": "old" });
    await ok(page.sync());
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "old", "n/2": "old" });
  });

  for (const [what, value] of [
    ["gone back to", "old"],
    ["changed", "newer"],
    ["deleted", undefined],
  ] as const)
    it(`one of its records ${what} is what the user did, as another one tells`, async () => {
      const { a, b } = await half((data) => ({ ...memoryAdapter(data), atomic: true }));
      if (value === undefined) b.data.delete("n/1");
      else set(b, { "n/1": value });
      await ok(b.keep.sync());
      const all = { ...(value ? { "n/1": value } : {}), "n/2": "new" };
      expect(plain(b.data)).toEqual(all);
      // As it was before that sync, it may also be that nothing was written: the other version is kept too.
      expect(b.keep.state.aside.map(({ key }) => key)).toEqual(value === "old" ? ["n/1"] : []);
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual(all);
    });

  it("nothing written, and the very change made here since: what else came is not lost", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "p/pin": false, "p/x": "old" });
    await link(a, s);
    await link(b, s);
    set(a, { "p/pin": true, "p/x": "from a" });
    await ok(a.keep.sync());
    await new Promise<void>((closed) => {
      const apply = () => {
        closed();
        return never();
      };
      const adapter = { ...memoryAdapter(b.data), atomic: true, apply };
      void b.open({ adapter }, { locks: locks() }).sync();
    });
    set(b, { "p/pin": true });
    await ok(b.keep.sync());
    const [aside] = b.keep.state.aside;
    expect(aside?.key).toBe("p/x");
    await b.keep.restoreAside(aside?.id as string);
    expect(b.data.get("p/x")).toBe("from a");
  });

  it("a record that both had changed, merged there, and deleted since stays deleted", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    const merge = (_: string, _base: unknown, l: unknown, r: unknown) => `${l}+${r}`;
    const make = (stop?: () => void): Adapter => {
      const own = memoryAdapter(b.data, { atomic: true, merge });
      return {
        ...own,
        apply: async (changes) => {
          const done = await own.apply(changes);
          if (!stop) return done;
          stop();
          return never();
        },
      };
    };
    b.keep = b.open({ adapter: make() });
    set(a, { "n/1": "old", "n/2": "old" });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "a", "n/2": "new" });
    await ok(a.keep.sync());
    set(b, { "n/1": "b" });
    await new Promise<void>((resolve) => {
      void b.open({ adapter: make(resolve) }, { locks: locks() }).sync();
    });
    expect(plain(b.data)).toEqual({ "n/1": "b+a", "n/2": "new" });
    b.data.delete("n/1");
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/2": "new" });
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/2": "new" });
  });

  it("each place of the app tells for its own records, however adapters are joined", async () => {
    for (const nested of [false, true]) {
      const s = fakeGithub();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      const part = (name: string, stop?: () => Promise<never>): Adapter => ({
        ...memoryAdapter(b.data, { atomic: true }),
        read: () => new Map([...b.data].filter(([key]) => key.startsWith(name))),
        ...(stop ? { apply: stop } : {}),
      });
      const joined = (stop?: () => Promise<never>) => {
        const both = joinAdapters("tick", 1, { x: part("n/"), y: part("m/", stop) });
        return nested ? joinAdapters("tick", 1, { z: both }) : both;
      };
      const at = nested ? "z:" : "";
      expect(joined().place?.(`${at}y:m/1`)).toBe(`${at}y:`);
      set(a, { [`${at}x:n/1`]: "old", [`${at}x:n/2`]: "old", [`${at}y:m/1`]: "old" });
      set(a, { [`${at}y:m/2`]: "old" });
      await link(a, s);
      b.keep = b.open({ adapter: joined() });
      await link(b, s);
      set(a, { [`${at}x:n/1`]: "new", [`${at}x:n/2`]: "new", [`${at}y:m/1`]: "new" });
      a.data.delete(`${at}y:m/2`);
      await ok(a.keep.sync());
      await new Promise<void>((resolve) => {
        const stop = () => {
          resolve();
          return never();
        };
        void b.open({ adapter: joined(stop) }, { locks: locks() }).sync();
      });
      expect(plain(b.data)).toEqual({ "m/1": "old", "m/2": "old", "n/1": "new", "n/2": "new" });
      b.data.delete("n/1");
      await ok(b.keep.sync());
      expect(plain(b.data)).toEqual({ "m/1": "new", "n/2": "new" });
      expect(b.keep.state.aside).toEqual([]);
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual({ [`${at}x:n/2`]: "new", [`${at}y:m/1`]: "new" });
    }
  });

  it("one written in a single of its places goes on without a conflict", async () => {
    const s = fakeGithub();
    const two = (data: Map<string, unknown>, name: string): Adapter => {
      const all = { ...memoryAdapter(data), atomic: true };
      return { ...all, read: () => new Map([...data].filter(([key]) => key.startsWith(name))) };
    };
    const [a, b] = [device(s.fetch), device(s.fetch)];
    const joined = (stop?: () => Promise<never>) =>
      joinAdapters("tick", 1, {
        x: two(b.data, "n/"),
        y: { ...two(b.data, "m/"), ...(stop ? { apply: stop } : {}) },
      });
    set(a, { "x:n/1": "old", "y:m/1": "old" });
    await link(a, s);
    b.keep = b.open({ adapter: joined() });
    await link(b, s);
    set(a, { "x:n/1": "new", "y:m/1": "new" });
    await ok(a.keep.sync());
    let shut = () => {};
    const closing = new Promise<void>((resolve) => {
      shut = resolve;
    });
    const stop = () => {
      shut();
      return never();
    };
    void b.open({ adapter: joined(stop) }, { locks: locks() }).sync();
    await closing;
    expect(plain(b.data)).toEqual({ "m/1": "old", "n/1": "new" });
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "m/1": "new", "n/1": "new" });
    expect(b.keep.state.aside).toEqual([]);
  });

  it("a version set aside that is put back stays", async () => {
    const { s, a, b } = await half();
    await ok(b.keep.sync());
    set(a, { "n/1": "by a" });
    set(b, { "n/1": "by b" });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    const [item] = b.keep.state.aside;
    const lost = b.data.get("n/1") === "by a" ? "by b" : "by a";
    await ok(a.keep.sync());
    set(a, { "n/1": lost });
    await ok(a.keep.sync());
    // It receives that very version, and closes; the user wants the other, then this one.
    let shut = () => {};
    const closing = new Promise<void>((resolve) => {
      shut = resolve;
    });
    const before = b.data.get("n/1");
    const own = memoryAdapter(b.data);
    const adapter: Adapter = {
      ...own,
      async apply(changes) {
        await own.apply(changes);
        shut();
        return never();
      },
    };
    set(b, { "n/3": 1 });
    void b.open({ adapter }, { locks: locks() }).sync();
    await closing;
    const swap = b.keep.state.aside.find(({ id }) => id === item?.id);
    await b.keep.restoreAside(swap?.id as string);
    await b.keep.restoreCopy(b.keep.state.copies.find((c) => c.reason === "sync")?.id as string);
    expect(b.data.get("n/1")).toBe(before as string);
    await ok(b.keep.sync());
    expect(b.data.get("n/1")).toBe(before as string);
    const fresh = device(s.fetch);
    await link(fresh, s);
    expect(fresh.data.get("n/1")).toBe(before as string);
  });
});

describe("a storage left while it was being saved again", () => {
  it("is kept once, and forgotten at once", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await link(a, s);
    set(a, { "n/1": 2 });
    s.before = (method, path) =>
      method === "PUT" && path.endsWith("tick.lk") ? new Response("", { status: 500 }) : undefined;
    expect(await a.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "error" });
    delete s.before;
    const elsewhere = { ...s.target, folder: "elsewhere" } as typeof s.target;
    await ok(a.keep.configure(elsewhere, { key: `${"B".repeat(42)}A`, auto: false }));
    expect(a.keep.state.setups).toHaveLength(1);
    await a.keep.forgetSetup(a.keep.state.setups[0] as string);
    expect(a.keep.state).toMatchObject({ setups: [], unfinished: undefined });
  });
});

describe("an app that seals again what it is given", () => {
  /** Says that it wrote, and asks for another pass: what it holds is not what it was given. */
  const sealing = (data: Map<string, unknown>, more: Partial<Adapter> = {}): Adapter => {
    const own = memoryAdapter(data, { atomic: true, ...more });
    return {
      ...own,
      async apply(changes) {
        if ((await own.apply(changes)) === false) return false;
        let again = false;
        for (const [key, value] of changes.put)
          if (!String(value).endsWith("*")) {
            again = true;
            data.set(key, `${value}*`);
          }
        if (again) changes.wrote?.();
        return !again;
      },
    };
  };
  const start = async (wrap: (adapter: Adapter) => Adapter = (adapter) => adapter, at = "") => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { [`${at}n/1`]: "old*", [`${at}n/2`]: "old*" });
    await link(a, s);
    let merges = 0;
    const merge = () => {
      merges++;
      return undefined;
    };
    b.keep = b.open({ adapter: wrap(sealing(b.data, { merge })) });
    await link(b, s);
    set(a, { [`${at}n/1`]: "new", [`${at}n/2`]: "new", [`${at}n/3`]: "new" });
    await ok(a.keep.sync());
    return { s, a, b, merges: () => merges };
  };

  for (const [how, wrap, at] of [
    ["alone", (adapter: Adapter) => adapter, ""],
    ["joined", (x: Adapter) => joinAdapters("tick", 1, { x }), "x:"],
    [
      "joined with another",
      (x: Adapter) => joinAdapters("tick", 1, { x, y: memoryAdapter(new Map(), { atomic: true }) }),
      "x:",
    ],
  ] as const)
    it(`sends it in the same sync, and sets nothing aside (${how})`, async () => {
      const { a, b, merges } = await start(wrap, at);
      expect(await b.keep.sync()).toEqual({ status: "done", applied: 3, wrote: true });
      expect(plain(b.data)).toEqual({ "n/1": "new*", "n/2": "new*", "n/3": "new*" });
      expect([merges(), b.keep.state.aside]).toEqual([0, []]);
      expect(await everything(b)).not.toContain("journal:");
      await ok(a.keep.sync());
      const all = { [`${at}n/1`]: "new*", [`${at}n/2`]: "new*", [`${at}n/3`]: "new*" };
      expect(plain(a.data)).toEqual(all);
    });

  it("knows what it wrote when the sync stops there, and what the user did since", async () => {
    const { s, a, b, merges } = await start();
    let reads = 0;
    s.before = (method, path) =>
      method === "GET" && path.endsWith("tick.lk") && ++reads > 1
        ? new Response("", { status: 500 })
        : undefined;
    expect(await b.keep.sync()).toMatchObject({ status: "error" });
    expect(plain(b.data)).toEqual({ "n/1": "new*", "n/2": "new*", "n/3": "new*" });
    delete s.before;
    b.data.delete("n/1");
    set(b, { "n/2": "mine*" });
    b.data.delete("n/3");
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/2": "mine*" });
    expect([merges(), b.keep.state.aside]).toEqual([0, []]);
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/2": "mine*" });
  });

  it("deletes nowhere what the app was given and does not show", async () => {
    const { s, a, b } = await start((adapter) => ({
      ...adapter,
      read: async () => new Map([...(await adapter.read())].filter(([key]) => key !== "n/3")),
    }));
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.data.get("n/3")).toBe("new");
    const fresh = device(s.fetch);
    await link(fresh, s);
    expect(fresh.data.get("n/3")).toBe("new");
  });

  it("puts a safety copy or a file back once", async () => {
    const { b } = await start();
    b.data.set("n/1", "plain");
    await ok(b.keep.sync());
    const c = device(fakeGithub().fetch);
    set(c, { "n/1": "imported" });
    await b.keep.importFile(await c.keep.exportFile(), { mode: "replace" });
    expect(plain(b.data)).toEqual({ "n/1": "imported*" });
    const copies = b.keep.state.copies.length;
    const [copy] = b.keep.state.copies;
    await b.keep.restoreCopy(copy?.id as string);
    expect(b.keep.state.copies.length).toBe(copies + 1);
    expect(b.data.size).toBeGreaterThan(1);
  });
});

describe("two tabs, one of which forgets everything", () => {
  it("the other does not bring the settings back", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await link(a, s);
    const other = a.open();
    while (!other.state.ready) await Bun.sleep(1);
    await other.sync();
    const { decrypt } = crypto.subtle;
    let go = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    let reads = 0;
    const slow = async (...args: Parameters<typeof decrypt>) => {
      const plain = await decrypt.apply(crypto.subtle, args);
      if (++reads === 2) await gate;
      return plain;
    };
    crypto.subtle.decrypt = slow as typeof decrypt;
    try {
      const auto = a.keep.setAuto(true).catch(() => {});
      while (reads < 2) await Bun.sleep(1);
      const forgotten = other.forget();
      await Bun.sleep(20);
      go();
      await Promise.all([auto, forgotten]);
    } finally {
      crypto.subtle.decrypt = decrypt;
    }
    const fresh = a.open();
    while (!fresh.state.ready) await Bun.sleep(1);
    expect(fresh.state.target).toBeUndefined();
    expect(await fresh.readKey()).toBeUndefined();
  });
});

describe("everything forgotten in one tab right after another was asked something", () => {
  const [HOME, WORK] = [`${"B".repeat(42)}A`, `${"C".repeat(42)}A`];
  const asks: Record<string, (keep: Keep, s: FakeStorage) => Promise<unknown>> = {
    finishSetup: (keep) => keep.finishSetup(keep.state.unfinished?.id as string),
    configure: (keep, s) => keep.configure(s.target, { key: HOME }),
    "configure with the key kept here": (keep, s) => keep.configure(s.target),
    sync: (keep) => keep.sync(),
    setAuto: (keep) => keep.setAuto(true),
    pause: (keep) => keep.pause(),
    forgetSetup: (keep) => keep.forgetSetup(keep.state.unfinished?.id as string),
    disconnect: (keep) => keep.disconnect(),
    restoreCopy: (keep) => keep.restoreCopy(keep.state.copies[0]?.id as string),
  };
  for (const [name, ask] of Object.entries(asks))
    for (const how of ["forget", "disconnect"] as const)
      it(`${name}, then ${how}: that comes last`, async () => {
        const s = fakeS3();
        const other = device(s.fetch);
        set(other, { "n/1": "there" });
        await ok(other.keep.configure(s.target, { key: HOME }));
        const a = device(s.fetch);
        set(a, { "n/1": "here" });
        await ok(a.keep.configure(s.target, { key: HOME, auto: false }));
        s.before = (method, path) =>
          method === "PUT" && path.endsWith(".lk") ? new Response("", { status: 500 }) : undefined;
        const elsewhere = { ...s.target, folder: "work" } as typeof s.target;
        await a.keep.configure(elsewhere, { key: WORK });
        delete s.before;
        const tab = a.open();
        while (!tab.state.ready) await Bun.sleep(1);
        const [asked, last] = [ask(a.keep, s), tab[how]()];
        await Promise.all([asked, last].map((p) => p.catch(() => {})));
        const fresh = a.open();
        while (!fresh.state.ready) await Bun.sleep(1);
        // A setup that was asked first may have ended first: it is then another one, that this did not speak of.
        if (how === "forget" || !/finish|configure/.test(name))
          expect(await fresh.readKey()).toBeUndefined();
        if (how === "forget")
          expect(fresh.state).toMatchObject({
            unfinished: undefined,
            copies: [],
            suspended: false,
          });
      });

  it("does not give back what is read late", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await link(a, s);
    const tab = a.open();
    while (!tab.state.ready) await Bun.sleep(1);
    const order: string[] = [];
    const reads = [a.keep.readKey(), a.keep.readTarget(), a.keep.setupCode()];
    for (const read of reads) void read.then(() => order.push("read"));
    await tab.forget().then(() => order.push("forgotten"));
    await Promise.all(reads);
    expect(order).toEqual(["read", "read", "read", "forgotten"]);
  });
});

describe("settings that cannot be read", () => {
  it("are not taken for none", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await link(a, s);
    const { decrypt } = crypto.subtle;
    crypto.subtle.decrypt = async () => {
      crypto.subtle.decrypt = decrypt;
      throw new DOMException("", "OperationError");
    };
    try {
      await expect(a.keep.pause()).rejects.toMatchObject({ code: "local" });
    } finally {
      crypto.subtle.decrypt = decrypt;
    }
    expect(await a.keep.readKey()).toBe(KEY);
    await ok(a.keep.sync());
    expect(a.keep.state.error).toBeUndefined();
  });

  it("are left as they are when the key of the device is gone", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await link(a, s);
    a.keep.close();
    const store = async (mode: IDBTransactionMode) => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = a.factory.open("localkeep:tick");
        request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
      });
      return db.transaction("kv", mode).objectStore("kv");
    };
    const settings = async () => {
      const request = (await store("readonly")).get("settings");
      return new Promise((resolve) => {
        request.onsuccess = () => resolve(request.result);
      });
    };
    const before = await settings();
    (await store("readwrite")).delete("device-key");
    const keep = a.open();
    while (!keep.state.ready) await Bun.sleep(1);
    expect(keep.state.error?.code).toBe("local");
    expect(await keep.configure(s.target, { key: KEY })).toMatchObject({
      error: { code: "local" },
    });
    expect(await settings()).toEqual(before);
    keep.close();
  });
});

describe("another key on the same storage", () => {
  it("is given nothing of what waited for the one before", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": "first" });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "private a" });
    set(b, { "n/1": "private b" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    // The version it replaces waits for the next sync.
    await a.keep.restoreAside(a.keep.state.aside[0]?.id as string);
    await a.keep.disconnect();
    s.files.clear();
    a.data.clear();
    set(a, { "n/2": "new" });
    await ok(a.keep.configure(s.target, { key: `${"B".repeat(42)}A` }));
    const fresh = device(s.fetch);
    await ok(fresh.keep.useSetupCode(await a.keep.setupCode()));
    expect(fresh.keep.state.aside).toEqual([]);
    expect(plain(fresh.data)).toEqual({ "n/2": "new" });
  });

  it("and back: what waited for the first one is still there for it", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": "first" });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "a" });
    set(b, { "n/1": "b" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    const shown = a.data.get("n/1");
    await a.keep.restoreAside(a.keep.state.aside[0]?.id as string);
    const files = new Map(s.files);
    s.files.clear();
    await ok(a.keep.configure(s.target, { key: `${"B".repeat(42)}A`, auto: false }));
    s.files.clear();
    for (const [path, file] of files) s.files.set(path, file);
    await link(a, s);
    await ok(b.keep.sync());
    for (const { id } of b.keep.state.aside) await b.keep.restoreAside(id);
    const seen = [b.data.get("n/1"), ...(await copiesOf(b))];
    expect(seen).toContain(shown);
  });
  const copiesOf = async (d: TestDevice) =>
    (await everything(d)).match(/"[ab]"/g)?.map(unquote) ?? [];
  const unquote = (text: string) => text.slice(1, -1);
});

describe("a writing whose answer was lost", () => {
  for (const make of EVERY)
    it(`is remembered until the storage shows what became of it (${make.name})`, async () => {
      const s = make();
      const a = device(s.fetch);
      set(a, { "n/1": 1 });
      await link(a, s);
      const before = new Map(s.files);
      set(a, { "n/2": 2 });
      const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
      expect(await keep.sync()).toMatchObject({ status: "error" });
      keep.close();
      a.data.delete("n/2");
      // The storage still answers with the version before, more than once.
      await older(a, s, before);
      await older(a, s, before);
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual({ "n/1": 1 });
      const fresh = device(s.fetch);
      await link(fresh, s);
      expect(plain(fresh.data)).toEqual({ "n/1": 1 });
    });

  it("does not take away once more what was put back from what was set aside", async () => {
    const s = fakeGithub();
    const app: Partial<Adapter> = {
      date: (_, v) => (v as { at: number }).at,
      label: (_, v) => (v as { name: string }).name,
    };
    const [a, b, c] = [device(s.fetch, app), device(s.fetch, app), device(s.fetch, app)];
    for (const d of [a, b, c]) await link(d, s);
    const before = new Map(s.files);
    set(a, { "n/1": { name: "ours", at: 1 } });
    await ok(a.keep.sync());
    set(b, { "n/1": { name: "theirs", at: 2 } });
    await ok(b.keep.sync());
    await ok(c.keep.sync());
    await ok(a.keep.sync());
    const [item] = b.keep.state.aside;
    // Another device waits to set it aside again, having read an older version of the file.
    s.before = (method) => (method === "PUT" ? new Response("{}", { status: 503 }) : undefined);
    await expect(older(c, s, before)).rejects.toThrow("busy");
    s.before = undefined;
    const keep = deaf(s, b, (method) => method === "PUT");
    await keep.restoreAside(item?.id as string);
    expect(await keep.sync()).toMatchObject({ status: "error" });
    keep.close();
    await ok(c.keep.sync());
    set(a, { "n/1": { name: "newer", at: 3 } });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    expect(plain(b.data)).toEqual({ "n/1": { name: "newer", at: 3 } });
    expect(b.keep.state.aside.map(({ label }) => label).sort()).toEqual(["ours", "theirs"]);
  });

  it("does not take back what an even older answer brought meanwhile", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "n/1": 1, "n/2": 2 });
    await link(a, s);
    const first = new Map(s.files);
    a.data.delete("n/2");
    await ok(a.keep.sync());
    set(a, { "n/3": 3 });
    const keep = deaf(s, a, (method, path) => method === "PUT" && path.endsWith(".lk"));
    expect(await keep.sync()).toMatchObject({ status: "error" });
    keep.close();
    a.data.delete("n/3");
    // Its reading comes from the first version, which its writing cannot replace.
    await older(a, s, first);
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": 1 });
  });
});

describe("an answer about another storage", () => {
  it("is refused, and the question goes", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    for (let i = 0; i < 10; i++) a.data.set(`n/${i}`, i);
    await link(a, s);
    for (let i = 0; i < 5; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    const other = a.open();
    const elsewhere = { ...s.target, folder: "elsewhere" };
    await ok(other.configure(elsewhere, { auto: false }));
    a.data.delete("n/9");
    expect(await a.keep.answer("remove")).toMatchObject({ error: { code: "conflict" } });
    expect(a.keep.state.question).toBeUndefined();
    const fresh = device(s.fetch);
    await ok(fresh.keep.configure(elsewhere, { key: KEY, auto: false }));
    expect(fresh.data.has("n/9")).toBe(true);
    other.close();
  });

  it("nor with another key on the same one", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    for (let i = 0; i < 10; i++) a.data.set(`n/${i}`, i);
    await link(a, s);
    for (let i = 0; i < 5; i++) a.data.delete(`n/${i}`);
    expect(await a.keep.sync()).toMatchObject({ status: "question" });
    s.files.clear();
    const other = a.open();
    await ok(other.configure(s.target, { key: `${"B".repeat(42)}A`, auto: false }));
    a.data.delete("n/9");
    expect(await a.keep.answer("remove")).toMatchObject({ error: { code: "conflict" } });
    other.close();
  });
});

describe("a record with a large content changed on both sides", () => {
  const merge: Adapter["merge"] = (_, base, local, remote) => mergeJson(base, local, remote);

  it("is merged from the version both started from", async () => {
    for (const size of [10, 70_000]) {
      const s = fakeGithub();
      const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
      const file = big(1, size);
      set(a, { "n/1": { a: 1, b: 2, file } });
      await link(a, s);
      await link(b, s);
      set(a, { "n/1": { b: 2, file } });
      set(b, { "n/1": { a: 1, file } });
      for (const d of [a, b, a]) await ok(d.keep.sync());
      expect([size, a.data.get("n/1")]).toEqual([size, { file }]);
      expect(a.keep.state.aside).toEqual([]);
    }
  });

  it("from the storage when neither has it any more", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
    set(a, { "n/1": { a: 1, b: 2, file: big(1) } });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": { b: 2, file: big(2) } });
    set(b, { "n/1": { a: 1, file: big(2) } });
    for (const d of [a, b, a]) await ok(d.keep.sync());
    expect(a.data.get("n/1")).toEqual({ file: big(2) });
  });

  it("is never merged as if they had started from nothing", async () => {
    const s = fakeGithub();
    const bases: unknown[] = [];
    const spy: Adapter["merge"] = (_, base, local, remote) => {
      bases.push(base);
      return mergeJson(base, local, remote);
    };
    const [a, b] = [device(s.fetch, { merge: spy }), device(s.fetch, { merge: spy })];
    set(a, { "n/1": { a: 1, b: 2, file: big(1) } });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": { b: 2, file: big(2) } });
    set(b, { "n/1": { a: 1, file: big(2) } });
    await ok(b.keep.sync());
    // The version before is gone from the storage, and from both devices.
    for (const path of parts(s))
      if ((await s.files.get(path)) && path === parts(s)[0]) s.files.delete(path);
    await ok(a.keep.sync());
    expect(bases).toEqual([]);
    expect(a.keep.state.aside).toHaveLength(1);
    await ok(b.keep.sync());
    expect(b.data.get("n/1")).toEqual(a.data.get("n/1"));
  });
});

describe("a content used again", () => {
  it("is sent again when the storage no longer has it", async () => {
    for (const make of EVERY) {
      const s = make();
      const a = device(s.fetch);
      set(a, { "f/1": big(1), "n/1": 1 });
      await link(a, s);
      a.data.delete("f/1");
      await ok(a.keep.sync());
      for (const path of parts(s)) s.files.delete(path);
      set(a, { "f/2": big(1) });
      await ok(a.keep.sync());
      const fresh = device(s.fetch);
      await link(fresh, s);
      expect(fresh.keep.state.skipped).toEqual([]);
      expect(fresh.data.get("f/2")).toEqual(big(1));
    }
  });
});

describe("a file that never gives its contents", () => {
  const { arrayBuffer } = Blob.prototype;
  const timeout = globalThis.setTimeout;
  afterEach(() => {
    Blob.prototype.arrayBuffer = arrayBuffer;
    globalThis.setTimeout = timeout;
  });

  it("holds back neither pause nor the end of the sync", async () => {
    const s = fakeGithub();
    const a = device(s.fetch, { label: () => "the song" });
    set(a, { "f/1": new Blob(["a"]) });
    await link(a, s);
    let reading: () => void = () => {};
    const read = new Promise<void>((resolve) => {
      reading = resolve;
    });
    Blob.prototype.arrayBuffer = () => {
      reading();
      return new Promise(() => {});
    };
    const syncing = a.keep.sync();
    await read;
    await a.keep.pause();
    expect(await syncing).toMatchObject({ error: { code: "stopped" } });
    // Nobody stops this one.
    globalThis.setTimeout = ((run: () => void, ms = 0) =>
      timeout(run, ms / 1_000)) as typeof setTimeout;
    expect(await a.keep.sync()).toMatchObject({
      error: { code: "data", message: expect.stringContaining("the song") },
    });
    Blob.prototype.arrayBuffer = arrayBuffer;
    await ok(a.keep.sync());
  });
});

describe("an app that refuses to write", () => {
  const merge: Adapter["merge"] = (_, _base, l, r) => {
    const [a, b] = [l, r] as { x: number; y: number }[] as [Point, Point];
    return { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) };
  };
  type Point = { x: number; y: number };

  it("has written nothing: what is changed before the next sync is merged as usual", async () => {
    for (const atomic of [true, false])
      for (const joined of [false, true])
        for (const refusal of ["false", "throws"]) {
          const s = fakeGithub();
          const [a, b] = [device(s.fetch), device(s.fetch, {}, {})];
          const name = joined ? "x:n/1" : "n/1";
          set(a, { [name]: { x: 0, y: 0 } });
          let refuse = false;
          const own = memoryAdapter(b.data, { merge, atomic });
          const refusing: Adapter = {
            ...own,
            apply: (changes) => {
              if (!refuse) return own.apply(changes);
              if (refusal === "false") return false;
              throw new Error("not now");
            },
          };
          const adapter = joined ? joinAdapters("tick", 1, { x: refusing }) : refusing;
          const keep = b.open({ adapter });
          await link(a, s);
          await ok(keep.configure(s.target, { key: KEY, auto: false }));
          set(a, { [name]: { x: 1, y: 0 } });
          await ok(a.keep.sync());
          refuse = true;
          expect(await keep.sync()).toMatchObject({ status: "error" });
          refuse = false;
          set(b, { "n/1": { x: 0, y: 1 } });
          await ok(keep.sync());
          const seen = [atomic, joined, refusal, b.data.get("n/1"), keep.state.aside.length];
          // One that compares nothing itself may have written some of it: both are kept.
          const sure = atomic || refusal === "false";
          if (sure) expect(seen).toEqual([atomic, joined, refusal, { x: 1, y: 1 }, 0]);
          else expect(seen).toEqual([atomic, joined, refusal, { x: 0, y: 1 }, 1]);
          keep.close();
        }
  });

  it("a change made while a sync runs is merged too", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch, { merge, atomic: true })];
    set(a, { "n/1": { x: 0, y: 0 } });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": { x: 1, y: 0 } });
    await ok(a.keep.sync());
    // Once the app's data was read, before it is written.
    const own = memoryAdapter(b.data, { merge, atomic: true });
    let edited = false;
    const keep = b.open({
      adapter: {
        ...own,
        apply(changes) {
          if (!edited) set(b, { "n/1": { x: 0, y: 1 } });
          edited = true;
          return own.apply(changes);
        },
      },
    });
    await ok(keep.sync());
    expect(b.data.get("n/1")).toEqual({ x: 1, y: 1 });
    expect(keep.state.aside).toEqual([]);
    keep.close();
  });

  it("in its second place only: what the first one took is known", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "x:n/1": 0, "y:n/1": 0 });
    await link(a, s);
    const [x, y] = [new Map<string, unknown>(), new Map<string, unknown>()];
    let refuse = false;
    const last = memoryAdapter(y, { atomic: true });
    const adapter = joinAdapters("tick", 1, {
      x: memoryAdapter(x, { atomic: true }),
      y: { ...last, apply: (changes) => (refuse ? false : last.apply(changes)) },
    });
    const keep = b.open({ adapter });
    await ok(keep.configure(s.target, { key: KEY, auto: false }));
    set(a, { "x:n/1": 1, "y:n/1": 1 });
    await ok(a.keep.sync());
    refuse = true;
    expect(await keep.sync()).toMatchObject({ status: "error" });
    refuse = false;
    // Seen, then changed: it only goes on from what was taken.
    x.set("n/1", 2);
    await ok(keep.sync());
    expect([x.get("n/1"), y.get("n/1")]).toEqual([2, 1]);
    keep.close();
  });
});

it("a writing that the server failed after is known when another device went on from it", async () => {
  const s = fakeGitea();
  const merge = (_: string, base: unknown, local: unknown, remote: unknown) =>
    Number(local) + Number(remote) - Number(base ?? 0);
  const [a, b] = [device(s.fetch, { merge }), device(s.fetch, { merge })];
  set(a, { "k/1": 0 });
  await link(a, s);
  await link(b, s);
  set(a, { "k/1": 1 });
  let failed = false;
  const keep = a.open(
    { adapter: memoryAdapter(a.data, { merge }) },
    {
      fetch: async (url, init) => {
        const answer = await s.fetch(url, init);
        if (failed || s.about(url, init).method !== "PUT") return answer;
        failed = true;
        set(b, { "k/1": 10 });
        await ok(b.keep.sync());
        set(a, { "k/1": 2 });
        return new Response("{}", { status: 500 });
      },
    },
  );
  await ok(keep.sync());
  expect(a.data.get("k/1")).toBe(12);
  await ok(b.keep.sync());
  expect(b.data.get("k/1")).toBe(12);
  keep.close();
});
