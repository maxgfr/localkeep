import { describe, expect, it } from "bun:test";
import type { Bytes } from "../bytes.js";
import { letIn } from "../disk.js";
import { unpackFile } from "../file.js";
import type { Env } from "../keep.js";
import { openRemote } from "../remote.js";
import { openFile } from "../seal.js";
import { parseTarget, readSetupCode, targetId } from "../target.js";
import type { Adapter, SyncResult } from "../types.js";
import {
  connect,
  device,
  locks,
  memoryAdapter,
  pass,
  plain,
  rows,
  type TestDevice,
} from "./devices.js";

const error = (name: string) => new DOMException(name, name);
type Dir = Map<string, Dir | { bytes: Uint8Array }>;

/** A folder in memory, that fails as a browser's does. `state`: what the browser says of this page's access to it. */
class FakeFolder {
  readonly kind = "directory";
  gone = false;
  state: PermissionState = "granted";
  asked = 0;
  before: (what: string) => void | Promise<void> = () => {};
  constructor(
    readonly name: string,
    readonly dir: Dir = new Map(),
    readonly root: FakeFolder | undefined = undefined,
  ) {}
  get top(): FakeFolder {
    return this.root ?? this;
  }
  async #touch(what: string) {
    await this.top.before(what);
    if (this.top.state !== "granted") throw error("NotAllowedError");
    if (this.top.gone) throw error("NotFoundError");
  }
  async getDirectoryHandle(name: string, { create = false } = {}) {
    await this.#touch(`dir ${name}`);
    if (!this.dir.has(name)) {
      if (!create) throw error("NotFoundError");
      this.dir.set(name, new Map());
    }
    const found = this.dir.get(name);
    if (!(found instanceof Map)) throw error("TypeMismatchError");
    return new FakeFolder(name, found, this.top);
  }
  async getFileHandle(name: string, { create = false } = {}) {
    await this.#touch(`file ${name}`);
    if (!this.dir.has(name)) {
      if (!create) throw error("NotFoundError");
      this.dir.set(name, { bytes: new Uint8Array() });
    }
    return {
      getFile: async () => {
        await this.#touch(`read ${name}`);
        const file = this.dir.get(name);
        if (!file || file instanceof Map) throw error("NotFoundError");
        return new Blob([file.bytes as Uint8Array<ArrayBuffer>]);
      },
      createWritable: async () => {
        await this.#touch(`open ${name}`);
        let bytes = new Uint8Array();
        return {
          write: async (given: Uint8Array) => {
            await this.#touch(`write ${name}`);
            bytes = given.slice();
          },
          close: async () => {
            await this.#touch(`close ${name}`);
            this.dir.set(name, { bytes });
            await this.#touch(`closed ${name}`);
          },
          abort: async () => {},
        };
      },
    };
  }
  async removeEntry(name: string) {
    await this.#touch(`remove ${name}`);
    if (!/^probe-/.test(name)) throw new Error(`removes ${name}`);
    this.dir.delete(name);
  }
  async *keys() {
    await this.#touch("keys");
    yield* this.dir.keys();
  }
  async isSameEntry(other: FakeFolder) {
    return other.dir === this.dir;
  }
  async queryPermission() {
    return this.state;
  }
  async requestPermission() {
    this.asked++;
    if (this.state === "prompt") this.state = "granted";
    return this.state;
  }
}
const real = (folder: FakeFolder) => folder as unknown as FileSystemDirectoryHandle;

/** What a browser stores for one device. */
function chosen(): NonNullable<Env["folders"]> {
  const all: { id: string; handle: FileSystemDirectoryHandle }[] = [];
  return {
    folder: async (id) => all.find((f) => f.id === id)?.handle,
    async folderId(handle) {
      for (const f of all) if (await handle.isSameEntry(f.handle)) return f.id;
      all.push({ id: `f${all.length}${Math.random()}`, handle });
      return (all.at(-1) as { id: string }).id;
    },
  };
}
const nothing = async () => {
  throw new Error("no call is made");
};
const make = () => device(nothing, {}, { folders: chosen() });
const ok = async (run: Promise<SyncResult>) => expect(await run).toMatchObject({ status: "done" });
const some = (n: number, size = 300) => new Uint8Array(size).fill(n);
const target = parseTarget({ kind: "disk", id: "1", name: "Drive" });
const remoteOf = (folder: FakeFolder) => openRemote(target, "tick", { root: real(folder) });
const fileOf = (folder: FakeFolder, name = "tick.lk") =>
  (folder.dir.get("localkeep") as Dir).get(name) as { bytes: Uint8Array };

