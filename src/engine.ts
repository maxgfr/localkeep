import { type Bytes, digest, hex, randomHex, utf8 } from "./bytes.js";
import {
  decode,
  encode,
  hashOf,
  type Parts,
  readSource,
  refsOf,
  type Source,
  type Tree,
} from "./codec.js";
import type {
  Asked,
  Base,
  Device,
  Journal,
  Marking,
  Meta,
  Pending,
  Place,
  Plan,
  Sent,
  Step,
  StoredAside,
} from "./device.js";
import { asKeepError, KeepError } from "./errors.js";
import { LARGE, type MainFile, packFile, refsOfFile, unpackFile } from "./file.js";
import { type Entry, merge, type Resolution, type Side } from "./merge.js";
import type { Remote } from "./remote.js";
import {
  openBackup,
  openFile,
  openPart,
  partName,
  sealBackup,
  sealFile,
  sealPart,
} from "./seal.js";
import type { Adapter, ImportResult, Question, Records, SafetyCopy, Skipped } from "./types.js";
import {
  type History,
  isUnsure,
  type Marks,
  sameClock,
  sameHistory,
  shared,
  unsure,
  type Versions,
  versionsOf,
} from "./versions.js";

/** Another device, or the user, can write between a reading and a writing: how many times to start again. */
const ATTEMPTS = 5;
/** How long before starting again: time for the other one to end. */
const REST_MS = 1_200;
/** Versions the file remembers: a device that comes back after more than that merges without deleting anything. */
const LOG = 1_000;
/** Beyond this many, the versions set aside for more than this long go, the oldest first. */
const ASIDE = 100;
const ASIDE_MS = 90 * 86_400_000;
/**
 * In a base, for a record that an interrupted sync may have written, and that changed since, or that was kept against an
 * older version of the file: no telling what it holds already. Never merged again, then: both are kept.
 */
const UNSURE = "?";
/** Writings without an answer that are remembered, and how many with their contents. */
const SENT = 100;
const SENT_WHOLE = 4;
/** Versions of the file kept to find what two devices went on from, and their size altogether. */
const STEPS = 32;
const STEPS_SIZE = 8 << 20;
/** What sealing adds to a content. */
const OVERHEAD = 256;

export interface SyncContext {
  adapter: Adapter;
  device: Device;
  remote: Remote;
  key: string;
  /** What this storage and this key are remembered under. */
  id: string;
  limits: { file: number; total: number };
  /**
   * Each device has its own copy of the storage, that a program joins with the others': the file may take the place of
   * one that this device wrote, without holding what was in it (see `versions.ts`).
   */
  copied?: boolean;
  now(): number;
  rest(ms: number): Promise<void>;
  /** Rejects with `stopped` once this sync must leave the device alone. */
  goOn(): Promise<void>;
  /** Told as soon as the app's data has changed, whatever happens next. */
  onApplied?(keys: string[]): void;
  signal?: AbortSignal;
  /** Called before anything is written: here, in the app or on the storage. */
  prepare?(): Promise<void>;
  /** Called just before the app's data changes. */
  applying?(): Promise<void>;
  /** It has not after all: the app refused the first of it. */
  unapplied?(): Promise<void>;
  /** The user's answer to the question of the sync before, about these deletions only: for this `id`. */
  answer?: { choice: "keep" | "remove"; plan: Plan };
}

export type SyncOutcome =
  | { applied: string[]; wrote: boolean; meta: Meta }
  | { question: Question; plan: Plan; applied: string[] };

interface Local {
  /** As the app gave them. */
  values: Records;
  side: Side;
  parts: Parts;
}

const baseKey = (id: string) => `base:${id}`;
/** Large contents on their way, by hash: the name each was given, that the main file may not hold yet. */
const uploadsKey = (id: string) => `uploads:${id}`;
const JOURNAL = "journal:";
const journalKey = (id: string) => JOURNAL + id;
/** What becomes the base if one of the last writings arrived, although its answer did not. The last one first. */
const sentKey = (id: string) => `sent:${id}`;
const sentTo = async (device: Device, id: string) => (await device.get<Sent[]>(sentKey(id))) ?? [];
const marksKey = (id: string) => `marks:${id}`;
const MARKING = "marking:";
/** Versions of the file that this device read or wrote, the last one first. */
const stepsKey = (id: string) => `steps:${id}`;
const askedKey = (id: string) => `asked:${id}`;
/**
 * New records the app was given and has not shown since, by key. One that is not there is taken for deleted by the user,
 * and set aside: this device may never have had it.
 */
const guessedKey = (id: string) => `guessed:${id}`;
const guessedIn = async (device: Device, id: string) =>
  new Set(await device.get<string[]>(guessedKey(id)));
const metaKey = (id: string) => `meta:${id}`;
const pendingKey = (id: string) => `pending:${id}`;

/** The content of a record is not on the storage. */
class Missing extends Error {
  constructor(readonly hash: string) {
    super(hash);
  }
}

const owned = (adapter: Adapter, key: string) =>
  !adapter.skip?.(key) && (adapter.owns?.(key) ?? true);

function labelOf(adapter: Adapter, key: string, value: unknown): string {
  try {
    return adapter.label?.(key, value) || key;
  } catch {
    return key;
  }
}

async function entryOf(value: unknown, parts: Parts, signal?: AbortSignal): Promise<Entry> {
  const tree = await encode(value, parts, signal);
  return { tree, hash: await hashOf(tree) };
}

/** Everything, or what is in one place of the app at least. */
async function readApp(adapter: Adapter, place?: string): Promise<Records> {
  let given: Records;
  try {
    given = await adapter.read(place);
  } catch (error) {
    throw asKeepError(error, "data");
  }
  if (Object.prototype.toString.call(given) !== "[object Map]")
    throw new KeepError("data", "the adapter's read() must give a Map");
  return given;
}

async function readLocal(adapter: Adapter, signal?: AbortSignal): Promise<Local> {
  const local: Local = { values: new Map(), side: new Map(), parts: new Map() };
  for (const [key, value] of await readApp(adapter)) {
    if (adapter.skip?.(key)) continue;
    try {
      if (!owned(adapter, key)) throw new KeepError("data", "refused by the adapter's owns()");
      local.values.set(key, value);
      local.side.set(key, await entryOf(value, local.parts, signal));
    } catch (cause) {
      const error = asKeepError(cause, "data");
      if (error.code === "stopped") throw error;
      throw new KeepError("data", `${labelOf(adapter, key, value)}: ${error.message}`);
    }
  }
  return local;
}

/** What goes on around the writing of each place of the app. */
interface Steps {
  /** Records that moved, and from which key: written before what takes that key in another place. */
  moved?: ReadonlyMap<string, string>;
  /** The one of this operation, whatever the number of attempts. */
  copy: Copy;
  /** Records the app was given and refused, added right after: it may forget by its next reading that it did. */
  refused: Set<string>;
  /** Just before. */
  before?(keys: string[]): Promise<void>;
  /** Right after, before the next place: they were all written, or none was. Not called when nothing tells. */
  after(keys: string[], written: boolean, place: string | undefined): Promise<void> | void;
}

/** A safety copy that the next attempts of the same operation add to. */
interface Copy {
  id: string;
  records: Records;
  hashes: Map<string, string | undefined>;
  /** What this operation made of some of them, by hash. */
  written: Map<string, string | undefined>;
}
const newCopy = (): Copy => ({
  id: randomHex(8),
  records: new Map(),
  hashes: new Map(),
  written: new Map(),
});

/**
 * Writes in the app what is still as it was read, a safety copy of it first, one place after the other: what the user
 * does in one while the next is written is then told from what the app made of it. `false`: something changed meanwhile,
 * or the app wants another pass.
 */
