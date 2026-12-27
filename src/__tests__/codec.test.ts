import { describe, expect, it } from "bun:test";
import {
  canonical,
  decode,
  encode,
  hashOf,
  type Parts,
  sameBlobs,
  sameValue,
  type Tree,
} from "../codec.js";

async function trip(value: unknown) {
  const parts: Parts = new Map();
  const tree = JSON.parse(JSON.stringify(await encode(value, parts))) as Tree;
  const bytes = new Map<string, Uint8Array>();
  for (const [hash, { source }] of parts)
    bytes.set(
      hash,
      source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer()),
    );
  return { tree, parts, back: decode(tree, (hash) => bytes.get(hash) as Uint8Array) };
}

const sparse: unknown[] = [1];
sparse[4] = "far";

const VALUES: Record<string, unknown> = {
  null: null,
  undefined: undefined,
  text: "é \u0000 \ud83d\ude00",
  "a lone surrogate": "a\ud800b",
  numbers: [0, -0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53],
  "big integers": [0n, -(2n ** 80n)],
  dates: [new Date(0), new Date(8.64e15)],
  "a map": new Map<unknown, unknown>([
    [{ a: 1 }, new Set([1, "1", undefined])],
    [Number.NaN, new Map()],
    [["k"], ["v"]],
  ]),
  "an object": { b: { c: [null, undefined] }, "": 1, constructor: 2 },
  "an object with $": { $: "d", v: 3, nested: { $: null } },
  "an object with __proto__": JSON.parse('{"__proto__": {"x": 1}, "y": 2}'),
  "a sparse list": sparse,
  "a list with a name": Object.assign([1, 2], { index: 7 }),
  "an expression": /a\/b/giu,
  buffers: [
    new Uint8Array([1, 2, 255]).buffer,
    new Uint8Array([1, 2, 3, 4]).subarray(1, 3),
    new Uint8ClampedArray([300]),
    new Float32Array([1.5, Number.NaN]),
    new Float64Array([-0]),
    new BigInt64Array([-5n]),
    new DataView(new Uint8Array([9, 8, 7]).buffer, 1),
    new ArrayBuffer(0),
  ],
};

