import { describe, expect, it } from "bun:test";
import { IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import { unpackFile } from "../file.js";
import { openFile } from "../seal.js";
import type { Keep, KeepState, SyncResult } from "../types.js";
import { device, everything, KEY, memoryAdapter, pass, plain, type TestDevice } from "./devices.js";
import { type FakeStorage, fakeGithub, fakeS3, STORAGES } from "./fakes.js";

const FILE = "localkeep/tick.lk";
const ok = async (result: Promise<SyncResult>) => {
  const r = await result;
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return r;
};
const set = (d: { data: Map<string, unknown> }, records: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(records)) d.data.set(key, value);
};
const many = (n: number, prefix = "n/") =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { n: i }]));
const link = (d: TestDevice, s: FakeStorage, keep: Keep = d.keep) =>
  ok(keep.configure(s.target, { key: KEY }));
const big = (seed: number, size = 70_000) => new Uint8Array(size).fill(seed);
const parts = (s: FakeStorage) => [...s.files.keys()].filter((p) => /\.parts\/(?!turn-)/.test(p));

for (const [name, make] of STORAGES)
  describe(`two devices through ${name}`, () => {
    it("end with the same data, deletions and large contents included", async () => {
      const s = make();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      set(a, { "n/1": { at: new Date(5) }, "n/2": "two", "f/1": new Blob([big(1)]) });
      set(b, { "n/3": 3n });
      await link(a, s);
      await link(b, s);
      await ok(a.keep.sync());
      expect([...a.data.keys()].sort()).toEqual(["f/1", "n/1", "n/2", "n/3"]);
      expect([...b.data.keys()].sort()).toEqual(["f/1", "n/1", "n/2", "n/3"]);
      expect(b.data.get("n/1")).toEqual({ at: new Date(5) });
      expect(new Uint8Array(await (b.data.get("f/1") as Blob).arrayBuffer())).toEqual(big(1));
      expect(parts(s)).toHaveLength(1);

      a.data.delete("n/2");
      set(a, { "n/1": "changed" });
      await ok(a.keep.sync());
      await ok(b.keep.sync());
      expect(plain(b.data)).toMatchObject({ "n/1": "changed", "n/3": 3n });
      expect(b.data.has("n/2")).toBe(false);
      // Nothing new: nothing written, nothing sent again.
      const calls = s.calls.length;
      expect(await ok(b.keep.sync())).toMatchObject({ applied: 0, wrote: false });
      expect(s.calls.slice(calls).every((c) => c.method === "GET")).toBe(true);
      expect(parts(s)).toHaveLength(1);
      // Nothing readable, the names included.
      for (const [path, { bytes }] of s.files) {
        expect(path).toMatch(/^localkeep\/tick(\.lk|\.parts\/([0-9a-f]{64}|turn-[0-9a-f]{40}))$/);
        expect(new TextDecoder("latin1").decode(bytes)).not.toMatch(/changed|"n\/1"/);
      }
    });

    it("reads again when the file was written meanwhile, and merges", async () => {
      const s = make();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      await link(a, s);
      await link(b, s);
      set(a, { "n/a": 1 });
      set(b, { "n/b": 1 });
      let once = true;
      s.before = async (method, path) => {
        if (method === "PUT" && path.endsWith(".lk") && once) {
          once = false;
          await ok(b.keep.sync());
        }
        return undefined;
      };
      await ok(a.keep.sync());
      expect(plain(a.data)).toEqual({ "n/a": 1, "n/b": 1 });
      await ok(b.keep.sync());
      expect(plain(b.data)).toEqual({ "n/a": 1, "n/b": 1 });
    });

    it("stops after a few tries when others never stop writing", async () => {
      const s = make();
      const a = device(s.fetch);
      await link(a, s);
      set(a, { "n/a": 1 });
      s.before = (method) => (method === "PUT" ? new Response("", { status: 409 }) : undefined);
      expect(await a.keep.sync()).toMatchObject({ status: "error", error: { code: "conflict" } });
      expect(a.keep.state.error?.code).toBe("conflict");
      delete s.before;
      await ok(a.keep.sync());
      expect(a.keep.state.error).toBeUndefined();
    });
  });

