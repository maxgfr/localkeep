import { createHash } from "node:crypto";
import type { Fetch } from "../remote.js";
import type { TargetInput as AnyTarget } from "../types.js";

/** A storage that answers calls: not a folder of the device. */
type TargetInput = Exclude<AnyTarget, { handle: FileSystemDirectoryHandle }>;

/** Storages in memory that answer as the real ones do. `before` may answer, or fail, in their place. */
export interface FakeStorage {
  target: TargetInput;
  files: Map<string, { bytes: Uint8Array; version: string }>;
  calls: { method: string; path: string }[];
  before?: (method: string, path: string) => Response | undefined | Promise<Response | undefined>;
  fetch: Fetch;
  /** What a request does, said the same way for every kind: `GET` or `PUT`, and the file it is about. */
  about(url: string, init: RequestInit): { method: string; path: string };
}

interface Received {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: Uint8Array<ArrayBuffer>;
}

const bytesOf = (body: unknown): Uint8Array<ArrayBuffer> =>
  typeof body === "string"
    ? new TextEncoder().encode(body)
    : new Uint8Array(body as Uint8Array<ArrayBuffer>);

function storage(
  target: TargetInput,
  answer: (s: FakeStorage, r: Received, next: () => string) => Response | Promise<Response>,
  named: (r: Received) => { method: string; path: string } = (r) => r,
): FakeStorage {
  let n = 0;
  const receive = (url: string, init: RequestInit): Received => ({
    method: init.method ?? "GET",
    path: decodeURIComponent(new URL(url).pathname),
    query: new URL(url).searchParams,
    headers: new Headers(init.headers),
    body: bytesOf(init.body ?? ""),
  });
  const s: FakeStorage = {
    target,
    files: new Map(),
    calls: [],
    about(url, init) {
      const { method, path } = named(receive(url, init));
      return { method, path };
    },
    async fetch(url, init) {
      const received = receive(url, init);
      const what = s.about(url, init);
      s.calls.push(what);
      // As a real request: it ends when it is aborted.
      const instead = await Promise.race([
        s.before?.(what.method, what.path),
        new Promise<never>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
        ),
      ]);
      if (instead) return instead;
      return answer(s, received, () => `v${++n}`);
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

/** `loose`: ignores the version it is told to replace. `version`: how it names a version of its own. */
export function fakeS3({
  loose = false,
  version,
}: {
  loose?: boolean;
  version?: (bytes: Uint8Array) => string;
} = {}): FakeStorage {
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
    const named = version ? () => version(r.body) : next;
    return conditional(s, r.path.slice(3), r, named, loose, missing);
  });
}

const hashOf = (name: "sha1" | "sha256", ...parts: (string | Uint8Array)[]) => {
  const hash = createHash(name);
  for (const part of parts) hash.update(part as string);
  return hash.digest("hex");
};

/** Codeberg, Forgejo, Gitea: what is over a limit comes apart, and a push that lost a race is an error of the server. */
export function fakeGitea({
  about = { private: true } as { private: boolean; internal?: boolean },
  inline = 10_485_760,
} = {}): FakeStorage {
  const repo = "/api/v1/repos/me/data";
  const target: TargetInput = {
    kind: "gitea",
    url: "https://codeberg.org",
    repo: "me/data",
    token: "T",
  };
  return storage(
    target,
    (s, r) => {
      if (r.headers.get("authorization") !== "token T") return json({}, 401);
      if (r.path === repo) return json({ ...about, permissions: { push: true } });
      if (r.path.startsWith(`${repo}/raw/`)) {
        const file = s.files.get(r.path.slice(`${repo}/raw/`.length));
        return file ? new Response(file.bytes as Uint8Array<ArrayBuffer>) : json({}, 404);
      }
      const path = r.path.slice(`${repo}/contents/`.length);
      const file = s.files.get(path);
      if (r.method === "GET") {
        if (s.files.size === 0) return json([]);
        if (!file) return json({}, 404);
        const whole = file.bytes.length <= inline;
        return json({
          type: "file",
          sha: file.version,
          encoding: whole ? "base64" : null,
          content: whole ? b64(file.bytes) : null,
        });
      }
      const sent = JSON.parse(new TextDecoder().decode(r.body)) as {
        content: string;
        sha?: string;
      };
      if (r.method === "POST" && file) return json({ message: "file already exists" }, 422);
      if (r.method === "PUT" && !file) return json({}, 404);
      if (r.method === "PUT" && sent.sha !== file?.version)
        return json({ message: "sha does not match" }, 422);
      if (r.method !== "PUT" && r.method !== "POST") throw new Error(`${r.method} ${path}`);
      const bytes = new Uint8Array(Buffer.from(sent.content, "base64"));
      s.files.set(path, { bytes, version: hashOf("sha1", `blob ${bytes.length}\0`, bytes) });
      return json({}, file ? 200 : 201);
    },
    putOf,
  );
}
/** A file that is made is a `POST` there. */
const putOf = ({ method, path }: Received) => ({
  method: method === "POST" ? "PUT" : method,
  path,
});

/**
 * GitLab checks `last_commit_id` against one commit and writes on the next: `between` runs there. An action that cannot
 * be done refuses the whole commit, always with a 400.
 */
