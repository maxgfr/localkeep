import { type Bytes, digest, hex, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";

/**
 * Values of the structured-clone family as JSON, exactly. What JSON has no word for is an object whose `$` names the
 * type; an object of the app that has a `$` key itself is written as a list of pairs. Binary contents stay apart, named
 * by their SHA-256, so that a record is compared and hashed without them.
 */
export type Tree = null | boolean | number | string | Tree[] | { [key: string]: Tree };

export type Source = Blob | Uint8Array;
/** Binary contents by hash. */
export type Parts = Map<string, { size: number; source: Source }>;

const TYPED = [
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
];

const tagOf = (value: object) => Object.prototype.toString.call(value).slice(8, -1);
const isFile = (value: object, tag: string): value is File =>
  tag === "File" || (typeof File === "function" && value instanceof File);
const isBlob = (value: object, tag: string): value is Blob =>
  tag === "Blob" || tag === "File" || value instanceof Blob;

const viewBytes = (view: ArrayBufferView) =>
  new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);

/** How long a file may take to give its contents: half a minute, and more for what is heavy. */
const READ_MS = 30_000;
const READ_BYTES_PER_MS = 5_000;

/** Some files never do, and no other tab syncs meanwhile: rejects with `data` then, and with `stopped` on `signal`. */
export async function readSource(source: Source, signal?: AbortSignal): Promise<Bytes> {
  if (source instanceof Uint8Array) return source as Bytes;
  const ended = new AbortController();
  const end = new Promise<never>((_, reject) => {
    const stop = () => reject(new KeepError("stopped"));
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { signal: ended.signal });
    const late = () => reject(new KeepError("data", "a file took too long to read"));
    const timer = setTimeout(late, READ_MS + source.size / READ_BYTES_PER_MS);
    ended.signal.addEventListener("abort", () => clearTimeout(timer));
  });
  try {
    return new Uint8Array(await Promise.race([source.arrayBuffer(), end]));
  } finally {
    ended.abort();
  }
}

/** A property that holds `undefined` counts as none: an app that stores JSON loses it, and has edited nothing. */
const keysOf = (v: Record<string, unknown>) => Object.keys(v).filter((k) => v[k] !== undefined);

const special = (type: string, more: Record<string, Tree> = {}): Tree => ({ $: type, ...more });

/** Rejects with `data` for what cannot be saved (a `CryptoKey`, a function, a value that holds itself). */
export async function encode(value: unknown, parts: Parts, signal?: AbortSignal): Promise<Tree> {
  const binaries: { node: { [key: string]: Tree }; source: Source }[] = [];
  const binary = (type: string, source: Source, more: Record<string, Tree> = {}) => {
    const node = special(type, { ...more, p: "" }) as { [key: string]: Tree };
    binaries.push({ node, source });
    return node;
  };
  const around = new Set<object>();

  const walk = (v: unknown): Tree => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (v === undefined) return special("u");
    if (typeof v === "number")
      return Number.isFinite(v) && !Object.is(v, -0)
        ? v
        : special("n", { v: Object.is(v, -0) ? "-0" : String(v) });
    if (typeof v === "bigint") return special("i", { v: String(v) });
    if (typeof v !== "object") throw new KeepError("data", `a ${typeof v} cannot be saved`);
    if (around.has(v)) throw new KeepError("data", "a value that contains itself cannot be saved");
    around.add(v);
    const tree = walkObject(v);
    around.delete(v);
    return tree;
  };
  const pairs = (keys: string[], of: Record<string, unknown>): Tree[] =>
    keys.flatMap((k) => [k, walk(of[k])]);

  const walkObject = (v: object): Tree => {
    const tag = tagOf(v);
    if (Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === v.length && keys.every((k, i) => k === String(i))) return v.map(walk);
      return special("A", {
        l: v.length,
        v: pairs(keys, v as unknown as Record<string, unknown>),
      });
    }
    if (tag === "Date") {
      const time = (v as Date).getTime();
      return special("d", { v: Number.isNaN(time) ? null : time });
    }
    if (tag === "Map")
      return special("m", { v: [...(v as Map<unknown, unknown>)].flat(1).map(walk) });
    if (tag === "Set") return special("s", { v: [...(v as Set<unknown>)].map(walk) });
    if (tag === "RegExp") return special("r", { v: (v as RegExp).source, f: (v as RegExp).flags });
    // Copied at once: the app may go on writing in its buffers, and what is saved must be what was hashed.
    if (tag === "ArrayBuffer")
      return binary("b", new Uint8Array(v as ArrayBuffer).slice(), { t: "ArrayBuffer" });
    if (ArrayBuffer.isView(v)) return binary("b", viewBytes(v).slice(), { t: tag });
    if (isFile(v, tag))
      return binary("F", v, { t: v.type, name: v.name, modified: v.lastModified });
    if (isBlob(v, tag)) return binary("B", v, { t: v.type });
    if (tag !== "Object") throw new KeepError("data", `a ${tag} cannot be saved`);
    const of = v as Record<string, unknown>;
    const keys = keysOf(of);
    if (keys.some((k) => k === "$" || k === "__proto__"))
      return special("o", { v: pairs(keys, of) });
    return Object.fromEntries(keys.map((k) => [k, walk(of[k])]));
  };

  const tree = walk(value);
  for (const { node, source } of binaries) {
    const bytes = await readSource(source, signal);
    const hash = hex(await digest(bytes));
    node.p = hash;
    if (!parts.has(hash)) parts.set(hash, { size: bytes.length, source });
  }
  return tree;
}

const isNode = (tree: Tree): tree is { [key: string]: Tree } =>
  typeof tree === "object" && tree !== null && !Array.isArray(tree);

