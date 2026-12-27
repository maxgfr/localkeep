import type { Tree } from "./codec.js";

/** One version of a record. */
export interface Entry {
  hash: string;
  tree: Tree;
  /** The older shape it is still in, when it could not be brought to the file's. */
  from?: number;
}
export type Side = Map<string, Entry>;

/** What a record changed on both sides becomes. */
export interface Resolution {
  entry: Entry;
  /** The version that lost, to set aside. */
  loser?: Entry;
  /** The other version, kept under a key of its own. */
  also?: [key: string, entry: Entry];
}

export interface MergeInput {
  /** The hash of each record in the last version of the file this device took in; undefined at a first sync. */
  base: ReadonlyMap<string, string> | undefined;
  local: Side;
  remote: Side;
  /** Records this sync leaves alone on both sides. */
  held(key: string): boolean;
  resolve(key: string, local: Entry, remote: Entry, base: string | undefined): Promise<Resolution>;
}

export interface MergeOutput {
  /** All the records of the file to write. */
  file: Side;
  /** Records to write here, and to delete here. */
  put: Side;
  remove: string[];
  /** Records of the file that are not in the new one. */
  gone: string[];
  aside: { key: string; entry: Entry }[];
  /** The records put under a key of their own, and the key each one had. */
  moved: Map<string, string>;
}

/**
 * Three-way merge, record by record. Changed or deleted on one side only: taken. Deleted on one side and changed on the
 * other: the change wins. Without a base nothing can have been deleted: the union.
 */
export async function merge({
  base,
  local,
  remote,
  held,
  resolve,
}: MergeInput): Promise<MergeOutput> {
  const out: MergeOutput = {
    file: new Map(),
    put: new Map(),
    remove: [],
    gone: [],
    aside: [],
    moved: new Map(),
  };
  const extra: [key: string, entry: Entry, from: string][] = [];
  for (const key of new Set([...remote.keys(), ...local.keys()])) {
    const l = local.get(key);
    const r = remote.get(key);
    const b = base?.get(key);
    if (held(key)) {
      if (r) out.file.set(key, r);
    } else if (l && r) {
      if (l.hash === r.hash || b === r.hash) out.file.set(key, l);
      else if (b === l.hash) {
        out.file.set(key, r);
        out.put.set(key, r);
      } else {
        const { entry, loser, also } = await resolve(key, l, r, b);
        out.file.set(key, entry);
        if (entry.hash !== l.hash) out.put.set(key, entry);
        if (loser) out.aside.push({ key, entry: loser });
        if (also) extra.push([...also, key]);
      }
    } else if (l) {
      if (b === l.hash) out.remove.push(key);
      else out.file.set(key, l);
    } else if (r) {
      if (b === r.hash) out.gone.push(key);
      else {
        out.file.set(key, r);
        out.put.set(key, r);
      }
    }
  }
  const first: Side = new Map();
  for (const [key, entry, from] of extra) {
    // Already there: this sync was cut short after it had written it.
    if (out.file.get(key)?.hash === entry.hash && !first.has(key) && !base?.has(key)) continue;
    if (local.has(key) || remote.has(key) || out.file.has(key)) out.aside.push({ key, entry });
    else {
      out.file.set(key, entry);
      first.set(key, entry);
      out.moved.set(key, from);
    }
  }
  // Before what takes their key: a page that closes between the two loses neither.
  out.put = new Map([...first, ...out.put]);
  return out;
}