async function applyTo(
  ctx: LocalContext,
  reason: SafetyCopy["reason"],
  local: Local,
  put: Records,
  remove: string[],
  { moved, copy, refused, before, after }: Steps,
): Promise<boolean> {
  const { adapter } = ctx;
  const all = [...put.keys(), ...remove];
  const expected = (keys: string[]): Records =>
    new Map(keys.filter((key) => local.values.has(key)).map((key) => [key, local.values.get(key)]));
  await keepCopy(ctx, reason, copy, local, all);
  const places = new Map<string | undefined, string[]>();
  const early: [place: string | undefined, keys: string[]][] = [];
  for (const key of all) {
    const place = adapter.place?.(key);
    const others = places.get(place);
    if (others) others.push(key);
    else places.set(place, [key]);
  }
  // Within one place they are written at once: apart, they would both be there for a moment, which a unique index refuses.
  for (const [place, keys] of places) {
    const isEarly = (key: string) => {
      const from = moved?.get(key);
      return from !== undefined && adapter.place?.(from) !== place;
    };
    const now = keys.filter(isEarly);
    if (now.length === 0) continue;
    early.push([place, now]);
    if (now.length === keys.length) places.delete(place);
    else
      places.set(
        place,
        keys.filter((key) => !isEarly(key)),
      );
  }
  let done = true;
  let telling = false;
  try {
    for (const [place, keys] of [...early, ...places]) {
      const same = () => unchanged(ctx, local, keys, place);
      // If the page closes, one of them will tell for the others: not one that the user has just made the same.
      if (adapter.atomic && keys.length > 1 && !(await same())) return false;
      // The page may close once they are written and before it says so: another tab still shows what was there before.
      if (!telling) await ctx.device.set("telling", all);
      telling = true;
      await before?.(keys);
      let wrote = false;
      try {
        if (adapter.atomic || (await same())) {
          const said = await adapter.apply({
            put: new Map(keys.flatMap((key) => (put.has(key) ? [[key, put.get(key)]] : []))),
            remove: keys.filter((key) => !put.has(key)),
            expected: expected(keys),
            signal: ctx.signal,
            wrote: () => {
              wrote = true;
            },
          });
          for (const key of keys) if (put.has(key) && !owned(adapter, key)) refused.add(key);
          if (said === false) done = false;
          else wrote = true;
        }
      } catch (error) {
        // One that does not compare in its own transaction may not write in one either.
        if (wrote || adapter.atomic)
          await Promise.resolve(after(keys, wrote, place)).catch(() => {});
        throw asKeepError(error);
      }
      await after(keys, wrote, place);
      if (!wrote) return false;
    }
    return done;
  } finally {
    // Whatever the outcome: an app that keeps its data in several places may have written in some of them.
    if (telling) {
      ctx.onApplied?.(all);
      await ctx.device.set("telling", undefined).catch(() => {});
    }
  }
}

/** Compared by hash: the app may have given its own objects, and changed them since. */
async function unchanged(
  ctx: LocalContext,
  local: Local,
  keys: string[],
  place: string | undefined,
): Promise<boolean> {
  const now = await readApp(ctx.adapter, place);
  for (const key of keys) {
    const hash = now.has(key)
      ? (await entryOf(now.get(key), new Map(), ctx.signal)).hash
      : undefined;
    if (hash !== local.side.get(key)?.hash) return false;
  }
  return true;
}

/** Keeps these records as the user has them, before they are replaced. */
async function keepCopy(
  { adapter, device, now }: Pick<SyncContext, "adapter" | "device" | "now">,
  reason: SafetyCopy["reason"],
  copy: Copy,
  local: Local,
  keys: string[],
) {
  const { records, hashes, written } = copy;
  const hashOf = (key: string) => local.side.get(key)?.hash;
  const changed = keys.filter(
    (key) =>
      !(hashes.has(key) && hashes.get(key) === hashOf(key)) &&
      !(written.has(key) && written.get(key) === hashOf(key)),
  );
  // What the user made of what this operation wrote does not take the place of what was there before it.
  if (changed.some((key) => written.has(key))) {
    Object.assign(copy, newCopy());
    return keepCopy({ adapter, device, now }, reason, copy, local, keys);
  }
  for (const key of changed) {
    hashes.set(key, hashOf(key));
    // Its own, for the next attempts: the app may change the object it gave.
    if (local.values.has(key)) records.set(key, structuredClone(local.values.get(key)));
    else records.delete(key);
  }
  if (changed.length === 0 || records.size === 0) return;
  const labels = [...records].slice(0, 5).map(([k, v]) => labelOf(adapter, k, v));
  const about = {
    id: copy.id,
    at: new Date(now()),
    reason,
    count: records.size,
    labels,
    schema: adapter.schema,
  };
  try {
    await device.addCopy(about, records);
  } catch (error) {
    // Nothing is ever replaced without a copy.
    throw asKeepError(error, "local");
  }
}

/** A value of an older shape, in today's. */
async function today(
  adapter: Adapter,
  key: string,
  value: unknown,
  from: number,
): Promise<unknown> {
  if (!adapter.migrate || from >= adapter.schema) return value;
  try {
    const next = await adapter.migrate(key, value, from);
    return next === undefined ? value : next;
  } catch (error) {
    throw asKeepError(error, "data");
  }
}

/** Whether some of its records are in the shape of an earlier version of the app. */
const isOld = ({ schema, records }: MainFile, adapter: Adapter) =>
  schema < adapter.schema ||
  [...records.values()].some(({ from }) => from !== undefined && from < adapter.schema);

/** An older file's records in today's shape; those that cannot be say which one they are in. */
async function migrated(
  adapter: Adapter,
  file: MainFile,
  value: (tree: Tree) => Promise<unknown>,
  parts: Parts,
): Promise<void> {
  for (const [key, entry] of file.records) {
    const from = entry.from ?? file.schema;
    if (from >= adapter.schema) continue;
    if (!owned(adapter, key)) {
      file.records.set(key, { ...entry, from });
      continue;
    }
    if (!adapter.migrate) continue;
    try {
      const next = await today(adapter, key, await value(entry.tree), from);
      file.records.set(key, await entryOf(next, parts));
    } catch (error) {
      if (!(error instanceof Missing)) throw error;
      file.records.set(key, { ...entry, from });
    }
  }
}

/** A large content as it was sealed; undefined when it is not there, or not whole. */
async function readPart(
  { adapter, remote, key }: Pick<SyncContext, "adapter" | "remote" | "key">,
  name: string,
  hash: string,
): Promise<Bytes | undefined> {
  const sealed = await remote.readPart(name);
  if (!sealed) return undefined;
  try {
    const bytes = await openPart(key, adapter.app, hash, sealed);
    return hex(await digest(bytes)) === hash ? bytes : undefined;
  } catch (error) {
    if (asKeepError(error).code === "version") throw error;
    return undefined;
  }
}

/** Large contents already fetched from the storage in this sync, and those that turned out not to be there. */
function contents(
  ctx: Pick<SyncContext, "adapter" | "remote" | "key" | "goOn" | "signal">,
  file: MainFile | undefined,
  local: Parts,
  /** Where else to look: contents of versions that are not in the file yet. */
  places: ReadonlyMap<string, Place> = new Map(),
) {
  const fetched: Parts = new Map();
  const lost = new Set<string>();
  const source = (hash: string): Source | undefined =>
    (local.get(hash) ?? file?.inline.get(hash) ?? fetched.get(hash))?.source;
  const load = async (hash: string): Promise<Uint8Array> => {
    const here = source(hash);
    if (here) return readSource(here, ctx.signal);
    const at = lost.has(hash) ? undefined : (file?.parts.get(hash) ?? places.get(hash));
    if (!at) throw new Missing(hash);
    await ctx.goOn();
    const bytes = await readPart(ctx, at.name, hash);
    if (!bytes) {
      lost.add(hash);
      throw new Missing(hash);
    }
    fetched.set(hash, { size: bytes.length, source: new Blob([bytes]) });
    return bytes;
  };
  const value = async (tree: Tree): Promise<unknown> => {
    const bytes = new Map<string, Uint8Array>();
    let missing: Missing | undefined;
    for (const hash of refsOf(tree))
      try {
        bytes.set(hash, await load(hash));
      } catch (error) {
        if (!(error instanceof Missing)) throw error;
        // The others are looked for too: all that is missing must be sent again, not only the first.
        missing ??= error;
      }
    if (missing) throw missing;
    return decode(tree, (hash) => bytes.get(hash) as Uint8Array);
  };
  return { source, value, lost, fetched, load };
}
type Contents = ReturnType<typeof contents>;

