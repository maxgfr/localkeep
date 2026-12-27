import { describe, expect, it } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { idbAdapter, joinAdapters, localStorageAdapter } from "../index.js";
import type { Env } from "../keep.js";
import { syncSwitch } from "../switch.js";
import type { Adapter, Keep, Records, SyncResult } from "../types.js";
import { device, KEY, locks, memoryAdapter, memoryStorage } from "./devices.js";
import { type FakeStorage, fakeGithub, fakeS3 } from "./fakes.js";

/**
 * Two devices whose app keeps its data in localStorage, in IndexedDB and in a store that trims what it is given. One of
 * them changes a few records, then the other one syncs while its user edits and deletes, its app refuses, cannot be read
 * for once or empties its localStorage, and its page closes, before or after any step. Few values: what the user types is
 * often what comes from the other device.
 *
 * What must be true whatever happens: a record the user did not touch is as the other device has it; what the user did
 * to one that had come lasts, a deletion included; of two versions at once, one is there and the other set aside; and
 * all devices end up the same.
 */

const PARTS = ["prefs", "tasks", "notes"] as const;
type Part = (typeof PARTS)[number];
const IDS = [0, 1, 2];
const TEXTS = ["a", "b", "c", " a "];
type Text = string | undefined;
const never = () => new Promise<never>(() => {});
const trim = (text: Text) => text?.trim();
const partOf = (key: string) => key.split(":")[0] as Part;

/** The same numbers for the same seed. */
const random = (seed: number) => {
  let state = seed * 2_654_435_769;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
};

interface App {
  name: string;
  read(): Promise<Map<string, string>>;
  /** What was there before. */
  write(key: string, text: Text): Promise<Text>;
  keep: Keep;
  /** The page opened again. */
  open(): void;
  dead: boolean;
  die(): void;
}

