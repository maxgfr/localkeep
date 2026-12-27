import { describe, expect, it } from "bun:test";
import { type Entry, merge, type Side } from "../merge.js";
import { mergeJson } from "../merge-json.js";

const e = (hash: string): Entry => ({ hash, tree: hash });
const side = (hash: string | undefined): Side => new Map(hash ? [["k", e(hash)]] : []);

/** base, here, storage: what the record becomes, and what is written where. `x` is no record. */
const TABLE: [string, string, string, string, string][] = [
  // base, local, remote, in the file, what changes
  ["1", "1", "1", "1", ""],
  ["1", "2", "1", "2", ""],
  ["1", "1", "2", "2", "put"],
  ["1", "2", "2", "2", ""],
  ["1", "3", "2", "3", "aside 2"],
  ["1", "2", "3", "3", "put, aside 2"],
  ["1", "x", "1", "x", "gone"],
  ["1", "1", "x", "x", "remove"],
  ["1", "x", "x", "x", ""],
  ["1", "x", "2", "2", "put"],
  ["1", "2", "x", "2", ""],
  ["x", "1", "x", "1", ""],
  ["x", "x", "1", "1", "put"],
  ["x", "1", "1", "1", ""],
  ["x", "1", "2", "2", "put, aside 1"],
  ["x", "2", "1", "2", "aside 1"],
];

describe("three-way merge of a record", () => {
  const run = async (b: string, l: string, r: string, held = false, known = true) => {
    const of = (v: string) => side(v === "x" ? undefined : v);
    const out = await merge({
      base: known ? new Map(b === "x" ? [] : [["k", b]]) : undefined,
      local: of(l),
      remote: of(r),
      held: () => held,
      resolve: async (_, mine, theirs) =>
        mine.hash > theirs.hash ? { entry: mine, loser: theirs } : { entry: theirs, loser: mine },
    });
    return [
      out.file.get("k")?.hash ?? "x",
      [
        out.put.size > 0 && "put",
        out.remove.length > 0 && "remove",
        out.gone.length > 0 && "gone",
        ...out.aside.map((a) => `aside ${a.entry.hash}`),
      ]
        .filter(Boolean)
        .join(", "),
    ];
  };
  for (const [b, l, r, file, changes] of TABLE)
    it(`${b} before, ${l} here, ${r} there: ${file}${changes && ` (${changes})`}`, async () => {
      expect(await run(b, l, r)).toEqual([file, changes]);
    });

  it("without a common version, deletes nothing", async () => {
    for (const [b, l, r] of TABLE) {
      const [file, changes] = await run(b, l, r, false, false);
      expect(changes).not.toMatch(/gone|remove/);
      if (l !== "x" || r !== "x") expect(file).not.toBe("x");
    }
  });

  it("leaves a held record alone on both sides", async () => {
    for (const [b, l, r] of TABLE) expect(await run(b, l, r, true)).toEqual([r, ""]);
  });

  it("keeps both of two new records that share a key, unless the new key is taken", async () => {
    const input = {
      base: new Map<string, string>(),
      local: side("mine"),
      remote: side("theirs"),
      held: () => false,
      resolve: async (_: string, l: Entry, r: Entry) => ({
        entry: r,
        also: ["k2", l] as [string, Entry],
      }),
    };
    const out = await merge(input);
    expect([...out.file].map(([k, v]) => [k, v.hash])).toEqual([
      ["k", "theirs"],
      ["k2", "mine"],
    ]);
    // The one that moves first: cut short between the two, a writing loses neither.
    expect([...out.put.keys()]).toEqual(["k2", "k"]);
    input.remote.set("k2", e("other"));
    expect((await merge(input)).aside.map((a) => a.entry.hash)).toEqual(["mine"]);
  });
});