/**
 * Whether the file goes on from the version this device last took in. If not, it was put back to an older one, or this
 * device was away for very long: no way to tell, so nothing is deleted.
 */
const follows = (file: MainFile, base: Base): boolean => file.log.includes(base.tip);

/**
 * What this device last took in. The page may have closed, or an answer been lost, before that was written down: what
 * the app and the file hold now tells how far it had gone.
 */
async function lastTaken(
  ctx: SyncContext,
  theirs: MainFile | undefined,
  local: Local,
  pending: Pending,
): Promise<Base | undefined> {
  const { device, id } = ctx;
  const arrived = (await sentTo(device, id)).find(({ tip }) => theirs?.log.includes(tip));
  // Not there does not mean that it never came: the storage may have answered with an older version.
  if (arrived) {
    const file = await openBase(ctx, arrived);
    if (file) {
      // What was dropped is done: there since, it was set aside again.
      const there = new Set(file.aside.map((item) => item.id));
      const done = pending.drop.filter((id) => !there.has(id));
      pending.drop = pending.drop.filter((id) => there.has(id));
      pending.add = pending.add.filter(({ item }) => !done.includes(item.id));
    }
    await device.write({
      [baseKey(id)]: arrived,
      [sentKey(id)]: undefined,
      [pendingKey(id)]: pending,
    });
  }
  // Of the other storages too: this sync may change what their journals are about.
  await settle(device, local, ctx.adapter);
  return device.get<Base>(baseKey(id));
}

/**
 * What a writing in the app that never said how it ended came to, told from what the app holds now. Before anything else
 * changes it: what it then held would tell nothing any more.
 */
async function settle(device: Device, local: Local, adapter: Adapter): Promise<void> {
  for (const [name, { touched, whole }] of await device.all<Marking>(MARKING)) {
    const marks = await device.get<Marks>(marksKey(name.slice(MARKING.length)));
    const now = (key: string) => local.side.get(key)?.hash;
    // One that is there as it was to be tells for the others. One that is not there tells nothing: the user may have
    // deleted it.
    const proved =
      whole && [...touched].some(([key, { after }]) => after !== undefined && now(key) === after);
    for (const [key, { before, after, mark }] of touched) {
      const was = marks?.records.get(key);
      const doubted = unsure(was?.clock ?? {}, randomHex(6));
      // Not to be seen for now: it may have been written.
      if (!owned(adapter, key))
        marks?.records.set(key, {
          clock: doubted,
          ...(after === undefined ? { at: mark.at } : { hash: after }),
        });
      else if (now(key) === after) marks?.records.set(key, mark);
      // Changed since, or put back; or never written, if the user made the very record that tells for the others.
      else if (now(key) !== before || (proved && before !== undefined))
        marks?.records.set(key, { ...was, clock: doubted });
    }
    await device.write({
      [marksKey(name.slice(MARKING.length))]: marks,
      [name]: undefined,
    });
  }
  for (const [name, { base: next, touched, whole }] of await device.all<Journal>(JOURNAL)) {
    const id = name.slice(JOURNAL.length);
    const now = (key: string) => local.side.get(key)?.hash;
    // None of them as the app was to write it: it had not written, or all of them changed since.
    const written = [...touched].some(([key, { after }]) => now(key) === after);
    // One that is there as it was to be tells for the others. One that is not there tells nothing: the user may have
    // deleted it.
    const there = [...touched].filter(([key, { after }]) => after && now(key) === after);
    const proved = whole && there.length > 0;
    // The user may have made that very change, but hardly that very record: a new one that is not there is only taken
    // for deleted when another new one is there, and is then set aside.
    const created = whole && there.some(([, { before }]) => before === undefined);
    const from = written ? next : await device.get<Base>(baseKey(id));
    const hashes = new Map(from?.hashes);
    const sent = await sentTo(device, id);
    const guessed = await guessedIn(device, id);
    for (const [key, { before, after, base }] of touched) {
      if (now(key) === after || (before === undefined ? created : proved && now(key) !== before)) {
        // Written: whatever is there instead, or no longer is, the user did since.
        if (after !== undefined) arrivedLate(sent, key, before, after);
        if (before === undefined && now(key) === undefined) guessed.add(key);
      } else if (now(key) !== before || (proved && before !== undefined)) {
        // The user put it back; or nothing was written, and they made the very record that tells for the others.
        hashes.set(key, UNSURE);
        for (const s of sent) s.hashes.set(key, UNSURE);
      } else if (written) back(hashes, key, base);
    }
    await device.write({
      ...(from || hashes.size > 0
        ? {
            [baseKey(id)]: {
              ...(from ?? { rev: 0, tip: "", file: undefined }),
              hashes,
            },
          }
        : {}),
      ...(sent.length > 0 ? { [sentKey(id)]: sent } : {}),
      [guessedKey(id)]: [...guessed],
      [name]: undefined,
    });
  }
}

const back = (hashes: Map<string, string>, key: string, base: string | undefined) =>
  base === undefined ? hashes.delete(key) : hashes.set(key, base);

/** A writing of before that may have arrived goes first where only this record was written here since. */
function arrivedLate(sent: Sent[], key: string, before: string | undefined, after: string) {
  for (const { hashes } of sent) hashes.set(key, before === undefined ? after : UNSURE);
}

/** The page may have closed during a sync, and the user is about to go on. */
export async function settleAll(ctx: Pick<LocalContext, "adapter" | "device" | "signal">) {
  await settle(ctx.device, await readLocal(ctx.adapter, ctx.signal), ctx.adapter);
}

/** What both sides started from: the hash of each record, and what gives its value, in today's shape. */
async function startOf(
  ctx: SyncContext,
  base: Base,
  /** Where its large contents may be. */
  local: Parts,
  theirs: MainFile,
): Promise<{ hashes: Map<string, string>; value(key: string): Promise<unknown> }> {
  const hashes = new Map(base.hashes);
  let opened: Promise<{ file: MainFile | undefined; value: Contents["value"] }> | undefined;
  const open = async () => {
    const file = await openBase(ctx, base);
    const { value } = contents(ctx, file, local, theirs.parts);
    if (file && isOld(file, ctx.adapter)) {
      const before = new Map([...file.records].map(([key, { hash }]) => [key, hash]));
      await migrated(ctx.adapter, file, value, file.inline);
      for (const [key, hash] of hashes)
        if (before.get(key) === hash) hashes.set(key, file.records.get(key)?.hash ?? hash);
    }
    return { file, value };
  };
  const once = () => {
    opened ??= open();
    return opened;
  };
  if (ctx.adapter.migrate) await once();
  return {
    hashes,
    async value(key) {
      const { file, value } = await once();
      const entry = file?.records.get(key);
      if (!entry || entry.hash !== hashes.get(key)) throw new Missing(key);
      return value(entry.tree);
    },
  };
}

/** What this device knows of each record, where the storage is copied from one device to another. */
async function marksIn(ctx: SyncContext, known: Base | undefined, local: Local): Promise<Marks> {
  const { adapter, device, id } = ctx;
  const marks = (await device.get<Marks>(marksKey(id))) ?? {
    me: randomHex(6),
    last: 0,
    records: new Map(),
    dropped: new Map(),
  };
  // Left out until now, and not there: nothing says that the user deleted it.
  for (const key of known?.left ?? [])
    if (!local.side.has(key) && owned(adapter, key)) marks.records.delete(key);
  const file = adapter.migrate && (await openBase(ctx, known));
  if (!file || !isOld(file, adapter)) return marks;
  // The app has brought its data to another shape since: that is no change of the user's.
  const before = new Map([...file.records].map(([key, { hash }]) => [key, hash]));
  await migrated(adapter, file, contents(ctx, file, local.parts).value, file.inline);
  for (const [key, mark] of marks.records) {
    const hash = file.records.get(key)?.hash;
    if (hash && mark.hash === before.get(key) && local.side.get(key)?.hash === hash)
      marks.records.set(key, { ...mark, hash });
  }
  return marks;
}

