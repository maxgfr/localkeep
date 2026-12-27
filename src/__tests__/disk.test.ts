import { describe, expect, it } from "bun:test";
import type { Bytes } from "../bytes.js";
import { letIn } from "../disk.js";
import { unpackFile } from "../file.js";
import type { Env } from "../keep.js";
import { openRemote } from "../remote.js";
import { openFile } from "../seal.js";
import { parseTarget, readSetupCode, targetId } from "../target.js";
import type { Adapter, SyncResult } from "../types.js";
import { device, memoryAdapter, pass, plain, type TestDevice } from "./devices.js";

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
          .map((name) => [name, n(l, name) + n(r, name) - n(base, name)]),
      );
    type Copy = { d: TestDevice; folder: FakeFolder };
    /** Devices that are up to date, each with its own copy of the folder. */
    const several = async (count: number, first: Record<string, unknown>) => {
      const all: Copy[] = [];
      for (let i = 0; i < count; i++) {
        const [one] = all;
        const folder = new FakeFolder("Drive", one && structuredClone(one.folder.dir));
        const d = device(nothing, { merge }, { folders: chosen() });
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

    it("an older file that the user put back stays, whoever finds it first", async () => {
      const [a, b] = await several(2, { "n/1": { n: 10 }, "n/2": { n: 2 } });
      const before = fileOf(a.folder).bytes;
      a.d.data.delete("n/2");
      await sync(a);
      await bring(a, b);
      a.d.data.set("n/3", { n: 3 });
      await sync(a);
      await bring(a, b);
      fileOf(b.folder).bytes = before;
      await sync(b);
      expect(Object.keys(plain(b.d.data))).toEqual(["n/1", "n/2", "n/3"]);
      await bring(b, a);
      expect(Object.keys(plain(a.d.data))).toEqual(["n/1", "n/2", "n/3"]);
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

    it("what came back with an older file is not deleted by who had not seen it", async () => {
      for (const seen of [false, true]) {
        const [a, b] = await several(2, { "n/1": { n: 1 }, "n/2": { n: 2 } });
        const before = fileOf(a.folder).bytes;
        a.d.data.delete("n/2");
        await sync(a);
        if (seen) await bring(a, b);
        else {
          b.d.data.set("n/5", { n: 5 });
          await sync(b);
        }
        // Nothing of it is to be written: only this device's data changes.
        fileOf(a.folder).bytes = before;
        await sync(a);
        expect(a.d.data.has("n/2")).toBe(true);
        a.d.data.set("n/4", { n: 4 });
        await sync(a);
        await bring(a, b);
        await bring(b, a);
        for (const { d } of [a, b]) expect([seen, d.data.has("n/2")]).toEqual([seen, true]);
      }
    });

    it("nor by a version from before that it receives afterwards", async () => {
      const [a, b] = await several(2, { "n/1": { n: 1 }, "n/2": { n: 2 } });
      const before = fileOf(a.folder).bytes;
      b.d.data.delete("n/2");
      await sync(b);
      a.d.data.set("n/3", { n: 3 });
      await sync(a);
      fileOf(a.folder).bytes = before;
      await sync(a);
      a.d.data.set("n/4", { n: 4 });
      await sync(a);
      await bring(b, a);
      await bring(a, b);
      for (const { d } of [a, b]) expect(d.data.has("n/2")).toBe(true);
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
      expect([11, 12]).toContain(n(a.d.data.get("n/1")));
      expect(a.d.keep.state.aside).toHaveLength(1);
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
        /** Files that the user of every other history may put back. */
        const before: Uint8Array[] = [];
        for (let i = 0; i < 40; i++) {
          const one = pick();
          before.push(fileOf(one.folder).bytes);
          const what = chance(seed % 2 ? 8 : 9);
          if (what === 0) {
            const name = `by ${++made}`;
            total[name] = 1;
            one.d.data.set("n/1", { ...(one.d.data.get("n/1") as object), [name]: 1 });
          } else if (what === 1) {
            const key = `n/new ${++made}`;
            one.d.data.set(key, { n: 1 });
            expected.add(key);
          } else if (what === 2) {
            const key = [...one.d.data.keys()].find((k) => k.startsWith("n/new"));
            if (key) {
              one.d.data.delete(key);
              expected.delete(key);
            }
          } else if (what === 3) {
            const other = pick();
            if (!(await isLate(one, other))) await bring(one, other);
          } else if (what === 4) {
            // Both read the other's file at once.
            const other = pick();
            if ((await isLate(one, other)) || (await isLate(other, one))) continue;
            const mine = fileOf(one.folder).bytes;
            fileOf(one.folder).bytes = fileOf(other.folder).bytes;
            fileOf(other.folder).bytes = mine;
            await sync(one);
            await sync(other);
          } else if (what === 5) {
            // The app has it, and the file could not be written.
            one.folder.before = (what) => {
              if (what === "write tick.lk") throw error("QuotaExceededError");
            };
            await one.d.keep.sync();
            one.folder.before = () => {};
          } else if (what === 8) {
            fileOf(one.folder).bytes = before[chance(before.length)] as Uint8Array;
            await sync(one);
          } else await sync(one);
        }
        for (let round = 0; round < 3; round++)
          for (const [i, one] of all.entries()) {
            const other = all[(i + 1) % 3] as Copy;
            await sync(one);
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
          const counts = d.data.get("n/1") as Record<string, number>;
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
