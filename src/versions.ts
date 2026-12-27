import type { MainFile } from "./file.js";
import type { Side } from "./merge.js";

/**
 * Where each device has its own copy of the storage, two of them may write at once, and the program that joins the
 * copies keeps one of the two files. So each record says by itself which changes it holds: how many of each device's.
 * A version that holds all those of another comes after it; when neither does, both were changed apart. A record that
 * was deleted says it too: one that is not in a file is only taken for deleted when the file says so.
 */
export type Clock = Record<string, number>;

export interface Version {
  clock: Clock;
  /** When it was deleted. */
  at?: number;
}

/** What this device last held of a record: without a hash, it was deleted. */
export interface Mark extends Version {
  hash?: string;
}

export interface Marks {
  /** The name of this device in the clocks, and its last change. */
  me: string;
  last: number;
  records: Map<string, Mark>;
  /** Versions set aside that were put back or dismissed, and when they were set aside. */
  dropped: Map<string, number>;
}

/** What a file says of its records beside what they hold. */
export interface History {
  versions: Map<string, Clock>;
  deleted: Map<string, Required<Version>>;
  dropped: Map<string, number>;
}

/** Deletions a file remembers, and versions set aside that are no longer. Past that, the oldest are forgotten. */
const DELETED = 5_000;
const DROPPED = 1_000;
/** What a record holds and nobody can name: merged from no version with one that does not say the same. */
const UNKNOWN = "-";
/** The base of a record changed on both sides since a version that is not known, or no longer here. */
export const APART = "?";

export const covers = (a: Clock, b: Clock) =>
  Object.entries(b).every(([device, n]) => (a[device] ?? 0) >= n);
export const sameClock = (a: Clock | undefined, b: Clock | undefined) =>
  !!a && !!b && covers(a, b) && covers(b, a);
/** The changes that both hold: the clock of the version both went on from. */
export const shared = (a: Clock, b: Clock): Clock =>
  Object.fromEntries(
    Object.entries(a).flatMap(([device, n]) => {
      const both = Math.min(n, b[device] ?? 0);
      return both > 0 ? [[device, both]] : [];
    }),
  );
/** The clock of a record that may hold changes of another version too. */
export const unsure = (clock: Clock, name: string): Clock => ({ ...clock, [UNKNOWN + name]: 1 });
/** Whether one of the two may hold changes of the other that its clock does not name. */
export const isUnsure = (a: Clock, b: Clock) =>
  Object.keys({ ...a, ...b }).some((name) => name.startsWith(UNKNOWN) && a[name] !== b[name]);
const joined = (a: Clock, b: Clock): Clock => {
  const all = { ...a };
  for (const [device, n] of Object.entries(b)) all[device] = Math.max(n, all[device] ?? 0);
  return all;
};

/** The newest ones, the same on every device whatever the order they came in. */
function newest<T>(all: Map<string, T>, at: (item: T) => number, most: number): Map<string, T> {
  if (all.size <= most) return all;
  const sorted = [...all].sort(([a, x], [b, y]) => at(y) - at(x) || (a < b ? -1 : 1));
  return new Map(sorted.slice(0, most));
}

export interface Sides {
  marks: Marks;
  local: Side;
  theirs: MainFile | undefined;
  now: number;
  /** A name no device has. */
  name(): string;
}