describe("changes on both sides", () => {
  const pair = async (adapter: Parameters<typeof device>[1] = {}) => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch, adapter), device(s.fetch, adapter)];
    set(a, { "n/1": { t: "start", at: 1 } });
    await link(a, s);
    await link(b, s);
    return { s, a, b };
  };
  const both = async (
    { a, b }: { a: TestDevice; b: TestDevice },
    mine: unknown,
    theirs: unknown,
  ) => {
    set(a, { "n/1": mine });
    set(b, { "n/1": theirs });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.data.get("n/1")).toEqual(b.data.get("n/1"));
  };

  it("keep the most recent, and set the other aside where both can restore it", async () => {
    const d = await pair({
      date: (_, v) => (v as { at: number }).at,
      label: (_, v) => (v as { t: string }).t,
    });
    await both(d, { t: "by a", at: 5 }, { t: "by b", at: 3 });
    expect(d.a.data.get("n/1")).toEqual({ t: "by a", at: 5 });
    for (const { keep } of [d.a, d.b])
      expect(keep.state.aside).toMatchObject([{ key: "n/1", label: "by b" }]);
    // Restored on the other device: the current one is set aside in turn.
    pass(1000);
    await d.a.keep.restoreAside(d.a.keep.state.aside[0]?.id as string);
    expect(d.a.data.get("n/1")).toEqual({ t: "by b", at: 3 });
    await ok(d.a.keep.sync());
    await ok(d.b.keep.sync());
    expect(d.b.data.get("n/1")).toEqual({ t: "by b", at: 3 });
    expect(d.b.keep.state.aside).toMatchObject([{ label: "by a" }]);
    await d.b.keep.dismissAside(d.b.keep.state.aside[0]?.id as string);
    expect(d.b.keep.state.aside).toEqual([]);
    await ok(d.b.keep.sync());
    await ok(d.a.keep.sync());
    expect(d.a.keep.state.aside).toEqual([]);
  });

  it("agree without a date, whichever syncs first", async () => {
    const d = await pair();
    await both(d, { t: "x" }, { t: "y" });
    const first = d.a.data.get("n/1");
    expect(d.a.keep.state.aside).toHaveLength(1);
    const e = await pair();
    await both({ a: e.b, b: e.a }, { t: "x" }, { t: "y" });
    expect(e.a.data.get("n/1")).toEqual(first);
  });

  it("go through the app's merge, with the version both started from", async () => {
    const seen: unknown[] = [];
    const d = await pair({
      merge: (key, base, local, remote) => {
        seen.push([key, base]);
        return {
          t: [local, remote]
            .map((v) => (v as { t: string }).t)
            .sort()
            .join("+"),
        };
      },
    });
    await both(d, { t: "x" }, { t: "y" });
    expect(seen).toEqual([["n/1", { t: "start", at: 1 }]]);
    expect(d.a.data.get("n/1")).toEqual({ t: "x+y" });
    expect(d.a.keep.state.aside).toEqual([]);
    // A merge that fails keeps both.
    const f = await pair({
      merge: () => {
        throw new Error("bug");
      },
    });
    await both(f, { t: "x" }, { t: "y" });
    expect(f.a.keep.state.aside).toHaveLength(1);
  });

  it("a merge whose writing failed is not merged twice", async () => {
    const d = await pair({
      merge: (_, base, local, remote) => {
        const n = (v: unknown) => (v as { n?: number }).n ?? 0;
        return { n: n(local) + n(remote) - n(base) };
      },
    });
    set(d.a, { "n/1": { n: 10 } });
    set(d.b, { "n/1": { n: 1 } });
    await ok(d.a.keep.sync());
    d.s.before = (method) => (method === "PUT" ? new Response("", { status: 500 }) : undefined);
    expect(await d.b.keep.sync()).toMatchObject({ error: { code: "server" } });
    expect(d.b.data.get("n/1")).toEqual({ n: 11 });
    delete d.s.before;
    await ok(d.b.keep.sync());
    await ok(d.a.keep.sync());
    expect(d.a.data.get("n/1")).toEqual({ n: 11 });
  });

  it("a version set aside survives a writing that failed", async () => {
    const d = await pair({ date: (_, v) => (v as { at: number }).at });
    set(d.a, { "n/1": { t: "a", at: 9 } });
    set(d.b, { "n/1": { t: "b", at: 2 } });
    await ok(d.a.keep.sync());
    d.s.before = (method) => (method === "PUT" ? new Response("", { status: 500 }) : undefined);
    expect(await d.b.keep.sync()).toMatchObject({ status: "error" });
    expect(d.b.data.get("n/1")).toEqual({ t: "a", at: 9 });
    delete d.s.before;
    await ok(d.b.keep.sync());
    await ok(d.a.keep.sync());
    expect(d.a.keep.state.aside).toHaveLength(1);
  });
});