describe("a folder of the device", () => {
  it("replaces the version that was read, and no other", async () => {
    const folder = new FakeFolder("Drive");
    const remote = remoteOf(folder);
    expect(await remote.read()).toBeUndefined();
    await remote.check();
    expect([...(folder.dir.get("localkeep") as Dir).keys()]).toEqual(["tick.parts"]);
    expect((folder.dir.get("localkeep") as Map<string, Dir>).get("tick.parts")?.size).toBe(0);
    await remote.write(some(1), undefined);
    await expect(remote.write(some(2), undefined)).rejects.toMatchObject({ code: "conflict" });
    const first = await remote.read();
    expect(first?.bytes).toEqual(some(1));
    await remote.write(some(2), first?.version);
    await expect(remote.write(some(3), first?.version)).rejects.toMatchObject({ code: "conflict" });
    expect((await remote.read())?.bytes).toEqual(some(2));
    const part = "a".repeat(64);
    expect(await remote.readPart(part)).toBeUndefined();
    for (let i = 0; i < 2; i++) await remote.writePart(part, some(4));
    expect(await remote.readPart(part)).toEqual(some(4));
  });

  it("takes a file left empty by a writing that stopped for none", async () => {
    const folder = new FakeFolder("Drive");
    const remote = remoteOf(folder);
    folder.before = (what) => {
      if (what.startsWith("write")) throw error("QuotaExceededError");
    };
    await expect(remote.write(some(1), undefined)).rejects.toMatchObject({ code: "quota" });
    folder.before = () => {};
    expect(fileOf(folder).bytes.length).toBe(0);
    expect(await remote.read()).toBeUndefined();
    await remote.write(some(1), undefined);
    expect((await remote.read())?.bytes).toEqual(some(1));
  });

  it("a folder that is no longer there is not an empty one", async () => {
    const folder = new FakeFolder("USB");
    folder.gone = true;
    await expect(remoteOf(folder).read()).rejects.toMatchObject({ code: "not-found" });
    const none = openRemote.bind(undefined, target, "tick", {});
    expect(none).toThrow("not-found");
  });

  it("two devices share their data through it, large contents included", async () => {
    const folder = new FakeFolder("Drive");
    const [a, b] = [make(), make()];
    a.data.set("n/1", { text: "one" }).set("n/2", some(7, 100_000));
    await ok(a.keep.configure({ kind: "disk", handle: real(folder) }));
    expect(a.keep.state.target).toMatchObject({ kind: "disk", name: "Drive: localkeep" });
    const code = await a.keep.setupCode();
    expect(await b.keep.useSetupCode(code)).toMatchObject({ error: { message: "handle" } });
    await ok(b.keep.useSetupCode(code, real(new FakeFolder("My Drive", folder.dir))));
    expect(plain(b.data)).toEqual(plain(a.data));
    b.data.delete("n/1");
    b.data.set("n/3", { text: "three" });
    await ok(b.keep.sync());
    await ok(a.keep.sync());
    expect([...a.data.keys()].sort()).toEqual(["n/2", "n/3"]);
    // The code holds the key, and nothing that would pass for a folder of the other device.
    const { target } = readSetupCode(code);
    expect(targetId(target)).toBe('["disk","?","localkeep"]');
  });

  it("joins both when the cloud's program kept one of two files written at once", async () => {
    const mine = new FakeFolder("Drive");
    const [a, b] = [make(), make()];
    a.data.set("n/1", 1).set("n/2", 2);
    await ok(a.keep.configure({ kind: "disk", handle: real(mine) }));
    // The other computer's copy of the folder.
    const theirs = new FakeFolder("Drive", structuredClone(mine.dir));
    await ok(b.keep.useSetupCode(await a.keep.setupCode(), real(theirs)));
    a.data.set("n/a", "from a").set("n/1", "a");
    b.data.set("n/b", "from b").set("n/1", "b");
    await ok(a.keep.sync());
    await ok(b.keep.sync());
    // One wins; the program puts the other aside as a "conflicted copy".
    fileOf(mine).bytes = fileOf(theirs).bytes;
    const both = async (d: TestDevice) => ok(d.keep.sync());
    await both(a);
    fileOf(theirs).bytes = fileOf(mine).bytes;
    await both(b);
    fileOf(mine).bytes = fileOf(theirs).bytes;
    await both(a);
    for (const d of [a, b])
      expect(Object.keys(plain(d.data))).toEqual(["n/1", "n/2", "n/a", "n/b"]);
    expect(a.data.get("n/1")).toBe(b.data.get("n/1"));
    expect(a.keep.state.aside.map(({ key }) => key)).toContain("n/1");
  });

  describe("written by two devices at once, whichever file the cloud's program keeps", () => {
    const n = (v: unknown, name = "n") => (v as Record<string, number> | undefined)?.[name] ?? 0;
    /** Adds up what each side added, under each name. */
    const merge: Adapter["merge"] = (_, base, l, r) =>
      Object.fromEntries(
        [...new Set([l, r].flatMap((v) => Object.keys(v as object)))]
          .sort()
          .map((name) => [
            name,
            name === "file" ? (l as { file: Bytes }).file : n(l, name) + n(r, name) - n(base, name),
          ]),
      );
    type Copy = { d: TestDevice; folder: FakeFolder };
    /** Devices that are up to date, each with its own copy of the folder. */
    const several = async (
      count: number,
      first: Record<string, unknown>,
      adapter: Partial<Adapter> = { merge },
    ) => {
      const all: Copy[] = [];
      for (let i = 0; i < count; i++) {
        const [one] = all;
        const folder = new FakeFolder("Drive", one && structuredClone(one.folder.dir));
        const d = device(nothing, adapter, { folders: chosen() });
        if (one) await ok(d.keep.useSetupCode(await one.d.keep.setupCode(), real(folder)));
        else {
          for (const [key, value] of Object.entries(first)) d.data.set(key, value);
          await ok(d.keep.configure({ kind: "disk", handle: real(folder) }));
        }
        all.push({ d, folder });
      }
      return all as [Copy, Copy, Copy];
    };
    const sync = async ({ d }: Copy) => {
      const result = await d.keep.sync();
      // Many at once are to be agreed to.
      await ok(result.status === "question" ? d.keep.answer("remove") : Promise.resolve(result));
    };
    /** The program brings `to` the file of `from`, in the place of its own. */
    const bring = (from: Copy, to: Copy) => {
      fileOf(to.folder).bytes = fileOf(from.folder).bytes;
      return sync(to);
    };
    const add = (one: Copy, by = 1) => one.d.data.set("n/1", { n: n(one.d.data.get("n/1")) + by });

    it("counts once what each has added, and deletes what one has deleted", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 }, "n/2": { n: 2 }, "n/3": { n: 3 } });
      add(a);
      add(b, 2);
      a.d.data.delete("n/2");
      await sync(a);
      await sync(b);
      await bring(b, a);
      await bring(a, b);
      for (const { d } of [a, b]) {
        expect(plain(d.data)).toEqual({ "n/1": { n: 13 }, "n/3": { n: 3 } });
        expect(d.keep.state.aside).toEqual([]);
      }
    });

    it("after days on their own too", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      for (let i = 0; i < 40; i++) {
        add(a);
        add(b, 100);
        await sync(a);
        await sync(b);
      }
      await bring(a, b);
      await bring(b, a);
      for (const { d } of [a, b]) expect(d.data.get("n/1")).toEqual({ n: 4050 });
    });

    it("once for a third device that had seen the file that was not kept", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 } });
      add(a);
      add(b, 2);
      await sync(a);
      await sync(b);
      await bring(b, c);
      await bring(a, b);
      await bring(b, c);
      await bring(c, a);
      for (const { d } of [a, b, c]) expect(d.data.get("n/1")).toEqual({ n: 13 });
    });

    it("sets one aside when the last version in common is no longer here", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      add(a);
      await sync(a);
      await bring(a, b);
      // Many versions of `a` since the one that `b` went on from.
      for (let i = 0; i < 40; i++) {
        add(a);
        await sync(a);
      }
      add(b, 1000);
      await sync(b);
      await bring(b, a);
      await bring(a, b);
      expect(a.d.data).toEqual(b.d.data);
      const { aside } = a.d.keep.state;
      expect(aside.map(({ key }) => key)).toEqual(["n/1"]);
      const kept = n(a.d.data.get("n/1"));
      await a.d.keep.restoreAside((aside[0] as { id: string }).id);
      expect([kept, n(a.d.data.get("n/1"))].sort()).toEqual([1011, 51]);
    });

    it("an older file that comes back undoes nothing, whoever finds it first", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 }, "n/2": { n: 2 } });
      const before = fileOf(a.folder).bytes;
      a.d.data.delete("n/2");
      add(a);
      await sync(a);
      await bring(a, b);
      a.d.data.set("n/3", { n: 3 });
      await sync(a);
      await bring(a, b);
      for (const one of [b, a]) {
        fileOf(one.folder).bytes = before;
        await sync(one);
        expect(plain(one.d.data)).toEqual({ "n/1": { n: 11 }, "n/3": { n: 3 } });
        expect(one.d.keep.state.aside).toEqual([]);
        expect(fileOf(one.folder).bytes).not.toEqual(before);
      }
      await bring(b, a);
      await bring(a, b);
      expect(a.d.data).toEqual(b.d.data);
    });

    it("a file that came before its large content does not tell what was changed since", async () => {
      const [a, b] = await several(2, { "n/2": { text: "first" }, "n/9": 9 });
      const file = some(5, 100_000);
      a.d.data.set("n/2", { text: "second", file });
      await sync(a);
      await bring(a, b);
      expect(b.d.data.get("n/2")).toEqual({ text: "first" });
      const parts = (one: Copy) =>
        (one.folder.dir.get("localkeep") as Dir).get("tick.parts") as Dir;
      for (const [name, part] of parts(a)) parts(b).set(name, part);
      await sync(b);
      expect(b.d.data.get("n/2")).toEqual({ text: "second", file });
      // One goes back to what it was, the other deletes it.
      a.d.data.set("n/2", { text: "first" });
      b.d.data.delete("n/2");
      await sync(a);
      await sync(b);
      await bring(a, b);
      await bring(b, a);
      for (const { d } of [a, b]) expect(d.data.get("n/2")).toEqual({ text: "first" });
    });

    it("a merge that could not be written still comes after both", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 } });
      add(a);
      add(b);
      add(b);
      await sync(a);
      await sync(b);
      await bring(a, c);
      fileOf(a.folder).bytes = fileOf(b.folder).bytes;
      a.folder.before = (what) => {
        if (what === "write tick.lk") throw error("QuotaExceededError");
      };
      expect(await a.d.keep.sync()).toMatchObject({ error: { code: "quota" } });
      expect(a.d.data.get("n/1")).toEqual({ n: 13 });
      a.folder.before = () => {};
      await sync(a);
      await bring(a, c);
      await bring(c, b);
      for (const { d } of [a, b, c]) expect(d.data.get("n/1")).toEqual({ n: 13 });
    });

    const partsOf = (one: Copy) =>
      (one.folder.dir.get("localkeep") as Dir).get("tick.parts") as Dir | undefined;
    /** The large contents come after the file, when the program gets to them. */
    const bringParts = (from: Copy, to: Copy) => {
      const within = to.folder.dir.get("localkeep") as Dir;
      const there = partsOf(to) ?? new Map();
      within.set("tick.parts", there);
      for (const [name, part] of partsOf(from) ?? []) there.set(name, part);
    };
    const stop = (one: Copy) => {
      one.folder.before = (what) => {
        if (what === "write tick.lk") throw error("QuotaExceededError");
      };
      return () => {
        one.folder.before = () => {};
      };
    };

    it("a record the user deletes too, when the page closed before it did, tells nothing of the others", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 }, "n/2": { n: 2 } });
      add(a);
      a.d.data.delete("n/2");
      await sync(a);
      fileOf(b.folder).bytes = fileOf(a.folder).bytes;
      await closeAt(b, "apply", { atomic: true });
      b.d.data.delete("n/2");
      b.d.keep = b.d.open({ adapter: memoryAdapter(b.d.data, { merge, atomic: true }) });
      await sync(b);
      await bring(b, a);
      for (const { d } of [a, b]) expect(plain(d.data)).toEqual({ "n/1": { n: 11 } });
    });

    type Moment = "apply" | "applied" | "write tick.lk" | "closed tick.lk";
    /** The page closes in the middle of a sync, if it gets there. */
    const closeAt = async (one: Copy, moment: Moment, more: Partial<Adapter> = {}) => {
      const never = new Promise<never>(() => {});
      let closed = () => {};
      const closing = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const at = (what: string): undefined | Promise<never> => {
        if (what !== moment) return;
        closed();
        return never;
      };
      const own = memoryAdapter(one.d.data, { merge, ...more });
      const apply: Adapter["apply"] = async (changes) => {
        await at("apply");
        const written = await own.apply(changes);
        if (written !== false) await at("applied");
        return written;
      };
      one.folder.before = at;
      const page = one.d.open({ adapter: { ...own, apply } }, { locks: locks() });
      await Promise.race([closing, page.sync()]);
      one.folder.before = () => {};
    };

    it("a page that closed in the middle loses nothing, and counts nothing twice", async () => {
      for (const moment of ["apply", "applied", "write tick.lk", "closed tick.lk"] as const)
        for (const edit of [false, true])
          for (const atomic of [false, true]) {
            const [a, b, c] = await several(3, { "n/1": { n: 10 }, "n/2": { n: 2 } });
            add(a);
            a.d.data.set("n/3", { n: 3 });
            a.d.data.delete("n/2");
            await sync(a);
            add(b, 2);
            await sync(b);
            fileOf(b.folder).bytes = fileOf(a.folder).bytes;
            await closeAt(b, moment, { atomic });
            if (edit) add(b, 100);
            await sync(b);
            await bring(a, c);
            add(c, 1000);
            await sync(c);
            for (const [from, to] of [
              [b, c],
              [c, a],
              [a, b],
              [b, c],
            ] as const)
              await bring(from, to);
            for (const { d } of [a, b, c]) {
              const total = n(d.data.get("n/1"));
              const what = [moment, edit, atomic];
              const all = edit ? 1113 : 1013;
              expect([...what, total <= all]).toEqual([...what, true]);
              expect([...what, total === all || d.keep.state.aside.length > 0]).toEqual([
                ...what,
                true,
              ]);
              expect([...what, [...d.data.keys()].sort()]).toEqual([...what, ["n/1", "n/3"]]);
            }
          }
    });

    it("a record that moves is not lost when the app refuses, or the page closes, before it is written", async () => {
      const fork: Adapter["fork"] = (_, value, seed) => [`n/${seed}`, value];
      for (const how of ["refuse", "apply", "applied", "half"] as const)
        for (const [one, other] of [
          ["alice", "bob"],
          ["bob", "alice"],
        ]) {
          const [a, b] = await several(2, { "n/0": 0 }, { fork });
          a.d.data.set("n/1", one);
          b.d.data.set("n/1", other);
          b.d.data.set("n/2", 2);
          await sync(b);
          fileOf(a.folder).bytes = fileOf(b.folder).bytes;
          if (how === "refuse" || how === "half") {
            let left = 1;
            const own = memoryAdapter(a.d.data, { fork });
            const apply: Adapter["apply"] = async (changes) => {
              if (left-- <= 0) return own.apply(changes);
              if (how === "refuse") {
                a.d.data.set("n/3", 3);
                return false;
              }
              const [[key, value] = ["", 0]] = changes.put;
              a.d.data.set(key, value);
              throw error("QuotaExceededError");
            };
            await a.d.open({ adapter: { ...own, apply } }).sync();
          } else await closeAt(a, how, { fork, merge: undefined });
          await sync(a);
          await bring(a, b);
          await bring(b, a);
          for (const { d } of [a, b]) {
            const values = [...d.data.values()].map(String);
            expect([how, values.filter((v) => /[a-z]/.test(v)).sort()]).toEqual([
              how,
              ["alice", "bob"],
            ]);
            expect(d.keep.state.aside).toEqual([]);
          }
        }
    });

    it("a record the app does not show is deleted nowhere when the page closed before it was seen", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 1 } });
      a.d.data.set("m/1", "of a later version");
      await sync(a);
      const own = memoryAdapter(b.d.data);
      let closed = () => {};
      const closing = new Promise<void>((resolve) => {
        closed = resolve;
      });
      let written = false;
      const deaf: Adapter = {
        ...own,
        read: () => {
          if (!written) return own.read();
          closed();
          return new Promise<never>(() => {});
        },
        apply: ({ put, ...rest }) => {
          written = true;
          return own.apply({ ...rest, put: new Map([...put].filter(([key]) => key[0] === "n")) });
        },
      };
      fileOf(b.folder).bytes = fileOf(a.folder).bytes;
      void b.d.open({ adapter: deaf }, { locks: locks() }).sync();
      await closing;
      c.d.data.set("n/2", { n: 2 });
      await sync(c);
      await bring(c, b);
      await bring(b, a);
      await bring(a, c);
      expect(a.d.data.get("m/1")).toBe("of a later version");
      expect(c.d.data).toEqual(a.d.data);
    });

    it("a record left in an older shape is merged from what it is in today's", async () => {
      const [a, b] = await several(2, { "n/1": { old: 10 }, "n/2": 0 }, {});
      const today = (left: boolean): Partial<Adapter> => ({
        schema: 2,
        merge,
        migrate: (key, value) => (key === "n/1" ? { n: n(value, "old") } : value),
        ...(left ? { skip: (key: string) => key === "n/1" } : {}),
      });
      for (const [i, one] of [a, b].entries()) {
        const { data } = one.d;
        const other = data.get("n/1");
        data.delete("n/1");
        one.d.keep = one.d.open({ adapter: memoryAdapter(data, today(true)) });
        if (i === 0) await sync(one);
        else await bring(a, one);
        data.set("n/1", { n: n(other, "old") });
        one.d.keep = one.d.open({ adapter: memoryAdapter(data, today(false)) });
        await sync(one);
      }
      await bring(a, b);
      await bring(b, a);
      add(a);
      add(b, 2);
      await sync(a);
      await sync(b);
      await bring(a, b);
      await bring(b, a);
      for (const { d } of [a, b])
        expect(n(d.data.get("n/1")) === 13 || d.keep.state.aside.length > 0).toBe(true);
    });

    it("the user's change after the page closed is never taken for the one that came", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 }, "n/2": { n: 0 } });
      add(a, 2);
      a.d.data.set("n/2", { n: 1 });
      await sync(a);
      fileOf(b.folder).bytes = fileOf(a.folder).bytes;
      await closeAt(b, "apply", { atomic: true });
      add(b, 100);
      b.d.data.set("n/2", { n: 1 });
      await sync(b);
      await bring(b, a);
      for (const { d } of [a, b])
        expect(n(d.data.get("n/1")) === 112 || d.keep.state.aside.length > 0).toBe(true);
    });

    it("a record left out for a while, and no longer there, was not deleted", async () => {
      const [a, b] = await several(2, { "n/1": 1, "n/2": 2, "n/3": 3 });
      let lost = new Set<string>();
      const keep = a.d.open({
        adapter: {
          ...memoryAdapter(a.d.data),
          owns: (key) => (lost.has(key) ? undefined : true),
          skip: (key) => lost.has(key),
        },
      });
      // What could not be read any more, and a deletion of the same time.
      lost = new Set(["n/1", "n/2"]);
      for (const key of ["n/1", "n/2", "n/3"]) a.d.data.delete(key);
      a.d.data.set("n/4", 4);
      await ok(keep.sync());
      await ok(keep.sync());
      expect(plain(a.d.data)).toEqual({ "n/4": 4 });
      lost.clear();
      await ok(keep.sync());
      const all = { "n/1": 1, "n/2": 2, "n/4": 4 };
      expect(plain(a.d.data)).toEqual(all);
      await bring(a, b);
      expect(plain(b.d.data)).toEqual(all);
      // Deleted by the user this time.
      a.d.data.delete("n/1");
      await ok(keep.sync());
      await bring(a, b);
      expect(plain(b.d.data)).toEqual({ "n/2": 2, "n/4": 4 });
    });

    it("a record written just before the page closed, then left out for a while, counts once", async () => {
      const [a, b] = await several(2, { "n/0": { n: 0 } });
      add(a, 10);
      await sync(a);
      fileOf(b.folder).bytes = fileOf(a.folder).bytes;
      await closeAt(b, "applied");
      const left = { skip: (key: string) => key === "n/1" };
      const own = memoryAdapter(b.d.data, { merge, ...left });
      const read = async () => new Map([...(await own.read())].filter(([key]) => !left.skip(key)));
      await ok(b.d.open({ adapter: { ...own, read } }).sync());
      add(b);
      await sync(b);
      await bring(b, a);
      for (const { d } of [a, b])
        expect(n(d.data.get("n/1")) === 11 || d.keep.state.aside.length > 0).toBe(true);
    });

    it("a new conflict is set aside, even with what was dismissed before", async () => {
      const [a, b] = await several(2, { "n/1": 0 }, {});
      a.d.data.set("n/1", 1);
      b.d.data.set("n/1", 2);
      await sync(a);
      await sync(b);
      await bring(a, b);
      await bring(b, a);
      const [first] = a.d.keep.state.aside;
      const shown = a.d.data.get("n/1");
      const hidden = shown === 1 ? 2 : 1;
      await a.d.keep.dismissAside(first?.id as string);
      await sync(a);
      a.d.data.set("n/1", 3);
      b.d.data.set("n/1", hidden);
      await sync(a);
      await sync(b);
      await bring(a, b);
      await bring(b, a);
      for (const { d } of [a, b]) {
        expect(d.keep.state.aside).toHaveLength(1);
        expect(d.data).toEqual(a.d.data);
      }
    });

    it("a conflict that two devices settled each on its own is dismissed for both", async () => {
      const [a, b] = await several(2, { "n/1": 0 }, {});
      a.d.data.set("n/1", 1);
      b.d.data.set("n/1", 2);
      await sync(a);
      await sync(b);
      const [mine, theirs] = [fileOf(a.folder).bytes, fileOf(b.folder).bytes];
      fileOf(a.folder).bytes = theirs;
      fileOf(b.folder).bytes = mine;
      await sync(a);
      await sync(b);
      await a.d.keep.dismissAside(a.d.keep.state.aside[0]?.id as string);
      await sync(a);
      await bring(b, a);
      await bring(a, b);
      for (const { d } of [a, b]) expect(d.keep.state.aside).toEqual([]);
    });

    it("a browser put back to what it was sets aside what it did since, under the same count", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      const [before, data, file] = [await rows(a.d), new Map(a.d.data), fileOf(a.folder).bytes];
      add(a);
      await sync(a);
      await bring(a, b);
      a.d.keep.close();
      const db = await connect(a.d);
      const work = db.transaction([...db.objectStoreNames], "readwrite");
      for (const store of db.objectStoreNames) work.objectStore(store).clear();
      for (const [store, name, value] of before) work.objectStore(store).put(value, name);
      await new Promise((resolve) => work.addEventListener("complete", resolve));
      db.close();
      a.d.keep = a.d.open();
      a.d.data.clear();
      for (const [key, value] of data) a.d.data.set(key, value);
      fileOf(a.folder).bytes = file;
      add(a, 2);
      await sync(a);
      await bring(a, b);
      await bring(b, a);
      for (const { d } of [a, b])
        expect(n(d.data.get("n/1")) === 13 || d.keep.state.aside.length > 0).toBe(true);
    });

    it("what was set aside and put back, or dismissed, on one device does not come back", async () => {
      const [a, b, c] = await several(3, { "n/1": 0, "n/2": 0 }, {});
      for (const [i, one] of [a, b].entries()) {
        one.d.data.set("n/1", `1 from ${i}`);
        one.d.data.set("n/2", `2 from ${i}`);
        await sync(one);
      }
      await bring(a, b);
      await bring(b, c);
      await bring(b, a);
      const { aside } = a.d.keep.state;
      expect(aside.map(({ key }) => key).sort()).toEqual(["n/1", "n/2"]);
      await a.d.keep.dismissAside(aside[0]?.id as string);
      await a.d.keep.restoreAside(aside[1]?.id as string);
      await sync(a);
      // This one still has them, and its file comes last.
      c.d.data.set("n/3", 3);
      await sync(c);
      await bring(c, a);
      await bring(a, b);
      await bring(b, c);
      for (const { d } of [a, b, c]) {
        // What it took the place of.
        expect(d.keep.state.aside.map(({ key }) => key)).toEqual([aside[1]?.key as string]);
        expect(d.keep.state.aside[0]?.id).not.toBe(aside[1]?.id);
        expect(d.data).toEqual(a.d.data);
      }
    });

    it("a record whose content had not come is not taken for deleted", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 1 } });
      const file = some(7, 70_000);
      a.d.data.set("n/2", { file });
      await sync(a);
      await bring(a, b);
      expect(b.d.data.has("n/2")).toBe(false);
      c.d.data.set("n/3", { n: 3 });
      await sync(c);
      await bring(c, b);
      bringParts(a, b);
      b.d.data.set("n/4", { n: 4 });
      await sync(b);
      await bring(b, a);
      expect(a.d.data.get("n/2")).toEqual({ file });
      bringParts(a, b);
      await bring(a, b);
      expect(b.d.data).toEqual(a.d.data);
    });

    it("nor is a change whose content had not come undone", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 1 }, "n/2": { n: 2 } });
      const file = some(7, 70_000);
      a.d.data.set("n/2", { file, n: 2 });
      await sync(a);
      await bring(a, b);
      c.d.data.set("n/3", { n: 3 });
      await sync(c);
      await bring(c, b);
      b.d.data.set("n/4", { n: 4 });
      await sync(b);
      await bring(b, a);
      const { aside } = a.d.keep.state;
      expect(a.d.data.has("n/2")).toBe(true);
      if (!("file" in (a.d.data.get("n/2") as object)))
        await a.d.keep.restoreAside((aside[0] as { id: string }).id);
      expect(a.d.data.get("n/2")).toEqual({ file, n: 2 });
    });

    it("a record taken in after its file is merged from what it was in that one", async () => {
      const [a, b] = await several(2, { "n/1": { n: 1 } });
      const file = some(7, 70_000);
      a.d.data.set("n/2", { file, n: 10 });
      await sync(a);
      await bring(a, b);
      bringParts(a, b);
      await sync(b);
      expect(n(b.d.data.get("n/2"))).toBe(10);
      a.d.data.set("n/2", { file, n: 11 });
      b.d.data.set("n/2", { file, n: 12 });
      await sync(a);
      await sync(b);
      await bring(a, b);
      expect([11, 12, 13]).toContain(n(b.d.data.get("n/2")));
      expect(n(b.d.data.get("n/2")) === 13 || b.d.keep.state.aside.length === 1).toBe(true);
    });

    it("a file that forgot some of what it was made of is no start", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 }, "n/2": { n: 0 } });
      add(a);
      add(b, 2);
      await sync(a);
      await sync(b);
      await bring(b, c);
      await bring(a, c);
      expect(n(c.d.data.get("n/1"))).toBe(13);
      add(b, 4);
      for (let i = 0; i < 997; i++) {
        b.d.data.set("n/2", { n: i + 1 });
        await sync(b);
      }
      await bring(b, a);
      await bring(a, c);
      const total = n(c.d.data.get("n/1"));
      expect([13, 16, 17]).toContain(total);
      expect(total === 17 || c.d.keep.state.aside.length > 0).toBe(true);
    }, 30_000);

    it("nor one that was asked for again, and changed around, before its content came", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 1 } });
      const file = some(7, 70_000);
      a.d.data.set("n/2", { file });
      await sync(a);
      await bring(a, b);
      await bring(b, a);
      b.d.data.set("n/3", { n: 3 });
      await sync(b);
      await bring(a, b);
      c.d.data.set("n/4", { n: 4 });
      await sync(c);
      await bring(c, b);
      bringParts(a, b);
      await sync(b);
      await bring(b, a);
      bringParts(a, b);
      await bring(a, b);
      bringParts(a, c);
      await bring(b, c);
      for (const { d } of [a, b, c]) {
        expect(plain(d.data)).toEqual({
          "n/1": { n: 1 },
          "n/2": { file },
          "n/3": { n: 3 },
          "n/4": { n: 4 },
        });
        expect(d.keep.state.aside).toEqual([]);
      }
    });

    it("files that keep crossing are soon the same, and nobody writes any more", async () => {
      for (const long of [false, true]) {
        const [a, b] = await several(2, { "n/1": { n: 10 } });
        for (let i = 0; long && i < 1_010; i++) {
          a.d.data.set("n/2", { n: i });
          await sync(a);
        }
        await bring(a, b);
        add(a);
        add(b, 2);
        await sync(a);
        await sync(b);
        const seen: Uint8Array[][] = [];
        for (let i = 0; i < 6; i++) {
          const files = [fileOf(b.folder).bytes, fileOf(a.folder).bytes];
          [fileOf(a.folder).bytes, fileOf(b.folder).bytes] = files as [Uint8Array, Uint8Array];
          await sync(a);
          await sync(b);
          seen.push([fileOf(a.folder).bytes, fileOf(b.folder).bytes]);
        }
        for (const { d } of [a, b]) expect(d.data.get("n/1")).toEqual({ n: 13 });
        expect(seen[5]).toEqual([...(seen[4] as Uint8Array[])].reverse());
        expect(seen[5]).toEqual(seen[3] as Uint8Array[]);
      }
    }, 60_000);

    it("two devices in different time zones agree on the newer of two dates without one", async () => {
      const zone = process.env.TZ;
      const date = (_: string, value: unknown) => value as string;
      try {
        for (const [mine, theirs] of [
          ["2026-01-02T10:00:00", "2026-01-02T10:00:00Z"],
          ["2026-01-02 10:00:00 ", "2026-01-02T09:30:00Z"],
        ]) {
          const [a, b] = await several(2, { "n/1": "2026-01-01T00:00:00" }, { date });
          const here = async (one: Copy, other?: Copy) => {
            process.env.TZ = one === a ? "America/New_York" : "Europe/Berlin";
            await (other ? bring(other, one) : sync(one));
          };
          a.d.data.set("n/1", mine);
          b.d.data.set("n/1", theirs);
          await here(a);
          await here(b);
          for (let i = 0; i < 4; i++) {
            const files = [fileOf(a.folder).bytes, fileOf(b.folder).bytes] as const;
            [fileOf(b.folder).bytes, fileOf(a.folder).bytes] = files;
            await here(a);
            await here(b);
          }
          expect(a.d.data).toEqual(b.d.data);
        }
      } finally {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
      }
    });

    it("a new record moved to another number, and not written, is not lost", async () => {
      const fork: Adapter["fork"] = (_, value, seed) => [`n/${seed}`, value];
      for (const [mine, theirs] of [
        ["from a", "from b"],
        ["from b", "from a"],
      ]) {
        const [a, b, c] = await several(3, { "n/0": "all" }, { fork });
        a.d.data.set("n/5", 5);
        await sync(a);
        await bring(a, c);
        b.d.data.set("n/1", theirs);
        await sync(b);
        a.d.data.set("n/1", mine);
        fileOf(a.folder).bytes = fileOf(b.folder).bytes;
        const go = stop(a);
        await a.d.keep.sync();
        go();
        await bring(b, c);
        await bring(c, a);
        await bring(a, b);
        await bring(b, c);
        for (const { d } of [a, b, c]) {
          expect([...d.data.values()].map(String).sort()).toEqual(["5", "all", "from a", "from b"]);
        }
      }
    });

    it("what one added to a merge that was not written is not lost to a third device", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 } });
      add(a);
      add(b, 2);
      b.d.data.set("n/2", { n: 2 });
      await sync(a);
      await sync(b);
      await bring(a, c);
      add(c, 4);
      await sync(c);
      fileOf(a.folder).bytes = fileOf(b.folder).bytes;
      const go = stop(a);
      await a.d.keep.sync();
      go();
      await bring(c, a);
      await bring(a, b);
      await bring(b, c);
      for (const { d } of [a, b, c]) {
        const total = n(d.data.get("n/1"));
        expect(total === 17 || d.keep.state.aside.length > 0).toBe(true);
        expect(total).toBeLessThan(18);
        expect(d.data.has("n/2")).toBe(true);
      }
    });

    it("nor added twice when a content was late too", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 } });
      add(a);
      a.d.data.set("n/2", { file: some(3, 70_000) });
      add(b, 2);
      await sync(a);
      await sync(b);
      await bring(a, c);
      fileOf(a.folder).bytes = fileOf(b.folder).bytes;
      const go = stop(a);
      await a.d.keep.sync();
      go();
      add(c, 4);
      await sync(c);
      await bring(b, c);
      await bring(c, a);
      bringParts(a, b);
      bringParts(a, c);
      for (const [from, to] of [
        [a, b],
        [b, c],
        [c, a],
        [a, b],
      ] as const)
        await bring(from, to);
      for (const { d } of [a, b, c]) {
        const total = n(d.data.get("n/1"));
        expect(total === 17 || d.keep.state.aside.length > 0).toBe(true);
        expect(total).toBeLessThan(18);
        expect(d.data.has("n/2")).toBe(true);
      }
    });

    it("a device whose browser was put back to what it was counts under another name", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      const before = await rows(a.d);
      const data = new Map(a.d.data);
      add(a);
      await sync(a);
      await bring(a, b);
      a.d.keep.close();
      const db = await connect(a.d);
      const work = db.transaction([...db.objectStoreNames], "readwrite");
      for (const store of db.objectStoreNames) work.objectStore(store).clear();
      for (const [store, name, value] of before) work.objectStore(store).put(value, name);
      await new Promise((resolve) => work.addEventListener("complete", resolve));
      db.close();
      a.d.keep = a.d.open();
      a.d.data.clear();
      for (const [key, value] of data) a.d.data.set(key, value);
      a.d.data.set("n/1", { n: 110 });
      a.d.data.set("n/2", { n: 2 });
      await sync(a);
      await bring(a, b);
      expect(b.d.data).toEqual(a.d.data);
      const total = n(b.d.data.get("n/1"));
      expect(total === 111 || b.d.keep.state.aside.length === 1).toBe(true);
    });

    it("a merge that another device made too is not made twice", async () => {
      for (const since of [0, 100]) {
        const [a, b, c] = await several(3, { "n/1": { n: 10 } });
        add(a);
        add(b, 2);
        await sync(a);
        await sync(b);
        await bring(a, c);
        fileOf(a.folder).bytes = fileOf(b.folder).bytes;
        const go = stop(a);
        expect(await a.d.keep.sync()).toMatchObject({ error: { code: "quota" } });
        go();
        expect(n(a.d.data.get("n/1"))).toBe(13);
        if (since) add(a, since);
        add(c, 4);
        await sync(c);
        await bring(b, c);
        expect(n(c.d.data.get("n/1"))).toBe(17);
        await bring(c, a);
        expect([13 + since, 17]).toContain(n(a.d.data.get("n/1")));
        expect(a.d.keep.state.aside).toHaveLength(1);
      }
    });

    it("what the user did before a merge that was not written is not taken for the others'", async () => {
      const [a, b, c] = await several(3, { "n/1": { n: 10 } });
      add(a);
      add(b, 2);
      await sync(a);
      await sync(b);
      await bring(a, c);
      add(a, 100);
      a.d.data.set("n/new", { n: 1 });
      fileOf(a.folder).bytes = fileOf(b.folder).bytes;
      const go = stop(a);
      await a.d.keep.sync();
      go();
      await bring(b, c);
      await bring(c, a);
      expect(a.d.data.has("n/new")).toBe(true);
      expect(n(a.d.data.get("n/1")) === 113 || a.d.keep.state.aside.length === 1).toBe(true);
    });

    it("two new records under one number are two, whoever reads the other's file first", async () => {
      const fork: Adapter["fork"] = (_, value, seed) => [`n/${seed}`, value];
      const devices = [0, 1].map(() => device(nothing, { fork }, { folders: chosen() }));
      const [a, b] = devices as [TestDevice, TestDevice];
      const [mine, theirs] = [new FakeFolder("Drive"), new FakeFolder("Drive")];
      a.data.set("n/0", "both");
      await ok(a.keep.configure({ kind: "disk", handle: real(mine) }));
      theirs.dir.set("localkeep", structuredClone(mine.dir.get("localkeep") as Dir));
      await ok(b.keep.useSetupCode(await a.keep.setupCode(), real(theirs)));
      a.data.set("n/1", "from a");
      b.data.set("n/1", "from b");
      await ok(a.keep.sync());
      await ok(b.keep.sync());
      for (let i = 0; i < 4; i++) {
        const [one, two] = [fileOf(mine).bytes, fileOf(theirs).bytes];
        fileOf(mine).bytes = two;
        fileOf(theirs).bytes = one;
        await ok(a.keep.sync());
        await ok(b.keep.sync());
      }
      expect([...a.data.values()].sort()).toEqual(["both", "from a", "from b"]);
      expect(plain(b.data)).toEqual(plain(a.data));
    });

    it("more versions than a file remembers", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      for (let i = 0; i < 999; i++) {
        add(a);
        await sync(a);
      }
      add(b, 5000);
      await sync(b);
      await bring(b, a);
      await bring(a, b);
      const total = n(a.d.data.get("n/1"));
      expect(total === 6009 || a.d.keep.state.aside.length === 1).toBe(true);
      expect(b.d.data).toEqual(a.d.data);
      await bring(b, a);
      await bring(a, b);
      expect([n(a.d.data.get("n/1")), n(b.d.data.get("n/1"))]).toEqual([total, total]);
    }, 30_000);

    it("a version that only a later app can read is no reason to count twice", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      a.d.data.set("n/1", { n: 11 });
      const later = a.d.open({ adapter: { ...memoryAdapter(a.d.data, { merge }), schema: 2 } });
      await ok(later.sync());
      later.close();
      add(b, 2);
      await sync(b);
      await bring(b, a);
      expect(n(a.d.data.get("n/1"))).toBe(13);
    });

    it("two devices that read each other's file at the same time end up with the same", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 } });
      for (const one of [a, b])
        for (let i = 0; i < 40; i++) {
          add(one, one === a ? 1 : 100);
          await sync(one);
          if (one === a && i === 3) await bring(a, b);
        }
      const swap = async () => {
        const [mine, theirs] = [fileOf(a.folder).bytes, fileOf(b.folder).bytes];
        fileOf(a.folder).bytes = theirs;
        fileOf(b.folder).bytes = mine;
        await sync(a);
        await sync(b);
      };
      for (let i = 0; i < 4; i++) await swap();
      expect(a.d.data).toEqual(b.d.data);
      const files = [fileOf(a.folder).bytes, fileOf(b.folder).bytes];
      await sync(a);
      await sync(b);
      expect([fileOf(a.folder).bytes, fileOf(b.folder).bytes]).toEqual(files);
    });

    it("at random", async () => {
      for (let seed = 1; seed <= 40; seed++) {
        let state = seed;
        const chance = (below: number) => {
          state = (state * 48271) % 2147483647;
          return state % below;
        };
        const all = await several(3, { "n/1": { n: 0 } });
        const key = (await all[0].d.keep.readKey()) as string;
        const inside = async ({ folder }: Copy) =>
          unpackFile(await openFile(key, "tick", fileOf(folder).bytes as Bytes), 1);
        const logOf = async (one: Copy) => (await inside(one)).log;
        /** Such a program never puts a file in the place of one that was made from it. */
        const isLate = async (from: Copy, to: Copy) =>
          (await logOf(to)).includes((await logOf(from))[0] as string);
        const pick = () => all[chance(3)] as Copy;
        const total: Record<string, number> = { n: 0 };
        let made = 0;
        const expected = new Set<string>(["n/1"]);
        const deleted = new Set<string>();
        /** Those whose page closed in the middle of the last sync. */
        const cut = new Set<Copy>();
        const whole = async (one: Copy) => {
          await sync(one);
          cut.delete(one);
        };
        /** Files that the user of every other history may put back. */
        const before: Uint8Array[] = [];
        for (let i = 0; i < 40; i++) {
          const one = pick();
          before.push(fileOf(one.folder).bytes);
          const what = chance(seed % 2 ? 8 : 9);
          if (what === 0) {
            const name = `by ${++made}`;
            total[name] = 1;
            const files = [...one.d.data.keys()].filter((k) => k.startsWith("n/file"));
            const key = files[chance(files.length + 1)] ?? "n/1";
            one.d.data.set(key, { ...(one.d.data.get(key) as object), [name]: 1 });
          } else if (what === 6 && seed % 3 === 0) {
            const key = `n/file ${++made}`;
            one.d.data.set(key, { file: some(made, 70_000) });
            expected.add(key);
          } else if (what === 7 && seed % 3 === 0) {
            const other = pick();
            if (one !== other) bringParts(other, one);
            await whole(one);
          } else if (what === 1) {
            const key = `n/new ${++made}`;
            one.d.data.set(key, { n: 1 });
            expected.add(key);
          } else if (what === 2) {
            const key = [...one.d.data.keys()].find((k) => k.startsWith("n/new"));
            if (key) {
              one.d.data.delete(key);
              expected.delete(key);
              // It may have come just before the page closed: nothing says then that it was there at all.
              if (!cut.has(one)) deleted.add(key);
            }
          } else if (what === 3) {
            const other = pick();
            if (!(await isLate(one, other))) {
              fileOf(other.folder).bytes = fileOf(one.folder).bytes;
              await whole(other);
            }
          } else if (what === 4) {
            // Both read the other's file at once.
            const other = pick();
            if ((await isLate(one, other)) || (await isLate(other, one))) continue;
            const mine = fileOf(one.folder).bytes;
            fileOf(one.folder).bytes = fileOf(other.folder).bytes;
            fileOf(other.folder).bytes = mine;
            await whole(one);
            await whole(other);
          } else if (what === 5) {
            // The app has it, and the file could not be written.
            one.folder.before = (what) => {
              if (what === "write tick.lk") throw error("QuotaExceededError");
            };
            await one.d.keep.sync();
            one.folder.before = () => {};
          } else if (what === 6) {
            const moments = ["apply", "applied", "write tick.lk", "closed tick.lk"] as const;
            const other = pick();
            if (!(await isLate(other, one))) fileOf(one.folder).bytes = fileOf(other.folder).bytes;
            cut.add(one);
            await closeAt(one, moments[chance(4)] as Moment, { atomic: seed % 4 < 2 });
          } else if (what === 8) {
            fileOf(one.folder).bytes = before[chance(before.length)] as Uint8Array;
            await whole(one);
          } else await whole(one);
        }
        for (const one of all) for (const other of all) if (one !== other) bringParts(one, other);
        for (let round = 0; round < 3; round++)
          for (const [i, one] of all.entries()) {
            const other = all[(i + 1) % 3] as Copy;
            await sync(one);
            bringParts(one, other);
            if (!(await isLate(one, other))) await bring(one, other);
          }
        // Once all have seen all, nobody writes any more.
        const files = all.map(({ folder }) => fileOf(folder).bytes);
        for (const one of all) await sync(one);
        expect([seed, all.map(({ folder }) => fileOf(folder).bytes)]).toEqual([seed, files]);
        const aside = JSON.stringify((await inside(all[0])).aside);
        for (const { d } of all) {
          expect([seed, plain(d.data)]).toEqual([seed, plain(all[0].d.data)]);
          // Whatever each has taken from the others, nothing is lost, and nothing counts twice.
          for (const key of expected)
            expect([seed, key, d.data.has(key)]).toEqual([seed, key, true]);
          for (const key of deleted)
            expect([seed, key, d.data.has(key)]).toEqual([seed, key, false]);
          const counts: Record<string, number> = {};
          for (const value of d.data.values())
            for (const [name, times] of Object.entries(value as Record<string, number>))
              if (name.startsWith("by ")) counts[name] = (counts[name] ?? 0) + times;
          for (const [name, times] of Object.entries(counts))
            expect([seed, name, times <= 1]).toEqual([seed, name, true]);
          const missing = Object.keys(total).filter((k) => k !== "n" && !((counts[k] ?? 0) > 0));
          expect([seed, missing.filter((name) => !aside.includes(name))]).toEqual([seed, []]);
        }
      }
    });
  });

  it("a setup in a folder that stopped half-way can be finished, or given up", async () => {
    const from = make();
    const folder = new FakeFolder("Drive");
    from.data.set("n/1", 1);
    await ok(from.keep.configure({ kind: "disk", handle: real(folder) }));
    const code = await from.keep.setupCode();
    for (const way of ["finish", "forget"]) {
      const d = make();
      d.data.set(`n/${way}`, 2);
      folder.before = (what) => {
        if (what === "write tick.lk") throw error("QuotaExceededError");
      };
      expect(await d.keep.useSetupCode(code, real(folder))).toMatchObject({
        error: { code: "quota" },
      });
      folder.before = () => {};
      const { id } = d.keep.state.unfinished as { id: string };
      if (way === "finish") await ok(d.keep.finishSetup(id));
      else await d.keep.forgetSetup(id);
      expect(d.keep.state.unfinished).toBeUndefined();
    }
  });

  it("is written by itself without a network", async () => {
    const folder = new FakeFolder("Drive");
    let due: (() => void) | undefined;
    const later = (run: () => void) => {
      due = run;
      return () => {
        due = undefined;
      };
    };
    const d = device(nothing, {}, { folders: chosen(), online: () => false, later });
    d.data.set("n/1", 1);
    await ok(d.keep.configure({ kind: "disk", handle: real(folder) }));
    const before = fileOf(folder).bytes;
    d.data.set("n/2", 2);
    d.keep.changed();
    pass(60_000);
    due?.();
    for (let i = 0; i < 100 && fileOf(folder).bytes === before; i++) await Bun.sleep(5);
    expect(fileOf(folder).bytes).not.toEqual(before);
    d.keep.close();
  });

  it("nothing of a folder just chosen comes after everything was forgotten", async () => {
    const folder = new FakeFolder("Drive");
    const folders = chosen();
    let go = () => {};
    const waiting = new Promise<void>((resolve) => {
      go = resolve;
    });
    let noted = () => {};
    const noting = new Promise<void>((resolve) => {
      noted = resolve;
    });
    const slow: typeof folders = {
      ...folders,
      async folderId(handle) {
        noted();
        await waiting;
        return folders.folderId(handle);
      },
    };
    const d = device(nothing, {}, { folders: slow });
    d.data.set("n/1", 1);
    const setup = d.keep.configure({ kind: "disk", handle: real(folder) });
    await noting;
    const forgotten = d.keep.forget();
    go();
    expect(await setup).toMatchObject({ error: { code: "stopped" } });
    await forgotten;
    expect(d.keep.state.target).toBeUndefined();
    expect(folder.dir.size).toBe(0);
  });

  it("two folders of one name are told apart by who shows them", async () => {
    const d = make();
    d.data.set("n/1", 1);
    await ok(d.keep.configure({ kind: "disk", handle: real(new FakeFolder("Drive")) }));
    const { target: first, keyId } = d.keep.state;
    await ok(d.keep.configure({ kind: "disk", handle: real(new FakeFolder("Drive")) }));
    expect(d.keep.state.keyId).toBe(keyId as string);
    expect(d.keep.state.target?.name).toBe(first?.name as string);
    expect(d.keep.state.target).not.toEqual(first as NonNullable<typeof first>);
  });

  it("asks the user only after a button was pressed", async () => {
    const folder = new FakeFolder("Drive");
    const d = make();
    d.data.set("n/1", 1);
    await ok(d.keep.configure({ kind: "disk", handle: real(folder) }));
    folder.state = "prompt";
    await expect(letIn(real(folder), false)).rejects.toMatchObject({ code: "permission" });
    expect(folder.asked).toBe(0);
    d.data.set("n/2", 2);
    await ok(d.keep.sync());
    expect(folder.asked).toBe(1);
    folder.state = "denied";
    expect(await d.keep.sync()).toMatchObject({ error: { code: "permission" } });
    expect(folder.asked).toBe(1);
    expect(d.data.size).toBe(2);
  });

  it("knows a folder chosen again, and what was synced with it", async () => {
    const folder = new FakeFolder("Drive");
    const d = make();
    d.data.set("n/1", 1).set("n/2", 2);
    await ok(d.keep.configure({ kind: "disk", handle: real(folder) }));
    const before = await d.keep.readTarget();
    const key = (await d.keep.readKey()) as string;
    await d.keep.disconnect();
    d.data.delete("n/2");
    await ok(
      d.keep.configure(
        { kind: "disk", handle: real(new FakeFolder("Drive", folder.dir)) },
        { key },
      ),
    );
    expect(await d.keep.readTarget()).toEqual(before as NonNullable<typeof before>);
    // Deleted here since: it does not come back.
    expect([...d.data.keys()]).toEqual(["n/1"]);
  });
});