/** Tells, record by record, which side comes after the other, and names what is made of both. */
export function versionsOf({ marks: before, local, theirs, now, name }: Sides) {
  const theirClock = (key: string): Clock => {
    const there = theirs?.records.get(key);
    if (!there) return theirs?.history?.deleted.get(key)?.clock ?? {};
    return theirs?.history?.versions.get(key) ?? unsure({}, there.hash.slice(0, 12));
  };
  const isEdited = (key: string) => before.records.get(key)?.hash !== local.get(key)?.hash;
  /** The browser's data was copied, or put back to what it was: another device counts under the same name. */
  const isTwin = () => {
    const { me, last } = before;
    const { versions = [], deleted = [] } = theirs?.history ?? {};
    for (const [, clock] of versions) if ((clock[me] ?? 0) > last) return true;
    for (const [, { clock }] of deleted) if ((clock[me] ?? 0) > last) return true;
    return [...before.records].some(
      ([key, { clock, hash }]) =>
        !isEdited(key) &&
        sameClock(clock, theirClock(key)) &&
        hash !== theirs?.records.get(key)?.hash,
    );
  };
  const twin = isTwin();
  const me = twin ? name() : before.me;
  let last = twin ? 0 : before.last;

  const edits = new Map<string, Mark>();
  /** What the app holds, or no longer does: a change of this device when it is not as it was left. */
  const mine = (key: string): Mark => {
    const mark = before.records.get(key);
    if (!isEdited(key)) return mark ?? { clock: {} };
    let edit = edits.get(key);
    if (!edit) {
      const hash = local.get(key)?.hash;
      edit = {
        clock: { ...mark?.clock, [me]: ++last },
        ...(hash === undefined ? { at: now } : { hash }),
      };
      edits.set(key, edit);
    }
    return edit;
  };

  /** What `merge` is told of a record: the side that did not change it, if there is one. */
  const baseOf = (key: string): string | undefined => {
    const [l, r] = [local.get(key)?.hash, theirs?.records.get(key)?.hash];
    const [here, there] = [mine(key), theirClock(key)];
    const isLater = covers(here.clock, there);
    const isOlder = covers(there, here.clock);
    // One that no file names any more was never deleted.
    if (l === undefined) return isLater && !isOlder ? r : undefined;
    if (r === undefined) return isOlder && !isLater ? l : undefined;
    if (isLater !== isOlder) return isLater ? r : l;
    const isNew = Object.keys(shared(here.clock, there)).length === 0;
    return isNew && !isUnsure(here.clock, there) ? undefined : APART;
  };

  const made = new Map<string, Mark>();
  /** The version that a record becomes, with this content, or none. */
  const stamp = (key: string, hash: string | undefined): Mark => {
    const at = `${hash ?? ""} ${key}`;
    const known = made.get(at);
    if (known) return known;
    const [l, r] = [local.get(key)?.hash, theirs?.records.get(key)?.hash];
    const [here, there] = [mine(key), theirClock(key)];
    const [isLater, isOlder] = [covers(here.clock, there), covers(there, here.clock)];
    const clock =
      hash === l && isLater && (l === r || !isOlder)
        ? here.clock
        : hash === r && isOlder && (l === r || !isLater)
          ? there
          : hash === l && hash === r
            ? joined(here.clock, there)
            : { ...joined(here.clock, there), [me]: ++last };
    const when = Math.max(here.at ?? 0, theirs?.history?.deleted.get(key)?.at ?? 0) || now;
    const mark: Mark = { clock, ...(hash === undefined ? { at: when } : { hash }) };
    made.set(at, mark);
    return mark;
  };

  return {
    baseOf,
    mine,
    theirs: theirClock,
    /** What both sides hold together, the same text on any device. */
    both(key: string): string {
      const clock = joined(mine(key).clock, theirClock(key));
      return JSON.stringify(Object.entries(clock).sort(([a], [b]) => (a < b ? -1 : 1)));
    },
    /** What a file that holds these records says of them. `held`: left alone on both sides. */
    history(
      records: Side,
      held: (key: string) => boolean,
      drop: ReadonlyMap<string, number>,
    ): History {
      const history = theirs?.history;
      const versions: History["versions"] = new Map();
      for (const [key, { hash }] of records) {
        const isLeft = held(key) && hash === theirs?.records.get(key)?.hash;
        versions.set(key, isLeft ? theirClock(key) : stamp(key, hash).clock);
      }
      const deleted: History["deleted"] = new Map();
      for (const key of new Set([
        ...(history?.deleted.keys() ?? []),
        ...(theirs?.records.keys() ?? []),
        ...before.records.keys(),
      ])) {
        if (records.has(key)) continue;
        const there = history?.deleted.get(key);
        if (!held(key)) {
          const { clock, at = now } = stamp(key, undefined);
          deleted.set(key, { clock, at });
        } else if (there) deleted.set(key, there);
      }
      return {
        versions,
        deleted: newest(deleted, ({ at }) => at, DELETED),
        dropped: newest(
          new Map([...before.dropped, ...(history?.dropped ?? []), ...drop]),
          (at) => at,
          DROPPED,
        ),
      };
    },
    /**
     * What this device holds once the app has these records, but those that are `waiting` for it to write them.
     * `held`: as it was. `gone`: given to the app, that does not show them.
     */
    marks(
      records: Side,
      { deleted, dropped }: History,
      is: {
        held(key: string): boolean;
        gone(key: string): boolean;
        waiting(key: string): boolean;
      },
    ): Marks {
      const next: Marks["records"] = new Map();
      for (const key of new Set([...before.records.keys(), ...local.keys(), ...records.keys()])) {
        const was = before.records.get(key);
        const hash = records.get(key)?.hash;
        const mark = is.gone(key)
          ? undefined
          : is.held(key)
            ? was
            : is.waiting(key)
              ? isEdited(key)
                ? mine(key)
                : was
              : hash !== undefined || deleted.has(key)
                ? stamp(key, hash)
                : undefined;
        if (mark) next.set(key, mark);
      }
      for (const [key, version] of deleted)
        if (!next.has(key) && !is.held(key)) next.set(key, version);
      return { me, last, records: next, dropped };
    },
  };
}
export type Versions = ReturnType<typeof versionsOf>;

export const sameHistory = (a: History, b: History | undefined): boolean =>
  !!b &&
  a.versions.size === b.versions.size &&
  a.deleted.size === b.deleted.size &&
  a.dropped.size === b.dropped.size &&
  [...a.versions].every(([key, clock]) => sameClock(clock, b.versions.get(key))) &&
  [...a.deleted].every(([key, { clock }]) => sameClock(clock, b.deleted.get(key)?.clock)) &&
  [...a.dropped].every(([id]) => b.dropped.has(id));
