import { afterEach, describe, expect, it } from "bun:test";
import { openDevice } from "../device.js";
import type { Env } from "../keep.js";
import { createKeep } from "../keep.js";
import type { Keep } from "../types.js";
import { device, KEY, locks, memoryAdapter, pass, plain } from "./devices.js";
import { fakeGithub } from "./fakes.js";

/** Timers that run when told. */
function timers() {
  const waiting = new Set<{ run: () => void; ms: number }>();
  return {
    later: (run: () => void, ms: number) => {
      const timer = { run, ms };
      waiting.add(timer);
      return () => waiting.delete(timer);
    },
    delays: () => [...waiting].map((t) => t.ms),
    fire() {
      const all = [...waiting];
      waiting.clear();
      for (const t of all) {
        pass(t.ms);
        t.run();
      }
    },
  };
}

const until = async (test: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("never happened");
};
const idle = (keep: Keep) => until(() => keep.state.ready && !keep.state.syncing);
const open: Keep[] = [];
afterEach(() => {
  for (const keep of open.splice(0)) keep.close();
});

it("the last sync is one object as long as it is the same one", async () => {
  const s = fakeGithub();
  const d = device(s.fetch);
  open.push(d.keep);
  await d.keep.configure(s.target, { auto: false });
  const { last } = d.keep.state;
  expect(last).toBeDefined();
  await d.keep.setAuto(true);
  s.before = () => new Response("{}", { status: 503 });
  await d.keep.sync();
  expect(d.keep.state.last).toBe(last);
  delete s.before;
  pass(1_000);
  await d.keep.sync();
  expect(d.keep.state.last).not.toBe(last);
});