async function play(seed: number, s: FakeStorage) {
  const chance = random(seed);
  const pick = <T>(of: readonly T[]) => of[chance(of.length)] as T;
  const log: string[] = [];
  const order = [...PARTS].sort(() => chance(3) - 1);
  const nested = chance(3) === 0;
  /** The app does not tell where its notes are. */
  const loose = chance(3) === 0;
  const atRest =
    chance(3) === 0
      ? await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
          "encrypt",
          "decrypt",
        ])
      : undefined;

  // --- What happens during the sync of one device ---

  /** Steps from here to what happens next. */
  let next: number[] = [];
  let busy: App | undefined;
  let refusal: "refuses" | "fails" | undefined;
  /** The next reading of the app fails, once. */
  let unreadable = false;
  /** Those that one writing may touch, until localkeep writes down how it ended. */
  let writing: string[] | undefined;
  let act: (one: App, where: string) => Promise<void>;
  const waiting: Promise<void>[] = [];
  const event = (one: App, where: string): Promise<void> | undefined => {
    if (one !== busy) return undefined;
    next = next.map((n) => n - 1);
    if (!next.includes(0)) return undefined;
    const what = chance(10);
    if (what === 0) {
      log.push(`${one.name} closes ${where}`);
      one.die();
      return undefined;
    }
    if (what === 1) {
      refusal = pick(["refuses", "fails"] as const);
      return undefined;
    }
    if (what === 2) {
      unreadable = true;
      return undefined;
    }
    return act(one, where);
  };
  const step = async (one: App, where: string) => {
    if (one.dead) return never();
    await event(one, where);
    return one.dead ? never() : undefined;
  };

  /** What the user did since localkeep last read that part. */
  const recent = new Set<string>();

  const install = async (name: string): Promise<App> => {
    const storage = memoryStorage();
    const notes: Records = new Map();
    const factory = new IDBFactory();
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = factory.open("app", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("t", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result as unknown as IDBDatabase);
    });
    const own = memoryAdapter(notes, { atomic: true });
    const parts: Record<Part, Adapter> = {
      prefs: localStorageAdapter({ app: "tick", schema: 1, keys: { prefix: "" }, storage }),
      tasks: idbAdapter({ app: "tick", schema: 1, open: () => db, stores: ["t"] }),
      notes: {
        ...own,
        ...(loose ? { place: (key: string) => key } : {}),
        owns: () => true,
        async apply(changes) {
          if ((await own.apply(changes)) === false) return false;
          const long = [...changes.put].filter(([, v]) => v !== trim(v as string));
          for (const [key, value] of long) notes.set(key, trim(value as string));
          if (long.length > 0) changes.wrote?.();
          return long.length === 0;
        },
      },
    };
    const d = device(s.fetch);
    d.keep.close();
    let shared = locks();
    const app: App = {
      name,
      dead: false,
      die: () => {},
      keep: d.keep,
      async read() {
        const all = new Map<string, string>();
        for (const part of PARTS)
          for (const [key, value] of await parts[part].read())
            all.set(
              `${part}:${key}`,
              part === "tasks" ? (value as { text: string }).text : (value as string),
            );
        return all;
      },
      async write(key, text) {
        const id = key.slice(key.indexOf(":") + 1);
        if (partOf(key) === "prefs") {
          const was = storage.getItem(id) ?? undefined;
          if (text === undefined) storage.removeItem(id);
          else storage.setItem(id, text);
          return was;
        }
        if (partOf(key) === "notes") {
          const was = notes.get(id) as Text;
          if (text === undefined) notes.delete(id);
          else notes.set(id, text);
          return was;
        }
        return new Promise((resolve, reject) => {
          const tx = db.transaction("t", "readwrite");
          const store = tx.objectStore("t");
          const was = store.get(id.slice(2));
          if (text === undefined) store.delete(id.slice(2));
          else store.put({ id: id.slice(2), text });
          tx.oncomplete = () => resolve(was.result?.text);
          tx.onabort = () => reject(tx.error);
        });
      },
      open() {
        app.keep.close();
        let gone = false;
        let end = () => {};
        const died = new Promise<undefined>((resolve) => {
          end = () => resolve(undefined);
        });
        const page: App = Object.create(app, {
          dead: { get: () => gone },
          die: {
            value: () => {
              gone = true;
              app.dead = true;
              end();
            },
          },
        });
        app.dead = false;
        app.die = () => page.die();
        const on = async (where: string) => {
          if (gone) return never();
          await step(app, where);
          return gone ? never() : undefined;
        };
        const slow = (part: Part): Adapter => ({
          ...parts[part],
          async read() {
            await on(`before reading ${part}`);
            if (app === busy && unreadable) {
              unreadable = false;
              log.push(`${name} cannot read ${part}`);
              throw new DOMException("busy", "UnknownError");
            }
            const records = await parts[part].read();
            if (app === busy)
              for (const key of recent) if (partOf(key) === part) recent.delete(key);
            await on(`after reading ${part}`);
            return records;
          },
          async apply(changes) {
            const keys = [...changes.put.keys(), ...changes.remove];
            if (app === busy)
              writing =
                part === "notes" && loose
                  ? keys.map((key) => `${part}:${key}`)
                  : IDS.map((id) => keyOf(part, id));
            await on(`before writing ${part}`);
            const how = app === busy ? refusal : undefined;
            if (how) {
              refusal = undefined;
              log.push(`${name} ${how} in ${part}`);
              if (how === "refuses") return false;
              throw new DOMException("full", "QuotaExceededError");
            }
            const done = await parts[part].apply(changes);
            log.push(`${name} ${done === false ? "asks again for" : "wrote"} ${part} ${keys}`);
            await on(`after writing ${part}`);
            return done;
          },
        });
        const list = (names: readonly Part[]) =>
          Object.fromEntries(names.map((part) => [part, slow(part)]));
        const [first, ...rest] = order;
        const adapter = nested
          ? joinAdapters("tick", 1, {
              ...list([first as Part]),
              more: joinAdapters("tick", 1, list(rest)),
            })
          : joinAdapters("tick", 1, list(order));
        /** An ordinary transaction of localkeep: the user may act before it starts. */
        const indexedDB = {
          open(...args: [string, number]) {
            const request = d.factory.open(...args);
            request.addEventListener("success", () => {
              const own = request.result;
              const { transaction } = own;
              own.transaction = ((...args: Parameters<typeof transaction>) => {
                const work = gone ? undefined : event(app, `at a transaction of localkeep`);
                if (work) waiting.push(work);
                if (gone) throw new Error("closed");
                if (args[1] === "readwrite" && app === busy) writing = undefined;
                return transaction.apply(own, args);
              }) as typeof transaction;
            });
            return request;
          },
        } as unknown as IDBFactory;
        shared = locks();
        const held = shared;
        app.keep = d.open(
          { adapter, ...(atRest ? { atRest } : {}) },
          {
            indexedDB,
            locks: {
              request: ((name: string, options: LockOptions, run: (lock: unknown) => unknown) =>
                held?.request(name, options, async (lock) => {
                  if (gone) return undefined;
                  const work = Promise.resolve(run(lock));
                  work.catch(() => {});
                  return Promise.race([work, died]);
                })) as unknown as LockManager["request"],
            } as Env["locks"],
            async fetch(url, init) {
              await on(`before ${init?.method}`);
              const answer = await s.fetch(url, init);
              await on(`after ${init?.method}`);
              return answer;
            },
          },
        );
        closed = died;
      },
    };
    let closed: Promise<undefined> = never();
    ends.set(app, () => closed);
    app.open();
    return app;
  };
  const ends = new Map<App, () => Promise<undefined>>();

  const quiet = async (one: App): Promise<void> => {
    let result: SyncResult | undefined;
    if (chance(4) === 0) flags.clear();
    for (let n = 0; n < 8 && result?.status !== "done"; n++)
      result = await (result?.status === "question" ? one.keep.answer("remove") : one.keep.sync());
    if (result?.status !== "done") throw new Error(`${one.name}: ${JSON.stringify(result)}`);
    if (!isSetUp()) throw new Error(`${one.name} does not know that it is set up`);
  };
  const text = async (one: App) =>
    new Map([...(await one.read())].sort().map(([key, value]) => [key, trim(value) as string]));
  const keyOf = (part: Part, id: number) => (part === "tasks" ? `tasks:t/${id}` : `${part}:${id}`);

  // The localStorage of the page, where localkeep notes that it is set up.
  const flags = memoryStorage();
  const { isSetUp } = syncSwitch("tick", never);
  const given = globalThis.localStorage;
  Object.assign(globalThis, { localStorage: flags });
  try {
    const [one, two] = [await install("A"), await install("B")];
    // Never empty: a device that deleted everything is asked about it.
    await one.write("prefs:kept", "x");
    for (const part of PARTS)
      for (const id of IDS) if (chance(2)) await one.write(keyOf(part, id), pick(TEXTS));
    for (const app of [one, two]) {
      const done = await app.keep.configure(s.target, { key: KEY, auto: false });
      if (done.status !== "done") throw new Error(JSON.stringify(done));
    }
    for (const app of [one, two, one]) await quiet(app);

    for (let round = 0; round < 4; round++) {
      const [a, b] = chance(2) ? [one, two] : [two, one];
      if (!(await a.read()).has("prefs:kept"))
        for (const app of [a, a, b]) {
          await a.write("prefs:kept", "x");
          await quiet(app);
        }
      const before = await text(b);
      expect([...(await text(a))]).toEqual([...before]);
      log.push(`-- round ${round}: ${JSON.stringify(Object.fromEntries(before))}`);

      // --- One device changes some records, and syncs ---
      let deleted = 0;
      for (const part of PARTS)
        for (const id of IDS) {
          if (chance(2)) continue;
          const text = chance(3) === 0 && deleted++ < 2 ? undefined : pick(TEXTS);
          // A space more is no change here: one of the stores trims.
          if (trim(text) !== before.get(keyOf(part, id))) await a.write(keyOf(part, id), text);
        }
      await quiet(a);
      const sent = await text(a);
      log.push(`${a.name} sends ${JSON.stringify(Object.fromEntries(sent))}`);

      // --- The other one syncs, and its user goes on meanwhile ---
      const did = new Map<string, { last: Text; came: boolean; times: number }>();
      /** Those of which nothing can tell what the user meant: a page closed while they were being written. */
      const doubtful = new Set<string>();
      let left = 2;
      act = async (app, where) => {
        if (left === 2 && chance(12) === 0) {
          left = 0;
          flags.clear();
          log.push(`${app.name} empties its localStorage ${where}`);
          for (const id of IDS) await edit(app, keyOf("prefs", id), undefined, where);
          await app.write("prefs:kept", undefined);
          return;
        }
        const key = keyOf(pick(PARTS), pick(IDS));
        const wanted =
          chance(3) === 0 && left > 0
            ? undefined
            : chance(2) && sent.has(key)
              ? (sent.get(key) as string)
              : pick(TEXTS);
        if (wanted === undefined) left--;
        await edit(app, key, wanted, where);
      };
      const edit = async (app: App, key: string, wanted: Text, where: string) => {
        const was = trim((await app.read()).get(key));
        if (was === trim(wanted)) return;
        const found = trim(await app.write(key, wanted));
        const incoming = sent.get(key);
        const known = did.get(key);
        // What was there: the user's own, or what came.
        const came =
          incoming === before.get(key) || known?.came || (!known && found === incoming) || false;
        recent.add(key);
        did.set(key, { last: trim(wanted), came, times: (known?.times ?? 0) + 1 });
        log.push(`${app.name} ${wanted ?? "deletes"} ${key} (${found}) ${where}`);
      };
      recent.clear();
      writing = undefined;
      next = [...Array(1 + chance(4))].map(() => 1 + chance(chance(2) ? 25 : 90));
      for (let n = chance(3); n > 0; n--) await act(b, "before");
      busy = b;
      const result = await Promise.race([
        b.keep.sync(),
        (ends.get(b) as () => Promise<undefined>)(),
      ]);
      await Promise.all(waiting.splice(0));
      busy = undefined;
      refusal = undefined;
      unreadable = false;
      log.push(`${b.name}: ${b.dead ? "closed" : JSON.stringify(result)}`);
      if (b.dead || result?.status !== "done")
        for (let n = chance(3); n > 0; n--) await act(b, "once that has ended");
      if (b.dead) {
        const writes = writing as string[] | undefined;
        if (writes) {
          // The user's own change that is the same as one that comes tells, wrongly, that its place was written.
          const hand = [...recent].some(
            (key) => writes.includes(key) && did.get(key)?.last === sent.get(key),
          );
          for (const key of writes) if (hand || recent.has(key)) doubtful.add(key);
        }
        b.open();
      }
      for (const app of [b, a, b, a]) await quiet(app);

      // --- What must be true ---
      const [here, there] = [await text(a), await text(b)];
      expect([...here]).toEqual([...there]);
      const aside = [a, b].flatMap(({ keep }) => keep.state.aside.map(({ key }) => key));
      for (const part of PARTS)
        for (const id of IDS) {
          const key = keyOf(part, id);
          const [end, was, incoming] = [there.get(key), before.get(key), sent.get(key)];
          const mine = did.get(key);
          const say = (rule: string) =>
            new Error(`${key} was ${was}, came as ${incoming}, is ${end}: ${rule}`);
          if (doubtful.has(key)) {
            const kept = end !== undefined || aside.some((name) => name.endsWith(key));
            if (incoming !== undefined && !mine && !kept) throw say("lost");
            continue;
          }
          if (!mine) {
            if (end !== incoming) throw say("nobody touched it here");
            continue;
          }
          const { last, came, times } = mine;
          if (came) {
            if (end !== last) throw say(`the user made it ${last}`);
          } else {
            if (end !== last && end !== incoming) throw say(`neither that nor ${last}`);
            if (times > 1 || last === incoming) continue;
            if (end === undefined) throw say(`deleted, changed on the other side`);
            const both = last !== undefined && incoming !== undefined;
            const set = aside.some((name) => name.endsWith(key));
            if (both && !set) throw say(`of that and ${last}, one is not set aside`);
          }
        }
      // Looked at: the next round starts from none.
      for (const { id } of b.keep.state.aside) await b.keep.dismissAside(id);
      for (const app of [b, a]) await quiet(app);
    }
    const fresh = await install("C");
    const done = await fresh.keep.configure(s.target, { key: KEY, auto: false });
    expect(done.status).toBe("done");
    expect([...(await text(fresh))]).toEqual([...(await text(one))]);
    fresh.keep.close();
    one.keep.close();
    two.keep.close();
  } catch (error) {
    throw new Error(`seed ${seed}: ${String(error)}\n${log.join("\n")}`);
  } finally {
    Object.assign(globalThis, { localStorage: given });
  }
}

describe("a user who goes on while a sync writes in several places", () => {
  const RUNS = Number(process.env.LOCALKEEP_RUNS ?? 150);
  const FROM = Number(process.env.LOCALKEEP_SEED ?? 1);
  for (const [name, make] of [
    ["GitHub", fakeGithub],
    ["S3", fakeS3],
  ] as const)
    it(`loses nothing, and finds nothing back that was deleted (${name})`, async () => {
      for (let seed = FROM; seed < FROM + RUNS; seed++) await play(seed, make());
    }, 600_000);
});
