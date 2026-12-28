import { randomHex } from "./bytes.js";
import type { Asked, Config, Device, Meta, Plan, Settings, Setup } from "./device.js";
import { openDevice } from "./device.js";
import type { SyncContext } from "./engine.js";
import { asKeepError, KeepError, type KeepErrorCode } from "./errors.js";
import { isApp, keyId, parseKey } from "./names.js";
import type { Fetch } from "./remote.js";
import { noteSetUp } from "./switch.js";
import {
  backupId,
  nameOf,
  parseTarget,
  readSetupCode,
  targetId,
  writeSetupCode,
} from "./target.js";
import type {
  Keep,
  KeepFailure,
  KeepOptions,
  KeepState,
  SyncResult,
  TargetInput,
} from "./types.js";

/** How long after a change the data goes: one often follows another. */
const AFTER_CHANGE_MS = 10_000;
/** The least time between two automatic syncs, whichever tabs they start in. */
const GAP_MS = 60_000;
/** An automatic sync that failed for a passing reason tries again. */
const RETRY_MS = 5 * 60_000;
/** Settings not in use at most: each holds a key that may be nowhere else, so none is ever dropped to make room. */
const SETUPS = 20;
const PASSING: readonly KeepErrorCode[] = ["network", "cors", "busy", "server", "conflict"];

/** What a keep takes from the browser; the tests give their own. */
export interface Env {
  indexedDB: IDBFactory;
  locks?: Pick<LockManager, "request"> | undefined;
  channel?: ((name: string) => BroadcastChannel) | undefined;
  fetch?: Fetch;
  /** Keeps the folders that were chosen: only a browser can store them. */
  folders?: Pick<Device, "folder" | "folderId">;
  now(): number;
  rest(ms: number): Promise<void>;
  online(): boolean;
  later(run: () => void, ms: number): () => void;
}

const browser = (): Env => ({
  indexedDB: globalThis.indexedDB,
  locks: globalThis.navigator?.locks,
  channel:
    typeof BroadcastChannel === "function" ? (name) => new BroadcastChannel(name) : undefined,
  now: () => Date.now(),
  rest: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  online: () => globalThis.navigator?.onLine !== false,
  later: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
});

type Message =
  | { type: "applied"; keys: string[] }
  /** The settings or what the panel shows changed; with `forgot`, there is nothing left of either. */
  | { type: "state"; forgot?: boolean }
  /** Automatic syncs only, or those that were asked for too. */
  | { type: "stop"; all: boolean };

const OFF = {
  target: undefined,
  keyId: undefined,
  auto: false,
  last: undefined,
  question: undefined,
  skipped: [],
  aside: [],
} satisfies Partial<KeepState>;

