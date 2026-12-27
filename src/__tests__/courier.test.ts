import { afterEach, describe, expect, it } from "bun:test";
import { courier } from "../courier.js";
import { serve } from "../courier-page.js";
import type { Fetch } from "../remote.js";
import { parseTarget } from "../target.js";
import { device, KEY } from "./devices.js";
import { fakeS3 } from "./fakes.js";

/** Just enough of a browser to hold `localkeep.html` in a frame. */
interface Frame {
  port: MessagePort | undefined;
  /** The page of the frame goes away without a word: crashed, or discarded. */
  die(): void;
  removed: boolean;
}
const given = { ...globalThis } as Record<string, unknown>;
const { setTimeout: realTimeout, setInterval: realInterval } = globalThis;
function browser(fetch: Fetch, { answers = () => true }: { answers?: () => boolean } = {}) {
  const frames: Frame[] = [];
  const document = {
    baseURI: "https://app.example/",
    createElement() {
      const frame: Frame = {
        port: undefined,
        removed: false,
        die: () => frame.port?.close(),
      };
      const page = {
        onload: null as (() => void) | null,
        setAttribute() {},
        remove() {
          frame.removed = true;
          frame.die();
        },
        contentWindow: {
          postMessage(_: unknown, __: string, [port]: MessagePort[]) {
            frame.port = port;
            if (answers()) serve(port as MessagePort, fetch);
          },
        },
      };
      frames.push(frame);
      queueMicrotask(() => page.onload?.());
      return page;
    },
    body: { append() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  Object.assign(globalThis, { document, location: { origin: "https://app.example" } });
  return frames;
}
/** Minutes pass in milliseconds. */
const hurry = () => {
  globalThis.setTimeout = ((run: () => void, ms = 0) =>
    realTimeout(run, ms / 1_000)) as typeof setTimeout;
  globalThis.setInterval = ((run: () => void, ms = 0) =>
    realInterval(run, ms / 1_000)) as typeof setInterval;
};
afterEach(() => {
  globalThis.setTimeout = realTimeout;
  globalThis.setInterval = realInterval;
  Object.assign(globalThis, { document: given.document, location: given.location });
});
const soon = <T>(work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => realTimeout(() => reject(new Error("still waiting")), 1_000)),
  ]);

describe("the courier", () => {
  const s3 = fakeS3();
  const target = parseTarget(s3.target);

  it("a page that dies before it answers does not hold the one that asked", async () => {
    let reached: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let silent = true;
    const frames = browser(async (url, init) => {
      reached();
      return silent ? new Promise(() => {}) : s3.fetch(url, init);
    });
    const c = courier("/localkeep.html");
    const control = new AbortController();
    const reading = c.remote(target, "tick", control.signal).read();
    await asked;
    frames[0]?.die();
    control.abort();
    await expect(soon(reading)).rejects.toMatchObject({ code: "stopped" });
    expect(frames[0]?.removed).toBe(true);
    // The next one does not go through the dead page.
    silent = false;
    expect(await soon(c.remote(target, "tick").read())).toBeUndefined();
    expect(frames).toHaveLength(2);
    c.close();
  });

  it("without an abort either: each request has an end", async () => {
    let reached: () => void = () => {};
    const asked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const frames = browser(async () => {
      reached();
      return new Promise(() => {});
    });
    hurry();
    const c = courier("/localkeep.html");
    const reading = c.remote(target, "tick").read();
    await asked;
    frames[0]?.die();
    await expect(soon(reading)).rejects.toMatchObject({ code: "courier" });
    c.close();
  });

  it("a long request that goes on is waited for", async () => {
    let answer: (r: Response) => void = () => {};
    browser(() => new Promise((resolve) => (answer = resolve)));
    hurry();
    const c = courier("/localkeep.html");
    let ended = false;
    const sending = c
      .remote(target, "tick")
      .writePart("a".repeat(64), new Uint8Array(20_000_000))
      .finally(() => {
        ended = true;
      });
    sending.catch(() => {});
    // More than any silence allowed, less than the end of the request itself.
    await new Promise((resolve) => realTimeout(resolve, 300));
    expect(ended).toBe(false);
    answer(new Response(""));
    await soon(sending);
    c.close();
  });

  it("can be stopped while the page opens", async () => {
    const frames = browser(s3.fetch, { answers: () => frames.length > 1 });
    const c = courier("/localkeep.html");
    const control = new AbortController();
    const reading = c.remote(target, "tick", control.signal).read();
    await new Promise((resolve) => realTimeout(resolve, 5));
    control.abort();
    await expect(soon(reading)).rejects.toMatchObject({ code: "stopped" });
    expect(await soon(c.remote(target, "tick").read())).toBeUndefined();
    c.close();
  });

  it("pause and disconnect do not wait for a dead page", async () => {
    const s = fakeS3();
    let silent = false;
    let reached: () => void = () => {};
    const frames = browser(async (url, init) => {
      if (!silent) return s.fetch(url, init);
      reached();
      return new Promise(() => {});
    });
    const d = device(s.fetch);
    d.data.set("n/1", 1);
    const keep = d.open({ courier: "/localkeep.html" });
    expect(await keep.configure(s.target, { key: KEY })).toMatchObject({ status: "done" });
    for (const stop of [() => keep.pause(), () => keep.disconnect()]) {
      silent = true;
      const asked = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const syncing = keep.sync();
      await asked;
      frames.at(-1)?.die();
      await soon(stop());
      expect(await soon(syncing)).toMatchObject({ error: { code: "stopped" } });
      silent = false;
    }
    expect(keep.state.target).toBeUndefined();
    keep.close();
  });
});