/** The hashes of the binary contents a tree refers to. */
export function refsOf(tree: Tree, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(tree)) for (const item of tree) refsOf(item, into);
  else if (isNode(tree)) {
    if (tree.$ === "b" || tree.$ === "B" || tree.$ === "F") into.add(tree.p as string);
    else for (const key of Object.keys(tree)) refsOf(tree[key] as Tree, into);
  }
  return into;
}

/** Throws when this browser has no such type. `bytes` gives the contents `refsOf` names. */
export function decode(tree: Tree, bytes: (hash: string) => Uint8Array): unknown {
  if (Array.isArray(tree)) return tree.map((item) => decode(item, bytes));
  if (!isNode(tree)) return tree;
  const list = () => tree.v as Tree[];
  const fill = (target: object) => {
    const items = list();
    for (let i = 0; i < items.length; i += 2)
      Object.defineProperty(target, items[i] as string, {
        value: decode(items[i + 1] as Tree, bytes),
        configurable: true,
        enumerable: true,
        writable: true,
      });
    return target;
  };
  // A copy each time: two values never share a buffer.
  const own = () => bytes(tree.p as string).slice() as Bytes;
  switch (tree.$) {
    case undefined:
      return Object.fromEntries(Object.entries(tree).map(([k, v]) => [k, decode(v, bytes)]));
    case "u":
      return undefined;
    case "n":
      return Number(tree.v);
    case "i":
      return BigInt(tree.v as string);
    case "d":
      return new Date(tree.v === null ? Number.NaN : (tree.v as number));
    case "m": {
      const items = list().map((item) => decode(item, bytes));
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < items.length; i += 2) map.set(items[i], items[i + 1]);
      return map;
    }
    case "s":
      return new Set(list().map((item) => decode(item, bytes)));
    case "r":
      return new RegExp(tree.v as string, tree.f as string);
    case "A": {
      const out: unknown[] = [];
      out.length = tree.l as number;
      return fill(out);
    }
    case "o":
      return fill({});
    case "B":
      return new Blob([own()], { type: tree.t as string });
    case "F":
      return new File([own()], tree.name as string, {
        type: tree.t as string,
        lastModified: tree.modified as number,
      });
    case "b": {
      const { buffer } = own();
      if (tree.t === "ArrayBuffer") return buffer;
      const type = tree.t as string;
      const View = (globalThis as Record<string, unknown>)[type];
      if (TYPED.includes(type) && typeof View === "function")
        return new (View as new (b: ArrayBuffer) => unknown)(buffer);
      throw new KeepError("data", `this browser has no ${type}`);
    }
    default:
      throw new KeepError("version", `unknown type ${String(tree.$)}`);
  }
}

/** One text for equal values: the order of an object's keys does not count, that of a map or a set does. */
export function canonical(tree: Tree): string {
  if (Array.isArray(tree)) return `[${tree.map(canonical).join(",")}]`;
  if (!isNode(tree)) return JSON.stringify(tree);
  if (tree.$ === "o") {
    const items = tree.v as Tree[];
    const sorted = items
      .flatMap((k, i) => (i % 2 === 0 ? [[k as string, items[i + 1] as Tree] as const] : []))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{"$":"o","v":${canonical(sorted.flat() as Tree[])}}`;
  }
  return `{${Object.keys(tree)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(tree[k] as Tree)}`)
    .join(",")}}`;
}

/** 128 bits: these hashes only compare versions of a record. */
export const hashOf = async (tree: Tree): Promise<string> =>
  hex((await digest(utf8(canonical(tree)))).subarray(0, 16));

/**
 * Whether two values of the app are the same, at once: usable inside a database transaction. Except for the contents of
 * their blobs, which take time to read: each pair goes in `blobs`, and the values are the same only if `sameBlobs`.
 */
export function sameValue(a: unknown, b: unknown, blobs: [Blob, Blob][]): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const tag = tagOf(a);
  if (tag !== tagOf(b)) return false;
  if (tag === "Date") return Object.is((a as Date).getTime(), (b as Date).getTime());
  if (tag === "RegExp") return String(a) === String(b);
  if (tag === "Map" || tag === "Set")
    return sameValue([...(a as Iterable<unknown>)], [...(b as Iterable<unknown>)], blobs);
  if (tag === "ArrayBuffer" || ArrayBuffer.isView(a)) {
    const bytes = (v: unknown) =>
      ArrayBuffer.isView(v) ? viewBytes(v) : new Uint8Array(v as ArrayBuffer);
    const [x, y] = [bytes(a), bytes(b)];
    return x.length === y.length && x.every((byte, i) => byte === y[i]);
  }
  if (isBlob(a, tag) && isBlob(b, tag)) {
    blobs.push([a, b]);
    return (
      a.size === b.size &&
      a.type === b.type &&
      (a as File).name === (b as File).name &&
      (a as File).lastModified === (b as File).lastModified
    );
  }
  const names = (v: object) =>
    Array.isArray(v) ? Object.keys(v) : keysOf(v as Record<string, unknown>);
  const keys = names(a);
  return (
    (!Array.isArray(a) || a.length === (b as unknown[]).length) &&
    keys.length === names(b).length &&
    keys.every(
      (k) =>
        Object.hasOwn(b, k) &&
        sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], blobs),
    )
  );
}

export async function sameBlobs(blobs: readonly [Blob, Blob][]): Promise<boolean> {
  for (const [a, b] of blobs) {
    const [x, y] = [await readSource(a), await readSource(b)];
    if (x.length !== y.length || !x.every((byte, i) => byte === y[i])) return false;
  }
  return true;
}
