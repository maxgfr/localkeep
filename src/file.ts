import { type Bytes, concat, digest, fromUtf8, gunzip, gzip, hex, u32, utf8 } from "./bytes.js";
import { hashOf, type Parts, readSource, refsOf, type Tree } from "./codec.js";
import type { Place, StoredAside } from "./device.js";
import { KeepError } from "./errors.js";
import type { Side } from "./merge.js";
import type { Clock, History } from "./versions.js";

/** Binary contents above this go to a file of their own. */
export const LARGE = 64 * 1024;

/** What the app's file holds, once opened. */
export interface MainFile {
  schema: number;
  /** Counts the versions; `log` names the last ones, newest first. */
  rev: number;
  log: string[];
  records: Side;
  aside: StoredAside[];
  /**
   * Large contents beside the file, by hash: all those it ever had. None is deleted before the whole backup is, since
   * an older version of the file may be put back at any time.
   */
  parts: Map<string, Place>;
  /** Contents a device could not read where they should be: whoever has them sends them again. */
  wanted: Set<string>;
  /** Contents held in the file itself. */
  inline: Parts;
  /** Where each device has its own copy of the storage. */
  history?: History;
}

/** What the JSON part of a file says; lists of pairs, so that no key can be mistaken for something else. */
interface Written {
  schema: number;
  rev: number;
  log: string[];
  records: [string, Tree][];
  aside: StoredAside[];
  parts: [string, string, number][];
  wanted: string[];
  /** Records still in an older shape than `schema`. */
  older: [string, number][];
  inline: [string, number][];
  history?: {
    versions: [string, Clock][];
    deleted: [string, Clock, number][];
    dropped: [string, number][];
  };
}

export const refsOfFile = (file: Pick<MainFile, "records" | "aside">): Set<string> => {
  const refs = new Set<string>();
  for (const { tree } of file.records.values()) refsOf(tree, refs);
  for (const { tree } of file.aside) refsOf(tree, refs);
  return refs;
};

/** The file's bytes before sealing: the JSON, then the small contents one after the other, gzipped. */
export async function packFile(file: MainFile): Promise<Bytes> {
  const inline = [...file.inline];
  const written: Written = {
    schema: file.schema,
    rev: file.rev,
    log: file.log,
    records: [...file.records].map(([key, { tree }]) => [key, tree]),
    aside: file.aside,
    parts: [...file.parts].map(([hash, { name, size }]) => [hash, name, size]),
    wanted: [...file.wanted],
    older: [...file.records].flatMap(([key, { from }]) =>
      from === undefined ? [] : [[key, from] as [string, number]],
    ),
    inline: inline.map(([hash, { size }]) => [hash, size]),
    ...(file.history
      ? {
          history: {
            versions: [...file.history.versions],
            deleted: [...file.history.deleted].map(([key, { clock, at }]) => [key, clock, at]),
            dropped: [...file.history.dropped],
          },
        }
      : {}),
  };
  const json = utf8(JSON.stringify(written));
  const contents: Uint8Array[] = [];
  for (const [, { source }] of inline) contents.push(await readSource(source));
  return gzip(concat(u32(json.length), json, ...contents));
}

/** Rejects with `version` when the records are of a newer shape than this app reads. */
export async function unpackFile(packed: Uint8Array, schema: number): Promise<MainFile> {
  let bytes: Bytes;
  let json: Written;
  let at: number;
  try {
    bytes = await gunzip(packed);
    at = 4 + new DataView(bytes.buffer).getUint32(0);
    json = JSON.parse(fromUtf8(bytes.subarray(4, at))) as Written;
  } catch {
    throw new KeepError("data", "the file is damaged");
  }
  if (json.schema > schema) throw new KeepError("version", `schema ${json.schema}`);
  const inline: Parts = new Map();
  for (const [hash, size] of json.inline) {
    const source = bytes.subarray(at, at + size);
    at += size;
    if (source.length !== size || hex(await digest(source)) !== hash)
      throw new KeepError("data", "the file is damaged");
    inline.set(hash, { size, source });
  }
  const records: Side = new Map();
  const older = new Map(json.older);
  for (const [key, tree] of json.records) {
    const from = older.get(key);
    records.set(key, { hash: await hashOf(tree), tree, ...(from === undefined ? {} : { from }) });
  }
  return {
    schema: json.schema,
    rev: json.rev,
    log: json.log,
    records,
    aside: json.aside,
    parts: new Map(json.parts.map(([hash, name, size]) => [hash, { name, size }])),
    wanted: new Set(json.wanted),
    inline,
    ...(json.history
      ? {
          history: {
            versions: new Map(json.history.versions),
            deleted: new Map(json.history.deleted.map(([key, clock, at]) => [key, { clock, at }])),
            dropped: new Map(json.history.dropped),
          },
        }
      : {}),
  };
}