describe("never losing data", () => {
  it("a first sync is a union, whatever each side holds", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, many(20, "a/"));
    set(b, { ...many(20, "b/"), "a/1": "another" });
    await link(a, s);
    await link(b, s);
    await ok(a.keep.sync());
    expect(b.data.size).toBe(40);
    expect(a.data.size).toBe(40);
    // The storage's version goes first; the other is not lost.
    expect(b.data.get("a/1")).toEqual({ n: 1 });
    expect(b.keep.state.aside).toHaveLength(1);
  });

  it("an app whose data was erased with everything gets it all back", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, many(8));
    await link(a, s);
    const again = device(s.fetch);
    await link(again, s);
    expect(plain(again.data)).toEqual(plain(a.data));
  });

  it("asks when this device is suddenly empty: bring back, or delete there too", async () => {
    for (const choice of ["keep", "remove"] as const) {
      const s = fakeGithub();
      const [a, b] = [device(s.fetch), device(s.fetch)];
      set(a, many(3));
      await link(a, s);
      await link(b, s);
      a.data.clear();
      const before = s.files.get(FILE);
      expect(await a.keep.sync()).toMatchObject({
        status: "question",
        question: { here: 0, there: 3, empty: true },
      });
      expect(s.files.get(FILE)).toBe(before as NonNullable<typeof before>);
      expect(a.keep.state.question).toBeDefined();
      await ok(a.keep.answer(choice));
      expect(a.keep.state.question).toBeUndefined();
      expect(a.data.size).toBe(choice === "keep" ? 3 : 0);
      await ok(b.keep.sync());
      expect(b.data.size).toBe(choice === "keep" ? 3 : 0);
    }
  });

  it("names the records that are gone from here by the storage's version of them", async () => {
    const s = fakeGithub();
    const label = (_: string, value: unknown) => (value as { title: string }).title;
    const d = device(s.fetch, { label });
    set(d, {
      "n/1": { title: "Bread" },
      "n/2": { title: "Milk" },
      "n/3": { title: "", b: big(1) },
    });
    await link(d, s);
    d.data.clear();
    s.calls.length = 0;
    expect(await d.keep.sync()).toMatchObject({ question: { labels: ["Bread", "Milk", "n/3"] } });
    // A name is not worth a download.
    expect(s.calls.filter((call) => call.path.includes(".parts/"))).toEqual([]);
  });

  it("asks before removing more than a third, of either side", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, many(14));
    await link(a, s);
    await link(b, s);
    const drop = (from: number, to: number) => {
      for (let i = from; i < to; i++) a.data.delete(`n/${i}`);
    };
    drop(0, 4);
    await ok(a.keep.sync());
    drop(4, 9);
    expect(await a.keep.sync()).toMatchObject({ question: { there: 5, empty: false } });
    // More has gone since the question: the answer does not cover it.
    drop(9, 10);
    expect(await a.keep.answer("remove")).toMatchObject({ question: { there: 6 } });
    await ok(a.keep.answer("remove"));
    // The other device would lose ten of fourteen.
    expect(await b.keep.sync()).toMatchObject({ question: { here: 10, there: 0 } });
    expect(b.data.size).toBe(14);
    await ok(b.keep.answer("remove"));
    expect(b.data.size).toBe(4);
    // And has them still.
    await b.keep.restoreCopy(b.keep.state.copies[0]?.id as string);
    expect(b.data.size).toBe(14);
  });

  it("keeps a copy of what it replaces or deletes, before", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": "one", "n/2": "two", "n/3": "three" });
    await link(a, s);
    await link(b, s);
    expect(b.keep.state.copies).toEqual([]);
    set(a, { "n/1": "changed" });
    a.data.delete("n/2");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    expect(b.keep.state.copies).toMatchObject([{ reason: "sync", count: 2 }]);
    await b.keep.restoreCopy(b.keep.state.copies[0]?.id as string);
    expect(plain(b.data)).toEqual({ "n/1": "one", "n/2": "two", "n/3": "three" });
    // Restoring replaced something too.
    expect(b.keep.state.copies).toMatchObject([{ reason: "restore", count: 1 }, { count: 2 }]);
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(plain(a.data)).toEqual({ "n/1": "one", "n/2": "two", "n/3": "three" });
  });

  it("replaces nothing when the copy cannot be kept", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": "one" });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": "changed" });
    await ok(a.keep.sync());
    const proto = FakeObjectStore.prototype;
    const { put } = proto;
    proto.put = function (this: typeof proto, ...args) {
      if (this.name === "copies") throw new DOMException("full", "QuotaExceededError");
      return put.apply(this, args);
    };
    try {
      expect(await b.keep.sync()).toMatchObject({ error: { code: "local-full" } });
      expect(b.data.get("n/1")).toBe("one");
    } finally {
      proto.put = put;
    }
    await ok(b.keep.sync());
    expect(b.data.get("n/1")).toBe("changed");
  });

  it("an app that cannot write leaves the storage and what was last synced as they were", async () => {
    const s = fakeGithub();
    let full = false;
    const a = device(s.fetch);
    const b = device(s.fetch);
    const data = b.data;
    const keep = b.open({
      adapter: {
        ...memoryAdapter(data),
        apply(changes) {
          if (full) throw new DOMException("no room", "QuotaExceededError");
          return memoryAdapter(data).apply(changes);
        },
      },
    });
    set(a, { "n/1": 1, "n/2": 2 });
    await link(a, s);
    await link(b, s, keep);
    set(a, { "n/3": 3 });
    a.data.delete("n/1");
    await ok(a.keep.sync());
    set(b, { "n/4": 4 });
    const file = s.files.get(FILE);
    full = true;
    expect(await keep.sync()).toMatchObject({ error: { code: "local-full" } });
    expect(s.files.get(FILE)).toBe(file as NonNullable<typeof file>);
    expect(plain(data)).toEqual({ "n/1": 1, "n/2": 2, "n/4": 4 });
    full = false;
    await ok(keep.sync());
    expect(plain(data)).toEqual({ "n/2": 2, "n/3": 3, "n/4": 4 });
  });

  it("does not write over what changed here while the file came", async () => {
    for (const atomic of [false, true]) {
      const s = fakeGithub();
      const a = device(s.fetch);
      const b = device(s.fetch, { atomic });
      set(a, { "n/1": "one", "n/2": { v: 1 } });
      await link(a, s);
      await link(b, s);
      set(a, { "n/1": "by a", "n/2": { v: 2 } });
      await ok(a.keep.sync());
      let reads = 0;
      const keep = b.open({
        adapter: {
          ...memoryAdapter(b.data, { atomic }),
          read() {
            const now = memoryAdapter(b.data).read();
            // Typed just after the data was read.
            if (++reads === 1) set(b, { "n/1": "typed" });
            return now;
          },
        },
      });
      await ok(keep.sync());
      const kept = [b.data.get("n/1"), ...(await asideValues(b, s))];
      expect(kept.sort()).toEqual(["by a", "typed"]);
      expect(b.data.get("n/2")).toEqual({ v: 2 });
    }
  });

  it("sees a change made in place by an app that gives its own objects", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": { t: "one" } });
    await link(a, s);
    await link(b, s);
    set(a, { "n/1": { t: "by a" } });
    await ok(a.keep.sync());
    let reads = 0;
    const live = b.data;
    const keep = b.open({
      adapter: {
        ...memoryAdapter(live),
        read() {
          if (++reads === 2) (live.get("n/1") as { t: string }).t = "typed";
          return new Map(live);
        },
        apply({ put, remove }) {
          for (const [k, v] of put) live.set(k, v);
          for (const k of remove) live.delete(k);
        },
      },
    });
    await ok(keep.sync());
    const kept = [live.get("n/1"), ...(await asideValues(b, s))].map((v) => (v as { t: string }).t);
    expect(kept.sort()).toEqual(["by a", "typed"]);
  });

  it("a file put back to an older version deletes nothing, and brings back nothing over newer", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "n/1": "old" });
    await link(a, s);
    await link(b, s);
    const old = s.files.get(FILE) as { bytes: Uint8Array; version: string };
    set(a, { "n/1": "new", "n/2": "added" });
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    s.files.set(FILE, { bytes: old.bytes, version: "restored" });
    // `b` changes something meanwhile: the file goes on from the old version.
    set(b, { "n/3": "by b" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    for (const d of [a, b])
      expect(plain(d.data)).toEqual({ "n/1": "new", "n/2": "added", "n/3": "by b" });
  });

  it("nor when a device that knows only the older version went on from it", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": "old", "n/2": "kept" });
    await link(a, s);
    const old = s.files.get(FILE) as { bytes: Uint8Array };
    set(a, { "n/1": "new", "n/3": "added" });
    await ok(a.keep.sync());
    s.files.set(FILE, { bytes: old.bytes, version: "restored" });
    for (let i = 0; i < 3; i++) {
      const c = device(s.fetch);
      set(c, { [`c/${i}`]: 1 });
      await link(c, s);
    }
    await ok(a.keep.sync());
    expect(plain(a.data)).toMatchObject({ "n/1": "new", "n/2": "kept", "n/3": "added", "c/2": 1 });
  });

  it("a file deleted from the storage is made again", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1, "f/1": big(1) });
    await link(a, s);
    s.files.clear();
    await ok(a.keep.sync());
    expect(a.data.size).toBe(2);
    const b = device(s.fetch);
    await link(b, s);
    expect(b.data.get("f/1")).toEqual(big(1));
  });

  it("disconnecting and coming back later still knows what was deleted", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, many(4));
    await link(a, s);
    await a.keep.disconnect();
    a.data.delete("n/0");
    set(a, { "n/1": "changed" });
    await link(a, s);
    expect(a.data.size).toBe(3);
    expect(a.data.get("n/1")).toBe("changed");
  });
});

