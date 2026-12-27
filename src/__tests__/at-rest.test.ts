import { describe, expect, it } from "bun:test";
import { openDevice } from "../device.js";
import { joinAdapters } from "../index.js";
import { keyId } from "../names.js";
import { LIMITS } from "../remote.js";
import { syncSwitch } from "../switch.js";
import type { Adapter, Keep, SyncResult } from "../types.js";
import {
  connect,
  device,
  KEY,
  locks,
  memoryAdapter,
  plain,
  type Row,
  rows,
  type TestDevice,
} from "./devices.js";
import { type FakeStorage, fakeGithub, fakeS3 } from "./fakes.js";

const newKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const ok = async (result: Promise<SyncResult>) => {
  const r = await result;
  if (r.status !== "done") throw new Error(JSON.stringify(r));
  return r;
};
const ready = async (keep: Keep) => {
  while (!keep.state.ready) await Bun.sleep(1);
  await Bun.sleep(5);
  return keep;
};
const never = () => new Promise<never>(() => {});

/** Everything there as text, the contents of files and buffers included. */
async function text(value: unknown): Promise<string> {
  if (value instanceof Blob)
    return `${(value as File).name ?? ""} ${value.type} ${await text(await value.arrayBuffer())}`;
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString("latin1");
  if (ArrayBuffer.isView(value))
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("latin1");
  if (value instanceof CryptoKey) return "";
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map || value instanceof Set) return text([...value]);
  if (Array.isArray(value)) return (await Promise.all(value.map(text))).join(" ");
  if (typeof value === "object" && value) return text(Object.entries(value).flat());
  return String(value);
}

const MARKS = {
  record: "diary-entry",
  value: "PLAIN-VALUE",
  file: "PLAIN-CONTENT",
  name: "plain-name.txt",
  label: "PLAIN-LABEL",
  key: KEY,
  folder: "plain-folder",
  storage: "s3.example.com",
  secret: "secretAccessKey",
};
type Mark = keyof typeof MARKS;

/** A life with everything that localkeep stores, `look` at each step. */
async function life(atRest: CryptoKey | undefined, look: (d: TestDevice) => Promise<void>) {
  const s = fakeS3();
  const target = { ...s.target, folder: MARKS.folder } as typeof s.target;
  const label = (_: string, v: unknown) => `${MARKS.label} ${typeof v}`;
  const adapter: Partial<Adapter> = { label, atomic: true };
  const options = atRest ? { atRest } : {};
  const d = device(s.fetch, adapter);
  d.keep.close();
  const open = (more: Partial<Adapter> = {}, own = false) =>
    d.open(
      { ...options, adapter: { ...memoryAdapter(d.data, adapter), ...more } },
      own ? { locks: locks() } : {},
    );
  let keep = open();
  const at = (n: number) => `${MARKS.record}/${n}`;
  const value = (n: number, more = {}) => ({
    text: `${MARKS.value} ${n}`,
    when: new Date(n),
    tags: new Map([[MARKS.value, new Set([n])]]),
    ...more,
  });
  const file = (n: number, size: number) =>
    new File([MARKS.file.repeat(size), String(n)], MARKS.name, { type: "text/plain" });

  // A setup that stops, then ends.
  for (let n = 0; n < 8; n++) d.data.set(at(n), value(n));
  d.data.set(at(20), value(20, { files: [file(1, 1), file(2, 9000)] }));
  s.before = (method, path) =>
    method === "PUT" && path.endsWith(".lk") ? new Response("", { status: 500 }) : undefined;
  expect(await keep.configure(target, { key: KEY, auto: false })).toMatchObject({
    status: "error",
  });
  await look(d);
  delete s.before;
  await ok(keep.finishSetup(keep.state.unfinished?.id as string));
  await look(d);

  // A conflict: a version is set aside, and a safety copy made, with their labels.
  const other = device(s.fetch, adapter);
  await ok(other.keep.configure(target, { key: KEY, auto: false }));
  other.data.set(at(0), value(100, { files: [file(3, 1), file(4, 9000)] }));
  d.data.set(at(0), value(200, { files: [file(5, 9000)] }));
  await ok(other.keep.sync());
  await ok(keep.sync());
  expect(keep.state.aside[0]?.label).toContain(MARKS.label);
  other.data.set(at(20), value(21));
  await ok(other.keep.sync());
  await ok(keep.sync());
  expect(keep.state.copies[0]?.labels[0]).toContain(MARKS.label);
  await look(d);

  // One that is left out.
  const { file: limit } = LIMITS.s3;
  LIMITS.s3.file = 300_000;
  try {
    d.data.set(at(9), value(9, { files: [file(6, 40_000)] }));
    await ok(keep.sync());
    expect(keep.state.skipped[0]?.key).toBe(at(9));
    await look(d);
  } finally {
    LIMITS.s3.file = limit;
  }
  d.data.delete(at(9));

  // A version put aside that has not left yet, and an answer that never came.
  await keep.restoreAside(keep.state.aside[0]?.id as string);
  await look(d);
  d.data.set(at(1), value(300));
  s.before = async (method, path) => {
    if (method !== "PUT" || !path.endsWith(".lk")) return undefined;
    delete s.before;
    throw new TypeError("lost");
  };
  expect(await keep.sync()).toMatchObject({ status: "error" });
  await look(d);
  await ok(keep.sync());

  // The page closes while it writes in the app.
  other.data.set(at(2), value(400));
  await ok(other.keep.sync());
  await new Promise<void>((resolve) => {
    const apply = async () => {
      resolve();
      return never();
    };
    void open({ apply }, true).sync();
  });
  await look(d);
  keep.close();
  keep = await ready(open());
  await ok(keep.sync());
  expect(d.data.get(at(2))).toEqual(value(400));

  // A question, still there once the page is opened again.
  for (let n = 0; n < 8; n++) other.data.delete(at(n));
  expect((await other.keep.sync()).status).toBe("question");
  await ok(other.keep.answer("remove"));
  expect((await keep.sync()).status).toBe("question");
  await look(d);
  keep.close();
  keep = await ready(open());
  expect(keep.state.question?.labels[0]).toContain(MARKS.label);
  await ok(keep.answer("keep"));
  await keep.restoreCopy(keep.state.copies.at(-1)?.id as string);
  await ok(keep.sync());
  await look(d);
  await ok(other.keep.sync());
  expect(plain(other.data)).toEqual(plain(d.data));
  await keep.disconnect();
  await look(d);
  keep.close();
}