/** Keeps an app's data. Off until `configure` or `useSetupCode` works once; make one per page. */
export function createKeep(options: KeepOptions, given: Partial<Env> = {}): Keep {
  const { adapter, onApplied, quiet = false } = options;
  const { app } = adapter;
  if (!isApp(app)) throw new KeepError("invalid", "adapter.app: lowercase letters, digits and -");
  if (!Number.isSafeInteger(adapter.schema) || adapter.schema < 0)
    throw new KeepError("invalid", "adapter.schema must be a whole number");

  const env: Env = { ...browser(), ...given };
  const device: Device = openDevice(app, env.indexedDB, options.atRest);
  const folders = env.folders ?? device;
  const listeners = new Set<(state: KeepState) => void>();
  let state: KeepState = {
    ready: false,
    syncing: false,
    error: undefined,
    copies: [],
    unfinished: undefined,
    setups: [],
    suspended: false,
    ...OFF,
  };
  /** The deletions the question shown is about. */
  let asking: Plan | undefined;
  let closed = false;
  /** Something changed here that no sync has taken yet. */
  let dirty = false;
  /** An automatic sync was due, and a setup that had not ended held it back. */
  let held = false;
  /** Set while an automatic sync is due. */
  let cancel: (() => void) | undefined;
  interface Run {
    /** Not by itself. */
    asked: boolean;
    setup?: boolean;
    ended?: Promise<unknown>;
  }
  /** What is under way in this tab. */
  const running = new Map<AbortController, Run>();
  let carrier: ReturnType<typeof import("./courier.js").courier> | undefined;

  const set = (patch: Partial<KeepState>) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener(state);
  };

  // --- Other tabs ---

  const channel = env.channel?.(`localkeep:${app}`);
  const tell = (message: Message) => channel?.postMessage(message);
  if (channel)
    channel.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data.type === "stop") stop(data.all);
      else if (data.type === "state") {
        if (data.forgot) set({ ready: false });
        void refresh();
      } else {
        void refresh();
        onApplied?.({ keys: data.keys, here: false });
      }
    };
  const applied = (keys: string[]) => {
    if (keys.length === 0) return;
    tell({ type: "applied", keys });
    onApplied?.({ keys, here: true });
  };

  const queues = new Map<string, Promise<unknown>>();
  /**
   * One at a time on this device, whichever tab asks; without Web Locks, in this tab: enough for what is done here on
   * demand, and no sync runs. `undefined` when it does not wait and another is running.
   */
  const locked = async <T>(name: string, wait: boolean, work: () => Promise<T>) => {
    if (env.locks)
      return env.locks.request(name, { ifAvailable: !wait }, async (lock) =>
        lock ? work() : undefined,
      ) as Promise<T | undefined>;
    const turn = (queues.get(name) ?? Promise.resolve()).then(work, work);
    queues.set(
      name,
      turn.catch(() => {}),
    );
    return turn;
  };
  /** Syncs, and whatever else must not run during one. */
  const alone = <T>(wait: boolean, work: () => Promise<T>) =>
    locked(`localkeep:${app}`, wait, async () => {
      // A page wrote them and closed before it said so.
      const untold = await device.get<string[]>("telling").catch(() => undefined);
      if (untold) {
        applied(untold);
        await device.set("telling", undefined);
      }
      return work();
    });
  /** A lock for the settings alone, held for the time of one writing, inside `alone` or not. */
  const settling = <T>(work: () => Promise<T>) => locked(`localkeep:${app}:settings`, true, work);
  /**
   * The only way the settings change: from what they are at that moment, so that no tab undoes what another has just
   * done.
   */
  const change = (edit: (now: Settings) => Settings) =>
    settling(async () => {
      const now = await device.settings();
      const next = edit(now);
      if (next !== now) await device.setSettings(next);
      noteSetUp(app, !!next.config || next.setups.length > 0);
    });
  const stop = (all: boolean) => {
    for (const [control, { asked }] of running) if (all || !asked) control.abort();
  };

  // --- What is shown ---

  /**
   * What a setup that did not end brought here must go to no other storage, in use or not, unless the user gives it up.
   */
  const isHeld = (setups: Setup[]) => setups.some((s) => s.applied);
  const named = ({ target }: Config) => ({
    kind: target.kind,
    name: nameOf(target),
    ...(target.kind === "disk" ? { id: target.id } : {}),
  });
  /** The settings that this tab shows. */
  let seen: Config | undefined;
  const show = async ({ config, setups }: Settings) => {
    const copies = await device.copies();
    const suspended = isHeld(setups);
    // The one that holds the others back first.
    const last = setups.find((s) => s.applied) ?? setups[0];
    const about = {
      copies,
      unfinished: last && { ...named(last), id: last.id, left: !!last.left },
      setups: setups.map(({ id }) => id),
      suspended,
    };
    if (!config) {
      seen = undefined;
      asking = undefined;
      return set({ ready: true, ...about, ...OFF });
    }
    const backup = await backupId(config.target, config.key);
    const [meta = {}, asked, id] = await Promise.all([
      device.get<Meta>(`meta:${backup}`),
      // In any tab, or by a page closed since.
      device.get<Asked>(`asked:${backup}`),
      keyId(config.key),
    ]);
    asking = asked?.plan;
    // Changed while it was being set up, or due while a setup held it back: nobody has scheduled that.
    if (config.auto && !cancel && (held ? !suspended : dirty && !state.auto)) {
      held = false;
      schedule(AFTER_CHANGE_MS);
    }
    seen = config;
    set({
      ready: true,
      ...about,
      target: named(config),
      keyId: id,
      auto: config.auto,
      question: asked?.question,
      // The same object while it is the same sync: who compares the two sees no change.
      last: meta.last?.getTime() === state.last?.getTime() ? state.last : meta.last,
      skipped: meta.skipped ?? [],
      aside: (meta.aside ?? []).map((a) => ({ ...a, at: new Date(a.at) })),
    });
  };
  let shown: Promise<void> = Promise.resolve();
  let unread = false;
  /** One after the other: what was read first must not be shown last. */
  const refresh = () => {
    shown = shown.then(async () => {
      if (closed) return;
      try {
        await show(await device.settings());
        if (unread) set({ error: undefined });
        unread = false;
      } catch (error) {
        // No database in this browser, or settings that it does not give back: nothing can be set up, nothing is lost.
        if (closed) return;
        unread = true;
        set({ ready: true, error: failureOf(asKeepError(error, "local")) });
      }
    });
    return shown;
  };
  const failureOf = ({ code, message }: KeepError): KeepFailure => ({ code, message });

  // --- One sync ---

  type Mode = "auto" | "asked" | "setup";
  const same = (a: Config, b: Config) =>
    a.key === b.key && targetId(a.target) === targetId(b.target);

  const contextFor = async (
    config: Config,
    control: AbortController,
    mode: Mode,
  ): Promise<SyncContext> => {
    const { LIMITS, openRemote } = await import("./remote.js");
    const { target } = config;
    const { kind } = target;
    if (!Object.hasOwn(LIMITS, kind)) throw new KeepError("kind", kind);
    const root = target.kind === "disk" ? await folders.folder(target.id) : undefined;
    if (root) await (await import("./disk.js")).letIn(root, mode !== "auto");
    const id = await backupId(config.target, config.key);
    // A folder of this device is no call: this page reaches it itself.
    const through = options.courier !== undefined && kind !== "disk";
    if (through && !carrier)
      carrier = (await import("./courier.js")).courier(options.courier as string | URL);
    return {
      adapter,
      device,
      remote:
        (through ? carrier?.remote(target, app, control.signal) : undefined) ??
        openRemote(target, app, {
          root,
          signal: control.signal,
          rest: env.rest,
          ...(env.fetch ? { fetch: env.fetch } : {}),
        }),
      key: config.key,
      id,
      limits: LIMITS[kind],
      copied: kind === "disk",
      now: env.now,
      rest: env.rest,
      onApplied: applied,
      signal: control.signal,
      // Stopped here, or turned off or changed in another tab: the data may have been erased since.
      goOn: async () => {
        if (!control.signal.aborted && mode !== "setup") {
          const { config: now } = await device.settings();
          if (!now || !same(now, config) || (mode === "auto" && !now.auto)) control.abort();
        }
        if (control.signal.aborted) throw new KeepError("stopped");
      },
    };
  };

  /** With these settings; the lock is held. */
  const once = async (
    config: Config & { id?: string },
    control: AbortController,
    mode: Mode,
    answer: SyncContext["answer"],
  ): Promise<SyncResult> => {
    const { runSync } = await import("./engine.js");
    const ctx = await contextFor(config, control, mode);
    const { id = "", ...rest } = config;
    let { checked } = config;
    const prepare = async () => {
      if (!checked) await ctx.remote.check();
      checked = true;
      if (mode !== "setup") return;
      // From here on something may be written with this key: it must outlive the page.
      await change(({ config: active, setups }) => {
        const others = setups.filter((s) => s.id !== id);
        if (others.length >= SETUPS) throw new KeepError("unfinished");
        const { applied = false } = setups.find((s) => s.id === id) ?? {};
        return { config: active, setups: [{ ...rest, id, checked, applied }, ...others] };
      });
    };
    /** Whether this setup had brought something before. */
    let brought = false;
    const applying = async () => {
      if (mode !== "setup") return;
      await change(({ config: active, setups }) => {
        brought = !!setups.find((s) => s.id === id)?.applied;
        // What the storage in use brings is where it belongs already.
        const applied = !active || !same(active, rest);
        return { config: active, setups: setups.map((s) => (s.id === id ? { ...s, applied } : s)) };
      });
    };
    const unapplied = async () => {
      if (mode !== "setup" || brought) return;
      await change((now) => ({
        ...now,
        setups: now.setups.map((s) => (s.id === id ? { ...s, applied: false } : s)),
      }));
    };
    const store = async () => {
      if (mode === "setup")
        await change(({ config: active, setups }) => {
          const others = setups.filter((s) => !same(s, rest));
          // A key that may open a backup somewhere goes only when the user forgets it.
          if (active && active.key !== rest.key && !others.some((s) => same(s, active)))
            others.unshift({ ...active, id: randomHex(8), left: true });
          const auto = active && active.turned !== rest.turned ? active.auto : rest.auto;
          return { config: { ...rest, auto, turned: active?.turned, checked }, setups: others };
        });
      // Whether there is something to write or not: the app may have emptied its localStorage since.
      else
        await change((now) =>
          checked !== config.checked && now.config && same(now.config, config)
            ? { ...now, config: { ...now.config, checked } }
            : now,
        );
    };
    const done = await runSync({
      ...ctx,
      prepare,
      applying,
      unapplied,
      ...(answer ? { answer } : {}),
    });
    if ("question" in done) {
      // The storage answered: it is remembered, so that the user's answer has somewhere to go.
      await store();
      return { status: "question", question: done.question };
    }
    await ctx.goOn();
    await store();
    return { status: "done", applied: done.applied.length, wrote: done.wrote };
  };

  /**
   * `which` gives the settings to try, one after the other as long as the key is not the file's. It is called once the
   * lock is held: what was true when the sync was asked may no longer be. The lock is asked for at once: what another tab
   * forgets or disconnects after that comes after. `undefined` when an automatic sync gave way to one already running.
   */
  const run = (
    mode: Mode,
    which: () => Promise<(Config & { id?: string })[]>,
    answer?: SyncContext["answer"],
  ): Promise<SyncResult | undefined> => {
    const control = new AbortController();
    const about: Run = { asked: mode !== "auto", setup: mode === "setup" };
    running.set(control, about);
    const ended = under(control, mode, which, answer);
    about.ended = ended;
    return ended;
  };
  const under = async (
    control: AbortController,
    mode: Mode,
    which: () => Promise<(Config & { id?: string })[]>,
    answer: SyncContext["answer"],
  ): Promise<SyncResult | undefined> => {
    set({ syncing: true });
    let changes = false;
    try {
      if (!env.locks) throw new KeepError("unsupported");
      const result = await alone(mode !== "auto", async (): Promise<SyncResult> => {
        await ready;
        if (control.signal.aborted) throw new KeepError("stopped");
        const tries = await which();
        // Whatever changes from here on, this sync may not take.
        changes = dirty;
        dirty = false;
        for (const [i, config] of tries.entries())
          try {
            return await once(config, control, mode, answer);
          } catch (error) {
            if (asKeepError(error).code !== "key" || i === tries.length - 1) throw error;
          }
        throw new KeepError("stopped");
      });
      if (!result) return undefined;
      // A question is an answer of the storage too.
      set({ error: undefined });
      return result;
    } catch (cause) {
      const error = failureOf(asKeepError(cause));
      dirty ||= changes;
      // What was typed or asked is wrong: nothing failed.
      if (error.code !== "stopped" && error.code !== "invalid") set({ error });
      return { status: "error", error };
    } finally {
      running.delete(control);
      await refresh();
      if (!closed) set({ syncing: running.size > 0 });
      tell({ type: "state" });
    }
  };

  // --- By itself ---

  const schedule = (ms: number) => {
    cancel?.();
    cancel = closed ? undefined : env.later(() => void auto(), ms);
  };
  const auto = async () => {
    cancel?.();
    cancel = undefined;
    if (closed) return;
    try {
      const { config, setups } = await device.settings();
      held = !!config?.auto && isHeld(setups);
      if (!config?.auto || held) return;
      // A folder of this device needs no network.
      if (config.target.kind !== "disk" && !env.online()) {
        // Due since the app opened: the return of the network alone would not start it.
        if (quiet) dirty = true;
        return;
      }
      const left = ((await device.get<number>("tried")) ?? 0) + GAP_MS - env.now();
      if (left > 0 && left <= GAP_MS) {
        if (!cancel) schedule(left);
        return;
      }
      const result = await run("auto", async () => {
        const config = await need(true);
        await device.set("tried", env.now());
        return [config];
      });
      if (result?.status === "done" || result?.status === "question") return;
      dirty = true;
      const code = result?.status === "error" ? result.error.code : undefined;
      // Another one was on its way, perhaps from before the change: this one goes after it.
      if (!code) schedule(AFTER_CHANGE_MS);
      else if (code === "unfinished") held = true;
      else if (PASSING.includes(code) && !cancel) schedule(RETRY_MS);
    } catch {
      // The brick's own database cannot be read: the next opening tries again.
    }
  };
  const changed = () => {
    if (closed) return;
    dirty = true;
    if (state.auto) schedule(AFTER_CHANGE_MS);
  };
  const page = globalThis.document as Document | undefined;
  const onVisibility = () => {
    if (dirty || (page?.visibilityState !== "hidden" && !quiet)) void auto();
  };
  const onOnline = () => {
    if (dirty || !quiet) void auto();
  };
  page?.addEventListener("visibilitychange", onVisibility);
  globalThis.addEventListener?.("online", onOnline);

  const ready = refresh();
  void ready.then(async () => {
    try {
      // Notes again that sync is set up here: the app may have emptied its localStorage.
      await change((now) => now);
      // The page closed while it was writing in the app: how far it had gone is told before the user changes anything.
      if ((await device.all("journal:")).length > 0)
        await alone(true, async () =>
          (await import("./engine.js")).settleAll({
            adapter,
            device,
            signal: new AbortController().signal,
          }),
        );
    } catch {
      // The next sync does it.
    }
    if (state.auto) void auto();
  });

  // --- What the app and the panel ask ---
  // Each asks for its lock at once, and reads nothing before it has it: tabs are served in the order they asked, so what
  // the user forgets or disconnects after asking for something else is not brought back by it.

  /** The settings in use; `toSync`: rejects when nothing may go to that storage for now. */
  const need = async (toSync = false): Promise<Config> => {
    const { config, setups } = await device.settings();
    if (!config) throw new KeepError("invalid", "sync is not set up");
    if (toSync && isHeld(setups)) throw new KeepError("unfinished");
    return config;
  };
  const failed = (cause: unknown): SyncResult => {
    const error = failureOf(asKeepError(cause));
    // What was typed or asked is wrong: nothing failed.
    if (error.code !== "invalid") set({ error });
    return { status: "error", error };
  };
  const asked = (answer?: SyncContext["answer"]) =>
    run(
      "asked",
      async () => {
        const config = await need(true);
        // Another tab may have moved to another storage: the user did not speak of that one.
        if (answer && answer.plan.target !== (await backupId(config.target, config.key)))
          throw new KeepError("conflict");
        return [config];
      },
      answer,
    ) as Promise<SyncResult>;
  /** A setup among these: the one that brought its records here, when there is one. */
  const setUp = (which: (now: Settings, turned: string | undefined) => Promise<Setup[]>) => {
    const before = device.settings().then(
      ({ config }) => config?.turned,
      () => undefined,
    );
    return run("setup", async () => {
      const now = await device.settings();
      const tries = await which(now, await before);
      const held = now.setups.filter((s) => s.applied);
      const open = tries.filter((c) => held.length === 0 || held.some((s) => same(s, c)));
      if (open.length === 0) throw new KeepError("unfinished");
      return open;
    }) as Promise<SyncResult>;
  };
  /** Read in turn too: nothing is given back once it was forgotten. */
  const inUse = () =>
    settling(async () => {
      await ready;
      return (await device.settings()).config;
    });
  /** Changes the app's data outside a sync, never during one. */
  const locally = async (
    work: (engine: typeof import("./engine.js"), control: AbortController) => Promise<void>,
  ) => {
    const control = new AbortController();
    running.set(control, { asked: true });
    try {
      await alone(true, async () => {
        await ready;
        const engine = await import("./engine.js");
        if (control.signal.aborted) throw new KeepError("stopped");
        await work(engine, control);
      });
    } catch (error) {
      throw asKeepError(error);
    } finally {
      running.delete(control);
      changed();
      await refresh();
      tell({ type: "state" });
    }
  };
  /** What an import or a restore needs. */
  const here = ({ signal }: AbortController) => ({
    adapter,
    device,
    now: env.now,
    onApplied: applied,
    signal,
  });
  const withoutAside = async (id: string, asideId: string) => {
    const meta = (await device.get<Meta>(`meta:${id}`)) ?? {};
    await device.set(`meta:${id}`, { ...meta, aside: meta.aside?.filter((a) => a.id !== asideId) });
  };

  const keep: Keep = {
    app,
    quiet,
    get state() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async configure(input: TargetInput, { key, auto: byItself = true } = {}) {
      try {
        const handle = "handle" in input ? input.handle : undefined;
        const { kind, folder } = input;
        const at = (id: string) => ({ kind, id, name: handle?.name, folder });
        const typed = parseTarget(handle ? at("?") : input);
        const given = key === undefined ? undefined : parseKey(key);
        if (key !== undefined && !given) throw new KeepError("invalid", "key");
        set({ error: undefined });
        return await setUp(async ({ config, setups }, turned) => {
          // Noted in its turn: nothing of it comes after the user has forgotten everything.
          const target = handle ? parseTarget(at(await folders.folderId(handle))) : typed;
          const known = [...(config ? [config] : []), ...setups];
          const there = known.filter((c) => targetId(c.target) === targetId(target));
          // Of several setups that did not end, the file may be the first one's. And a new storage takes the key of the
          // one before: what was left there can still be opened.
          const keys = given ? [given] : there.map((c) => c.key);
          if (keys.length === 0)
            keys.push(known[0]?.key ?? (await (await import("./seal.js")).newKey()));
          return [...new Set(keys)].map((key): Setup => {
            const started = setups.find((s) => there.includes(s) && s.key === key);
            const id = started?.id ?? randomHex(8);
            return { id, target, key, auto: byItself, turned, checked: false };
          });
        });
      } catch (error) {
        return failed(error);
      }
    },
    finishSetup(id) {
      set({ error: undefined });
      return setUp(async ({ setups }) => {
        const setup = setups.find((s) => s.id === id);
        if (!setup) throw new KeepError("invalid", "no setup to finish");
        const { target, key, auto, turned } = setup;
        return [{ id, target, key, auto, turned, checked: false }];
      });
    },
    async forgetSetup(id) {
      // Not while it runs: it may be about to end.
      await alone(true, () =>
        change((now) => ({ ...now, setups: now.setups.filter((s) => s.id !== id) })),
      );
      // What it stopped on goes with it.
      if (!state.target || state.suspended) set({ error: undefined });
      tell({ type: "state" });
      await refresh();
    },
    sync: () => asked(),
    changed,
    async setAuto(on) {
      if (!on) {
        cancel?.();
        stop(false);
      }
      await change((now) => {
        if (!now.config) throw new KeepError("invalid", "sync is not set up");
        return { ...now, config: { ...now.config, auto: on, turned: randomHex(8) } };
      });
      if (!on) tell({ type: "stop", all: false });
      tell({ type: "state" });
      await refresh();
      if (on) void auto();
    },
    async pause() {
      cancel?.();
      stop(true);
      tell({ type: "stop", all: true });
      await alone(true, () =>
        change((now) =>
          now.config
            ? { ...now, config: { ...now.config, auto: false, turned: randomHex(8) } }
            : now,
        ),
      );
      tell({ type: "state" });
      await refresh();
    },
    async answer(choice) {
      if (!asking || !state.question) return failed(new KeepError("invalid", "nothing was asked"));
      return asked({ choice, plan: asking });
    },
    async forget() {
      cancel?.();
      stop(true);
      tell({ type: "stop", all: true });
      await alone(true, () =>
        settling(async () => {
          await device.erase();
          noteSetUp(app, false);
        }),
      );
      tell({ type: "state", forgot: true });
      carrier?.close();
      carrier = undefined;
      set({ ready: false, error: undefined });
      await refresh();
    },
    async disconnect() {
      // The one shown when this was asked, not when its turn comes.
      const shown = seen ?? ready.then(() => seen);
      cancel?.();
      stop(true);
      tell({ type: "stop", all: true });
      try {
        await alone(true, async () => {
          const config = await shown;
          await change((now) => {
            if (!now.config) return now;
            // Another tab may have moved to another storage: the user did not speak of that one.
            if (!config || !same(now.config, config)) throw new KeepError("conflict");
            return { setups: now.setups };
          });
        });
        set({ error: undefined });
      } catch (error) {
        throw asKeepError(error);
      } finally {
        tell({ type: "state" });
        await refresh();
      }
      carrier?.close();
      carrier = undefined;
    },
    readTarget: async () => (await inUse())?.target,
    readKey: async () => (await inUse())?.key,
    async setupCode() {
      const config = await inUse();
      if (!config) throw new KeepError("invalid", "sync is not set up");
      return writeSetupCode(config.target, config.key);
    },
    async useSetupCode(code, handle) {
      try {
        const { target, key } = readSetupCode(code);
        if (target.kind !== "disk") return await keep.configure(target, { key });
        if (!handle) throw new KeepError("invalid", "handle");
        return await keep.configure({ kind: "disk", handle, folder: target.folder }, { key });
      } catch (error) {
        return failed(error);
      }
    },
    async exportFile({ passphrase } = {}) {
      const { exportBackup } = await import("./engine.js");
      return exportBackup(adapter, passphrase);
    },
    async importFile(file, given = {}) {
      let result = { added: 0, replaced: 0, removed: 0, kept: 0 };
      await locally(async (engine, control) => {
        result = await engine.importBackup(here(control), file, given);
      });
      return result;
    },
    restoreCopy: (id) => locally((engine, control) => engine.restoreCopy(here(control), id)),
    async restoreAside(id) {
      await locally(async (engine, control) => {
        const ctx = await contextFor(await need(), control, "setup");
        await engine.restoreAside(ctx, id);
        await withoutAside(ctx.id, id);
      });
    },
    async dismissAside(id) {
      await locally(async (engine) => {
        const { target, key } = await need();
        const backup = await backupId(target, key);
        await engine.dismissAside(device, backup, id);
        await withoutAside(backup, id);
      });
    },
    async close({ now = false } = {}) {
      for (const [control, { setup }] of running) if (now || !setup) control.abort();
      if (closed) return;
      closed = true;
      cancel?.();
      page?.removeEventListener("visibilitychange", onVisibility);
      globalThis.removeEventListener?.("online", onOnline);
      listeners.clear();
      // The app may close as soon as the data of a setup has come: its settings are stored after.
      await Promise.all([...running.values()].map(({ ended }) => ended));
      channel?.close();
      carrier?.close();
      device.close();
    },
  };
  return keep;
}