describe("files that must not be touched", () => {
  const refused = async (s: FakeStorage, d: TestDevice, code: string, key = KEY) => {
    const before = [...s.files].map(([k, v]) => [k, v.version]);
    const data = plain(d.data);
    expect(await d.keep.configure(s.target, { key })).toMatchObject({ error: { code } });
    expect([...s.files].map(([k, v]) => [k, v.version])).toEqual(before);
    expect(plain(d.data)).toEqual(data);
    // Settings that do not work are not stored.
    expect(d.keep.state.target).toBeUndefined();
    expect(await d.keep.readKey()).toBeUndefined();
  };

  it("another key, another app's file, a damaged one", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await link(a, s);
    await refused(s, device(s.fetch), "key", `${"B".repeat(42)}A`);
    const file = s.files.get(FILE) as { bytes: Uint8Array; version: string };
    s.files.set("localkeep/tock.lk", file);
    await refused(s, device(s.fetch, { app: "tock" }), "other-app");
    const bad = file.bytes.slice();
    bad[bad.length - 1] = (bad.at(-1) as number) ^ 1;
    s.files.set(FILE, { bytes: bad, version: "bad" });
    await refused(s, device(s.fetch), "key");
    s.files.set(FILE, { bytes: new TextEncoder().encode("<html>"), version: "html" });
    await refused(s, device(s.fetch), "key");
    // The name in the header is authenticated: changing it does not make the file pass for another app's.
    const renamed = file.bytes.slice();
    renamed.set(new TextEncoder().encode("tock"), 5);
    s.files.set("localkeep/tock.lk", { bytes: renamed, version: "r" });
    await refused(s, device(s.fetch, { app: "tock" }), "key");
  });

  it("a newer schema stops the older app; the newer app reads the older file", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": { name: "x" }, "n/2": { name: "y" }, "n/3": { name: "z" } });
    await link(a, s);
    const migrate = (_: string, v: unknown, from: number) => ({
      title: (v as { name: string }).name,
      from,
    });
    const b = device(s.fetch, { schema: 2, migrate });
    await link(b, s);
    expect(b.data.get("n/1")).toEqual({ title: "x", from: 1 });
    expect(await a.keep.sync()).toMatchObject({ error: { code: "version" } });
    expect(a.data.get("n/1")).toEqual({ name: "x" });

    // The first app is updated too: its records are migrated by itself, one was deleted since, one changed.
    for (const [key, value] of a.data) a.data.set(key, migrate(key, value, 1));
    a.data.delete("n/2");
    set(a, { "n/3": { title: "changed", from: 1 } });
    a.keep.close();
    const updated = a.open({ adapter: memoryAdapter(a.data, { schema: 2, migrate }) });
    await ok(updated.sync());
    await ok(b.keep.sync());
    for (const d of [a, b])
      expect(plain(d.data)).toEqual({
        "n/1": { title: "x", from: 1 },
        "n/3": { title: "changed", from: 1 },
      });
    expect(updated.state.aside).toEqual([]);
  });

  it("records this version of the app does not know stay in the file", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1, "tags/1": big(3), "secret/1": "s" });
    await link(a, s);
    const b = device(s.fetch, {
      owns: (key) => key.startsWith("n/"),
      skip: (key) => key.startsWith("secret/"),
    });
    await link(b, s);
    set(b, { "n/2": 2 });
    await ok(b.keep.sync());
    expect([...b.data.keys()].sort()).toEqual(["n/1", "n/2"]);
    const c = device(s.fetch);
    await link(c, s);
    expect([...c.data.keys()].sort()).toEqual(["n/1", "n/2", "secret/1", "tags/1"]);
  });

  it("a public repository, refused credentials, a storage without conditional writes", async () => {
    const open = fakeGithub({ private: false });
    await refused(open, device(open.fetch), "public");
    const s = fakeGithub();
    const d = device(s.fetch);
    expect(await d.keep.configure({ ...s.target, token: "no" } as typeof s.target)).toMatchObject({
      error: { code: "auth" },
    });
    const loose = fakeS3({ loose: true });
    const e = device(loose.fetch);
    set(e, { "n/1": 1 });
    expect(await e.keep.configure(loose.target)).toMatchObject({ error: { code: "unsafe" } });
    expect(e.keep.state.target).toBeUndefined();
  });
});

