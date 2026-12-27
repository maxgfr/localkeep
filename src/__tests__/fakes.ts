import type { Fetch } from "../remote.js";
import type { TargetInput } from "../types.js";

/** Storages in memory that answer as the real ones do. `before` may answer, or fail, in their place. */
export interface FakeStorage {
  target: TargetInput;
  files: Map<string, { bytes: Uint8Array; version: string }>;
  calls: { method: string; path: string }[];
  before?: (method: string, path: string) => Response | undefined | Promise<Response | undefined>;
  fetch: Fetch;
}

const bytesOf = (body: unknown): Uint8Array<ArrayBuffer> =>
  typeof body === "string"
    ? new TextEncoder().encode(body)
    : new Uint8Array(body as Uint8Array<ArrayBuffer>);

function storage(
  target: TargetInput,
  answer: (
    s: FakeStorage,
    r: { method: string; path: string; headers: Headers; body: Uint8Array<ArrayBuffer> },
    next: () => string,
  ) => Response,
): FakeStorage {
  let n = 0;
  const s: FakeStorage = {
    target,
    files: new Map(),
    calls: [],
    async fetch(url, init) {
      const method = init.method ?? "GET";
      const path = decodeURIComponent(new URL(url).pathname);
      s.calls.push({ method, path });
      // As a real request: it ends when it is aborted.
      const instead = await Promise.race([
        s.before?.(method, path),
        new Promise<never>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
        ),
      ]);
      if (instead) return instead;
      const headers = new Headers(init.headers);
      return answer(s, { method, path, headers, body: bytesOf(init.body ?? "") }, () => `v${++n}`);
    },
  };
  return s;
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function fakeGithub(about: { private: boolean } = { private: true }): FakeStorage {
  const repo = "/repos/me/data";
  return storage({ kind: "github", repo: "me/data", token: "T" }, (s, r, next) => {
    if (r.headers.get("authorization") !== "Bearer T") return json({}, 401);
    if (r.path === repo) return json({ ...about, permissions: { push: true } });
    if (r.path.startsWith(`${repo}/git/blobs/`)) {
      const sha = r.path.slice(`${repo}/git/blobs/`.length);
      const found = [...s.files.values()].find((f) => f.version === sha);
      return found ? new Response(found.bytes as Uint8Array<ArrayBuffer>) : json({}, 404);
    }
    const path = r.path.slice(`${repo}/contents/`.length);
    const file = s.files.get(path);
    if (r.method === "GET") {
      if (!file) return json({ message: "Not Found" }, 404);
      const small = file.bytes.length <= 1_000_000;
      return json({
        type: "file",
        sha: file.version,
        size: file.bytes.length,
        encoding: small ? "base64" : "none",
        content: small ? b64(file.bytes) : "",
      });
    }
    const sent = JSON.parse(new TextDecoder().decode(r.body)) as { content: string; sha?: string };
    // Nothing is ever deleted there.
    if (r.method !== "PUT") throw new Error(`${r.method} ${path}`);
    if (file && sent.sha === undefined) return json({ message: '"sha" wasn\'t supplied.' }, 422);
    if (sent.sha !== file?.version) return json({ message: "does not match" }, 409);
    s.files.set(path, {
      bytes: new Uint8Array(Buffer.from(sent.content, "base64")),
      version: next(),
    });
    return json({}, file ? 200 : 201);
  });
}

function conditional(
  s: FakeStorage,
  path: string,
  r: { method: string; headers: Headers; body: Uint8Array<ArrayBuffer> },
  next: () => string,
  loose: boolean,
  missing: Response,
): Response {
  const file = s.files.get(path);
  if (r.method === "GET")
    return file
      ? new Response(file.bytes as Uint8Array<ArrayBuffer>, { headers: { etag: file.version } })
      : missing;
  const match = r.headers.get("if-match");
  if (r.method === "DELETE") {
    // Only what a check wrote.
    if (!/\.parts\/probe-\w+$/.test(path)) throw new Error(`DELETE ${path}`);
    s.files.delete(path);
    return new Response(null, { status: 204 });
  }
  const none = r.headers.get("if-none-match");
  if (!loose && ((none === "*" && file) || (match !== null && match !== file?.version)))
    return new Response("", { status: 412 });
  s.files.set(path, { bytes: r.body.slice(), version: `"${next()}"` });
  return new Response("", { headers: { etag: s.files.get(path)?.version as string } });
}

/** `loose`: ignores the version it is told to replace. */
export function fakeS3({ loose = false } = {}): FakeStorage {
  const target: TargetInput = {
    kind: "s3",
    endpoint: "https://s3.example.com",
    region: "auto",
    bucket: "b",
    accessKeyId: "AK",
    secretAccessKey: "SK",
  };
  return storage(target, (s, r, next) => {
    if (!r.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 Credential=AK/"))
      return new Response("", { status: 403 });
    if (!r.path.startsWith("/b/"))
      return new Response("<Code>NoSuchBucket</Code>", { status: 404 });
    const missing = new Response("<Code>NoSuchKey</Code>", { status: 404 });
    return conditional(s, r.path.slice(3), r, next, loose, missing);
  });
}