describe("mergeJson", () => {
  const text = JSON.stringify;
  it("takes what changed on each side", () => {
    const base = { a: 1, b: { c: 1, d: 1 }, gone: 1 };
    const local = { a: 2, b: { c: 1, d: 1 }, new: 1 };
    const remote = { a: 1, b: { c: 3, d: 1 }, gone: 1, other: 2 };
    expect(mergeJson(base, local, remote)).toEqual({ a: 2, b: { c: 3, d: 1 }, new: 1, other: 2 });
    expect(JSON.parse(mergeJson(text(base), text(local), text(remote)) as string)).toEqual({
      a: 2,
      b: { c: 3, d: 1 },
      new: 1,
      other: 2,
    });
  });

  it("merges lists by id: additions, deletions, changes and order", () => {
    const item = (id: number, name = "") => ({ id, name });
    const base = [item(1), item(2), item(3)];
    const local = [item(3), item(1), item(4)];
    const remote = [item(1, "renamed"), item(2), item(3), item(5)];
    expect(mergeJson(base, local, remote)).toEqual([item(3), item(1, "renamed"), item(4), item(5)]);
    // Deleted here, changed there: the change wins.
    expect(mergeJson(base, [item(1)], [item(1), item(2, "x"), item(3)])).toEqual([
      item(1),
      item(2, "x"),
    ]);
    // First time: the union.
    expect(mergeJson(undefined, text([item(1)]), text([item(2)]))).toBe(text([item(2), item(1)]));
  });

  it("leaves alone a text with a number that it would write otherwise", () => {
    const doc = (n: string, x = 0, y = 0) => `{"id":${n},"text":"1e999 \\" -0","x":${x},"y":${y}}`;
    const merged = (n: string) => mergeJson(doc(n), doc(n, 1), doc(n, 0, 1));
    for (const n of [
      "9007199254740993",
      "-0",
      "1e400",
      "0.1000000000000000055",
      "123456789012345678",
    ])
      expect(merged(n)).toBeUndefined();
    for (const [n, same] of [
      ["9007199254740991", "9007199254740991"],
      ["-1.50e3", "-1500"],
      ["0.1", "0.1"],
      ["0.0", "0"],
      ["1E+30", "1e+30"],
      ["5e-324", "5e-324"],
      ["1000000000000000000000", "1e+21"],
    ] as const)
      expect(merged(n)).toBe(doc(same, 1, 1));
  });

  it("keeps the place of what either side added or moved in a list", () => {
    const list = (...ids: number[]) => ids.map((id) => ({ id, t: "" }));
    const ids = (value: unknown) => (value as { id: number }[]).map(({ id }) => id);
    const titled = (items: { id: number; t: string }[]) =>
      items.map((item) => (item.id === 1 ? { ...item, t: "new" } : item));
    const base = list(1, 2);
    // Added first on one side, a title changed on the other: whichever syncs last.
    expect(ids(mergeJson(base, titled(base), list(3, 1, 2)))).toEqual([3, 1, 2]);
    expect(ids(mergeJson(base, list(3, 1, 2), titled(base)))).toEqual([3, 1, 2]);
    for (const [b, l, r, out] of [
      // Each added somewhere.
      [
        [1, 2],
        [1, 2, 4],
        [3, 1, 2],
        [3, 1, 2, 4],
      ],
      [
        [1, 2],
        [1, 4, 2],
        [1, 2, 3],
        [1, 4, 2, 3],
      ],
      [
        [1, 2],
        [4, 5, 1, 2],
        [3, 1, 2],
        [4, 5, 3, 1, 2],
      ],
      // One moved, the other added.
      [
        [1, 2, 3],
        [3, 1, 2],
        [1, 4, 2, 3],
        [3, 1, 4, 2],
      ],
      [
        [1, 2, 3],
        [1, 4, 2, 3],
        [3, 1, 2],
        [3, 1, 4, 2],
      ],
      // One deleted what the other added after.
      [
        [1, 2, 3],
        [1, 3],
        [1, 2, 4, 3],
        [1, 4, 3],
      ],
      [
        [1, 2, 3],
        [1, 2, 4, 3],
        [1, 3],
        [1, 4, 3],
      ],
    ] as [number[], number[], number[], number[]][])
      expect(ids(mergeJson(list(...b), list(...l), list(...r)))).toEqual(out);
  });

  it("loses no item, however both lists changed", () => {
    let seed = 7;
    const chance = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    let next = 100;
    const change = (from: number[]) => {
      const out = from.filter(() => chance(5) > 0);
      for (let n = chance(3); n > 0; n--) out.splice(chance(out.length + 1), 0, next++);
      if (chance(3) === 0) out.push(...out.splice(0, chance(out.length + 1)));
      return out;
    };
    for (let i = 0; i < 2_000; i++) {
      const base = Array.from({ length: chance(6) }, (_, n) => n);
      const [l, r] = [change(base), change(base)];
      const of = (ids: number[]) => ids.map((id) => ({ id }));
      const out = (mergeJson(of(base), of(l), of(r)) as { id: number }[]).map(({ id }) => id);
      const kept = [...new Set([...l, ...r])].filter(
        (id) => !base.includes(id) || (l.includes(id) && r.includes(id)),
      );
      expect([...out].sort((a, b) => a - b)).toEqual(kept.sort((a, b) => a - b));
      // Whoever moved nothing, or nobody: each side's own order is still there.
      const inOrder = (ids: number[]) => ids.filter((id) => out.includes(id));
      if (l.join() === base.join()) expect(out).toEqual(inOrder(r));
      if (r.join() === base.join()) expect(out).toEqual(inOrder(l));
    }
  });

  it("takes a property that holds undefined for none, and null for a value", () => {
    const [none, tags] = [
      { a: undefined, b: null },
      { a: ["x"], b: null },
    ];
    expect(mergeJson({ b: null }, none, tags)).toStrictEqual(tags);
    expect(mergeJson({ b: null }, tags, none)).toStrictEqual(tags);
    expect(mergeJson({ l: [{}] }, { l: [none] }, { l: [none, 1] })).toBeUndefined();
    expect(mergeJson({ l: [{}] }, { l: [{ a: undefined }] }, { l: [1] })).toEqual({ l: [1] });
  });

  it("gives up as soon as the same place changed on both sides", () => {
    for (const [b, l, r] of [
      [{ a: 1 }, { a: 2 }, { a: 3 }],
      [undefined, { a: 2 }, { a: 3 }],
      [[1], [1, 2], [1, 3]],
      [[], [{ id: 1, v: 1 }], [{ id: 1, v: 2 }]],
      [[], [{ id: 1 }, { id: 1 }], [{ id: 2 }]],
      [{ a: [] }, { a: {} }, { a: [1] }],
      ['"a"', '"b"', '"c"'],
      ["1", "2", "3"],
      ["{}", "not json", '{"a":1}'],
    ])
      expect(mergeJson(b, l, r)).toBeUndefined();
  });
});
