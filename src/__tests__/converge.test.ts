import { describe, expect, it } from "bun:test";
import { joinAdapters } from "../adapters.js";
import { digest, hex } from "../bytes.js";
import { encode, hashOf, refsOf, type Tree } from "../codec.js";
import {
  type Base,
  type Config,
  type Meta,
  openDevice,
  type Pending,
  type Sent,
} from "../device.js";
import { LARGE, type MainFile, refsOfFile, unpackFile } from "../file.js";
import { keyId } from "../names.js";
import type { Fetch } from "../remote.js";
import { openFile, openPart } from "../seal.js";
import { backupId, parseTarget } from "../target.js";
import type { Adapter, Changes, Keep, Question, Records, SyncResult, Target } from "../types.js";
import {
  device,
  locks,
  memoryAdapter,
  now,
  pass,
  plain,
  rows,
  type TestDevice,
} from "./devices.js";
import { type FakeStorage, STORAGES } from "./fakes.js";

/**
 * Three devices of two tabs each, histories at random, and everything that can go wrong at any step: a lost answer, an
 * object that is not found or fails for a while, or is gone, a page that closes, a storage put back to an older
 * version, an app updated to keep one more store, an app that writes in one place and fails in the other, another
 * device or the user writing in the middle, two tabs that change the settings at the same time, a setup that stops
 * after it brought another storage's records, another key on the same storage, and back, questions left unanswered, an
 * older version put back, or a record deleted, right after a sync was cut short, settings forgotten in one tab while
 * another writes or uses them, a storage disconnected and connected again with a setup that did not end.
 */

/** A repeatable source of chance. */
function random(seed: number) {
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}
type Chance = ReturnType<typeof random>;
/** A source of its own: what one page draws does not depend on how fast the others go. */
const branch = (chance: Chance) => random(chance(2 ** 31));

const KEYS = 6;
const DAY = 86_400_000;
interface Value {
  id: number;
  at?: number;
  bin?: Uint8Array;
  more?: Uint8Array;
}
const idOf = (v: unknown) => (v as Value).id;
/** The record the app merges by adding what each device added: how many times each addition is in it. */
const isCounter = (key: string) => key.endsWith("k/0");
type Count = Record<string, number>;
const countOf = (v: unknown): Count => {
  const { file: _, ...count } = (v ?? {}) as Count & { file?: unknown };
  return count;
};
/** A large content the same record has, and each device may change. */
const fileOf = (v: unknown) => (v as { file?: Uint8Array } | undefined)?.file;

class Closed extends Error {
  override name = "AbortError";
}
interface Page {
  chance: Chance;
  dead: boolean;
  died: Promise<void>;
  die(): never;
  /** The main files it was given, the last one first: a request may still be on its way once its sync has failed. */
  reads: ({ file: MainFile; key: string; path: string } | undefined)[];
}
function page(chance: Chance): Page {
  let gone = () => {};
  const died = new Promise<void>((resolve) => {
    gone = resolve;
  });
  const p: Page = {
    chance,
    dead: false,
    died,
    reads: [],
    die() {
      p.dead = true;
      gone();
      throw new Closed("the page closed");
    },
  };
  return p;
}

/** What tabs of one device tell each other. */
function bus() {
  const all = new Set<{ onmessage: ((event: MessageEvent) => void) | null }>();
  return () => {
    const mine = {
      onmessage: null as ((event: MessageEvent) => void) | null,
      postMessage(data: unknown) {
        for (const other of all)
          if (other !== mine) queueMicrotask(() => other.onmessage?.({ data } as MessageEvent));
      },
      close: () => void all.delete(mine),
    };
    all.add(mine);
    return mine as unknown as BroadcastChannel;
  };
}

interface Tab {
  page: Page;
  keep: Keep;
  /** The records as this page shows them: what it read when it opened, and what it was told since. */
  screen: Map<string, unknown>;
  /** The user is putting an older version back. */
  restoring: "copy" | "aside" | undefined;
}
interface Device {
  d: TestDevice;
  chance: Chance;
  tabs: [Tab, Tab];
  locks: ReturnType<typeof locks>;
  channel: ReturnType<typeof bus>;
  /** This version of the app keeps `m/` too. */
  updated: boolean;
  /** Keys the user gave up, with a setup forgotten or a storage disconnected: nothing else makes a key go. */
  gone: Set<string>;
  /** Records that a setup brought from another storage than the one in use then. */
  brought: { from: string; id: number }[];
  /** The storage in use, when last looked at. */
  using: string;
  /** Deletions the user was asked about, and gave no answer to. */
  standing: { at: string; id: number; here: boolean; since: number }[];
  /** The user agreed to them just now. */
  agreed: boolean;
  /** What the last sync replaced in the app just before its page closed. */
  cut: Map<string, { value: unknown; before: number | undefined; after: number }>;
  /** The main file that it came from. */
  cutFrom: Page["reads"][number];
  /** What the user deleted during the last sync: right after its writing, it may pass for what the app does not take. */
  deleted: Set<string>;
}