/** Adds a version of the file to those kept: always the last one of another device, that this one's follow. */
async function stepsWith({ device, id }: SyncContext, step: Step): Promise<Step[]> {
  const before = (await device.get<Step[]>(stepsKey(id))) ?? [];
  if (before.some(({ tip }) => tip === step.tip)) return before;
  const all = [step, ...before];
  const another = all.findIndex(({ own }) => !own);
  let size = 0;
  return all.filter(({ file }, i) => {
    size += file.length;
    return i === 0 || i === another || (i < STEPS && size <= STEPS_SIZE);
  });
}

/** Gives the value of a record in the version that both sides went on from, when it is still here. */
function startIn(ctx: SyncContext, versions: Versions, local: Parts, theirs: MainFile) {
  let steps: Promise<Step[]> | undefined;
  const files = new Map<
    string,
    Promise<{ file: MainFile; value: Contents["value"] } | undefined>
  >();
  const open = async ({ file: bytes }: Step) => {
    const file = await openBase(ctx, { file: bytes });
    if (!file) return undefined;
    const { value } = contents(ctx, file, local, theirs.parts);
    if (isOld(file, ctx.adapter)) await migrated(ctx.adapter, file, value, file.inline);
    return { file, value };
  };
  return async (key: string): Promise<unknown> => {
    const [mine, other] = [versions.mine(key).clock, versions.theirs(key)];
    // Two contents under one clock: the data of a browser was put back to what it was, and went on from there.
    if (isUnsure(mine, other) || sameClock(mine, other)) throw new Missing(key);
    const clock = shared(mine, other);
    steps ??= ctx.device.get<Step[]>(stepsKey(ctx.id)).then((all) => all ?? []);
    for (const step of await steps) {
      const opened = files.get(step.tip) ?? open(step);
      files.set(step.tip, opened);
      const { file, value } = (await opened) ?? {};
      const entry = file?.records.get(key);
      if (value && entry && sameClock(file?.history?.versions.get(key), clock))
        return value(entry.tree);
    }
    throw new Missing(key);
  };
}

async function openBase(
  ctx: Pick<SyncContext, "adapter" | "key">,
  base: Pick<Base, "file"> | undefined,
) {
  if (!base?.file) return undefined;
  try {
    const packed = await openFile(ctx.key, ctx.adapter.app, base.file);
    return await unpackFile(packed, ctx.adapter.schema);
  } catch {
    return undefined;
  }
}

/**
 * Reads the file, merges it with this device's data, writes the result here, then on the storage on condition that
 * nobody wrote meanwhile. Each step is written down before the next one, so that stopping anywhere and starting again
 * gives the same result.
 */