describe("large contents", () => {
  it("are sent once, shared, and stay when they are replaced", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "f/1": big(1), "f/2": { copy: big(1) }, "f/3": big(9, 100) });
    await link(a, s);
    expect(parts(s)).toHaveLength(1);
    await link(b, s);
    expect(b.data.get("f/2")).toEqual({ copy: big(1) });
    set(a, { "f/1": big(2), "f/2": 0 });
    await ok(a.keep.sync());
    expect(parts(s)).toHaveLength(2);
    await ok(b.keep.sync());
    // Kept as long as the backup: an older version of the file may need it, and here a record comes back to it.
    pass(31 * 86_400_000);
    await ok(b.keep.sync());
    set(b, { "f/4": big(1) });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect(a.data.get("f/4")).toEqual(big(1));
    expect(parts(s)).toHaveLength(2);
  });

  it("are not sent twice when a sync is interrupted, and all go with the backup", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    await link(a, s);
    set(a, { "f/1": big(1), "f/2": big(2) });
    let sent = 0;
    s.before = (method, path) => {
      if (method !== "PUT") return undefined;
      if (path.includes(".parts/")) sent++;
      return path.endsWith(".lk") ? new Response("", { status: 500 }) : undefined;
    };
    expect(await a.keep.sync()).toMatchObject({ error: { code: "server" } });
    expect(sent).toBe(2);
    a.data.delete("f/2");
    s.before = (method, path) => {
      if (method === "PUT" && path.includes(".parts/")) sent++;
      return undefined;
    };
    await ok(a.keep.sync());
    expect(sent).toBe(2);
    expect(parts(s)).toHaveLength(2);
  });

  it("over the limit are not saved, said by name, and stay on both sides", async () => {
    const s = fakeGithub();
    const label = (key: string) => `song ${key}`;
    const [a, b] = [device(s.fetch, { label }), device(s.fetch, { label })];
    set(a, { "f/1": big(1), "n/1": 1 });
    await link(a, s);
    await link(b, s);
    set(a, { "f/1": big(1, 20_000_001), "f/9": big(2, 21_000_000), "n/1": 2 });
    await ok(a.keep.sync());
    expect(a.keep.state.skipped).toEqual([
      { key: "f/1", label: "song f/1", size: 20_000_001, reason: "file" },
      { key: "f/9", label: "song f/9", size: 21_000_000, reason: "file" },
    ]);
    await ok(b.keep.sync());
    expect(b.data.get("f/1")).toEqual(big(1));
    expect(b.data.get("n/1")).toBe(2);
    await ok(a.keep.sync());
    expect((a.data.get("f/1") as Uint8Array).length).toBe(20_000_001);
    // Small enough again: it goes, from the version both had.
    set(a, { "f/1": big(5) });
    a.data.delete("f/9");
    await ok(a.keep.sync());
    expect(a.keep.state.skipped).toEqual([]);
    await ok(b.keep.sync());
    expect(b.data.get("f/1")).toEqual(big(5));
    expect(b.keep.state.aside).toEqual([]);
  });

  it("lost by the storage do not hold back a device that has its own version", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "f/1": "small" });
    await link(a, s);
    await link(b, s);
    set(a, { "f/1": big(1) });
    await ok(a.keep.sync());
    for (const path of parts(s)) s.files.delete(path);
    set(b, { "f/1": "mine" });
    await ok(b.keep.sync());
    expect(b.data.get("f/1")).toBe("mine");
    await ok(a.keep.sync());
    expect(a.data.get("f/1")).toBe("mine");
    expect(a.keep.state.aside).toHaveLength(1);
    // Its content came back with the device that had it.
    await a.keep.restoreAside(a.keep.state.aside[0]?.id as string);
    expect(a.data.get("f/1")).toEqual(big(1));
  });

  it("lost by the storage are said missing, and sent again by a device that has them", async () => {
    const s = fakeGithub();
    const [a, b] = [device(s.fetch), device(s.fetch)];
    set(a, { "f/1": big(1), "n/1": 1 });
    await link(a, s);
    for (const path of parts(s)) s.files.delete(path);
    await link(b, s);
    expect(plain(b.data)).toEqual({ "n/1": 1 });
    expect(b.keep.state.skipped).toMatchObject([{ key: "f/1", reason: "missing" }]);
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    expect(b.data.get("f/1")).toEqual(big(1));
    expect(b.keep.state.skipped).toEqual([]);
  });
});