describe("values", () => {
  it("are those of when the reading began, whatever the app writes in its buffers meanwhile", async () => {
    const bytes = () => new Uint8Array([1, 2, 3]);
    const { digest } = crypto.subtle;
    for (const wrap of [
      (b: Uint8Array) => b,
      (b: Uint8Array) => b.buffer,
      (b: Uint8Array) => new DataView(b.buffer as ArrayBuffer),
      (b: Uint8Array) => new Uint8ClampedArray(b.buffer as ArrayBuffer),
    ]) {
      const live = bytes();
      crypto.subtle.digest = (...args) => {
        const hash = digest.apply(crypto.subtle, args);
        live[0] = 9;
        return hash;
      };
      try {
        const parts: Parts = new Map();
        const encoding = encode(wrap(live), parts);
        live[1] = 9;
        await encoding;
        const hash = Buffer.from(await digest.call(crypto.subtle, "SHA-256", bytes()));
        expect([...parts.keys()]).toEqual([hash.toString("hex")]);
        expect([...parts.values()][0]?.source).toEqual(bytes());
      } finally {
        crypto.subtle.digest = digest;
      }
    }
  });

  for (const [name, value] of Object.entries(VALUES))
    it(`gives back ${name} exactly`, async () => {
      const { back } = await trip(value);
      expect(back).toStrictEqual(value as typeof back);
      expect(sameValue(back, value, [])).toBe(true);
      // Equal to the browser's own copy, and to itself once written again.
      expect(sameValue(back, structuredClone(value), [])).toBe(true);
      const again = await encode(back, new Map());
      expect(canonical(again)).toBe(canonical(await encode(value, new Map())));
    });

  it("gives back -0, an invalid date and the holes of a list", async () => {
    const { back } = await trip({ zero: -0, sparse, date: new Date(Number.NaN) });
    const got = back as { zero: number; sparse: unknown[]; date: Date };
    expect(got.date.getTime()).toBeNaN();
    expect(Object.is(got.zero, -0)).toBe(true);
    expect(1 in got.sparse).toBe(false);
    expect(got.sparse.length).toBe(5);
  });

  it("gives back blobs and files", async () => {
    const blob = new Blob(["héllo"], { type: "text/x" });
    const file = new File([new Uint8Array([0, 255])], "ü.bin", {
      type: "application/x",
      lastModified: 12,
    });
    const { back, parts } = await trip({ blob, file, twice: blob });
    const got = back as { blob: Blob; file: File };
    expect(await got.blob.text()).toBe("héllo");
    expect(got.blob.type).toBe(blob.type);
    expect([got.file.name, got.file.type, got.file.lastModified]).toEqual([
      "ü.bin",
      "application/x",
      12,
    ]);
    expect(new Uint8Array(await got.file.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
    expect(parts.size).toBe(2);
    const pairs: [Blob, Blob][] = [];
    expect(sameValue(back, { blob, file, twice: blob }, pairs)).toBe(true);
    expect(await sameBlobs(pairs)).toBe(true);
    expect(await sameBlobs([[new Blob(["ab"]), new Blob(["ac"])]])).toBe(false);
  });

  it("never shares a buffer with the value it was given, nor between two values", async () => {
    const mine = new Uint8Array([1, 2]);
    const parts: Parts = new Map();
    const tree = await encode([mine, mine], parts);
    mine[0] = 9;
    const [part] = [...parts.values()];
    const [a, b] = decode(tree, () => part?.source as Uint8Array) as Uint8Array[];
    expect(a).toEqual(new Uint8Array([1, 2]));
    expect(a?.buffer).not.toBe(b?.buffer);
  });

  it("refuses what cannot be saved, and says what it is", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
    ]);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    for (const [value, said] of [
      [{ deep: [key] }, "CryptoKey"],
      [() => 1, "function"],
      [Symbol("x"), "symbol"],
      [loop, "contains itself"],
      [new WeakMap(), "WeakMap"],
      [new Error("x"), "Error"],
    ] as const)
      await expect(encode(value, new Map())).rejects.toMatchObject({
        code: "data",
        message: expect.stringContaining(said),
      });
    const shared = { a: 1 };
    expect((await trip([shared, shared])).back).toEqual([shared, shared]);
  });

  it("hashes two objects the same whatever the order of their keys, a map not", async () => {
    const hash = async (v: unknown) => hashOf(await encode(v, new Map()));
    expect(await hash({ a: 1, b: { c: 2, $: 1 } })).toBe(await hash({ b: { $: 1, c: 2 }, a: 1 }));
    const pairs: [string, number][] = [
      ["a", 1],
      ["b", 2],
    ];
    expect(await hash(new Map(pairs))).not.toBe(await hash(new Map(pairs.toReversed())));
    const kinds = [undefined, null, "", 0, -0, false, [], {}, new Map(), new Set(), "undefined"];
    expect(new Set(await Promise.all(kinds.map(hash))).size).toBe(kinds.length);
    expect(await hash(new Uint8Array(2))).not.toBe(await hash(new Uint8Array(2).buffer));
  });

  it("takes a property that holds undefined for none, but not an entry of a list or a map", async () => {
    const { tree, back } = await trip({ a: undefined, b: { $: 1, c: undefined }, d: [undefined] });
    expect(back).toStrictEqual({ b: { $: 1 }, d: [undefined] });
    const other = { d: [undefined], b: { $: 1 }, a: undefined };
    expect(await hashOf(tree)).toBe(await hashOf((await trip(other)).tree));
    expect(sameValue({ a: undefined, b: 1 }, { b: 1, c: undefined }, [])).toBe(true);
    for (const value of [[undefined], new Map([["a", undefined]]), new Set([undefined])])
      expect((await trip(value)).back).toStrictEqual(value);
  });

  it("tells two values apart", () => {
    for (const [a, b] of [
      [new Date(1), new Date(2)],
      [{ a: undefined }, { a: null }],
      [[1], [1, 2]],
      [[undefined], []],
      [new Map([["a", undefined]]), new Map()],
      [new Uint8Array([1]), new Uint8Array([2])],
      [new Map([[1, 2]]), new Map([[1, 3]])],
      [new Blob(["ab"]), new Blob(["abc"])],
      [1, "1"],
      [null, {}],
    ])
      expect(sameValue(a, b, [])).toBe(false);
  });
});