export async function runSync(ctx: SyncContext): Promise<SyncOutcome> {
  const { adapter, device, remote, id } = ctx;
  const applied = new Set<string>();
  /** Records the app was given and does not show, without `owns()` to tell that it keeps them: not deleted here. */
  const ignored = new Set<string>();
  const refused = new Set<string>();
  const keeps = (key: string) => owned(adapter, key) && !refused.has(key);
  const copy = newCopy();
  let prepared = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt > 0) await ctx.rest(REST_MS);
    await ctx.goOn();
    const found = await remote.read();
    const theirs =
      found &&
      (await unpackFile(await openFile(ctx.key, adapter.app, found.bytes), adapter.schema));
    // The app's data is read last: what is saved while the file comes is part of the merge.
    await ctx.goOn();
    const local = await readLocal(adapter, ctx.signal);
    const pending = (await device.get<Pending>(pendingKey(id))) ?? { add: [], drop: [] };
    const places = new Map(pending.add.flatMap((a) => [...a.places]));
    const all = contents(ctx, theirs, local.parts, places);
    const { source, value } = all;
    if (theirs) await migrated(adapter, theirs, value, local.parts);

    if (ctx.copied) await settle(device, local, adapter);
    const known = ctx.copied
      ? await device.get<Base>(baseKey(id))
      : await lastTaken(ctx, theirs, local, pending);
    const marks = ctx.copied ? await marksIn(ctx, known, local) : undefined;
    const versions =
      marks &&
      versionsOf({ marks, local: local.side, theirs, now: ctx.now(), name: () => randomHex(6) });
    const start =
      !versions && known && theirs && follows(theirs, known)
        ? await startOf(ctx, known, local.parts, theirs)
        : undefined;
    // Without a common version nothing can be told deleted: the union.
    let base = start && new Map(start.hashes);
    for (const key of known?.left ?? [])
      if (!local.side.has(key) && owned(adapter, key)) base?.delete(key);
    let startAt = start?.value;
    if (versions) {
      base = new Map();
      for (const key of new Set([...local.side.keys(), ...(theirs?.records.keys() ?? [])])) {
        const hash = versions.baseOf(key);
        if (hash !== undefined) base.set(key, hash);
      }
      if (theirs) startAt = startIn(ctx, versions, local.parts, theirs);
    }
    const { answer } = ctx;
    const unanswered = new Set((await device.get<Asked>(askedKey(id)))?.unanswered);
    if (base && answer?.choice === "keep") bringBack(base, answer.plan, unanswered, local, theirs);
    // The storage may have been put back to an older version, or emptied: what was set aside since is not in it.
    if (known && (versions || !base))
      await recoverAside(ctx, known, theirs, pending, places, marks?.dropped);
    /** Without a common version, which of the two is shown; the other is set aside. */
    const localWins = (key: string, l: Entry, r: Entry) => {
      if (base || !known || !theirs) return base !== undefined && l.hash > r.hash;
      // A file that forgot its first versions, and went on: this device was away for long, and what was not touched
      // here is only late.
      const late = theirs.log.length >= LOG && theirs.rev > known.rev;
      return !late || known.hashes.get(key) !== l.hash;
    };

    const skipped = new Map<string, Skipped>();
    /** The keys given to records whose own was taken, and that one. */
    const forks = new Map<string, string>();
    const skip = (at: string, reason: Skipped["reason"], size: number) => {
      const key = forks.get(at) ?? at;
      if (skipped.has(key)) throw new KeepError(reason === "missing" ? "data" : "too-big", key);
      skipped.set(key, {
        key,
        label: local.values.has(key) ? labelOf(adapter, key, local.values.get(key)) : key,
        size,
        reason,
      });
    };
    for (const [key, { tree }] of local.side) {
      const largest = Math.max(
        0,
        ...[...refsOf(tree)].map((hash) => local.parts.get(hash)?.size ?? 0),
      );
      if (largest > LARGE && largest + OVERHEAD > ctx.limits.file) skip(key, "file", largest);
    }

    /** `undefined` when there is no merging: what both started from is known, and cannot be had. */
    const mergeOf = async (key: string, b: string | undefined, mine: unknown, other: unknown) => {
      if (!adapter.merge) return undefined;
      try {
        const from = b === undefined ? undefined : await startAt?.(key);
        return await mergeValues(adapter, key, from, mine, other);
      } catch (error) {
        if (!(error instanceof Missing)) throw error;
        return undefined;
      }
    };
    const resolve = async (
      key: string,
      l: Entry,
      r: Entry,
      b: string | undefined,
    ): Promise<Resolution> => {
      if (!versions && known?.hashes.get(key) === UNSURE) return { entry: l, loser: r };
      const mine = local.values.get(key);
      let other: unknown;
      try {
        other = await value(r.tree);
      } catch (error) {
        // The storage lost its content: this device's version is the one that can be kept. In a folder, it may only come
        // later: both wait for it.
        if (error instanceof Missing && !versions) return { entry: l, loser: r };
        throw error;
      }
      const merged = await mergeOf(key, b, mine, other);
      if (merged !== undefined) return { entry: await entryOf(merged, local.parts) };
      if (b === undefined) {
        // Another device may be doing the same with these two, each on its own copy: the same one moves on both.
        const [stays, moves, moved] = versions && l.hash > r.hash ? [l, r, other] : [r, l, mine];
        // Two records may hold the same value, and each has to move on its own.
        const name = hex(await digest(utf8(JSON.stringify([key, moves.hash]))));
        const also = adapter.fork?.(key, moved, Number.parseInt(name.slice(0, 12), 16));
        if (also) {
          forks.set(also[0], key);
          return { entry: stays, also: [also[0], await entryOf(also[1], local.parts)] };
        }
      }
      const newer = newest(adapter, key, mine, other);
      return (newer ? newer === "local" : localWins(key, l, r))
        ? { entry: l, loser: r }
        : { entry: r, loser: l };
    };

    // What cannot be fetched or sent is left out, and the rest merged again.
    let plan: Awaited<ReturnType<typeof merge>>;
    let put: Records;
    for (;;) {
      const held = (key: string) => skipped.has(key) || ignored.has(key) || !keeps(key);
      let at = "";
      try {
        plan = await merge({
          base,
          local: local.side,
          remote: theirs?.records ?? new Map(),
          held,
          resolve: (key, ...more) => {
            at = key;
            return resolve(key, ...more);
          },
        });
        put = new Map();
        for (const [key, { tree }] of plan.put) {
          at = key;
          put.set(key, await value(tree));
        }
      } catch (error) {
        if (!(error instanceof Missing)) throw error;
        skip(at, "missing", theirs?.parts.get(error.hash)?.size ?? 0);
        continue;
      }
      const over = overTotal(ctx, plan.file, theirs, local);
      if (!over) break;
      skip(over.key, "total", over.size);
    }

    const asked = deletions(ctx, plan, local, theirs);
    const about = [...plan.remove, ...plan.gone];
    if (
      answer?.choice === "remove"
        ? // The user agreed to those that were shown, not to any other, be it a single one.
          about.length > 0 && !covers(answer.plan, asked.plan)
        : tooMuch(ctx, asked.question, local, theirs) || about.some((key) => unanswered.has(key))
    ) {
      for (const key of about) unanswered.add(key);
      await device.set(askedKey(id), { ...asked, unanswered });
      return { ...asked, applied: [...applied] };
    }
    if (!prepared) await ctx.prepare?.();
    prepared = true;

    const guessed = await guessedIn(device, id);
    for (const key of guessed) {
      if (local.side.has(key)) guessed.delete(key);
      const entry = theirs?.records.get(key);
      if (entry && plan.gone.includes(key)) plan.aside.push({ key, entry });
    }

    // --- Written down first: what is set aside must not depend on what comes next ---
    const now = ctx.now();
    const isDropped = (id: string) =>
      pending.drop.includes(id) || !!marks?.dropped.has(id) || !!theirs?.history?.dropped.has(id);
    const staying = [...(theirs?.aside ?? []), ...pending.add.map((a) => a.item)].filter(
      (item) => !isDropped(item.id) && now - item.at < ASIDE_MS,
    );
    for (const { key, entry } of plan.aside) {
      const same = staying.filter((item) => item.key === key);
      const hashes = await Promise.all(same.map((item) => hashOf(item.tree)));
      if (hashes.includes(entry.hash)) continue;
      const label = await value(entry.tree).then(
        (v) => labelOf(adapter, key, v),
        () => key,
      );
      const { tree, from } = entry;
      // Another device may join the same two versions: under one name, put back or dismissed there is so here.
      const name = versions && JSON.stringify([key, entry.hash, versions.both(key)]);
      const id = name ? hex(await digest(utf8(name))).slice(0, 16) : randomHex(8);
      if (isDropped(id)) continue;
      const item: StoredAside = {
        id,
        key,
        label,
        at: now,
        schema: from ?? adapter.schema,
        tree,
      };
      pending.add.push({ item, parts: sourcesOf(tree, source), places: placesOf(tree, theirs) });
    }
    if (plan.aside.length > 0) await device.set(pendingKey(id), pending);

    // --- This device ---
    /** Given to the app by a sync cut short, which may not show it: not there does not say that it was deleted. */
    const isGuess = (key: string) =>
      guessed.has(key) && !local.side.has(key) && !theirs?.records.has(key);
    const held = (key: string) =>
      skipped.has(key) || ignored.has(key) || !keeps(key) || isGuess(key);
    const drop = new Map(
      pending.drop.map((id) => [id, theirs?.aside.find((item) => item.id === id)?.at ?? now]),
    );
    /** What the file to write says of its records. The app may refuse some of what it is given: asked again after. */
    const historyNow = () => versions?.history(plan.file, held, drop);
    /** What this device holds of each record, but for those that the app has yet to write. */
    const marked = (waiting: ReadonlySet<string> = new Set()) => {
      const history = historyNow();
      return (
        history &&
        versions?.marks(plan.file, history, {
          held,
          gone: (key) => ignored.has(key),
          waiting: (key) => waiting.has(key),
        })
      );
    };
    const taken = (file: MainFile, bytes: Uint8Array): Base => {
      if (versions)
        return {
          rev: file.rev,
          tip: file.log[0] ?? "",
          hashes: new Map(),
          left: new Set([...(marks?.records.keys() ?? [])].filter((key) => !keeps(key))),
          file: bytes,
        };
      const hashes = hashesOf(keeps, file.records, { skipped, base, ignored });
      const left = new Set([...hashes.keys()].filter((key) => !keeps(key)));
      // An older version of the file, or a record already unsure that stays as it is here: it may come from a later one,
      // that it will be merged with some day. Changed here since that one, it is no older version, even when it is equal.
      if (known && file === theirs)
        for (const [key, { hash }] of plan.file) {
          const edited = local.side.get(key)?.hash === hash && known.hashes.get(key) !== hash;
          const other = hashes.get(key) !== hash;
          if (hashes.has(key) && (base ? other && base.get(key) === UNSURE : other || edited))
            hashes.set(key, UNSURE);
        }
      return { rev: file.rev, tip: file.log[0] ?? "", hashes, left, file: bytes };
    };
    if (theirs && found && (put.size > 0 || plan.remove.length > 0)) {
      const touching = [...put.keys(), ...plan.remove];
      const waiting = new Set(touching);
      let isFirst = true;
      let anyWritten = false;
      /** A record is not said to hold both versions before the one that moves is written under its own key. */
      const unsaid = () =>
        new Set([...waiting].flatMap((key) => [key, plan.moved.get(key) ?? key]));
      const was = (key: string) => ({
        before: local.side.get(key)?.hash,
        after: plan.put.get(key)?.hash,
        base: base?.get(key),
      });
      /** The version read, but for the records not written yet. */
      const soFar = (): Base => {
        const next = taken(theirs, found.bytes);
        for (const key of waiting) back(next.hashes, key, base?.get(key));
        return next;
      };
      const written = await applyTo(ctx, "sync", local, put, plan.remove, {
        moved: plan.moved,
        copy,
        refused,
        async before(keys) {
          await ctx.goOn();
          if (isFirst) await ctx.applying?.();
          isFirst = false;
          if (versions) {
            const next = marked()?.records;
            const touched: Marking["touched"] = new Map();
            for (const key of keys) {
              const mark = next?.get(key);
              if (mark) touched.set(key, { ...was(key), mark });
            }
            const whole = !!adapter.atomic;
            await device.write({
              [marksKey(id)]: marked(unsaid()),
              [MARKING + id]: { touched, whole } satisfies Marking,
            });
            for (const key of keys) waiting.delete(key);
            return;
          }
          for (const key of keys) waiting.delete(key);
          const touched: Journal["touched"] = new Map(keys.map((key) => [key, was(key)]));
          await device.set(journalKey(id), {
            base: soFar(),
            touched,
            whole: !!adapter.atomic,
          });
        },
        async after(keys, written, place) {
          if (!written) {
            if (!anyWritten) await ctx.unapplied?.();
            return device.set(versions ? MARKING + id : journalKey(id), undefined);
          }
          anyWritten = true;
          const fresh = keys.filter((key) => put.has(key) && !local.side.has(key));
          for (const key of keys) {
            if (!refused.has(key)) applied.add(key);
            copy.written.set(key, was(key).after);
          }
          for (const key of fresh) guessed.add(key);
          /** Now part of this device's data, whatever happens to the rest. */
          const note = async () => {
            if (versions)
              return device.write({
                [marksKey(id)]: marked(unsaid()),
                [MARKING + id]: undefined,
                [guessedKey(id)]: [...guessed],
              });
            const sent = await sentTo(device, id);
            for (const key of keys) {
              const { before, after } = was(key);
              if (ignored.has(key)) for (const { hashes } of sent) hashes.delete(key);
              else if (after !== undefined) arrivedLate(sent, key, before, after);
            }
            await device.write({
              [baseKey(id)]: soFar(),
              [journalKey(id)]: undefined,
              [guessedKey(id)]: [...guessed],
              ...(sent.length > 0 ? { [sentKey(id)]: sent } : {}),
            });
          };
          // Before anything is read: that may fail, and the user goes on.
          await note();
          if (fresh.length === 0) return;
          const shown = await readApp(adapter, place);
          const { size } = ignored;
          for (const key of fresh) {
            // An app that says it keeps such a record had it: the user has deleted it since.
            if (!shown.has(key) && adapter.owns?.(key) && !refused.has(key)) continue;
            guessed.delete(key);
            if (!shown.has(key)) ignored.add(key);
          }
          if (ignored.size > size) await note();
          else await device.set(guessedKey(id), [...guessed]);
        },
      });
      if (!written) continue;
    }

    if (versions) {
      const steps = theirs &&
        found && {
          [stepsKey(id)]: await stepsWith(ctx, {
            tip: theirs.log[0] ?? "",
            file: found.bytes,
            own: false,
          }),
        };
      await device.write({ [marksKey(id)]: marked(), ...steps });
    }

    // --- The storage ---
    const next = await compose(ctx, plan.file, theirs, pending, all, places, historyNow());
    let sealed = found?.bytes;
    if (next.changed) {
      sealed = await sealFile(ctx.key, adapter.app, await packFile(next.file));
      if (sealed.length > ctx.limits.file) throw new KeepError("too-big");
      await ctx.goOn();
      const sent = versions ? [] : await sentTo(device, id);
      const mine: Sent = { ...taken(next.file, sealed), after: theirs?.log[0] ?? "" };
      const all = [
        mine,
        ...sent.map((s, i) => (i + 1 < SENT_WHOLE ? s : { ...s, file: undefined })),
      ];
      // A version that says what it holds tells by itself whether it arrived.
      if (!versions) await device.set(sentKey(id), all.slice(0, SENT));
      try {
        await remote.write(sealed, found?.version);
      } catch (error) {
        if (!(error instanceof KeepError) || error.code !== "conflict") throw error;
        // This one is not there; those before may be. Nor is it known after a failure of the server's own.
        if (!versions && (error.status ?? 0) < 500) await device.set(sentKey(id), sent);
        continue;
      }
    }
    const meta: Meta = {
      last: new Date(ctx.now()),
      skipped: [...skipped.values()],
      aside: next.file.aside.map(({ id, key, label, at }) => ({ id, key, label, at })),
    };
    const last = taken(next.changed || !theirs ? next.file : theirs, sealed as Uint8Array);
    const marksNow = marked();
    const hasIt = (key: string) =>
      marksNow ? marksNow.records.get(key)?.hash !== undefined : last.hashes.has(key);
    const left = [...guessed].filter(hasIt);
    const own =
      versions && next.changed && last.file
        ? { [stepsKey(id)]: await stepsWith(ctx, { tip: last.tip, file: last.file, own: true }) }
        : {};
    await device.write({
      [baseKey(id)]: last,
      ...(marksNow ? { [marksKey(id)]: marksNow, ...own } : {}),
      [guessedKey(id)]: left.length > 0 ? left : undefined,
      [metaKey(id)]: meta,
      // This writing took the place of the version that was read: no other can any more. Without one, that version may
      // be an old one, and tell nothing of the last writings.
      [sentKey(id)]: next.changed || versions ? undefined : await unsettled(ctx, theirs),
      [uploadsKey(id)]: next.uploads,
      [pendingKey(id)]: undefined,
      // No deletion the questions were about was left to make, or the user agreed.
      [askedKey(id)]: undefined,
    });
    return { applied: [...applied], wrote: next.changed, meta };
  }
  throw new KeepError("conflict");
}