describe("with a key at rest", () => {
  it("nothing is readable on the device, at any step", async () => {
    const seen = new Set<Mark>();
    const scan = async (d: TestDevice, found: (mark: Mark) => void) => {
      const all = await text(await rows(d));
      for (const [mark, value] of Object.entries(MARKS))
        if (all.includes(value)) found(mark as Mark);
    };
    // Without one, all of it goes by, but for the settings: this test sees what there is to see.
    await life(undefined, (d) => scan(d, (mark) => seen.add(mark)));
    expect([...seen].sort()).toEqual(
      ["record", "value", "file", "name", "label", "folder", "storage"].sort() as Mark[],
    );
    const names = new Set<string>();
    let most = 0;
    await life(await newKey(), async (d) => {
      await scan(d, (mark) => expect(mark).toBeUndefined());
      const all = await rows(d);
      most = Math.max(most, all.length);
      for (const [store, name, value] of all) {
        names.add(`${store} ${name.replace(/[0-9a-f]{8,}/g, "#")}`);
        expect(Object.keys(value as object).sort()).toEqual(["data", "iv"]);
      }
      const id = await keyId(KEY);
      expect(await text(all)).not.toContain(id);
      const ivs = all.map(([, , value]) => String((value as { iv: Uint8Array }).iv));
      expect(new Set(ivs).size).toBe(ivs.length);
    });
    expect([...names].sort()).toEqual(["copies #", "kv #.#", "kv at-rest"]);
    expect(most).toBeGreaterThan(5);
  });

  const start = async (atRest: CryptoKey | undefined, s: FakeStorage = fakeGithub()) => {
    const d = device(s.fetch);
    d.keep.close();
    const open = (key: CryptoKey | undefined) => ready(d.open(key ? { atRest: key } : {}));
    const keep = await open(atRest);
    d.data.set("n/1", "mine");
    await ok(keep.configure(s.target, { key: KEY, auto: false }));
    d.data.set("n/1", "changed");
    return { s, d, open, keep };
  };

  it("opens again with the same key, in another tab too", async () => {
    const atRest = await newKey();
    const { d, open, keep } = await start(atRest);
    const other = await open(atRest);
    expect(await other.readKey()).toBe(KEY);
    await ok(other.sync());
    expect(await keep.sync()).toMatchObject({ applied: 0, wrote: false });
    keep.close();
    const again = await open(atRest);
    expect(again.state).toMatchObject({ target: { name: "me/data/localkeep" }, error: undefined });
    expect(d.data.get("n/1")).toBe("changed");
  });

  for (const [what, made, given] of [
    ["another key", true, true],
    ["no key", true, false],
    ["a key it was not made with", false, true],
  ] as const)
    it(`changes nothing and sends nothing with ${what}, until it is forgotten`, async () => {
      const { s, d, open, keep } = await start(made ? await newKey() : undefined);
      keep.close();
      const [before, { length }] = [await rows(d), s.calls];
      const next = given ? await newKey() : undefined;
      const wrong = await open(next);
      const local = { code: "local" };
      expect(wrong.state).toMatchObject({ error: local, target: undefined });
      const refused = { status: "error", error: local };
      expect(await wrong.sync()).toMatchObject(refused);
      expect(await wrong.configure(s.target, { key: KEY })).toMatchObject(refused);
      expect(await wrong.finishSetup("any")).toMatchObject(refused);
      for (const work of [
        () => wrong.setAuto(true),
        () => wrong.pause(),
        () => wrong.disconnect(),
        () => wrong.forgetSetup("any"),
        () => wrong.restoreCopy("any"),
        async () => wrong.importFile(await wrong.exportFile()),
        () => wrong.readKey(),
        () => wrong.setupCode(),
      ])
        await expect(work()).rejects.toMatchObject(local);
      expect(await rows(d)).toEqual(before);
      expect(s.calls).toHaveLength(length);
      expect(plain(d.data)).toEqual({ "n/1": "changed" });

      await wrong.forget();
      expect(await rows(d)).toEqual([]);
      expect(wrong.state.error).toBeUndefined();
      await ok(wrong.configure(s.target, { key: KEY, auto: false }));
      expect(await (await open(next)).readKey()).toBe(KEY);
    });

  it("is forgotten without the key, by the switch too", async () => {
    const { d, keep } = await start(await newKey());
    keep.close();
    const { indexedDB } = globalThis;
    Object.assign(globalThis, { indexedDB: d.factory });
    try {
      await syncSwitch("tick", () => Promise.reject(new Error("locked"))).forget();
    } finally {
      Object.assign(globalThis, { indexedDB });
    }
    expect(await rows(d)).toEqual([]);
  });

  it("a value moved under another name, or to another app, does not open", async () => {
    const atRest = await newKey();
    const d = device(fakeGithub().fetch);
    d.keep.close();
    const own = openDevice("tick", d.factory, atRest);
    await own.set("one", "first");
    const [one] = (await rows(d)).filter(([, name]) => name !== "at-rest") as [Row];
    await own.write({ two: "second", "three:a": 3, "three:b": 4 });
    expect((await own.all("three:")).sort()).toEqual([
      ["three:a", 3],
      ["three:b", 4],
    ]);
    await own.set("two", undefined);
    const names = (await rows(d)).map(([, name]) => name);
    await own.set("two", "second");
    const two = (await rows(d)).find(([, name]) => !names.includes(name)) as Row;
    const db = await connect(d);
    const put = (into: IDBDatabase, name: string, value: unknown) =>
      into.transaction("kv", "readwrite").objectStore("kv").put(value, name);
    put(db, two[1], one[2]);
    expect(await own.get("one")).toBe("first");
    await expect(own.get("two")).rejects.toMatchObject({ code: "local" });
    db.close();
    own.close();

    const theirs = openDevice("tock", d.factory, atRest);
    expect(await theirs.get("one")).toBeUndefined();
    const other = await new Promise<IDBDatabase>((resolve) => {
      const request = d.factory.open("localkeep:tock");
      request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
    });
    for (const [, name, value] of await rows(d)) put(other, name, value);
    await expect(theirs.get("one")).rejects.toMatchObject({ code: "local" });
    other.close();
    theirs.close();
  });

  it("refuses a key that is not of the kind it takes", async () => {
    const weak = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const d = device(fakeGithub().fetch);
    expect(() => d.open({ atRest: weak })).toThrow("atRest");
  });

  it("goes with adapters joined", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    const adapter = joinAdapters("tick", 1, { x: memoryAdapter(d.data) });
    const keep = d.open({ atRest: await newKey(), adapter });
    d.data.set("n/1", "mine");
    await ok(keep.configure(s.target, { key: KEY, auto: false }));
    expect(await keep.sync()).toMatchObject({ wrote: false });
  });
});