describe("backup files", () => {
  it("open with their passphrase only, or without any, on another device", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": { at: new Date(1) }, "f/1": big(1) });
    const sealed = await a.keep.exportFile({ passphrase: "corrèct horse" });
    const open = await a.keep.exportFile();
    const b = device(s.fetch);
    await expect(b.keep.importFile(sealed)).rejects.toMatchObject({ code: "passphrase" });
    await expect(b.keep.importFile(sealed, { passphrase: "no" })).rejects.toMatchObject({
      code: "passphrase",
    });
    expect(b.data.size).toBe(0);
    expect(await b.keep.importFile(sealed, { passphrase: "corrèct horse" })).toMatchObject({
      added: 2,
    });
    expect(plain(b.data)).toEqual(plain(a.data));
    const c = device(s.fetch, { app: "tock" });
    await expect(c.keep.importFile(open)).rejects.toMatchObject({ code: "other-app" });
    await expect(c.keep.importFile(new Blob(["hello"]))).rejects.toMatchObject({ code: "key" });
    expect(s.calls).toEqual([]);
  });

  it("add what is missing, or replace everything, with a copy of what goes", async () => {
    const a = device(fakeGithub().fetch, { date: (_, v) => (v as { at?: number }).at });
    set(a, { "n/1": { at: 1 }, "n/2": { at: 5 }, "n/3": "same" });
    const file = await a.keep.exportFile();
    set(a, { "n/1": { at: 3 }, "n/2": { at: 2 }, "n/4": "new" });
    expect(await a.keep.importFile(file)).toEqual({ added: 0, replaced: 1, removed: 0, kept: 1 });
    expect(plain(a.data)).toEqual({
      "n/1": { at: 3 },
      "n/2": { at: 5 },
      "n/3": "same",
      "n/4": "new",
    });
    expect(await a.keep.importFile(file, { mode: "replace" })).toEqual({
      added: 0,
      replaced: 1,
      removed: 1,
      kept: 0,
    });
    expect(plain(a.data)).toEqual({ "n/1": { at: 1 }, "n/2": { at: 5 }, "n/3": "same" });
    await a.keep.restoreCopy(a.keep.state.copies[0]?.id as string);
    expect(a.data.get("n/4")).toBe("new");
  });
});