/** The last writings that may still arrive, or have: this version of the file does not come after them, nor in their place. */
async function unsettled(
  { device, id }: SyncContext,
  theirs: MainFile | undefined,
): Promise<Sent[] | undefined> {
  const log = theirs?.log ?? [];
  const sent = (await sentTo(device, id)).filter(({ tip, after }) => {
    // The version written right after the one it was to replace. It was to make the file: the first of all.
    const at = after === "" ? (log.length < LOG ? log.length : -1) : log.indexOf(after);
    return !log.includes(tip) && at < 1;
  });
  return sent.length > 0 ? sent : undefined;
}

/** Sets aside again what was in the last version this device took in, and is not in this one. */
async function recoverAside(
  ctx: SyncContext,
  known: Base,
  theirs: MainFile | undefined,
  pending: Pending,
  places: Map<string, Place>,
  dropped?: ReadonlyMap<string, number>,
): Promise<void> {
  const file = await openBase(ctx, known);
  const there = new Set(
    [...(theirs?.aside ?? []), ...pending.add.map((a) => a.item)].map((i) => i.id),
  );
  const isDropped = (id: string) =>
    pending.drop.includes(id) || !!dropped?.has(id) || !!theirs?.history?.dropped.has(id);
  const gone = (file?.aside ?? []).filter(({ id }) => !there.has(id) && !isDropped(id));
  if (!file || gone.length === 0) return;
  for (const item of gone) {
    const at = placesOf(item.tree, file);
    for (const [hash, place] of at) places.set(hash, place);
    pending.add.push({
      item,
      parts: sourcesOf(item.tree, (hash) => file.inline.get(hash)?.source),
      places: at,
    });
  }
  await ctx.device.set(pendingKey(ctx.id), pending);
}

/**
 * The user wants these records back on both sides, and those of the questions before: they are no longer known to have
 * been here.
 */
function bringBack(
  base: Map<string, string>,
  plan: Plan,
  unanswered: ReadonlySet<string>,
  local: Local,
  theirs: MainFile | undefined,
) {
  const agreed = new Map([...plan.here, ...plan.there]);
  for (const [key, hash] of [...base])
    if (
      (agreed.get(key) === hash || unanswered.has(key)) &&
      local.side.has(key) !== theirs?.records.has(key)
    )
      base.delete(key);
}

/** Whether the user agreed to all these deletions, of these very versions, in this very file. */
const covers = (agreed: Plan, plan: Plan): boolean =>
  agreed.tip === plan.tip &&
  (["here", "there"] as const).every((side) =>
    [...plan[side]].every(([key, hash]) => agreed[side].get(key) === hash),
  );

async function mergeValues(
  adapter: Adapter,
  key: string,
  base: unknown,
  local: unknown,
  remote: unknown,
): Promise<unknown> {
  try {
    return await adapter.merge?.(key, base, local, remote);
  } catch {
    // Both versions are kept instead.
    return undefined;
  }
}

function newest(
  adapter: Adapter,
  key: string,
  local: unknown,
  remote: unknown,
): "local" | "remote" | undefined {
  const at = (value: unknown) => {
    try {
      const date = adapter.date?.(key, value);
      if (date === undefined || date === null) return Number.NaN;
      // Without a time zone, it would be another moment on another device, and each would find its own version the newer.
      if (typeof date !== "string") return new Date(date).getTime();
      const said = date.trim();
      const isLocal = /^[+-]?[\d-]+[Tt ]\d[\d:.]*$/.test(said);
      return new Date(isLocal ? `${said.replace(/[t ]/, "T")}Z` : said).getTime();
    } catch {
      return Number.NaN;
    }
  };
  const [l, r] = [at(local), at(remote)];
  return l > r ? "local" : r > l ? "remote" : undefined;
}

function sourcesOf(tree: Tree, source: (hash: string) => Source | undefined): Map<string, Source> {
  const parts = new Map<string, Source>();
  for (const hash of refsOf(tree)) {
    const from = source(hash);
    if (from) parts.set(hash, from instanceof Uint8Array ? from.slice() : from);
  }
  return parts;
}

function placesOf(tree: Tree, file: MainFile | undefined): Map<string, Place> {
  const places = new Map<string, Place>();
  for (const hash of refsOf(tree)) {
    const place = file?.parts.get(hash);
    if (place) places.set(hash, place);
  }
  return places;
}