export function fakeGitlab({
  visibility = "private",
  between,
}: {
  visibility?: string;
  between?: (s: FakeStorage) => void | Promise<void>;
} = {}): FakeStorage {
  const project = "/api/v4/projects/me/data";
  /** None until the first commit makes it. */
  let main: string | null = null;
  /** The files as they were at each commit that was asked for. */
  const seen = new Map<string, FakeStorage["files"]>();
  const target: TargetInput = {
    kind: "gitlab",
    url: "https://gitlab.com",
    repo: "me/data",
    token: "T",
  };
  return storage(
    target,
    async (s, r, next) => {
      if (r.headers.get("authorization") !== "Bearer T") return json({}, 401);
      if (r.path === project) return json({ visibility, default_branch: main });
      const files = `${project}/repository/files/`;
      if (main && r.method === "GET" && r.path === `${project}/repository/commits/${main}`) {
        const id = hashOf("sha1", `commit ${seen.size}`);
        seen.set(id, new Map(s.files));
        return json({ id });
      }
      if (r.method === "GET" && r.path.startsWith(`${project}/repository/commits/`))
        return json({ message: "404 Commit Not Found" }, 404);
      if (r.path.startsWith(files) && r.path.endsWith("/raw")) {
        const ref = r.query.get("ref") ?? "";
        const file = (ref === "HEAD" ? s.files : seen.get(ref))?.get(
          r.path.slice(files.length, -"/raw".length),
        );
        if (!file) return new Response(r.method === "HEAD" ? null : "{}", { status: 404 });
        return new Response(r.method === "HEAD" ? null : (file.bytes as Uint8Array<ArrayBuffer>), {
          headers: {
            "x-gitlab-last-commit-id": file.version,
            "x-gitlab-blob-id": hashOf("sha1", `blob ${file.bytes.length}\0`, file.bytes),
          },
        });
      }
      if (r.method !== "POST" || r.path !== `${project}/repository/commits`)
        throw new Error(`${r.method} ${r.path}`);
      const { branch, actions } = JSON.parse(new TextDecoder().decode(r.body)) as {
        branch: string;
        actions: { action: string; file_path: string; content?: string; last_commit_id?: string }[];
      };
      if (branch !== (main ?? branch))
        return json({ message: "You can only create or edit files when you are on a branch" }, 400);
      for (const a of actions)
        if (a.last_commit_id && s.files.has(a.file_path))
          if (s.files.get(a.file_path)?.version !== a.last_commit_id)
            return json({ message: `The file has changed since: ${a.file_path}` }, 400);
      await between?.(s);
      const commit = next();
      const after = new Map(s.files);
      for (const { action, file_path, content = "" } of actions) {
        if (action === "create" && after.has(file_path))
          return json({ message: "A file with this name already exists" }, 400);
        if (action !== "create" && !after.has(file_path))
          return json({ message: "A file with this name doesn't exist" }, 400);
        if (action === "delete") {
          // Only the turn that a write takes.
          if (!/\.parts\/turn-[0-9a-f]{40}$/.test(file_path))
            throw new Error(`delete ${file_path}`);
          after.delete(file_path);
        } else
          after.set(file_path, {
            bytes: new Uint8Array(Buffer.from(content, "base64")),
            version: commit,
          });
      }
      main = branch;
      s.files.clear();
      for (const [path, file] of after) s.files.set(path, file);
      return json({ id: commit }, 201);
    },
    committed,
  );
}

/** What git calls these contents. */
export const gitName = (bytes: Uint8Array) => hashOf("sha1", `blob ${bytes.length}\0`, bytes);

/** All is written through commits: the file it is about comes first. */
const committed = ({ method, path, body }: Received) => {
  if (method !== "POST")
    return { method: method === "HEAD" ? "GET" : method, path: path.replace(/\/raw$/, "") };
  const { actions } = JSON.parse(new TextDecoder().decode(body));
  return { method: "PUT", path: `/${actions[0].file_path}` };
};

/**
 * `loose`: ignores the version it is told to replace. `second`: gives one version to all that is written in one, as
 * Nextcloud does. A folder must be made before a file goes in it.
 */
export function fakeWebdav({
  loose = false,
  second,
}: {
  loose?: boolean;
  second?: () => number;
} = {}): FakeStorage {
  const root = "/dav/files/me";
  const folders = new Set([""]);
  const target: TargetInput = {
    kind: "webdav",
    url: `https://cloud.example.com${root}`,
    username: "me",
    password: "p\u00e9",
  };
  const above = (path: string) => path.split("/").slice(0, -1).join("/");
  return storage(target, (s, r, next) => {
    if (r.headers.get("authorization") !== `Basic ${b64(new TextEncoder().encode("me:p\u00e9"))}`)
      return new Response("", { status: 401 });
    const path = r.path.slice(root.length + 1).replace(/\/$/, "");
    if (r.method === "MKCOL") {
      if (folders.has(path)) return new Response("", { status: 405 });
      if (!folders.has(above(path))) return new Response("", { status: 409 });
      folders.add(path);
      return new Response("", { status: 201 });
    }
    if (r.method === "PUT" && !folders.has(above(path))) return new Response("", { status: 409 });
    const version = second ? () => `s${second()}` : next;
    return conditional(s, path, r, version, loose, new Response("", { status: 404 }));
  });
}

/** Every kind of storage, by the name the tests give it. */
export const STORAGES = [
  ["GitHub", fakeGithub],
  ["GitLab", fakeGitlab],
  ["Codeberg", fakeGitea],
  ["S3", fakeS3],
  ["WebDAV", fakeWebdav],
] as const;