describe("settings", () => {
  it("one code sets up another app, in a file of its own under the same key", async () => {
    const s = fakeGithub();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    await ok(a.keep.configure(s.target));
    const code = await a.keep.setupCode();
    const other = device(s.fetch, { app: "tock" });
    set(other, { "x/1": 1 });
    await ok(other.keep.useSetupCode(` ${code.slice(0, 20)}\n${code.slice(20)} `));
    expect([...s.files.keys()].sort()).toEqual([FILE, "localkeep/tock.lk"]);
    expect(plain(other.data)).toEqual({ "x/1": 1 });
    expect(await other.keep.readKey()).toBe((await a.keep.readKey()) as string);
    for (const bad of ["", "hello", code.slice(0, -10), code.replace("localkeep1", "localkeep2")])
      expect(await device(s.fetch).keep.useSetupCode(bad)).toMatchObject({
        error: { code: "invalid", message: "code" },
      });
  });

  it("the credentials and the key are in no state, database, backup nor file", async () => {
    const s = fakeS3();
    const a = device(s.fetch);
    set(a, { "n/1": 1 });
    const states: KeepState[] = [];
    a.keep.subscribe((state) => states.push(state));
    await ok(a.keep.configure({ ...s.target, secretAccessKey: "very-secret" } as typeof s.target));
    const key = (await a.keep.readKey()) as string;
    expect(states.length).toBeGreaterThan(2);
    const dump = JSON.stringify([
      states,
      Buffer.from(await (await a.keep.exportFile()).arrayBuffer()).toString("latin1"),
      await everything(a),
    ]);
    expect(dump).not.toContain("very-secret");
    expect(dump).not.toContain(key);
    // Opened again: remembered.
    a.keep.close();
    const again = a.open();
    await ok(again.sync());
    expect(again.state).toMatchObject({
      auto: true,
      target: { kind: "s3", name: "s3.example.com/b/localkeep" },
    });
  });

  it("what cannot be saved is said by name, and nothing is sent", async () => {
    const s = fakeGithub();
    const a = device(s.fetch, { label: () => "My key" });
    await link(a, s);
    a.data.set("k/1", () => {});
    const keep = a.open({
      adapter: { ...memoryAdapter(a.data, { label: () => "My key" }), read: () => a.data },
    });
    const before = s.files.get(FILE);
    expect(await keep.sync()).toMatchObject({
      error: { code: "data", message: "My key: a function cannot be saved" },
    });
    expect(s.files.get(FILE)).toBe(before as NonNullable<typeof before>);
  });
});

// --- Looking inside ---

async function asideValues(d: TestDevice, s: FakeStorage): Promise<unknown[]> {
  const bytes = s.files.get(FILE)?.bytes as Uint8Array;
  const file = await unpackFile(await openFile(KEY, "tick", bytes), 9);
  expect(file.aside.length).toBe(d.keep.state.aside.length || file.aside.length);
  return file.aside.map((a) => a.tree);
}