/**
 * What a record must still be here for its absence to mean that the user deleted it. Records left out keep the version
 * they had: once they can be sent, the merge starts from there. Those the app does not keep, or not yet, have none.
 */
function hashesOf(
  keeps: (key: string) => boolean,
  records: Side,
  not: {
    skipped: ReadonlyMap<string, unknown>;
    base: ReadonlyMap<string, string> | undefined;
    ignored: ReadonlySet<string>;
  },
): Map<string, string> {
  const hashes = new Map<string, string>();
  for (const [key, { hash }] of records)
    if (keeps(key) && !not.ignored.has(key)) hashes.set(key, hash);
  // Left out by the app for now, or refused for what it now is there: here it is still the version it was.
  for (const [key, before] of not.base ?? []) if (!keeps(key)) hashes.set(key, before);
  for (const key of not.skipped.keys()) {
    const before = not.base?.get(key);
    if (before === undefined) hashes.delete(key);
    else hashes.set(key, before);
  }
  return hashes;
}

/** The first record whose contents no longer fit on the storage. */
function overTotal(ctx: SyncContext, records: Side, theirs: MainFile | undefined, local: Local) {
  const counted = new Set<string>();
  let total = 0;
  const add = (hash: string, size: number) => {
    if (counted.has(hash)) return;
    counted.add(hash);
    total += size;
  };
  for (const hash of refsOfFile({ records, aside: theirs?.aside ?? [] })) {
    const there = theirs?.parts.get(hash);
    if (there) add(hash, there.size);
  }
  for (const [key, { tree }] of records) {
    let size = 0;
    for (const hash of refsOf(tree)) {
      const part = local.parts.get(hash);
      if (!part || part.size <= LARGE || counted.has(hash)) continue;
      add(hash, part.size);
      size += part.size;
    }
    if (size > 0 && total > ctx.limits.total) return { key, size };
  }
  return undefined;
}

/** What this sync would delete on either side. */
function deletions(
  ctx: SyncContext,
  { remove, gone }: { remove: string[]; gone: string[] },
  local: Local,
  theirs: MainFile | undefined,
): { question: Question; plan: Plan } {
  const [here, there] = [remove.length, gone.length];
  const labelled = (key: string) => {
    if (local.values.has(key)) return labelOf(ctx.adapter, key, local.values.get(key));
    // Gone from here: the storage's version has its name, unless it holds large contents, not worth a download.
    const tree = theirs?.records.get(key)?.tree;
    if (tree === undefined || refsOf(tree).size > 0) return key;
    return labelOf(
      ctx.adapter,
      key,
      decode(tree, () => new Uint8Array()),
    );
  };
  const labels = (here > 0 ? remove : gone).slice(0, 5).map(labelled);
  const of = (keys: string[], side: Side | undefined) =>
    new Map(keys.map((key) => [key, side?.get(key)?.hash ?? ""]));
  return {
    question: { here, there, empty: local.side.size === 0 && there > 0, labels },
    plan: {
      target: ctx.id,
      tip: theirs?.log[0] ?? "",
      here: of(remove, local.side),
      there: of(gone, theirs?.records),
    },
  };
}

/** What must not happen without asking: a third of either side gone, or everything since this device is empty. */
function tooMuch(
  { adapter }: SyncContext,
  { here, there, empty }: Question,
  local: Local,
  theirs: MainFile | undefined,
): boolean {
  const many = (removed: number, of: number) => removed >= 5 && removed > of / 3;
  const size = [...(theirs?.records.keys() ?? [])].filter((k) => owned(adapter, k)).length;
  return empty || many(here, local.side.size) || many(there, size);
}

/** One of each version set aside. */
async function once(aside: StoredAside[]): Promise<StoredAside[]> {
  const first = new Map<string, string>();
  const names = await Promise.all(aside.map(async (a) => `${await hashOf(a.tree)} ${a.key}`));
  for (const [i, { id }] of aside.entries()) {
    const name = names[i] as string;
    const other = first.get(name);
    if (other === undefined || id < other) first.set(name, id);
  }
  return aside.filter(({ id }, i) => first.get(names[i] as string) === id);
}

/** The file to write, its large contents sent beside it first. */
async function compose(
  ctx: SyncContext,
  records: Side,
  theirs: MainFile | undefined,
  pending: Pending,
  { source, load, lost, fetched }: Contents,
  places: ReadonlyMap<string, Place>,
  history: History | undefined,
): Promise<{ file: MainFile; changed: boolean; uploads: Map<string, string> | undefined }> {
  const { adapter, device, remote, id, key } = ctx;
  const now = ctx.now();
  /** Contents the file already uses: any other may have gone since it last did, and nobody noticed. */
  const used = theirs ? refsOfFile(theirs) : new Set<string>();
  const here = new Map(pending.add.flatMap((a) => [...a.parts]));
  const kept = [
    ...pending.add.map((a) => a.item),
    ...(theirs?.aside ?? []).filter((item) => !pending.add.some((a) => a.item.id === item.id)),
  ]
    .filter((item) => !pending.drop.includes(item.id) && !history?.dropped.has(item.id))
    .sort((a, b) => b.at - a.at || (history ? (a.id < b.id ? -1 : 1) : 0))
    // A conflict nobody looked at is never dropped because there are many.
    .filter((item, i) => i < ASIDE || now - item.at < ASIDE_MS);
  // Set aside by two devices that joined the same two files: one of the two is enough, the same one on both.
  const aside = history ? await once(kept) : kept;

  const parts: MainFile["parts"] = new Map(theirs?.parts);
  const inline: Parts = new Map();
  const wanted = new Set<string>();
  const uploads = (await device.get<Map<string, string>>(uploadsKey(id))) ?? new Map();
  let changed = false;
  for (const hash of refsOfFile({ records, aside })) {
    const there = theirs?.parts.get(hash);
    if ((!there || theirs?.wanted.has(hash)) && !source(hash) && !here.has(hash))
      // Set aside from another version of the file: found where it was, it is sent again under a name of its own. Or
      // another device could not read it: perhaps only for a while.
      await load(hash).catch((error) => {
        if (!(error instanceof Missing)) throw error;
      });
    // Used again, or only this device may still have it, and it is about to let it go: seen on the storage first.
    if (
      there &&
      (here.has(hash) || !used.has(hash)) &&
      !fetched.has(hash) &&
      !(await readPart(ctx, there.name, hash))
    )
      lost.add(hash);
    const from = source(hash) ?? here.get(hash);
    const missing = lost.has(hash) || (!!theirs?.wanted.has(hash) && !fetched.has(hash));
    if (there && !(missing && from)) {
      // Not read this time does not mean gone: its place stays known.
      if (missing) wanted.add(hash);
      continue;
    }
    if (!from) {
      // Whoever has it sends it again.
      wanted.add(hash);
      const place = places.get(hash);
      if (place) parts.set(hash, place);
      continue;
    }
    const bytes = await readSource(from, ctx.signal);
    if (bytes.length <= LARGE) {
      inline.set(hash, { size: bytes.length, source: bytes });
      continue;
    }
    // An interrupted sync does not send it twice, if it had arrived.
    let name = uploads.get(hash);
    if (name === undefined || !(await readPart(ctx, name, hash))) {
      name = await partName(key, adapter.app, hash);
      uploads.set(hash, name);
      await device.set(uploadsKey(id), uploads);
      await ctx.goOn();
      await remote.writePart(name, await sealPart(key, adapter.app, hash, bytes));
    }
    parts.set(hash, { name, size: bytes.length });
    changed = true;
  }

  const before = theirs?.records;
  const schema = Math.max(adapter.schema, theirs?.schema ?? 0);
  changed ||=
    !theirs ||
    theirs.schema !== schema ||
    before?.size !== records.size ||
    [...records].some(([k, { hash, from }]) => {
      const was = before.get(k);
      return was?.hash !== hash || was.from !== from;
    }) ||
    wanted.size !== theirs.wanted.size ||
    [...wanted].some((hash) => !theirs.wanted.has(hash)) ||
    aside.map((a) => a.id).join() !== theirs.aside.map((a) => a.id).join();
  changed ||= !!history && !sameHistory(history, theirs?.history);
  let rev = theirs?.rev ?? 0;
  let log = theirs?.log ?? [];
  if (changed) {
    rev++;
    log = [randomHex(6), ...log].slice(0, LOG);
  }
  // Those the file does not name after all are only known here.
  for (const [hash, name] of uploads) if (parts.get(hash)?.name === name) uploads.delete(hash);
  return {
    file: {
      schema,
      rev,
      log,
      records,
      aside,
      parts,
      wanted,
      inline,
      ...(history ? { history } : {}),
    },
    changed,
    uploads: uploads.size > 0 ? uploads : undefined,
  };
}