async function play(seed: number, make: () => FakeStorage) {
  const chance = random(seed);
  const storage = make();
  const target = parseTarget(storage.target);
  const place = (n: number) => parseTarget({ ...target, folder: `elsewhere ${n}` } as Target);
  const FILE = `${target.folder}/tick.lk`;
  const dated = seed % 3 === 0;
  const joined = seed % 4 < 2;
  const outer = joined && seed % 8 < 4 ? "z:" : "";
  /** Erasing a device and putting a storage back both destroy copies: one or the other, so that the rest must do. */
  const erases = seed % 2 === 0;
  /** An app whose data is sealed on the device. */
  const atRest =
    seed % 7 < 2
      ? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
          "encrypt",
          "decrypt",
        ])
      : undefined;
  const log: string[] = [];
  let faults = false;
  let nested = false;
  let returned = false;
  let broken: string | undefined;
  let key = "";
  let made = 0;
  const devices: Device[] = [];
  const nameOf = (one: Device, tab?: Tab) =>
    `${devices.indexOf(one)}${tab && tab === one.tabs[1] ? "'" : ""}`;

  // --- What must never be lost ---

  let next = 0;
  let added = 0;
  /** Additions put back or taken away with an older version, or that came through another storage too: they may be there twice. */
  const again = new Set<string>();
  const authors = new Map<string, Device>();
  const written = new Map<number, Value>();
  const dates = new Map<number, number>();
  /** Replaced, deleted or dismissed by a user who saw it. */
  const settled = new Set<number>();
  const replacers = new Map<number, Set<Device>>();
  const drops = (one: Device, id: number) => {
    settled.add(id);
    replacers.set(id, (replacers.get(id) ?? new Set()).add(one));
  };
  /** Its user goes back to a version: it must last, unless another device's user replaced that one knowingly. */
  const goesBackTo = (one: Device, id: number) => {
    if ([...(replacers.get(id) ?? [])].every((other) => other === one)) settled.delete(id);
  };
  const write = (one: Device, at: string, value: unknown) => {
    if (value === undefined) {
      one.d.data.delete(at);
      one.deleted.add(at);
    } else one.d.data.set(at, structuredClone(value));
    for (const { screen } of one.tabs)
      if (value === undefined) screen.delete(at);
      else screen.set(at, value);
  };
  const keyAt = (store: string, n: number) =>
    joined ? `${outer}${n % 2 ? "y" : "x"}:${store}/${n}` : `${store}/${n}`;
  const add = (one: Device, chance: Chance) => {
    const at = keyAt("k", 0);
    const had = countOf(one.d.data.get(at));
    const file = chance(3)
      ? fileOf(one.d.data.get(at))
      : new Uint8Array(66_000).fill(++added, 0, 9);
    log.push(`${nameOf(one)} adds +${++added} to ${Object.keys(had)}, file ${file?.[0]}`);
    authors.set(`+${added}`, one);
    write(one, at, { ...had, [`+${added}`]: 1, ...(file ? { file } : {}) });
  };
  const edit = (one: Device, chance: Chance) => {
    const { data } = one.d;
    if (chance(6) === 0) return add(one, chance);
    if (chance(20) === 0) {
      log.push(`${nameOf(one)} deletes everything`);
      for (const [at, value] of [...data]) {
        if (isCounter(at)) continue;
        drops(one, idOf(value));
        write(one, at, undefined);
      }
      return;
    }
    const at = keyAt(one.updated && chance(3) === 0 ? "m" : "n", chance(KEYS));
    const had = data.get(at);
    if (had !== undefined) drops(one, idOf(had));
    if (had !== undefined && chance(3) === 0) {
      log.push(`${nameOf(one)} deletes ${at} (${idOf(had)})`);
      write(one, at, undefined);
      return;
    }
    const value: Value = { id: ++next, at: chance(1000) };
    // Some contents are shared, others are of one record only.
    const size = chance(9);
    if (size === 0) value.bin = new Uint8Array(66_000).fill(next % 3);
    if (size === 1) value.bin = new Uint8Array(66_000).fill(7).fill(next % 251, 0, 9);
    if (size === 2) value.bin = new Uint8Array(20).fill(next % 5);
    if (size === 3) {
      value.bin = new Uint8Array(66_000).fill(8).fill(next % 251, 0, 9);
      value.more = new Uint8Array(66_000).fill(chance(2) ? 9 : 10).fill(next % 251, 0, 9);
    }
    written.set(value.id, value);
    dates.set(value.id, now());
    log.push(
      `${nameOf(one)} writes ${at} = ${value.id}${value.bin ? ` (${value.bin.length})` : ""}`,
    );
    write(one, at, value);
  };

  /** Every key that ever was in the settings of a device. */
  const keys = new Set<string>();
  /** The same, by what the panel shows of them. */
  const named = new Map<string, string>();
  const inside = async (path: string, from = storage) =>
    unsealed(from.files.get(path)?.bytes, path);
  const unsealed = async (
    bytes: Uint8Array | undefined,
    path: string,
  ): Promise<{ file: MainFile; key: string } | undefined> => {
    if (!bytes) return undefined;
    for (const key of keys) {
      const packed = await openFile(key, "tick", bytes).catch(() => undefined);
      if (packed) return { file: await unpackFile(packed, 9), key };
    }
    throw new Error(`nobody has the key of ${path}`);
  };
  const readOf = async (path: string, from = storage): Promise<Page["reads"][number]> => {
    const found = await inside(path, from);
    return found && { ...found, path };
  };
  const tellAside = (path: string, before: MainFile | undefined, after: MainFile | undefined) => {
    for (const [from, to, what] of [
      [after, before, "sets aside"],
      [before, after, "no longer has"],
    ] as const)
      for (const { id, key, tree } of from?.aside ?? [])
        if (!to?.aside.some((item) => item.id === id))
          log.push(`  ${path} ${what} ${key} (${idOf(tree)}) as ${id}`);
  };
  const mains = () => [...storage.files.keys()].filter((path) => path.endsWith("/tick.lk"));
  /** What the storage holds under this name is this content. */
  const intact = async (path: string, key: string, hash: string, name: string) => {
    const sealed = storage.files.get(path.replace(/lk$/, `parts/${name}`))?.bytes;
    if (!sealed) return false;
    return hex(await digest(await openPart(key, "tick", hash, sealed))) === hash;
  };
  const wholeIds = async (path: string, which: "all" | "aside") => {
    const found = await inside(path);
    if (!found) return [];
    const { file, key } = found;
    const trees: Tree[] = file.aside.map((item) => item.tree);
    if (which === "all") for (const { tree } of file.records.values()) trees.push(tree);
    const ids: number[] = [];
    for (const tree of trees) {
      let whole = true;
      for (const hash of refsOf(tree)) {
        const part = file.parts.get(hash);
        whole &&= file.inline.has(hash) || (!!part && (await intact(path, key, hash, part.name)));
      }
      if (whole) ids.push(idOf(tree));
    }
    return ids;
  };
  const own = async <T>(one: Device, read: (d: ReturnType<typeof openDevice>) => Promise<T>) => {
    const own = openDevice("tick", one.d.factory, atRest);
    try {
      return await read(own);
    } finally {
      own.close();
    }
  };
  const PLACES = 4;
  const targets = [target, ...[...Array(PLACES).keys()].map(place)];
  /**
   * What a device shows as it last had it from the storage all share. It does not last there: once that storage has
   * another version, the device takes it. A device that goes to another storage and comes back brings what that one
   * put in the place of its record, which is set aside there only. When the user deletes that other storage by hand, no
   * lasting copy is left, even while a device that has not synced since still shows it.
   */
  const onlyShown = async (d: ReturnType<typeof openDevice>, at: string, value: unknown) => {
    const id = await backupId(target, key);
    const hash = await hashOf(await encode(value, new Map()));
    const log = (await inside(FILE))?.file.log;
    const taken = [await d.get<Base>(`base:${id}`), ...((await d.get<Sent[]>(`sent:${id}`)) ?? [])];
    return taken.some((v) => v && log?.includes(v.tip) && v.hashes.get(at) === hash);
  };
  /** Every value somewhere, on the storage or a device; `copies`: safety copies too, that do not last. */
  const everywhere = async (copies: boolean, without?: Device) => {
    const ids = new Set<number>();
    for (const path of mains()) for (const id of await wholeIds(path, "all")) ids.add(id);
    for (const one of devices) {
      if (one === without) continue;
      await own(one, async (d) => {
        for (const [at, value] of one.d.data)
          if (copies || !(await onlyShown(d, at, value))) ids.add(idOf(value));
        for (const t of targets)
          for (const key of keys) {
            const id = await backupId(t, key);
            for (const { item } of (await d.get<Pending>(`pending:${id}`))?.add ?? [])
              ids.add(idOf(item.tree));
            // Back on another storage that was put back, it sets aside again what it had seen there.
            const seen = t === target ? undefined : (await d.get<Base>(`base:${id}`))?.file;
            for (const { tree } of (await unsealed(seen, t.folder))?.file.aside ?? [])
              ids.add(idOf(tree));
          }
        for (const copy of copies ? await d.copies() : [])
          for (const value of (await d.copy(copy.id))?.values() ?? []) ids.add(idOf(value));
      });
    }
    return ids;
  };

  /** What its user destroyed knowingly. */
  const destroyed = (before: Iterable<number>, after: ReadonlySet<number>) => {
    const ids = [...before].filter((id) => !after.has(id));
    for (const id of ids) settled.add(id);
    log.push(`  nothing has ${ids} any more`);
  };

  const waitingElsewhere = (one: Device) =>
    own(one, async (d) => {
      const ids: number[] = [];
      for (const t of targets.slice(1))
        for (const key of keys)
          for (const { item } of (await d.get<Pending>(`pending:${await backupId(t, key)}`))?.add ??
            [])
            ids.push(idOf(item.tree));
      return ids;
    });

  // --- A backup that a device wrote can be opened with a key it still shows ---

  /** Who wrote each version of a main file, and its key. */
  const writers = new Map<string, { one: Device; key: string }>();
  const keysOf = async (one: Device): Promise<Config[]> => {
    const { config, setups } = await own(one, (d) => d.settings());
    const using = config ? await backupId(config.target, config.key) : "";
    // Disconnected, what a setup brought still belongs to its storage only.
    if (using && using !== one.using) one.brought = [];
    one.using = using || one.using;
    const all = [...(config ? [config] : []), ...setups];
    for (const { key } of all) {
      keys.add(key);
      named.set(await keyId(key), key);
    }
    return all;
  };
  const wrote = async (one: Device, path: string, had: Set<number>) => {
    const held = await keysOf(one);
    const { bytes, version } = storage.files.get(path) as { bytes: Uint8Array; version: string };
    for (const { key } of held)
      if (await openFile(key, "tick", bytes).catch(() => undefined)) {
        writers.set(version, { one, key });
        one.gone.delete(key);
        await isolated(one, path, key, had);
        return;
      }
    broken ??= `${nameOf(one)} wrote ${path} with a key it does not hold`;
  };
  /** No storage, in use or not, is ever given what a setup that did not end brought from another. */
  const isolated = async (one: Device, path: string, key: string, had: Set<number>) => {
    const { setups } = await own(one, (d) => d.settings());
    const isThis = (c: Config) => c.key === key && path.startsWith(`${c.target.folder}/`);
    const waiting = await Promise.all(
      setups.filter((s) => !isThis(s)).map((s) => backupId(s.target, s.key)),
    );
    const there = new Set(await wholeIds(path, "all"));
    for (const { from, id } of one.brought)
      if (waiting.includes(from) && there.has(id) && !had.has(id))
        broken ??= `${nameOf(one)} gave ${path} the record ${id} of ${from}`;
  };
  const guard = async () => {
    for (const path of mains()) {
      const by = writers.get(storage.files.get(path)?.version ?? "");
      if (!by || !devices.includes(by.one) || by.one.gone.has(by.key)) continue;
      if (!(await keysOf(by.one)).some((c) => c.key === by.key))
        broken ??= `${nameOf(by.one)} wrote ${path} and no longer has its key`;
    }
    if (broken) throw new Error(broken);
  };

  // --- What goes wrong ---

  const versions: Map<string, { bytes: Uint8Array; version: string }>[] = [new Map()];
  const snapshot = () => versions.push(new Map(storage.files));
  /**
   * A large content that was set aside is on the storage only. When the storage itself destroys it, and no device's data
   * holds it either, nobody can bring it back; anything small, or in use somewhere, must come back.
   */
  const destroying = async (destroy: () => void) => {
    const whole = async () => {
      const ids = new Set<number>();
      for (const path of mains()) for (const id of await wholeIds(path, "all")) ids.add(id);
      return ids;
    };
    const before = await whole();
    destroy();
    const after = await whole();
    const used = new Set(devices.flatMap((one) => [...one.d.data.values()].map(idOf)));
    for (const id of before)
      if ((written.get(id)?.bin?.length ?? 0) > LARGE && !after.has(id) && !used.has(id))
        settled.add(id);
  };
  const putBack = (chance: Chance) => {
    // Often to one of the last: others then write past the versions a device remembers.
    const old = versions[versions.length - 1 - chance(chance(2) ? versions.length : 9)];
    if (!old) return;
    returned = true;
    log.push(`the storage is put back to version ${versions.indexOf(old)}`);
    storage.files.clear();
    for (const [path, file] of old) storage.files.set(path, file);
  };
  const lose = (chance: Chance) => {
    const parts = [...storage.files.keys()].filter((path) => path.includes(".parts/"));
    for (let n = chance(3) ? chance(3) : parts.length; n >= 0; n--) {
      const [path] = parts.splice(chance(parts.length || 1), 1);
      if (!path) return;
      returned = true;
      log.push(`the storage loses ${path.slice(-20)}`);
      storage.files.delete(path);
    }
  };
  /** Before and after everything a page does: it may close there, or something else happen. */
  const step = async (one: Device, tab: Page, what: string) => {
    const { chance } = tab;
    if (tab.dead) throw new Closed();
    if (!faults) return;
    if (chance(60) === 0) {
      log.push(`${nameOf(one)} closes: ${what}`);
      tab.die();
    }
    if (chance(25) === 0) edit(one, chance);
    if (!erases && chance(150) === 0) await destroying(() => putBack(chance));
    if (!erases && chance(300) === 0) await destroying(() => lose(chance));
    if (!nested && chance(25) === 0) {
      nested = true;
      const other = devices[(devices.indexOf(one) + 1) % 3];
      if (other && other !== one) await settle(other);
      nested = false;
    }
  };
  /** Requests on their way, for syncs that ended without them too. */
  let busy = 0;
  const fetchOf = (one: Device, tab: Page): Fetch => {
    const fetch = answerOf(one, tab);
    return async (url, init) => {
      busy++;
      return fetch(url, init).finally(() => {
        busy--;
      });
    };
  };
  const answerOf =
    (one: Device, tab: Page): Fetch =>
    async (url, init) => {
      const { chance } = tab;
      const { method, path } = storage.about(url, init);
      const what = `${method} ${path.slice(-24)}`;
      await step(one, tab, `before ${what}`);
      if (faults && chance(25) === 0) {
        const status = [404, 500, 503][chance(3)] as number;
        log.push(`${nameOf(one)} gets ${status} for ${what}`);
        return new Response("{}", { status });
      }
      const file = mains().find((main) => path.endsWith(`/${main}`));
      if (method === "GET" && file && file !== FILE) {
        const had = countOf(one.d.data.get(keyAt("k", 0)));
        const tree = (await inside(file))?.file.records.get(keyAt("k", 0))?.tree;
        for (const id of Object.keys(countOf(tree)))
          if (!had[id] || authors.get(id) !== one) again.add(id);
      }
      const before = storage.files.size;
      if (faults && method === "GET" && file && chance(12) === 0) {
        // Right after a writing, or much later, some storages still give what was there before, or nothing.
        const past = make();
        const older = versions[versions.length - 1 - chance(chance(2) ? 3 : 12)];
        if (chance(3)) past.files = new Map(older ?? storage.files);
        const answer = await past.fetch(url, init);
        tab.reads.unshift(await readOf(file, past));
        log.push(`${nameOf(one)} gets an older ${file}`);
        return answer;
      }
      const was = method === "PUT" && file ? await readOf(file) : undefined;
      const had = new Set(method === "PUT" && file ? await wholeIds(file, "all") : []);
      const answer = await storage.fetch(url, init);
      if (method === "PUT") {
        snapshot();
        const main = mains().find((main) => path.endsWith(`/${main}`));
        if (main && answer.ok) {
          await wrote(one, main, had);
          tellAside(main, was?.file, (await inside(main))?.file);
        }
        if (was?.path === FILE && was.key === key && answer.ok) {
          const { records } = ((await inside(FILE)) as { file: MainFile }).file;
          const removed = [...was.file.records].filter(([at]) => !records.has(at));
          await agreedTo(one, false, new Map(removed.map(([at, { tree }]) => [at, idOf(tree)])));
        }
      }
      if (method === "GET" && file) tab.reads.unshift(await readOf(file));
      log.push(`  ${nameOf(one)} did ${what}${storage.files.size === before ? "" : " *"}`);
      if (faults && chance(25) === 0) {
        log.push(`${nameOf(one)} loses the answer of ${what}`);
        throw new TypeError("lost");
      }
      await step(one, tab, `after ${what}`);
      return answer;
    };
  /** What the other tab does at any moment of what this one is doing. */
  let meanwhile: (() => void) | undefined;
  /** Every transaction of localkeep's own database is a step. */
  const databaseOf = (one: Device, tab: Page) =>
    ({
      open(name: string, version: number) {
        if (tab.dead) throw new Closed();
        const request = one.d.factory.open(name, version);
        request.addEventListener("success", () => {
          const db = request.result;
          const { transaction } = db;
          db.transaction = ((...args: Parameters<typeof transaction>) => {
            if (tab.dead) throw new Closed();
            meanwhile?.();
            if (faults && args[1] === "readwrite" && tab.chance(60) === 0) {
              log.push(`${nameOf(one)} closes: before writing in its database`);
              tab.die();
            }
            return transaction.apply(db, args);
          }) as typeof transaction;
        });
        return request;
      },
    }) as unknown as IDBFactory;
  /** The locks of a page that closes are free again at once. */
  const locksOf = (one: Device, tab: Page) => ({
    request: ((name: string, options: LockOptions, run: (lock: unknown) => Promise<unknown>) =>
      one.locks?.request(name, options, async (lock) => {
        if (tab.dead) return undefined;
        const work = run(lock);
        work.catch(() => {});
        return Promise.race([work, tab.died]);
      })) as unknown as LockManager["request"],
  });

  const same = (a?: Uint8Array, b?: Uint8Array) => a?.length === b?.length && a?.[0] === b?.[0];
  /** What both started from is said unknown: it must be. */
  const unfounded = async (one: Device, tab: Page, at: string) => {
    const [read] = tab.reads;
    const target = targets.find((t) => read?.path.startsWith(`${t.folder}/`));
    if (!read || !target) return undefined;
    const id = await backupId(target, read.key);
    const base = await own(one, (d) => d.get<Base>(`base:${id}`));
    const hash = base?.hashes.get(at);
    if (
      base &&
      hash &&
      hash !== "?" &&
      tab.reads.slice(0, 3).every((r) => r?.file.log.includes(base.tip))
    )
      broken ??= `${nameOf(one)} merges ${at} as if it had no version in common`;
    return undefined;
  };
  /** Nothing the user was asked about goes before the answer, unless a sync came to its end since. */
  const agreedTo = async (one: Device, here: boolean, removed: Map<string, number>) => {
    const waiting = one.standing.filter((s) => s.here === here && removed.get(s.at) === s.id);
    if (waiting.length === 0 || one.agreed) return;
    const id = await backupId(target, key);
    const last = (await own(one, (d) => d.get<Meta>(`meta:${id}`)))?.last?.getTime() ?? 0;
    for (const { at, since } of waiting)
      if (last <= since)
        broken ??= `${nameOf(one)} deletes ${at} ${here ? "here" : "there"} without an answer`;
  };
  const askedAbout = async (one: Device, { here, there, labels }: Question) => {
    const { config } = await own(one, (d) => d.settings());
    if (config?.key !== key || config.target.folder !== target.folder) return;
    const records = here > 0 ? undefined : (await inside(FILE))?.file.records;
    const since = now();
    for (const at of labels) {
      // Not there any more: its user has just deleted it.
      const shown = here > 0 ? one.d.data.get(at) : records?.get(at)?.tree;
      const id = shown === undefined ? undefined : idOf(shown);
      if (id !== undefined) one.standing.push({ at, id, here: here > 0, since });
    }
    log.push(
      `${nameOf(one)} is asked, and does not answer: ${labels} (${here} here, ${there} there)`,
    );
  };
  /** What a setup is about to bring from another storage than the one in use. */
  const noted = async (one: Device, { page, restoring }: Tab, ids: number[]) => {
    const [read] = page.reads;
    const { config } = await own(one, (d) => d.settings());
    const target = targets.find((t) => read?.path.startsWith(`${t.folder}/`));
    if (!read || !target || restoring) return;
    const from = await backupId(target, read.key);
    if (config && from === (await backupId(config.target, config.key))) return;
    const had = new Set([...one.d.data.values()].map(idOf));
    for (const id of ids) if (id !== undefined && !had.has(id)) one.brought.push({ from, id });
  };

  /** The app's data, in one place or in two that are written one after the other. */
  const appOf = (one: Device, tab: Tab): Adapter => {
    const { data } = one.d;
    const { page } = tab;
    const { chance } = page;
    const part = (prefix: string): Adapter => {
      const all = memoryAdapter(data);
      const keyed = (records: Records) =>
        new Map([...records].map(([at, value]) => [prefix + at, value]));
      return {
        app: "tick",
        schema: 1,
        atomic: seed % 5 !== 0,
        ...(one.updated ? {} : { owns: (at: string) => !at.startsWith("m/") }),
        ...(dated ? { date: (_: string, v: unknown) => (v as Value).at } : {}),
        merge(at, base, l, r) {
          if (!isCounter(at)) return undefined;
          if (!base) return unfounded(one, page, prefix + at);
          const [was, mine, theirs] = [countOf(base), countOf(l), countOf(r)];
          const all: Count = {};
          for (const id of Object.keys({ ...mine, ...theirs })) {
            const n = (mine[id] ?? 0) + (theirs[id] ?? 0) - (was[id] ?? 0);
            if (n > 0) all[id] = n;
            // Once a storage was put back, what devices had exchanged before is there without the file saying so.
            if (n > 1 && erases && !again.has(id)) {
              broken ??= `${nameOf(one, tab)} adds ${id} twice`;
              log.push(`${broken}: ${JSON.stringify([was, mine, theirs])}`);
            }
          }
          const file = same(fileOf(base), fileOf(l)) ? fileOf(r) : fileOf(l);
          return { ...all, ...(file ? { file } : {}) };
        },
        async read() {
          await step(one, page, "before reading the app");
          const mine = [...(await all.read())].filter(([at]) => at.startsWith(prefix));
          return new Map(mine.map(([at, value]) => [at.slice(prefix.length), value]));
        },
        async apply({ put, remove, expected, wrote: tell }: Changes) {
          if (page.dead) throw new Closed();
          if (faults && chance(12) === 0) {
            log.push(`${nameOf(one, tab)} cannot write in ${prefix || "the app"}`);
            if (chance(2)) return false;
            throw new DOMException("full", "QuotaExceededError");
          }
          const changes = {
            put: keyed(put),
            remove: remove.map((at) => prefix + at),
            expected: keyed(expected),
          };
          await noted(one, tab, [...changes.put.values()].map(idOf));
          if (!tab.restoring && page.reads[0]?.path === FILE && page.reads[0].key === key)
            await agreedTo(
              one,
              true,
              new Map(
                changes.remove.flatMap((at) => (data.has(at) ? [[at, idOf(data.get(at))]] : [])),
              ),
            );
          if (page.dead) throw new Closed();
          const back = one.cut;
          one.cut = new Map();
          const mine = new Map([...changes.put.keys()].map((at) => [at, data.get(at)]));
          const before = countOf(data.get(keyAt("k", 0)));
          const replaced = [...changes.put.keys()]
            .filter((at) => data.has(at))
            .map((at) => data.get(at));
          // A non-atomic app compares nothing itself, and nobody writes between the comparison and this.
          const done = all.apply(changes);
          // The user chose the older versions.
          if (tab.restoring === "copy" && done !== false) {
            for (const value of replaced) settled.add(idOf(value));
            // And those must last, even when it is what the sync that was cut short had found.
            for (const at of changes.put.keys())
              if (back.get(at)?.before === idOf(data.get(at))) goesBackTo(one, idOf(data.get(at)));
          }
          // One that this takes away may be brought again by each of the others that still have it.
          if (tab.restoring) {
            const after = countOf(data.get(keyAt("k", 0)));
            for (const id of Object.keys({ ...before, ...after }))
              if (!before[id] !== !after[id]) again.add(id);
          }
          if (done !== false) {
            if (faults && chance(12) === 0) {
              log.push(`${nameOf(one, tab)} closes: just after writing in the app`);
              for (const [at, value] of mine)
                if (!isCounter(at) && !tab.restoring)
                  one.cut.set(at, {
                    value,
                    before: (value as Value | undefined)?.id,
                    after: idOf(data.get(at)),
                  });
              one.cutFrom = page.reads[0];
              page.die();
              // The user goes on from what was written, which no one has noted yet.
              if (chance(2)) add(one, chance);
            }
            if (faults && chance(12) === 0) {
              log.push(`${nameOf(one, tab)} wrote ${[...mine.keys()]}, and wants another pass`);
              tell?.();
              if (chance(2)) add(one, chance);
              for (let n = chance(3); n > 0; n--) edit(one, chance);
              return false;
            }
            await step(one, page, "after writing in the app");
          }
          return done;
        },
      };
    };
    if (!joined) return part("");
    const both = joinAdapters("tick", 1, { x: part(`${outer}x:`), y: part(`${outer}y:`) });
    return outer ? joinAdapters("tick", 1, { z: both }) : both;
  };
  /** Opens the app in a tab. */
  const open = (one: Device, i: 0 | 1) => {
    one.tabs[i]?.keep.close();
    const own = page(branch(one.tabs[i]?.page.chance ?? one.chance));
    const tab: Tab = {
      page: own,
      keep: undefined as unknown as Keep,
      screen: new Map(one.d.data),
      restoring: undefined,
    };
    tab.keep = one.d.open(
      {
        ...(atRest ? { atRest } : {}),
        adapter: appOf(one, tab),
        onApplied({ keys, here }) {
          log.push(`${nameOf(one, tab)} shows ${keys}${here ? "" : " (the other tab)"}`);
          for (const at of keys)
            if (one.d.data.has(at)) tab.screen.set(at, one.d.data.get(at));
            else tab.screen.delete(at);
        },
      },
      {
        indexedDB: databaseOf(one, own),
        fetch: fetchOf(one, own),
        locks: locksOf(one, own),
        channel: one.channel,
        // Never twice the same: what came to its end after a question is told by its date.
        now: () => {
          pass(1);
          return now();
        },
      },
    );
    one.tabs[i] = tab;
    return tab;
  };
  const install = (updated: boolean): Device => {
    const d = device(storage.fetch);
    d.keep.close();
    return {
      d,
      chance: branch(chance),
      updated,
      tabs: [] as unknown as [Tab, Tab],
      locks: locks(),
      channel: bus(),
      gone: new Set(),
      brought: [],
      using: "",
      standing: [],
      agreed: false,
      cut: new Map(),
      cutFrom: undefined,
      deleted: new Set(),
    };
  };
  const start = (one: Device) => {
    open(one, 0);
    open(one, 1);
  };
  /** Runs something in a tab; undefined when it closed meanwhile, and the app is open again. */
  const act = async <T>(
    one: Device,
    work: (keep: Keep, tab: Tab) => Promise<T>,
    i: 0 | 1 = 0,
  ): Promise<T | undefined> => {
    const tab = one.tabs[i].page.dead ? open(one, i) : one.tabs[i];
    const { chance } = tab.page;
    one.deleted.clear();
    const result = await Promise.race([
      work(tab.keep, tab).catch((error) => {
        if (tab.page.dead) return undefined;
        throw error;
      }),
      tab.page.died.then(() => undefined),
    ]);
    if (!tab.page.dead) {
      one.cut = new Map();
      return result;
    }
    if (faults && one.cut.size > 1 && chance(2)) {
      if (one.tabs[i] === tab) open(one, i);
      await undo(one, i);
      return undefined;
    }
    // The user goes on in the app before it syncs again.
    if (faults) for (let n = chance(4); n > 0; n--) edit(one, chance);
    if (one.tabs[i] === tab) open(one, i);
    // Or finds that it was better before, whatever it did since to the rest.
    if (one.cut.size > 0 && chance(2)) await copyBack(one);
    return undefined;
  };
  /**
   * The user deletes one of the records that the sync had just written, or puts it back as it was, before localkeep looks
   * again. Another one written with it is still there and tells that it was: what the user did is not undone.
   */
  const undo = async (one: Device, i: 0 | 1) => {
    const { data } = one.d;
    const { chance } = one.tabs[i].page;
    const read = one.cutFrom;
    const { config } = await own(one, (d) => d.settings());
    const there = (await inside(FILE))?.file;
    const placeOf = (at: string) => at.slice(0, at.lastIndexOf(":") + 1);
    if (
      seed % 5 === 0 ||
      read?.path !== FILE ||
      read.key !== key ||
      config?.key !== key ||
      config.target.folder !== target.folder ||
      !there?.log.includes(read.file.log[0] ?? "")
    )
      return;
    const intact = [...one.cut].filter(([at, { after }]) => {
      const tree = there.records.get(at)?.tree;
      return (
        !one.deleted.has(at) &&
        data.has(at) &&
        idOf(data.get(at)) === after &&
        tree &&
        idOf(tree) === after
      );
    });
    // A new one only tells for deleted with another new one: a changed one may be the user's own same change.
    const [found] = intact.filter(([at, { before }]) =>
      intact.some(
        ([other, { before: was }]) =>
          other !== at &&
          placeOf(other) === placeOf(at) &&
          (before !== undefined || was === undefined),
      ),
    );
    if (!found) return;
    const [at, { value, before, after }] = found;
    const back = value !== undefined && chance(2) === 0;
    log.push(`${nameOf(one)} ${back ? "puts back" : "deletes"} ${at} (${after}) at once`);
    settled.add(after);
    if (back && before !== undefined) goesBackTo(one, before);
    write(one, at, back ? value : undefined);
    one.cut = new Map();
    const kept = faults;
    faults = false;
    const result = await settle(one, "remove", i);
    faults = kept;
    if (result?.status === "done" && data.has(at) && idOf(data.get(at)) === after)
      broken ??= `${nameOf(one)} is given ${at} (${after}) again`;
  };
  const copyBack = async (one: Device) => {
    while (!one.tabs[0].keep.state.ready) await Bun.sleep(0);
    const [copy] = one.tabs[0].keep.state.copies;
    log.push(`${nameOf(one)} puts a safety copy back`);
    if (copy) await restore(one, "copy", (keep) => keep.restoreCopy(copy.id));
  };
  const restore = (one: Device, what: "copy" | "aside", work: (keep: Keep) => Promise<void>) =>
    act(one, async (keep, tab) => {
      // A device that another one waits for may be at it already.
      while (tab.restoring && !tab.page.dead) await Bun.sleep(0);
      tab.restoring = what;
      await work(keep).catch(() => {});
      tab.restoring = undefined;
    });
  const settle = async (one: Device, answer?: "keep" | "remove", i: 0 | 1 = 0) => {
    const { chance } = one.tabs[i].page;
    let result = await act(one, (keep) => keep.sync(), i);
    for (let n = 0; result?.status === "question" && n < 5; n++) {
      if (!answer && chance(2)) {
        await askedAbout(one, result.question);
        break;
      }
      const choice = answer ?? (chance(2) ? "keep" : "remove");
      log.push(`${nameOf(one)} is asked ${JSON.stringify(result.question)}: ${choice}`);
      one.agreed = choice === "remove";
      // Either tab shows the question.
      const from = !answer && chance(3) === 0 ? 1 - i : i;
      result = await act(one, (keep) => keep.answer(choice), from as 0 | 1);
      one.agreed = false;
    }
    if (result?.status === "done") one.standing = [];
    log.push(`${nameOf(one, one.tabs[i])} syncs: ${JSON.stringify(result)}`);
    return result;
  };
  /** Comes to the storage all share, whatever the settings are. */
  const connect = async (one: Device) => {
    let result: SyncResult | undefined;
    const before = faults;
    for (let i = 0; i < 40 && result?.status !== "done"; i++) {
      // At one fault in so many steps, a long setup would never end.
      if (i > 20) faults = false;
      // The first device makes the key; whatever stopped it, it goes on with the same one.
      result = await act(one, async (keep) => {
        const first = await keep.configure(target, { ...(key ? { key } : {}), auto: false });
        if (first.status !== "error") one.brought = [];
        return first.status === "question" ? keep.answer("keep") : first;
      });
      log.push(`${nameOf(one)} is set up: ${JSON.stringify(result)}`);
      if (result?.status === "error" && result.error.code === "unfinished") {
        const { setups } = await own(one, (d) => d.settings());
        const setup = setups.find((s) => s.applied) ?? setups[0];
        if (setup) one.gone.add(setup.key);
        await act(one, (keep) => keep.forgetSetup(setup?.id ?? ""));
      }
    }
    faults = before;
    expect(result?.status).toBe("done");
    // Never two keys for one file.
    for (let i = 0; i < 50 && !key; i++) key = (await act(one, (keep) => keep.readKey())) ?? "";
  };

  /** Gives a key up: a sync in the other tab may write with it once more before. */
  const without = async (one: Device, key: string | undefined, work: () => Promise<unknown>) => {
    if (key) one.gone.add(key);
    const kept = await work();
    if (key && !kept) one.gone.add(key);
    return kept;
  };
  /** Two tabs of a device at the same moment, one of them at least with the settings. */
  const together = async (one: Device) => {
    const before = await own(one, (d) => d.settings());
    type Op = [name: string, run: (i: 0 | 1) => Promise<unknown>];
    const setup = (i: 0 | 1, given?: string) =>
      act(
        one,
        async (keep, { page: { chance } }) => {
          const where = place(chance(PLACES));
          const auto = chance(2) === 0;
          const first = await keep.configure(where, { ...(given ? { key: given } : {}), auto });
          if (first.status !== "error") one.brought = [];
          return first.status === "question" ? keep.answer("keep") : first;
        },
        i,
      );
    const auto: Op = [
      "setAuto",
      (i) => act(one, (keep, { page }) => keep.setAuto(page.chance(2) === 0).catch(() => {}), i),
    ];
    const settings: Op[] = [
      auto,
      ["pause", (i) => act(one, (keep) => keep.pause(), i)],
      ["setup", (i) => setup(i)],
      [
        "setup with a key",
        (i) => {
          const { chance } = one.tabs[i].page;
          const given = `${String.fromCharCode(66 + (made++ % 20)).repeat(41)}${chance(2) ? "a" : "b"}A`;
          return setup(i, given);
        },
      ],
      [
        "save again",
        (i) =>
          act(
            one,
            async (keep) => {
              const { config } = before;
              if (!config) return undefined;
              const done = await keep.configure(config.target, { key: config.key, auto: false });
              const id = await backupId(config.target, config.key);
              if (done.status !== "error") one.brought = one.brought.filter((b) => b.from !== id);
              return done;
            },
            i,
          ),
      ],
      [
        "finish",
        (i) =>
          act(
            one,
            async (keep) => {
              const done = await keep.finishSetup(before.setups[0]?.id ?? "");
              if (done.status !== "error") one.brought = [];
              return done;
            },
            i,
          ),
      ],
      [
        "forget",
        (i) => {
          const [setup] = before.setups;
          return without(one, setup?.key, () =>
            act(one, (keep) => keep.forgetSetup(setup?.id ?? ""), i),
          );
        },
      ],
      [
        "disconnect",
        (i) => {
          return act(
            one,
            async (keep) => {
              while (!keep.state.ready) await Bun.sleep(0);
              // The one this tab shows, whatever the other has just done.
              const { keyId: id = "" } = keep.state;
              return without(one, named.get(id), () => keep.disconnect().catch(() => "refused"));
            },
            i,
          );
        },
      ],
    ];
    // The only one that waits for no other: more often.
    const others: Op[] = [...settings, auto, auto, ["sync", (i) => settle(one, undefined, i)]];
    const [a, b] = [settings[chance(settings.length)] as Op, others[chance(others.length)] as Op];
    log.push(`${nameOf(one)} at once: ${a[0]} and ${b[0]}`);
    let left = chance(12);
    const second = new Promise((resolve) => {
      meanwhile = () => {
        if (left-- > 0) return;
        meanwhile = undefined;
        resolve(b[1](1));
      };
    });
    const first = await a[1](0);
    left = 0;
    meanwhile?.();
    const done = [first, await second];
    log.push(`${nameOf(one)} at once: ${JSON.stringify(done)}`);
    await guard();
  };

  /** A setup that stopped after it brought its records here holds back every other storage, once disconnected too. */
  const heldBack = async (one: Device) => {
    const { setups } = await own(one, (d) => d.settings());
    const held = setups.find((s) => s.applied);
    if (!held) return;
    log.push(`${nameOf(one)} disconnects, and goes elsewhere before the end of ${held.id}`);
    const { config } = await own(one, (d) => d.settings());
    if (
      config &&
      !(await without(one, config.key, () =>
        act(one, (keep) =>
          keep.disconnect().then(
            () => true,
            () => false,
          ),
        ),
      ))
    )
      return;
    const others = targets.filter((t) => t.folder !== held.target.folder);
    const other = others[chance(others.length)] as Target;
    const done = await act(one, (keep) => keep.configure(other, { auto: false }));
    log.push(`${nameOf(one)} goes elsewhere: ${JSON.stringify(done)}`);
    if (done && done.status !== "error")
      broken ??= `${nameOf(one)} goes to ${other.folder} before the end of ${held.id}`;
    await guard();
  };

  /** One tab forgets everything while the other is writing something: nothing of it comes back. */
  const forgotten = async (one: Device) => {
    log.push(`${nameOf(one)} forgets everything`);
    const [all, lasting] = [await everywhere(true), await everywhere(false)];
    // As when it is erased.
    for (const id of await waitingElsewhere(one)) settled.add(id);
    while (busy > 0 || nested) await Bun.sleep(0);
    // One more, that did not end.
    const id = "f0f0f0f0";
    await own(one, async (d) => {
      const { config, setups } = await d.settings();
      const more = { id, target: place(0), key: `${"Z".repeat(42)}A`, auto: true, checked: true };
      await d.setSettings({ ...(config ? { config } : {}), setups: [...setups, more] });
    });
    for (const { key } of await keysOf(one)) one.gone.add(key);
    const auto = chance(2) === 0;
    const others: ((keep: Keep) => Promise<unknown>)[] = [
      (keep) => keep.setAuto(auto).catch(() => {}),
      (keep) => keep.pause().catch(() => {}),
      (keep) => keep.disconnect().catch(() => {}),
      (keep) => keep.sync(),
      (keep) => keep.forgetSetup("none"),
      (keep) => keep.finishSetup(id),
      (keep) => keep.finishSetup(id),
    ];
    const before = faults;
    faults = false;
    for (const { keep } of one.tabs) while (!keep.state.ready) await Bun.sleep(0);
    const work = others[chance(others.length)] as (typeof others)[number];
    let over = false;
    const other = act(
      one,
      async (keep) => {
        while (!over) await work(keep);
      },
      1,
    );
    for (let n = chance(12); n > 0; n--) await Bun.sleep(0);
    await act(one, (keep) => keep.forget());
    over = true;
    await other;
    faults = before;
    expect(await own(one, (d) => d.settings())).toEqual({ setups: [] });
    Object.assign(one, { brought: [], standing: [], cut: new Map(), using: "" });
    // Its safety copies, and what was still to be set aside, go too: the user was told.
    for (const [had, copies] of [
      [all, true],
      [lasting, false],
    ] as const) {
      destroyed(had, await everywhere(copies));
    }
    await connect(one);
  };

  /** The user deletes a backup on the storage itself. */
  const byHand = async (folder: string) => {
    const before = await everywhere(false);
    log.push(`${folder} is deleted by hand`);
    for (const path of [...storage.files.keys()])
      if (path.startsWith(`${folder}/`)) storage.files.delete(path);
    destroyed(before, await everywhere(false));
  };
  const putAside = async (one: Device) => {
    const [item] = one.tabs[0].keep.state.aside;
    log.push(`${nameOf(one)} puts ${item?.key} back, set aside as ${item?.id}`);
    if (item) await restore(one, "aside", (keep) => keep.restoreAside(item.id));
  };
  /**
   * The storage all share is emptied, given another key, then put back: neither key's backup may get anything of what
   * waited for the other.
   */
  const rekey = async (one: Device) => {
    log.push(`${nameOf(one)} takes another key, and comes back`);
    const before = faults;
    faults = false;
    while (busy > 0 || nested) await Bun.sleep(0);
    const files = new Map(storage.files);
    const { length } = versions;
    await putAside(one);
    edit(one, chance);
    storage.files.clear();
    const other = `${String.fromCharCode(66 + (made++ % 20)).repeat(41)}cA`;
    const done = await act(one, (keep) => keep.configure(target, { key: other, auto: false }));
    expect(done?.status).toBe("done");
    const { file } = (await inside(FILE)) as { file: MainFile };
    expect(file.aside.map(({ key }) => key)).toEqual([]);
    expect([...file.records.keys()].sort()).toEqual(
      [...one.d.data.keys()].filter((at) => one.updated || !/(^|:)m\//.test(at)).sort(),
    );
    edit(one, chance);
    storage.files.clear();
    for (const [path, kept] of files) storage.files.set(path, kept);
    versions.length = length;
    faults = before;
    await connect(one);
    faults = false;
    // Finished some day the storage has nothing, it would give the file that key again.
    const { setups } = await own(one, (d) => d.settings());
    for (const setup of setups) {
      if (setup.key !== other) continue;
      one.gone.add(other);
      await act(one, (keep) => keep.forgetSetup(setup.id));
    }
    faults = before;
  };

  // --- The story ---

  const story = async () => {
    for (let i = 0; i < 3; i++) {
      const one = install(i === 0);
      devices.push(one);
      start(one);
      for (let n = chance(4); n > 0; n--) edit(one, chance);
      faults = true;
      nested = i < 2;
      await connect(one);
    }
    nested = false;
    for (let turn = 0; turn < 45; turn++) {
      pass(chance(12) === 0 ? 31 * DAY : 1000);
      const one = devices[chance(3)] as Device;
      const what = chance(44);
      if (what < 18) edit(one, chance);
      else if (what < 34) await settle(one, undefined, chance(4) === 0 ? 1 : 0);
      else if (what === 34 && !one.updated) {
        log.push(`${nameOf(one)} is updated`);
        one.updated = true;
        start(one);
      } else if (what === 35) {
        await putAside(one);
      } else if (what === 36) {
        await copyBack(one);
      } else if ((what === 37 || what === 39) && !erases) {
        await destroying(() => putBack(chance));
        // One that knows no later version goes on alone.
        for (let n = chance(5); n > 0; n--) {
          edit(one, chance);
          await settle(one);
        }
      } else if (what === 38 && erases && chance(2)) {
        await forgotten(one);
      } else if (what === 38 && erases) {
        log.push(`${nameOf(one)} is erased`);
        for (const copies of [true, false])
          destroyed(await everywhere(copies), await everywhere(copies, one));
        // What another storage's records took the place of here, before it had got it: for the storage all share, that
        // was the user's own change, and the devices that still show it will take it.
        for (const v of await waitingElsewhere(one)) settled.add(v);
        for (const { keep } of one.tabs) keep.close();
        const fresh = install(one.updated);
        devices[devices.indexOf(one)] = fresh;
        start(fresh);
        await connect(fresh);
      } else if (what > 39) {
        // Settings that move, then back to the storage the three share.
        if (chance(4) === 0) await rekey(one);
        for (let n = chance(4); n >= 0; n--) {
          if (chance(2)) edit(one, chance);
          await together(one);
          if (chance(2)) await heldBack(one);
          if (chance(6) === 0) await byHand(place(chance(PLACES)).folder);
        }
        await connect(one);
      }
      await guard();
    }
    if (!erases && chance(2)) await destroying(() => lose(chance));
    log.push("--- nothing fails any more ---");
    faults = false;
    for (const one of devices) {
      if (!one.updated || one.tabs.some((tab) => tab.page.dead)) {
        one.updated = true;
        start(one);
      }
      await connect(one);
    }
    const [a, b, c] = devices as [Device, Device, Device];
    const round = async () => {
      for (const one of devices) expect((await settle(one, "keep"))?.status).toBe("done");
    };
    for (let i = 0; i < 3; i++) await round();
    // A new device reads everything: it says what the storage lacks, and those that have it send it again.
    const fresh = install(true);
    devices.push(fresh);
    start(fresh);
    await connect(fresh);
    // Once is enough, however many contents a record has.
    await round();

    const unread = new Set<string>();
    for (const one of devices)
      for (const skipped of one.tabs[0].keep.state.skipped) {
        // The storage lost its content, and nobody has it any more: its author replaced it since. A device may still
        // have the version before.
        expect([skipped.reason, returned]).toEqual(["missing", true]);
        unread.add(skipped.key);
      }
    const read = (one: Device) =>
      Object.fromEntries(Object.entries(plain(one.d.data)).filter(([at]) => !unread.has(at)));
    for (const one of [b, c, fresh]) expect(read(one)).toEqual(read(a));
    for (const [at, value] of a.d.data)
      if (!isCounter(at)) expect(value).toEqual(written.get(idOf(value)) as Value);
    for (const one of devices) {
      expect(await one.tabs[0].keep.sync()).toMatchObject({
        status: "done",
        applied: 0,
        wrote: false,
      });
      expect(one.tabs.map(({ keep }) => keep.state.question)).toEqual([undefined, undefined]);
      // Every tab shows what the app holds: what it does not know of, it would write over.
      await Bun.sleep(0);
      for (const tab of one.tabs)
        expect([nameOf(one, tab), plain(tab.screen)]).toEqual([
          nameOf(one, tab),
          plain(one.d.data),
        ]);
    }
    const there = await everywhere(true);
    const lasting = await everywhere(false);
    const { file } = (await inside(FILE)) as { file: MainFile };
    // Beyond a hundred, those set aside for three months go.
    const old = (v: number) => file.aside.length >= 100 && now() - (dates.get(v) ?? 0) >= 90 * DAY;
    const lost = [...written].filter(([v, { bin }]) => {
      if (settled.has(v) || old(v)) return false;
      // What the storage lost before the last device replaced it, nobody knew: a safety copy may be all there is.
      return !(bin && bin.length > LARGE ? there : lasting).has(v);
    });
    expect(lost.map(([v, { bin }]) => [v, bin?.length ?? 0])).toEqual([]);

    const lacking = new Set<string>();
    for (const hash of refsOfFile(file)) {
      if (file.inline.has(hash)) continue;
      const name = file.parts.get(hash)?.name ?? "";
      if (await intact(FILE, key, hash, name)) {
        expect(file.wanted.has(hash)).toBe(false);
        continue;
      }
      // A storage put back while a sync was writing on it, or that lost it. Only of a version set aside: any other is
      // sent again, and what it was is still on a device, unless its user deleted it (above).
      log.push(`not on the storage: ${name}`);
      expect(returned).toBe(true);
      for (const [at, { tree }] of file.records)
        if (refsOf(tree).has(hash)) {
          expect(unread).toContain(at);
          lacking.add(at);
          expect(there.has(idOf(tree)) || settled.has(idOf(tree))).toBe(true);
        }
    }
    expect(lacking).toEqual(unread);
    if (atRest)
      for (const { d } of devices)
        for (const [, name, value] of await rows(d))
          expect([
            /^(at-rest|[0-9a-f.]+)$/.test(name),
            Object.keys(value as object).sort(),
          ]).toEqual([true, ["data", "iv"]]);
    await guard();
    return file.aside.length;
  };
  try {
    return await story();
  } catch (error) {
    throw new Error(`seed ${seed}: ${String(error)}\n${log.join("\n")}`);
  } finally {
    for (const one of devices) for (const tab of one.tabs) tab.keep.close();
  }
}

describe("three devices at random, with everything that can go wrong", () => {
  const RUNS = Number(process.env.LOCALKEEP_RUNS ?? 40);
  const FROM = Number(process.env.LOCALKEEP_SEED ?? 1);
  for (const [name, make] of STORAGES)
    it(`converge and lose nothing through ${name}`, async () => {
      let conflicts = 0;
      for (let seed = FROM; seed < FROM + RUNS; seed++) conflicts += await play(seed, () => make());
      // The runs do meet conflicts.
      if (RUNS >= 20) expect(conflicts).toBeGreaterThan(RUNS / 2);
    }, 600_000);
});
