import { sameValue } from "./codec.js";

type Json = Record<string, unknown>;
const NONE = Symbol("none");
const CONFLICT = Symbol("conflict");

/** The contents of two blobs cannot be compared at once: they may differ. */
const same = (a: unknown, b: unknown): boolean => {
  const blobs: [Blob, Blob][] = [];
  return sameValue(a, b, blobs) && blobs.every(([x, y]) => x === y);
};

const isObject = (v: unknown): v is Json => {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

/** The items of a list by their `id`; undefined when one has none or two share it. */
function byId(list: unknown, id: string): Map<unknown, unknown> | undefined {
  if (list === NONE) return new Map();
  if (!Array.isArray(list)) return undefined;
  const items = new Map<unknown, unknown>();
  for (const item of list) {
    const key = isObject(item) ? item[id] : undefined;
    if ((typeof key !== "string" && typeof key !== "number") || items.has(key)) return undefined;
    items.set(key, item);
  }
  return items;
}

/** Every item of either side: as on the one that moved some, the storage when both did, the others where they were. */
function orderOf(base: unknown[], local: unknown[], remote: unknown[]): unknown[] {
  const [b, l, r] = [new Set(base), new Set(local), new Set(remote)];
  const common = (list: unknown[]) => list.filter((k) => b.has(k) && l.has(k) && r.has(k));
  const moved = (list: unknown[]) => common(list).some((k, i) => k !== common(base)[i]);
  const [first, second] = moved(local) && !moved(remote) ? [local, remote] : [remote, local];
  const order = [...first];
  const there = new Set(first);
  const last = second.findLastIndex((k) => there.has(k));
  // Added at the end, it stays there; elsewhere, it stays right after the one it follows.
  for (const [i, key] of second.entries())
    if (!there.has(key))
      order.splice(i > last ? order.length : order.indexOf(second[i - 1]) + 1, 0, key);
  return order;
}

/** The digits of a number and where its point is, whichever way it is written. */
function exact(number: string): string {
  const [, sign, whole = "", part = "", power = "0"] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(number) ?? [];
  const digits = (whole + part).replace(/^0+/, "");
  const short = digits.replace(/0+$/, "");
  const point = BigInt(power) - BigInt(part.length) + BigInt(digits.length - short.length);
  return short ? `${sign}${short}e${point}` : `${sign}0`;
}

/** Whether every number of a JSON text is still that one once it is read and written again. */
const keepsNumbers = (json: string): boolean =>
  (json.match(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g) ?? []).every(
    (token) => token.startsWith('"') || exact(token) === exact(JSON.stringify(Number(token))),
  );

function merge3(base: unknown, local: unknown, remote: unknown, id: string): unknown {
  if (same(local, remote)) return local;
  if (base !== NONE) {
    if (same(base, local)) return remote;
    if (same(base, remote)) return local;
  }
  // Deleted on one side, changed on the other: the change wins. Without a base, added on one side.
  if (local === NONE) return remote;
  if (remote === NONE) return local;
  if (isObject(local) && isObject(remote)) {
    const from: Json = isObject(base) ? base : {};
    const out: Json = {};
    for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
      const at = (side: Json) =>
        Object.hasOwn(side, key) && side[key] !== undefined ? side[key] : NONE;
      const value = merge3(at(from), at(local), at(remote), id);
      if (value === CONFLICT) return CONFLICT;
      if (value !== NONE)
        Object.defineProperty(out, key, {
          value,
          configurable: true,
          enumerable: true,
          writable: true,
        });
    }
    return out;
  }
  const [l, r] = [byId(local, id), byId(remote, id)];
  if (l && r) {
    const b = byId(base, id) ?? new Map();
    const out: unknown[] = [];
    for (const key of orderOf([...b.keys()], [...l.keys()], [...r.keys()])) {
      const at = (side: Map<unknown, unknown>) => (side.has(key) ? side.get(key) : NONE);
      const value = merge3(at(b), at(l), at(r), id);
      if (value === CONFLICT) return CONFLICT;
      if (value !== NONE) out.push(value);
    }
    return out;
  }
  return CONFLICT;
}

/**
 * Merges two versions of a JSON document, or of its text: objects by key, lists of objects by their `id`. `undefined`
 * as soon as the same place was changed on both sides: the brick then keeps the most recent version and sets the other
 * aside. So does a text with a number that JavaScript would write otherwise, `9007199254740993` for one. Usable as an
 * adapter's `merge`.
 */
export function mergeJson(base: unknown, local: unknown, remote: unknown, id = "id"): unknown {
  if (typeof local === "string" && typeof remote === "string") {
    const read = (text: unknown) => {
      if (typeof text !== "string") return NONE;
      const value: unknown = JSON.parse(text);
      // Two texts, numbers or booleans have nothing inside to merge.
      if (typeof value !== "object" || value === null) throw new SyntaxError();
      if (!keepsNumbers(text)) throw new RangeError();
      return value;
    };
    try {
      const merged = merge3(read(base), read(local), read(remote), id);
      return merged === CONFLICT || merged === NONE ? undefined : JSON.stringify(merged);
    } catch {
      return undefined;
    }
  }
  const merged = merge3(base === undefined ? NONE : base, local, remote, id);
  return merged === CONFLICT || merged === NONE ? undefined : merged;
}