// --- Without a storage: backup files, safety copies, what was set aside ---

type LocalContext = Pick<SyncContext, "adapter" | "device" | "now" | "onApplied" | "signal">;

/**
 * Changes the app's data from what it is now, a safety copy first. What is `done` is not to be put back again. Gives the
 * records that the app was given and refused: they are as they were.
 */
async function change(
  ctx: LocalContext,
  reason: SafetyCopy["reason"],
  plan: (local: Local, done: ReadonlySet<string>) => Promise<{ put: Records; remove: string[] }>,
): Promise<Set<string>> {
  const done = new Set<string>();
  const refused = new Set<string>();
  const copy = newCopy();
  for (let i = 0; i < ATTEMPTS; i++) {
    const local = await readLocal(ctx.adapter, ctx.signal);
    await settle(ctx.device, local, ctx.adapter);
    const { put, remove } = await plan(local, done);
    for (const key of refused) put.delete(key);
    if (put.size + remove.length === 0) return refused;
    const written = await applyTo(ctx, reason, local, put, remove, {
      copy,
      refused,
      after(keys, written) {
        if (written) for (const key of keys) done.add(key);
      },
    });
    if (written || [...put.keys(), ...remove].every((key) => done.has(key))) return refused;
  }
  throw new KeepError("conflict");
}

export async function exportBackup(adapter: Adapter, passphrase?: string): Promise<Blob> {
  const { side, parts } = await readLocal(adapter);
  const file: MainFile = {
    schema: adapter.schema,
    rev: 0,
    log: [],
    records: side,
    aside: [],
    parts: new Map(),
    wanted: new Set(),
    inline: parts,
  };
  const bytes = await sealBackup(adapter.app, await packFile(file), passphrase);
  return new Blob([bytes], { type: "application/octet-stream" });
}

export async function importBackup(
  ctx: LocalContext,
  backup: Blob,
  { passphrase, mode = "merge" }: { passphrase?: string; mode?: "merge" | "replace" },
): Promise<ImportResult> {
  const { adapter } = ctx;
  const packed = await openBackup(adapter.app, await readSource(backup, ctx.signal), passphrase);
  const file = await unpackFile(packed, adapter.schema);
  const value = async (tree: Tree) => {
    const bytes = new Map<string, Uint8Array>();
    for (const hash of refsOf(tree)) {
      const part = file.inline.get(hash);
      if (!part) throw new KeepError("data", "the file is damaged");
      bytes.set(hash, await readSource(part.source));
    }
    return decode(tree, (hash) => bytes.get(hash) as Uint8Array);
  };
  await migrated(adapter, file, value, file.inline);
  const outcome = new Map<string, "added" | "replaced" | "removed" | "kept">();
  const refused = await change(ctx, "import", async (local, done) => {
    const put: Records = new Map();
    for (const key of outcome.keys()) if (!done.has(key)) outcome.delete(key);
    for (const [key, { hash, tree }] of file.records) {
      if (!owned(adapter, key) || done.has(key)) continue;
      const mine = local.side.get(key);
      if (!mine) {
        put.set(key, await value(tree));
        outcome.set(key, "added");
      } else if (mine.hash !== hash) {
        const theirs = await value(tree);
        const here = local.values.get(key);
        let next: unknown = theirs;
        if (mode === "merge") {
          const merged = await mergeValues(adapter, key, undefined, here, theirs);
          if (merged !== undefined) next = merged;
          else if (newest(adapter, key, here, theirs) !== "remote") {
            outcome.set(key, "kept");
            continue;
          }
        }
        if ((await entryOf(next, new Map())).hash === mine.hash) {
          outcome.set(key, "kept");
          continue;
        }
        put.set(key, next);
        outcome.set(key, "replaced");
      }
    }
    const extra = (key: string) => !file.records.has(key) && !done.has(key);
    const remove = mode === "replace" ? [...local.side.keys()].filter(extra) : [];
    for (const key of remove) outcome.set(key, "removed");
    return { put, remove };
  });
  const result: ImportResult = { added: 0, replaced: 0, removed: 0, kept: 0 };
  for (const [key, how] of outcome) if (!refused.has(key)) result[how]++;
  return refused.size > 0 ? { ...result, refused: refused.size } : result;
}

export async function restoreCopy(ctx: LocalContext, id: string): Promise<void> {
  const { adapter, device } = ctx;
  const about = (await device.copies()).find((copy) => copy.id === id);
  const kept = await device.copy(id);
  if (!about || !kept) throw new KeepError("not-found");
  if (about.schema > adapter.schema) throw new KeepError("version", `schema ${about.schema}`);
  const records: Records = new Map();
  for (const [key, value] of kept)
    if (owned(adapter, key)) records.set(key, await today(adapter, key, value, about.schema));
  if (records.size === 0) throw new KeepError("version", "records this version does not keep");
  const refused = await change(ctx, "restore", async (local, done) => {
    const put: Records = new Map();
    for (const [key, value] of records)
      if (!done.has(key) && (await entryOf(value, new Map())).hash !== local.side.get(key)?.hash)
        put.set(key, value);
    return { put, remove: [] };
  });
  if (refused.size > 0) throw new KeepError("version", [...refused].join(", "));
}

/** Swaps a version that was set aside with the current one. */
export async function restoreAside(
  ctx: LocalContext & Pick<SyncContext, "remote" | "key" | "id" | "goOn">,
  asideId: string,
): Promise<void> {
  const { adapter, device, id } = ctx;
  const known = await device.get<Base>(baseKey(id));
  const file = await openBase(ctx, known);
  const item = file?.aside.find((a) => a.id === asideId);
  if (!file || !item) throw new KeepError("not-found");
  if (!owned(adapter, item.key))
    throw new KeepError("version", "a record this version does not keep");
  let value: unknown;
  try {
    const stored = await contents(ctx, file, new Map()).value(item.tree);
    value = await today(adapter, item.key, stored, item.schema);
  } catch (error) {
    throw error instanceof Missing ? new KeepError("not-found") : error;
  }
  const { key } = item;
  const swapped = randomHex(8);
  const waiting = async () => (await device.get<Pending>(pendingKey(id))) ?? { add: [], drop: [] };
  const refused = await change(ctx, "restore", async (local) => {
    const mine = local.side.get(key);
    if (mine) {
      const label = labelOf(adapter, key, local.values.get(key));
      const { tree } = mine;
      const pending = await waiting();
      pending.add = pending.add.filter((a) => a.item.id !== swapped);
      pending.add.push({
        item: { id: swapped, key, label, at: ctx.now(), schema: adapter.schema, tree },
        parts: sourcesOf(tree, (hash) => local.parts.get(hash)?.source),
        places: new Map(),
      });
      await device.set(pendingKey(id), pending);
    }
    return { put: new Map([[key, value]]), remove: [] };
  });
  if (refused.size > 0) {
    const pending = await waiting();
    pending.add = pending.add.filter((a) => a.item.id !== swapped);
    await device.set(pendingKey(id), pending);
    throw new KeepError("version", key);
  }
  // Only now that it is back in the app.
  await dismissAside(device, id, asideId);
}

export async function dismissAside(device: Device, id: string, asideId: string): Promise<void> {
  const pending = (await device.get<Pending>(pendingKey(id))) ?? { add: [], drop: [] };
  if (!pending.drop.includes(asideId)) pending.drop.push(asideId);
  await device.set(pendingKey(id), pending);
}
