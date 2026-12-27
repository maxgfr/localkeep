import { describe, expect, it } from "bun:test";
import { b64url, utf8 } from "../bytes.js";
import { serve } from "../courier-page.js";
import { type Fetch, openRemote, signS3 } from "../remote.js";
import { ctx, LABELS } from "../seal.js";
import {
  isSafeUrl,
  nameOf,
  parseTarget,
  readSetupCode,
  targetId,
  writeSetupCode,
  wrongFields,
} from "../target.js";
import type { Target } from "../types.js";
import { KEY } from "./devices.js";
import {
  type FakeStorage,
  fakeGitea,
  fakeGithub,
  fakeGitlab,
  fakeS3,
  fakeWebdav,
  gitName,
  STORAGES,
} from "./fakes.js";

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: unknown;
};
const answering = (reply: (c: Call) => Response) => {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    const headers = init.headers as Record<string, string>;
    const { method = "GET", body, redirect } = init;
    const call = { url, method, headers, body, redirect };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetch };
};
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(v), { status, headers });
const bytes = new Uint8Array([1, 2, 250]);
const rest = async () => {};
const github = parseTarget({ kind: "github", repo: "me/data", token: "T", folder: "my apps" });
const s3 = parseTarget({
  kind: "s3",
  endpoint: "https://s3.example.com/",
  region: "auto",
  bucket: "b",
  accessKeyId: "AK",
  secretAccessKey: "SK",
  folder: "it's",
});
describe("storages", () => {
  it("AWS Signature Version 4, on the example of the S3 documentation", async () => {
    const headers = await signS3({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/?lifecycle",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      payload: new Uint8Array(),
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
  });

  it("GitHub: a file over 1 MB comes apart, none yet is none, a public repository is refused", async () => {
    const about = { private: true, permissions: { push: true } };
    const read = (contents: Response, repo: unknown = about) => {
      const a = answering((c) =>
        c.url.endsWith("/repos/me/data")
          ? json(repo)
          : c.url.includes("/git/blobs/")
            ? new Response(bytes)
            : contents,
      );
      return { ...a, file: openRemote(github, "tick", a).read() };
    };
    const small = read(json({ type: "file", sha: "s1", encoding: "base64", content: "AQL6\n" }));
    expect(await small.file).toEqual({ bytes, version: "s1" });
    expect(small.calls.map((c) => c.url)).toContain(
      "https://api.github.com/repos/me/data/contents/my%20apps/tick.lk",
    );
    expect(small.calls.every((c) => c.headers.authorization === "Bearer T")).toBe(true);
    const large = read(json({ type: "file", sha: "s2", encoding: "none", content: "" }));
    expect(await large.file).toEqual({ bytes, version: "s2" });
    expect(await read(json({}, 404)).file).toBeUndefined();
    await expect(read(json({}, 404), { private: false }).file).rejects.toMatchObject({
      code: "public",
    });
    await expect(
      read(json({}, 404), { private: true, permissions: { push: false } }).file,
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("GitHub: a content waits its turn when another file is written, and is not sent twice", async () => {
    const answers = [json({}, 409), json({}, 409), json({}, 201)];
    const a = answering(() => answers.shift() as Response);
    await openRemote(github, "tick", { ...a, rest }).writePart("ab", bytes);
    expect(a.calls).toHaveLength(3);
    const there = answering(() => json({ message: '"sha" wasn\'t supplied.' }, 422));
    await openRemote(github, "tick", there).writePart("ab", bytes);
    expect(there.calls).toHaveLength(1);
    await expect(openRemote(github, "tick", there).write(bytes, undefined)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("S3: a write only replaces the version read", async () => {
    const a = answering((c) =>
      c.method === "GET" ? new Response(bytes, { headers: { etag: 'W/"e1"' } }) : json({}),
    );
    const remote = openRemote(s3, "tick", a);
    expect(await remote.read()).toEqual({ bytes, version: '"e1"' });
    await remote.write(bytes, '"e1"');
    await remote.write(bytes, undefined);
    expect(a.calls[1]?.headers["if-match"]).toBe('"e1"');
    expect(a.calls[2]?.headers["if-none-match"]).toBe("*");
    const plain = answering(() => new Response("x"));
    await expect(openRemote(s3, "tick", plain).read()).rejects.toMatchObject({
      code: "no-version",
    });
    const missing = answering(() => new Response("<Code>NoSuchBucket</Code>", { status: 404 }));
    await expect(openRemote(s3, "tick", missing).read()).rejects.toMatchObject({
      code: "not-found",
    });
    expect(missing.calls[0]?.url).toBe("https://s3.example.com/b/it%27s/tick.lk");
  });

  const remoteOf = (s: FakeStorage) =>
    openRemote(parseTarget(s.target), "tick", { fetch: s.fetch, rest });
  const other = new Uint8Array([9]);

  for (const [name, make] of STORAGES)
    it(`${name}: of all that write over the same version, one does, and a content is sent once`, async () => {
      const s = make();
      const remote = remoteOf(s);
      expect(await remote.read()).toBeUndefined();
      await remote.check();
      let round = 0;
      const write = async (version: string | undefined) => {
        // As sealed files, never twice the same bytes.
        round++;
        const tries = [1, 2, 3].map((n) => remote.write(new Uint8Array([round, n]), version));
        const done = await Promise.allSettled(tries);
        const won = done.flatMap(({ status }, i) => (status === "fulfilled" ? [i + 1] : []));
        expect(won).toHaveLength(1);
        for (const one of done)
          if (one.status === "rejected") expect(one.reason).toMatchObject({ code: "conflict" });
        const now = await remote.read();
        expect([...(now?.bytes ?? [])]).toEqual([round, won[0]] as number[]);
        return now?.version;
      };
      const first = await write(undefined);
      const second = await write(first);
      for (const old of [undefined, first])
        await expect(remote.write(other, old)).rejects.toMatchObject({ code: "conflict" });
      expect((await remote.read())?.version).toBe(second as string);
      const part = "a".repeat(64);
      expect(await remote.readPart(part)).toBeUndefined();
      await remote.writePart(part, bytes);
      await remote.writePart(part, bytes);
      expect(await remote.readPart(part)).toEqual(bytes);
      // Gone since it was read: read again, and made anew.
      s.files.delete("localkeep/tick.lk");
      await expect(remote.write(other, second)).rejects.toMatchObject({ code: "conflict" });
    });

  it("GitLab: a commit that slips between its check and its writing is not written over", async () => {
    let slip = async () => {};
    const s = fakeGitlab({ between: () => slip() });
    const [a, b] = [remoteOf(s), remoteOf(s)];
    await a.write(bytes, undefined);
    const version = (await a.read())?.version;
    slip = async () => {
      slip = async () => {};
      await b.write(other, version);
    };
    await expect(a.write(bytes, version)).rejects.toMatchObject({ code: "conflict" });
    expect((await a.read())?.bytes).toEqual(other);
    // One name at a time says whose turn it is.
    expect([...s.files.keys()].filter((path) => path.includes("turn-"))).toHaveLength(1);
  });

  it("GitLab: a turn that another device takes is not given out again", async () => {
    const s = fakeGitlab();
    const [b, c] = [remoteOf(s), remoteOf(s)];
    await b.write(bytes, undefined);
    const version = (await c.read())?.version;
    let refusals = 1;
    s.before = async (method, path) => {
      if (method === "PUT" && refusals-- > 0) return json({ message: "try again" }, 400);
      // The other device writes while this one looks for the reason.
      if (method === "GET" && path.includes("turn-")) {
        delete s.before;
        await b.write(other, version);
      }
      return undefined;
    };
    await expect(c.write(bytes, version)).rejects.toMatchObject({ code: "conflict" });
    expect((await b.read())?.bytes).toEqual(other);
    expect([...s.files.keys()].filter((path) => path.includes("turn-"))).toHaveLength(1);
  });

  it("GitLab: a turn made again late does not come back once it was taken", async () => {
    const s = fakeGitlab();
    const [a, b] = [remoteOf(s), remoteOf(s)];
    await a.write(bytes, undefined);
    const version = (await a.read())?.version;
    const turns = () => [...s.files.keys()].filter((path) => path.includes("turn-"));
    // Put back by hand, without its turn.
    for (const path of turns()) s.files.delete(path);
    let commits = 0;
    s.before = async (method) => {
      // The second one of `a` makes the turn again: it is late, and `b` does all of it meanwhile.
      if (method !== "PUT" || ++commits !== 2) return undefined;
      delete s.before;
      await b.write(other, version);
      return undefined;
    };
    await expect(a.write(bytes, version)).rejects.toMatchObject({ code: "conflict" });
    expect((await a.read())?.bytes).toEqual(other);
    expect(turns()).toEqual([`localkeep/tick.parts/turn-${gitName(other)}`]);
  });

  it("GitLab: nor by a device that a server late by some commits answers", async () => {
    let slip = async () => {};
    const s = fakeGitlab({ between: () => slip() });
    const [a, b, c] = [remoteOf(s), remoteOf(s), remoteOf(s)];
    await a.write(bytes, undefined);
    const version = (await a.read())?.version;
    for (const path of s.files.keys()) if (path.includes("turn-")) s.files.delete(path);
    const headers = { authorization: "Bearer T" };
    const last = "https://gitlab.com/api/v4/projects/me%2Fdata/repository/commits/main";
    const old = await (await s.fetch(last, { headers })).json();
    slip = async () => {
      slip = async () => {};
      // `a` has passed GitLab's own check. `c` makes the turn again, and takes it.
      await c.write(other, version);
      let late = 2;
      s.before = (method, path) =>
        method === "GET" && path.endsWith("/commits/main") && late-- > 0 ? json(old) : undefined;
      await expect(b.write(new Uint8Array([9]), version)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(late).toBeLessThan(1);
    };
    await expect(a.write(bytes, version)).rejects.toMatchObject({ code: "conflict" });
    expect((await a.read())?.bytes).toEqual(other);
  });

  it("GitLab: a turn that is gone a second time is made again too", async () => {
    const s = fakeGitlab();
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    const version = (await remote.read())?.version;
    const lose = () => {
      for (const path of s.files.keys()) if (path.includes("turn-")) s.files.delete(path);
    };
    for (let times = 0; times < 2; times++) {
      lose();
      let commits = 0;
      // The page closes once the turn is there again.
      s.before = (method) => {
        if (method === "PUT" && ++commits > 2) throw new TypeError("closed");
        return undefined;
      };
      await expect(remote.write(other, version)).rejects.toThrow();
    }
    lose();
    delete s.before;
    await remote.write(other, version);
    expect((await remote.read())?.bytes).toEqual(other);
  });

  it("GitLab: another app's commit is waited for, a file put back by hand is taken as it is", async () => {
    const s = fakeGitlab();
    const remote = remoteOf(s);
    let refusals = 2;
    s.before = (method) =>
      method === "PUT" && refusals-- > 0
        ? json({ message: "Could not update refs/heads/main. Please refresh and try again." }, 400)
        : undefined;
    await remote.write(bytes, undefined);
    s.files.set("localkeep/tick.lk", { bytes: other, version: "by hand" });
    const next = new Uint8Array([7]);
    await remote.write(next, (await remote.read())?.version);
    expect((await remote.read())?.bytes).toEqual(next);
    s.before = (method) =>
      method === "PUT"
        ? json({ message: "You are not allowed to push into this branch" }, 400)
        : undefined;
    const { version } = (await remote.read()) ?? {};
    for (const run of [() => remote.write(other, version), () => remote.writePart("a", other)])
      await expect(run()).rejects.toMatchObject({ code: "forbidden" });
  });

  it("Codeberg: a large file comes apart, and only when it is of the version announced", async () => {
    const s = fakeGitea({ inline: 2 });
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    const file = await remote.read();
    expect(file?.bytes).toEqual(bytes);
    // Replaced between the two answers, once, then always.
    let times = 1;
    s.before = async (method, path) => {
      if (method !== "GET" || !path.includes("/raw/") || times-- <= 0) return undefined;
      return new Response(other);
    };
    expect(await remote.read()).toEqual(file as typeof file & object);
    times = 100;
    await expect(remote.read()).rejects.toMatchObject({ code: "busy" });
  });

  it("Codeberg: a push that lost its race is a conflict only when the file changed", async () => {
    const s = fakeGitea();
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    const version = (await remote.read())?.version;
    let failures = 1;
    let status = 403;
    s.before = (method) => (method === "PUT" && failures-- > 0 ? json({}, status) : undefined);
    await remote.write(other, version);
    expect((await remote.read())?.bytes).toEqual(other);
    failures = 1;
    await expect(remote.write(bytes, version)).rejects.toMatchObject({ code: "conflict" });
    failures = 100;
    status = 500;
    const now = (await remote.read())?.version;
    await expect(remote.write(bytes, now)).rejects.toMatchObject({ code: "server" });
  });

  it("Codeberg: a failure of the server does not say that nothing was written", async () => {
    const s = fakeGitea();
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    /** Written, and answered by an error; `then` comes before anyone looks. */
    const failing = (then: () => Promise<unknown>) => {
      s.before = async (method) => {
        if (method !== "PUT") return undefined;
        delete s.before;
        s.files.set("localkeep/tick.lk", { bytes: other, version: gitName(other) });
        await then();
        return json({}, 500);
      };
    };
    failing(async () => {});
    await remote.write(other, (await remote.read())?.version);
    expect((await remote.read())?.bytes).toEqual(other);
    // Replaced since: perhaps written, perhaps not.
    const version = (await remote.read())?.version;
    failing(() => remoteOf(s).write(new Uint8Array([5]), gitName(other)));
    await expect(remote.write(bytes, version)).rejects.toMatchObject({
      code: "conflict",
      status: 500,
    });
  });

  it("Codeberg: nor does a conflict met while looking for what it wrote", async () => {
    const s = fakeGitea();
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    const version = (await remote.read())?.version;
    let failed = false;
    s.before = (method) => {
      if (method === "PUT") failed = true;
      return failed ? json({}, method === "PUT" ? 500 : 409) : undefined;
    };
    const lost = () => remote.write(other, version).catch((error) => error);
    expect(await lost()).toMatchObject({ code: "server", status: 500 });
    // What the user can do something about is said as it is.
    failed = false;
    s.before = (method) => {
      if (method === "PUT") failed = true;
      return failed ? json({}, method === "PUT" ? 500 : 401) : undefined;
    };
    expect(await lost()).toMatchObject({ code: "auth" });
  });

  it("Codeberg: a token without the right is told at once", async () => {
    const s = fakeGitea();
    s.before = (method) =>
      method === "PUT"
        ? json({ message: "token does not have the required scope" }, 403)
        : undefined;
    await expect(remoteOf(s).write(bytes, undefined)).rejects.toMatchObject({ code: "forbidden" });
    expect(s.calls).toHaveLength(1);
  });

  it("WebDAV: a file being written is waited for", async () => {
    const s = fakeWebdav();
    let locked = 3;
    s.before = (method) =>
      method === "PUT" && locked-- > 0 ? new Response("", { status: 423 }) : undefined;
    await remoteOf(s).write(bytes, undefined);
    expect((await remoteOf(s).read())?.bytes).toEqual(bytes);
    locked = 100;
    await expect(remoteOf(s).writePart("a", bytes)).rejects.toMatchObject({ code: "busy" });
  });

  it("GitLab, Codeberg: only what nobody else sees", async () => {
    for (const s of [
      fakeGitlab({ visibility: "internal" }),
      fakeGitlab({ visibility: "public" }),
      fakeGitea({ about: { private: false } }),
      fakeGitea({ about: { private: true, internal: true } }),
    ]) {
      await expect(remoteOf(s).read()).rejects.toMatchObject({ code: "public" });
      expect(s.files.size).toBe(0);
    }
  });

  it("WebDAV: a server that ignores the version is refused, and keeps nothing of the trial", async () => {
    const s = fakeWebdav({ loose: true });
    await expect(remoteOf(s).check()).rejects.toMatchObject({ code: "unsafe" });
    expect(s.files.size).toBe(0);
    const wrong = { ...parseTarget(s.target), password: "x" } as ReturnType<typeof parseTarget>;
    await expect(openRemote(wrong, "tick", s).read()).rejects.toMatchObject({ code: "auth" });
    // The address is not that of a folder.
    const nowhere = answering((c) => new Response("", { status: c.method === "GET" ? 404 : 409 }));
    await expect(
      openRemote(parseTarget(s.target), "tick", { ...nowhere, rest }).write(bytes, undefined),
    ).rejects.toMatchObject({ code: "not-found" });
  });

  it("WebDAV: what is only accepted is not written", async () => {
    const s = fakeWebdav();
    const remote = remoteOf(s);
    await remote.write(bytes, undefined);
    const version = (await remote.read())?.version;
    s.before = (method) => (method === "PUT" ? new Response("", { status: 202 }) : undefined);
    for (const run of [() => remote.write(other, version), () => remote.writePart("a", other)])
      await expect(run()).rejects.toMatchObject({ code: "server", status: 202 });
  });

  it("S3: a version made of the size alone is refused", async () => {
    const s = fakeS3({ version: (bytes) => `${bytes.length}` });
    await expect(remoteOf(s).check()).rejects.toMatchObject({ code: "unsafe" });
  });

  it("WebDAV: the check passes where a second has one version, as on Nextcloud", async () => {
    let now = 0;
    const s = fakeWebdav({ second: () => Math.floor(now / 1_000) });
    const passing = async (ms: number) => {
      now += ms;
    };
    await openRemote(parseTarget(s.target), "tick", { fetch: s.fetch, rest: passing }).check();
    expect(s.files.size).toBe(0);
  });

  it("follows nobody elsewhere, and says that the address changed", async () => {
    // As a browser shows it, and as others do.
    const opaque = Object.defineProperties(new Response(null), {
      type: { value: "opaqueredirect" },
      status: { value: 0 },
      ok: { value: false },
    });
    for (const moved of [opaque, json({ message: "Moved Permanently" }, 301), json({}, 307)])
      for (const target of [github, s3]) {
        const a = answering(() => moved);
        const remote = openRemote(target, "tick", a);
        for (const run of [
          () => remote.read(),
          () => remote.write(bytes, "v"),
          () => remote.readPart("a"),
          () => remote.writePart("a", bytes),
        ])
          await expect(run()).rejects.toMatchObject({ code: "moved" });
        expect(a.calls.length).toBeGreaterThan(3);
        expect(a.calls.every((c) => c.redirect === "manual")).toBe(true);
      }
  });

  it("says why it failed", async () => {
    const limited = { "x-ratelimit-remaining": "0" };
    for (const [response, code] of [
      [() => json({}, 401), "auth"],
      [() => json({}, 403), "forbidden"],
      [() => json({}, 403, limited), "busy"],
      [() => json({}, 429), "busy"],
      [() => json({}, 413), "too-big"],
      [() => json({}, 507), "quota"],
      [() => json({}, 500), "server"],
      [() => json({}, 412), "conflict"],
    ] as const)
      for (const target of [github, s3])
        await expect(
          openRemote(target, "tick", answering(response)).write(bytes, "v"),
        ).rejects.toMatchObject({ code });
    const down: Fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    for (const [target, code] of [
      [github, "network"],
      [s3, "cors"],
    ] as const)
      await expect(openRemote(target, "tick", { fetch: down }).read()).rejects.toMatchObject({
        code,
      });
    const control = new AbortController();
    control.abort();
    await expect(
      openRemote(s3, "tick", { ...answering(() => json({})), signal: control.signal }).read(),
    ).rejects.toMatchObject({ code: "stopped" });
  });
});

describe("targets", () => {
  it("credentials only go to https, or to this device", () => {
    for (const [url, safe] of [
      ["https://s3.eu-west-3.amazonaws.com", true],
      ["http://localhost:9000", true],
      ["http://127.0.0.1:9000/x", true],
      ["http://nas.local/x", false],
      ["http://localhost.evil.example", false],
      ["https://me:secret@example.com/", false],
      ["javascript:alert(1)", false],
      ["nas", false],
    ] as const)
      expect(isSafeUrl(url)).toBe(safe);
  });

  it("what was typed is tidied, what cannot work is named", () => {
    expect(
      parseTarget({ kind: "github", repo: " https://github.com/me/data.git ", token: " t " }),
    ).toEqual({ kind: "github", repo: "me/data", token: "t", folder: "localkeep" });
    expect(
      parseTarget({ kind: "github", repo: "me/data", token: "t", folder: "/a/b/" }).folder,
    ).toBe("a/b");
    expect(wrongFields({ kind: "github", repo: "data", token: "é" })).toEqual(["repo", "token"]);
    expect(wrongFields({ kind: "github", repo: "me/..", token: "t" })).toEqual(["repo"]);
    for (const folder of ["../x", "a/../b", "a//b", ".", "a\\b"])
      expect(wrongFields({ kind: "github", repo: "me/data", token: "t", folder })).toEqual([
        "folder",
      ]);
    expect(wrongFields({ kind: "s3" })).toEqual([
      "endpoint",
      "region",
      "bucket",
      "accessKeyId",
      "secretAccessKey",
    ]);
    expect(wrongFields({ ...s3, endpoint: "https://s3.example.com?x=1" })).toEqual(["endpoint"]);
    expect(wrongFields({ kind: "ftp" })).toEqual(["kind"]);
    expect(wrongFields(null)).toEqual(["target"]);
    expect(() => parseTarget({ kind: "github", repo: "x", token: "t" })).toThrow("repo");
  });

  it("a project may have groups, an address is one, and a user name has no colon", () => {
    const gitlab = { kind: "gitlab", url: "https://gitlab.com/", token: "t" };
    for (const [repo, tidy] of [
      ["me/data", "me/data"],
      ["group/sub/data", "group/sub/data"],
      [" https://gitlab.com/me/data.git ", "me/data"],
    ])
      expect(parseTarget({ ...gitlab, repo })).toEqual({
        kind: "gitlab",
        url: "https://gitlab.com",
        repo: tidy as string,
        token: "t",
        folder: "localkeep",
      });
    for (const repo of ["data", "../data", "me/..", "me//data", "me/data?x", ""])
      expect(wrongFields({ ...gitlab, repo })).toEqual(["repo"]);
    expect(
      wrongFields({ ...gitlab, kind: "gitea", url: "http://nas.example", repo: "a/b/c" }),
    ).toEqual(["url", "repo"]);
    const webdav = { kind: "webdav", url: "https://x.example/dav", username: "a:b", password: "" };
    expect(wrongFields(webdav)).toEqual(["username", "password"]);
    // As it was typed: a space may be part of a password.
    const spaced = parseTarget({ ...webdav, username: "a", password: " p " });
    expect(spaced).toMatchObject({ password: " p " });
    expect(readSetupCode(writeSetupCode(spaced, `${"A".repeat(42)}A`)).target).toEqual(spaced);
    // Two places are never taken for one.
    const at = (url: string, folder: string) =>
      parseTarget({ ...webdav, username: "a", password: "p", url, folder });
    const pairs: [Target, Target][] = [
      [at("https://x.example/dav/A%20B", "c"), at("https://x.example/dav", "A%20B/c")],
      [
        parseTarget({ ...gitlab, repo: "a/b/c", folder: "d" }),
        parseTarget({ ...gitlab, repo: "a/b", folder: "c/d" }),
      ],
    ];
    for (const [one, two] of pairs) {
      expect(targetId(one)).not.toBe(targetId(two));
      expect(nameOf(one)).not.toBe(nameOf(two));
    }
  });

  it("a target has one form: read again, from a setup code too, it is the same", () => {
    const pieces = [
      "/",
      " ",
      "a",
      "B b",
      ".",
      ".git",
      "me/data",
      "\t",
      "é",
      "https://",
      "github.com/",
      "x.example",
      ":443",
      "?",
      "%20",
      "\u00a0",
    ];
    let seed = 7;
    const next = () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed;
    };
    const some = () => {
      let text = "";
      for (let n = next() % 6; n >= 0; n--) text += pieces[next() % pieces.length];
      return text;
    };
    let read = 0;
    for (let i = 0; i < 20_000; i++) {
      const given =
        i % 2
          ? {
              kind: "github",
              repo: i % 4 === 1 ? `me/${some()}` : some(),
              token: "t",
              folder: some(),
            }
          : {
              ...s3,
              endpoint: `https://x.example${some()}`,
              secretAccessKey: `a${some()}`,
              folder: some(),
            };
      if (wrongFields(given).length > 0) continue;
      read++;
      const once = parseTarget(given);
      const again = readSetupCode(writeSetupCode(once, KEY)).target;
      expect(again).toEqual(once);
      expect(targetId(again)).toBe(targetId(once));
    }
    expect(read).toBeGreaterThan(1_000);
    expect(parseTarget({ ...github, folder: "/ notes /" }).folder).toBe("notes");
  });

  it("a storage is named without its credentials", () => {
    expect(targetId(parseTarget({ ...github, repo: "Me/Data" }))).toBe("github:me/data/my apps");
    expect(targetId(s3)).toBe("s3:https://s3.example.com/b/it's");
    // What the panel tells storages apart by.
    expect(nameOf(s3)).toBe("s3.example.com/b/it's");
    expect(nameOf(github)).toBe("me/data/my apps");
  });

  it("a setup code gives back the target and the key", () => {
    for (const target of STORAGES.map(([, make]) => parseTarget(make().target)))
      expect(readSetupCode(writeSetupCode(target, KEY))).toEqual({ target, key: KEY });
    const other = JSON.stringify({
      target: { kind: "ftp", url: "https://a.example" },
      key: KEY,
    });
    // From a later version: not a code that was cut.
    expect(() => readSetupCode(`localkeep1:${b64url(utf8(other))}`)).toThrow("ftp");
  });
});

describe("sealed formats", () => {
  it("names every label <app>/v<N>/<purpose>, once each, and encodes contexts as pqbox does", () => {
    const labels = Object.values(LABELS);
    for (const label of labels) expect(label).toMatch(/^localkeep\/v1\/[a-z-]+$/);
    expect(new Set(labels).size).toBe(labels.length);
    expect(
      Buffer.from(ctx("demo/v1/record", new TextEncoder().encode("id-42"))).toString("hex"),
    ).toBe("64656d6f2f76312f7265636f7264000000000569642d3432");
  });
});

describe("the courier page", () => {
  const start = async (s: FakeStorage) => {
    const { port1, port2 } = new MessageChannel();
    const messages: Record<string, unknown>[] = [];
    let arrived = () => {};
    port1.onmessage = ({ data }) => {
      messages.push(data);
      arrived();
    };
    const next = async () => {
      while (messages.length === 0)
        await new Promise<void>((resolve) => {
          arrived = resolve;
        });
      return messages.shift() as Record<string, unknown>;
    };
    serve(port2, s.fetch);
    expect(await next()).toEqual({ ready: 1 });
    let id = 0;
    const ask = async (op: string, args: unknown[] = [], more: object = {}) => {
      port1.postMessage({ id: ++id, op, args, app: "tick", target: s.target, ...more });
      return next();
    };
    return { ask, close: () => port1.close() };
  };

  it("does the operations of a storage, and gives its errors", async () => {
    const s = fakeS3();
    const { ask, close } = await start(s);
    expect(await ask("read")).toEqual({ id: 1, result: undefined });
    expect(await ask("write", [bytes, undefined])).toMatchObject({ id: 2 });
    expect(await ask("read")).toMatchObject({ result: { bytes, version: '"v1"' } });
    expect(await ask("write", [bytes, '"other"'])).toEqual({
      id: 4,
      error: { code: "conflict", message: "conflict (412)", status: 412 },
    });
    const name = "a".repeat(64);
    await ask("writePart", [name, bytes]);
    expect(await ask("readPart", [name])).toMatchObject({ result: bytes });
    // Conditional writes, tried on a file of its own.
    expect(await ask("check")).toMatchObject({ result: undefined });
    expect(s.calls.slice(-3).every(({ path }) => /tick\.parts\/probe-\w+$/.test(path))).toBe(true);
    expect(s.files.size).toBe(2);
    // Nothing else can be deleted.
    for (const [op, args] of [
      ["remove", ['"v1"']],
      ["removePart", [name]],
    ] as const)
      expect(await ask(op, [...args])).toMatchObject({ error: { code: "courier" } });
    close();
  });

  it("refuses anything else, and calls nobody", async () => {
    const s = fakeGithub();
    const { ask, close } = await start(s);
    for (const [op, args, more] of [
      ["fetch", ["https://evil.example"], {}],
      ["constructor", [], {}],
      ["read", ["extra"], {}],
      ["write", ["text", undefined], {}],
      ["write", [bytes, 3], {}],
      ["readPart", ["../../secrets"], {}],
      ["writePart", ["a".repeat(63), bytes], {}],
      ["read", [], { app: "../x" }],
      ["read", [], { target: { ...s3, endpoint: "http://nas.local" } }],
      ["read", [], { target: undefined }],
    ] as const)
      expect(await ask(op, [...args], more)).toMatchObject({
        error: { code: expect.stringMatching(/^(courier|invalid)$/) },
      });
    expect(s.calls).toEqual([]);
    close();
  });
});
