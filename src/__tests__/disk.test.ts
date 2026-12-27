import { describe, expect, it } from "bun:test";
import { letIn } from "../disk.js";
import type { Env } from "../keep.js";
import { openRemote } from "../remote.js";
import { parseTarget, readSetupCode, targetId } from "../target.js";
import type { SyncResult } from "../types.js";
import { device, plain, type TestDevice } from "./devices.js";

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
    expect(a.keep.state.target).toEqual({ kind: "disk", name: "Drive: localkeep" });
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
