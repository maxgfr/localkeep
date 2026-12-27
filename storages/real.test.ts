import { expect, it } from "bun:test";
import { device } from "../src/__tests__/devices.js";
import { randomHex } from "../src/bytes.js";
import { openRemote } from "../src/remote.js";
import { parseTarget } from "../src/target.js";
import type { TargetInput } from "../src/types.js";

/**
 * The same promises as the storages in memory, kept by a real server: `LOCALKEEP_STORAGE` is its target, in JSON, whose
 * repository, bucket or folder is there and empty. `LOCALKEEP_REFUSED` is the error `check` must give instead, for a
 * server that does not keep to a version. `scripts/storage.sh` starts each one.
 */
const input = JSON.parse(process.env.LOCALKEEP_STORAGE ?? "{}") as TargetInput;
const refused = process.env.LOCALKEEP_REFUSED;
const target = parseTarget(input);
const app = (name: string) => openRemote(target, name);
const some = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += 65_536)
    crypto.getRandomValues(bytes.subarray(at, Math.min(size, at + 65_536)));
  return bytes;
};
const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && !Buffer.compare(a, b);
const LONG = 300_000;
/**
 * WebDAV servers compare the version, then write. Of several devices in the same instant, more than one may be told that
 * it did; and Apache takes no condition on a file it wrote less than a second ago.
 */
const loose = target.kind === "webdav";

if (refused)
  it(`is refused at setup: ${refused}`, async () => {
    await expect(app("tick").check()).rejects.toMatchObject({ code: refused });
  }, 60_000);
else {
  it(
    "two apps make the first file of an empty storage at the same time",
    async () => {
      const [a, b] = [some(100), some(100)];
      expect(await app("tick").read()).toBeUndefined();
      await app("tick").check();
      await Promise.all([app("tick").write(a, undefined), app("today").write(b, undefined)]);
      expect(same((await app("tick").read())?.bytes, a)).toBe(true);
      expect(same((await app("today").read())?.bytes, b)).toBe(true);
      await expect(app("tick").write(b, undefined)).rejects.toMatchObject({ code: "conflict" });
    },
    LONG,
  );

  it(
    "of four devices that replace the same version, one does, every time",
    async () => {
      let last = await app("tick").read();
      for (let round = 0; round < 12; round++) {
        if (loose) await Bun.sleep(1_100);
        const files = [some(200), some(200), some(200), some(200)];
        const done = await Promise.allSettled(
          files.map(async (bytes) => app("tick").write(bytes, last?.version)),
        );
        for (const one of done)
          if (one.status === "rejected") expect(one.reason).toMatchObject({ code: "conflict" });
        const won = files.filter((_, i) => done[i]?.status === "fulfilled");
        if (!loose) expect(won).toHaveLength(1);
        expect(won).not.toHaveLength(0);
        const now = await app("tick").read();
        expect(won.some((bytes) => same(now?.bytes, bytes))).toBe(true);
        expect(now?.version).not.toBe(last?.version);
        last = now;
      }
    },
    LONG,
  );

  it(
    "large contents come back as they were, sent together and twice",
    async () => {
      const parts = [some(10), some(1_500_000), some(12_000_000)].map(
        (bytes) => [randomHex(32), bytes] as const,
      );
      expect(await app("tick").readPart(randomHex(32))).toBeUndefined();
      await Promise.all(parts.map(([name, bytes]) => app("tick").writePart(name, bytes)));
      for (const [name, bytes] of parts) {
        await app("tick").writePart(name, bytes);
        expect(same(await app("tick").readPart(name), bytes)).toBe(true);
      }
      if (loose) await Bun.sleep(1_100);
      const { version } = (await app("today").read()) ?? {};
      const large = some(12_000_000);
      await app("today").write(large, version);
      expect(same((await app("today").read())?.bytes, large)).toBe(true);
    },
    LONG,
  );

  it(
    "three devices edit at once, and all end with everything",
    async () => {
      const adapter = { app: "notes" };
      const rest = (ms: number) => Bun.sleep(ms / 4 + Math.random() * 200);
      const devices = [0, 1, 2].map(() =>
        device((url, init) => fetch(url, init), adapter, { rest }),
      );
      const [first] = devices;
      first?.data.set("n/start", 1);
      const done = { status: "done" };
      expect(await first?.keep.configure(input, { auto: false })).toMatchObject(done);
      const code = (await first?.keep.setupCode()) as string;
      for (const d of devices.slice(1)) expect(await d.keep.useSetupCode(code)).toMatchObject(done);
      for (let round = 0; round < 3; round++) {
        for (const [i, d] of devices.entries()) d.data.set(`n/${i}-${round}`, some(20_000));
        devices[round]?.data.delete(round === 0 ? "n/start" : `n/${round}-0`);
        await Promise.all(devices.map((d) => d.keep.sync()));
      }
      for (const d of [...devices, ...devices]) expect(await d.keep.sync()).toMatchObject(done);
      const keys = devices.map((d) => [...d.data.keys()].sort());
      const kept = ["n/0-0", "n/0-1", "n/0-2", "n/1-1", "n/1-2", "n/2-1", "n/2-2"];
      // What was deleted may come back there, and nothing may be missing.
      const back = ["n/start", "n/1-0", "n/2-0"];
      expect(loose ? keys[0]?.filter((key) => !back.includes(key)) : keys[0]).toEqual(kept);
      expect(keys[1]).toEqual(keys[0] as string[]);
      expect(keys[2]).toEqual(keys[0] as string[]);
    },
    LONG,
  );

  if (target.kind === "gitlab")
    it("a file whose turn was deleted by hand is written over all the same, by one device", async () => {
      const api = `${target.url}/api/v4/projects/${encodeURIComponent(target.repo)}/repository`;
      const headers = {
        authorization: `Bearer ${target.token}`,
        "content-type": "application/json",
      };
      const branch = "main";
      const tree = `${api}/tree?recursive=true&per_page=100&page=`;
      for (let times = 0; times < 2; times++) {
        const last = await app("tick").read();
        const paths: string[] = [];
        for (let page = 1; ; page++) {
          const found = (await (await fetch(tree + page, { headers })).json()) as {
            path: string;
          }[];
          paths.push(...found.map(({ path }) => path));
          if (found.length < 100) break;
        }
        const actions = paths
          .filter((path) => path.includes("tick.parts/turn-"))
          .map((file_path) => ({ action: "delete", file_path }));
        expect(actions).toHaveLength(1);
        const body = JSON.stringify({ branch, commit_message: "by hand", actions });
        const deleted = await fetch(`${api}/commits`, { method: "POST", headers, body });
        expect(deleted.status).toBe(201);
        const done = await Promise.allSettled(
          [some(200), some(200)].map((bytes) => app("tick").write(bytes, last?.version)),
        );
        expect(done.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      }
    }, 60_000);

  it("says that the credentials are refused", async () => {
    const field =
      "token" in target ? "token" : "password" in target ? "password" : "secretAccessKey";
    const wrong = parseTarget({ ...target, [field]: "wrong" });
    const { code } = await openRemote(wrong, "tick")
      .read()
      .then(
        () => ({ code: "none" }),
        (error) => error,
      );
    expect(code).toMatch(/^(auth|forbidden)$/);
  }, 60_000);
}