describe("automatic syncs", () => {
  const start = async (env: Partial<Env> = {}) => {
    const s = fakeGithub();
    const t = timers();
    const shared = { locks: locks(), channel: (name: string) => new BroadcastChannel(name) };
    const d = device(s.fetch, {}, { ...shared, ...env });
    d.keep.close();
    const keep = d.open({}, { later: t.later });
    open.push(keep);
    expect(await keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    const writes = () => s.calls.filter((c) => c.method === "PUT").length;
    return { s, t, d, keep, writes };
  };

  it("go a while after the last of several changes, and at most once a minute", async () => {
    const { t, d, keep, writes } = await start();
    expect(writes()).toBe(1);
    d.data.set("n/1", 1);
    keep.changed();
    keep.changed();
    expect(t.delays()).toEqual([10_000]);
    t.fire();
    await until(() => writes() === 2);
    await idle(keep);
    d.data.set("n/2", 1);
    keep.changed();
    pass(1_000);
    t.fire();
    // 11 seconds after the last one: the rest of the minute is waited for.
    await until(() => t.delays().length === 1);
    expect(t.delays()).toEqual([49_000]);
    expect(writes()).toBe(2);
    t.fire();
    await until(() => writes() === 3);
  });

  it("start with the app, and take what another device wrote", async () => {
    const { s, d, keep } = await start();
    const other = device(s.fetch);
    other.data.set("n/9", "there");
    await other.keep.configure(s.target, { key: KEY });
    keep.close();
    pass(120_000);
    open.push(d.open());
    await until(() => d.data.has("n/9"));
  });

  it("not when turned off, offline, nor in a tab while another one syncs", async () => {
    let online = false;
    const { s, t, d, keep, writes } = await start({ online: () => online });
    d.data.set("n/1", 1);
    keep.changed();
    t.fire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes()).toBe(1);
    online = true;
    await keep.setAuto(false);
    keep.changed();
    expect(t.delays()).toEqual([]);
    pass(120_000);
    const tab = d.open();
    open.push(tab);
    await idle(tab);
    expect(writes()).toBe(1);
    expect(tab.state.auto).toBe(false);
    // Asked for, it goes.
    expect(await tab.sync()).toMatchObject({ status: "done", wrote: true });
    expect(s.files.size).toBe(1);
  });

  it("not when the user comes back, for an app that asks for quiet, unless something waits", async () => {
    let online = true;
    const back = () => globalThis.dispatchEvent(new Event("online"));
    const rest = () => new Promise((resolve) => setTimeout(resolve, 20));
    const { s, t, d, keep } = await start({ online: () => online });
    keep.close();
    pass(120_000);
    online = false;
    const quiet = d.open({ quiet: true }, { later: t.later });
    open.push(quiet);
    expect([quiet.quiet, keep.quiet]).toEqual([true, false]);
    await idle(quiet);
    await rest();
    const asked = s.calls.length;
    // Opened offline: the sync of the opening is still due.
    online = true;
    back();
    await until(() => s.calls.length > asked);
    await idle(quiet);
    const seen = s.calls.length;
    pass(120_000);
    back();
    await rest();
    expect(s.calls.length).toBe(seen);
    // A change that found no network goes once it is there.
    online = false;
    d.data.set("n/1", 1);
    quiet.changed();
    t.fire();
    await rest();
    online = true;
    back();
    await until(() => s.calls.some((c, i) => i >= seen && c.method === "PUT"));
    await idle(quiet);
    // Without it, every return reads the storage.
    quiet.close();
    pass(120_000);
    const usual = d.open({}, { later: t.later });
    open.push(usual);
    const opened = s.calls.length;
    await until(() => s.calls.length > opened);
    await idle(usual);
    const before = s.calls.length;
    pass(120_000);
    back();
    await until(() => s.calls.length > before);
  });

  it("try again later when the storage did not answer, not when it refused", async () => {
    const { s, t, d, keep } = await start();
    s.before = () => new Response("", { status: 500 });
    d.data.set("n/1", 1);
    keep.changed();
    t.fire();
    await until(() => keep.state.error?.code === "server");
    await until(() => t.delays().length === 1);
    expect(t.delays()).toEqual([300_000]);
    s.before = () => new Response("", { status: 401 });
    t.fire();
    await until(() => keep.state.error?.code === "auth");
    await idle(keep);
    expect(t.delays()).toEqual([]);
  });

  it("take what changed while a storage was set up", async () => {
    const s = fakeGithub();
    const t = timers();
    const d = device(s.fetch, {}, { later: t.later });
    open.push(d.keep);
    d.data.set("n/1", 1);
    let sent = false;
    s.before = (method) => {
      if (method === "PUT" && !sent) {
        sent = true;
        d.data.set("n/1", 2);
        d.keep.changed();
      }
      return undefined;
    };
    expect(await d.keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    expect(t.delays()).toEqual([10_000]);
    t.fire();
    await until(() => s.calls.filter((c) => c.method === "PUT").length === 2);
    await idle(d.keep);
    const other = device(s.fetch);
    await other.keep.configure(s.target, { key: KEY });
    expect(other.data.get("n/1")).toBe(2);
    // Nothing waits when nothing changed.
    expect(t.delays()).toEqual([]);
  });

  it("other tabs are told that data changed, and show the same state", async () => {
    const { s, d, keep } = await start();
    const heard: { keys: string[]; here: boolean }[] = [];
    const tab = d.open({ onApplied: (change) => heard.push(change) });
    open.push(tab);
    await idle(tab);
    const other = device(s.fetch);
    other.data.set("n/9", "there");
    await other.keep.configure(s.target, { key: KEY });
    await keep.sync();
    await until(() => heard.length > 0);
    expect(heard).toEqual([{ keys: ["n/9"], here: false }]);
    expect(d.told).toEqual([["n/9"]]);
    await until(() => tab.state.last?.getTime() === keep.state.last?.getTime());
    await keep.disconnect();
    await until(() => tab.state.target === undefined);
  });
});

describe("pause", () => {
  it("stops a sync under way before it changes anything, and those of other tabs", async () => {
    for (const from of ["this tab", "another tab"]) {
      const s = fakeGithub();
      const shared = { locks: locks(), channel: (name: string) => new BroadcastChannel(name) };
      const d = device(s.fetch, {}, shared);
      open.push(d.keep);
      d.data.set("n/1", 1);
      await d.keep.configure(s.target, { key: KEY });
      const other = device(s.fetch);
      other.data.set("n/2", 2);
      await other.keep.configure(s.target, { key: KEY });
      const tab = from === "this tab" ? d.keep : d.open();
      if (tab !== d.keep) open.push(tab);
      await idle(tab);

      let reached = false;
      s.before = () => {
        reached = true;
        return new Promise(() => {});
      };
      const before = [...s.files.values()].map((f) => f.version);
      const syncing = d.keep.sync();
      await until(() => reached);
      await tab.pause();
      // The app may erase its data now.
      d.data.clear();
      delete s.before;
      await syncing;
      expect(plain(d.data)).toEqual({});
      expect([...s.files.values()].map((f) => f.version)).toEqual(before);
      await until(() => !d.keep.state.auto);
      // Then asked for: both sides are weighed again.
      expect(await d.keep.sync()).toMatchObject({ status: "question", question: { empty: true } });
      await d.keep.answer("keep");
      expect(plain(d.data)).toEqual({ "n/1": 1, "n/2": 2 });
    }
  });
});

describe("what went wrong", () => {
  it("stays said after a first setup that failed, until one works or it is given up", async () => {
    const s = fakeGithub();
    const { keep } = device(s.fetch);
    open.push(keep);
    s.before = (method) => (method === "PUT" ? new Response("{}", { status: 500 }) : undefined);
    for (const end of [
      async () => keep.forgetSetup(keep.state.unfinished?.id as string),
      async () => keep.finishSetup(keep.state.unfinished?.id as string),
    ]) {
      s.before = (method) => (method === "PUT" ? new Response("{}", { status: 500 }) : undefined);
      await keep.configure(s.target, { key: KEY });
      expect(keep.state).toMatchObject({ target: undefined, error: { code: "server" } });
      delete s.before;
      await end();
      expect(keep.state.error).toBeUndefined();
    }
    s.before = () => new Response("{}", { status: 401 });
    await keep.sync();
    expect(keep.state.error?.code).toBe("auth");
    await keep.disconnect();
    expect(keep.state.error).toBeUndefined();
  });
});

describe("close", () => {
  it("lets a setup end: the app may close it as soon as its data has come", async () => {
    const s = fakeGithub();
    const source = device(s.fetch);
    source.data.set("n/1", 1);
    await source.keep.configure(s.target, { key: KEY });
    source.keep.close();
    const d = device(s.fetch);
    d.keep.close();
    d.data.set("n/2", 2);
    let closing: Promise<void> | undefined;
    const keep = d.open({
      onApplied: () => {
        closing = keep.close();
      },
    });
    const setup = keep.configure(s.target, { key: KEY });
    expect(await setup).toMatchObject({ status: "done" });
    await closing;
    const again = d.open();
    open.push(again);
    expect(await again.readKey()).toBe(KEY);
    expect(again.state.unfinished).toBeUndefined();
    // A sync stops: nothing is lost with it.
    let reached = false;
    s.before = () => {
      reached = true;
      return new Promise(() => {});
    };
    const syncing = again.sync();
    await until(() => reached);
    await again.close();
    expect(await syncing).toMatchObject({ error: { code: "stopped" } });
  });
});

describe("createKeep", () => {
  it("refuses an adapter that names no app or no schema", () => {
    const data = new Map();
    for (const more of [{ app: "My App" }, { app: "" }, { schema: 1.5 }])
      expect(() => createKeep({ adapter: memoryAdapter(data, more) })).toThrow("adapter.");
  });

  it("says so when it is not set up, and what was typed wrong", async () => {
    const { keep } = device(fakeGithub().fetch);
    expect(await keep.sync()).toMatchObject({ error: { code: "invalid" } });
    expect(await keep.answer("keep")).toMatchObject({ error: { code: "invalid" } });
    await expect(keep.setupCode()).rejects.toMatchObject({ code: "invalid" });
    expect(await keep.configure({ kind: "github", repo: "x", token: "t" })).toMatchObject({
      error: { code: "invalid", message: "repo" },
    });
    const target = { kind: "github", repo: "me/data", token: "T" } as const;
    expect(await keep.configure(target, { key: "short" })).toMatchObject({
      error: { code: "invalid", message: "key" },
    });
  });

  it("a browser without a database changes nothing for the app", async () => {
    const broken = {
      open() {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as IDBFactory;
    const keep = createKeep(
      { adapter: memoryAdapter(new Map()) },
      { indexedDB: broken, channel: undefined, locks: undefined },
    );
    open.push(keep);
    await until(() => keep.state.ready);
    expect(keep.state).toMatchObject({ target: undefined, error: { code: "local" } });
    keep.changed();
  });
});

describe("a storage of a kind that only a later version knows", () => {
  /** As a later version would write it. */
  const target = { kind: "sftp", host: "nas.example", token: "T", folder: "localkeep" };
  const packed = btoa(JSON.stringify({ target, key: KEY })).replace(/=+$/, "");
  const code = `localkeep1:${packed.replaceAll("+", "-").replaceAll("/", "_")}`;
  const kind = { status: "error", error: { code: "kind" } };

  it("in a setup code: says so, and changes nothing", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    expect(await d.keep.useSetupCode(code)).toMatchObject(kind);
    expect(await d.keep.configure(target as never)).toMatchObject(kind);
    expect([d.keep.state.target, d.keep.state.setups]).toEqual([undefined, []]);
    expect([s.calls, plain(d.data)]).toEqual([[], { "n/1": 1 }]);
    // One in use stays in use.
    await d.keep.configure(s.target, { key: KEY, auto: false });
    expect(await d.keep.useSetupCode(code)).toMatchObject(kind);
    expect(await d.keep.sync()).toMatchObject({ status: "done" });
    expect(d.keep.state.setups).toEqual([]);
  });

  it("in settings stored by a later version: they stay as they are, and nothing is synced", async () => {
    const s = fakeGithub();
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    await d.keep.close();
    const own = openDevice("tick", d.factory, undefined);
    const config = { target: target as never, key: KEY, auto: true, checked: true };
    const left = {
      ...config,
      target: { ...target, project: "me/old" } as never,
      id: "x",
      left: true,
    };
    await own.setSettings({ config, setups: [left] });
    const keep = d.open();
    while (!keep.state.ready) await Bun.sleep(1);
    expect(keep.state).toMatchObject({
      target: { kind: "sftp" },
      unfinished: { id: "x", kind: "sftp" },
      auto: true,
    });
    expect(await keep.sync()).toMatchObject(kind);
    expect(await keep.finishSetup("x")).toMatchObject(kind);
    await expect(keep.setupCode()).rejects.toMatchObject({ code: "kind" });
    expect(await keep.readKey()).toBe(KEY);
    expect((await own.settings()).config).toEqual(config);
    expect([s.calls, plain(d.data)]).toEqual([[], { "n/1": 1 }]);
    // Its key goes only when the user forgets it.
    await keep.configure(s.target, { key: `${"B".repeat(42)}A`, auto: false });
    expect(keep.state).toMatchObject({ target: { kind: "github" }, error: undefined });
    expect(keep.state.setups).toHaveLength(2);
    own.close();
  });
});
