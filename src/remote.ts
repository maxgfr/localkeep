import { type Bytes, b64, digest, fromB64, hex, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";
import { filePath, partPath } from "./target.js";
import type { GithubTarget, S3Target, Target, TargetKind } from "./types.js";

/**
 * The app's file on the user's storage, and its large contents beside it. A write only replaces the version that was
 * read: of two devices syncing at once, the second one reads again. Everything is sealed before it comes here. No
 * pqbox in this module: the courier page runs it too, and only has WebCrypto. Nothing here deletes a file or a content.
 */
export interface RemoteFile {
  bytes: Uint8Array;
  /** What the storage calls this version of the file. */
  version: string;
}

export interface Remote {
  /** Undefined when there is no file yet. */
  read(): Promise<RemoteFile | undefined>;
  /** Replaces this version of the file, or creates it when there was none; rejects with `conflict` otherwise. */
  write(bytes: Uint8Array, version: string | undefined): Promise<void>;
  /** Undefined when it is not there. */
  readPart(name: string): Promise<Uint8Array | undefined>;
  writePart(name: string, bytes: Uint8Array): Promise<void>;
  /**
   * Rejects with `unsafe` when this storage replaces a file whatever version it was told, which would let a device
   * erase what another one wrote. Tried on an object made for that and deleted after, never on the app's file.
   */
  check(): Promise<void>;
}

/**
 * The most a sealed file and all of an app's files may weigh. GitHub reads files up to 100 MB but takes them as base64
 * in one JSON request, and a repository is meant to stay under a few GB with everything it ever held.
 */
export const LIMITS: Record<TargetKind, { file: number; total: number }> = {
  github: { file: 20e6, total: 500e6 },
  s3: { file: 100e6, total: 5e9 },
};

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

interface Net {
  fetch: Fetch;
  signal: AbortSignal | undefined;
  rest(ms: number): Promise<void>;
  /** What a request that got no answer means here. */
  unreachable: "network" | "cors";
}

/** A minute, and more for what is heavy: 50 kB a second at least. */
const TIMEOUT_MS = 60_000;
const MS_PER_BYTE = 1 / 50;
/** What an answer that does not say may weigh. */
const UNKNOWN_LENGTH = 10e6;
const RETRIES = 5;
const REST_MS = 1_200;

interface Ask {
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}
interface Answer {
  ok: boolean;
  status: number;
  headers: Headers;
  bytes: Bytes;
  text(): string;
}

async function ask(net: Net, url: string, a: Ask): Promise<Answer> {
  if (net.signal?.aborted) throw new KeepError("stopped");
  const control = new AbortController();
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const allow = (bytes: number) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        late = true;
        control.abort();
      },
      TIMEOUT_MS + bytes * MS_PER_BYTE,
    );
  };
  allow(a.body?.length ?? 0);
  const stop = () => control.abort();
  net.signal?.addEventListener("abort", stop);
  try {
    const response = await net.fetch(url, {
      method: a.method,
      ...(a.headers ? { headers: a.headers } : {}),
      ...(a.body === undefined ? {} : { body: a.body as string | Bytes }),
      // Never the browser's copy: what was written a moment ago must be read back.
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      // Never followed: a 307 would send the file again, to wherever it says. Not "error", which looks as no answer.
      redirect: "manual",
      signal: control.signal,
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400))
      throw new KeepError("moved");
    allow(Number(response.headers.get("content-length")) || UNKNOWN_LENGTH);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      bytes,
      text: () => new TextDecoder().decode(bytes),
    };
  } catch (error) {
    if (error instanceof KeepError) throw error;
    if (net.signal?.aborted) throw new KeepError("stopped");
    if (globalThis.navigator?.onLine === false) throw new KeepError("offline");
    throw new KeepError(late ? "network" : net.unreachable);
  } finally {
    clearTimeout(timer);
    net.signal?.removeEventListener("abort", stop);
  }
}

function refused(a: Answer): KeepError {
  const { status } = a;
  const as = (code: ConstructorParameters<typeof KeepError>[0]) =>
    new KeepError(code, `${code} (${status})`, status);
  if (status === 401) return as("auth");
  if (
    status === 429 ||
    status === 503 ||
    (status === 403 &&
      (a.headers.get("x-ratelimit-remaining") === "0" || a.headers.has("retry-after")))
  )
    return as("busy");
  if (status === 403) return as("forbidden");
  if (status === 404) return as("not-found");
  if (status === 409 || status === 412) return as("conflict");
  if (status === 413) return as("too-big");
  if (status === 507) return as("quota");
  return as("server");
}

/** The version a storage gives in its `ETag`; a compressed answer marks it weak, the file is the same. */
function etag(a: Answer): string {
  const tag = a.headers.get("etag")?.replace(/^W\//, "");
  if (!tag) throw new KeepError("no-version");
  return tag;
}
const condition = (version: string | undefined): Record<string, string> =>
  version === undefined ? { "if-none-match": "*" } : { "if-match": version };

/** A path as it goes in an address: each part percent-encoded, as S3 signs it. */
const encodePart = (part: string) =>
  encodeURIComponent(part).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodePath = (path: string) => path.split("/").map(encodePart).join("/");

const BINARY = { "content-type": "application/octet-stream" };

// --- GitHub ---

const GITHUB = "https://api.github.com";

function githubRemote(t: GithubTarget, app: string, net: Net): Remote {
  const call = (path: string, a: Partial<Ask> = {}, accept = "application/vnd.github+json") =>
    ask(net, `${GITHUB}/repos/${t.repo}${path}`, {
      method: "GET",
      ...a,
      headers: {
        accept,
        authorization: `Bearer ${t.token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
  const contents = (path: string) => `/contents/${encodePath(path)}`;
  const get = async (path: string): Promise<RemoteFile | undefined> => {
    const found = await call(contents(path), {}, "application/vnd.github.object+json");
    if (found.status === 404) return undefined;
    if (!found.ok) throw refused(found);
    const f = json<{
      type?: string;
      sha?: string;
      content?: string;
      encoding?: string;
    }>(found);
    if (f.type !== "file" || !f.sha) throw new KeepError("not-found");
    if (f.encoding === "base64" && f.content) return { bytes: fromB64(f.content), version: f.sha };
    // Over 1 MB, the contents come apart.
    const blob = await call(`/git/blobs/${f.sha}`, {}, "application/vnd.github.raw+json");
    if (!blob.ok) throw refused(blob);
    return { bytes: blob.bytes, version: f.sha };
  };
  const put = (path: string, bytes: Uint8Array, version?: string) =>
    call(contents(path), {
      method: "PUT",
      body: JSON.stringify({
        message: `chore: sync ${app}`,
        content: b64(bytes),
        ...(version === undefined ? {} : { sha: version }),
      }),
    });
  /** GitHub's answer for a file that is there and was not named by its version. */
  const exists = (a: Answer) => a.status === 422 && /\bsha\b/i.test(a.text());
  const main = filePath(t, app);
  return {
    async read() {
      const [repo, found] = await Promise.all([
        call(""),
        get(main).then(
          (file) => ({ file }),
          (error: unknown) => ({ error }),
        ),
      ]);
      if (!repo.ok) throw refused(repo);
      const about = json<{ private?: boolean; permissions?: { push?: boolean } }>(repo);
      // Sealed or not, personal data has no place where anyone can download it.
      if (!about.private) throw new KeepError("public");
      if (about.permissions?.push === false) throw new KeepError("forbidden");
      if ("error" in found) throw found.error;
      return found.file;
    },
    async write(bytes, version) {
      const a = await put(main, bytes, version);
      if (a.ok) return;
      throw exists(a) ? new KeepError("conflict", "conflict", 422) : refused(a);
    },
    async readPart(name) {
      return (await get(partPath(t, app, name)))?.bytes;
    },
    async writePart(name, bytes) {
      for (let i = 0; ; i++) {
        const a = await put(partPath(t, app, name), bytes);
        // Already there: an earlier try whose answer was lost.
        if (a.ok || exists(a)) return;
        // Another file of the repository was written at the same moment.
        if (a.status !== 409 || i === RETRIES) throw refused(a);
        await net.rest(REST_MS);
      }
    },
    // GitHub always refuses another version, and would keep each try as a commit.
    async check() {},
  };
}

function json<T>(a: Answer): T {
  try {
    return JSON.parse(a.text()) as T;
  } catch {
    throw new KeepError("server", "the storage answered something else", a.status);
  }
}

// --- S3 and compatible storages (AWS, Cloudflare R2, Backblaze B2, Scaleway, MinIO) ---

export interface SignedRequest {
  method: string;
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payload: Uint8Array;
  now: Date;
}

async function hmac(key: Uint8Array, message: string): Promise<Bytes> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const k = await crypto.subtle.importKey("raw", key as Bytes, algorithm, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(message)));
}

/** AWS Signature Version 4 of a request: the headers to send with it. */
export async function signS3(r: SignedRequest): Promise<Record<string, string>> {
  const url = new URL(r.url);
  const at = r.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = at.slice(0, 8);
  const hash = hex(await digest(r.payload));
  const headers = { host: url.host, "x-amz-content-sha256": hash, "x-amz-date": at };
  const signed = Object.keys(headers).join(";");
  const canonical = [
    r.method,
    url.pathname,
    [...url.searchParams]
      .map((pair) => pair.map(encodePart).join("="))
      .sort()
      .join("&"),
    ...Object.entries(headers).map(([k, v]) => `${k}:${v}`),
    "",
    signed,
    hash,
  ].join("\n");
  const scope = `${day}/${r.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", at, scope, hex(await digest(utf8(canonical)))].join("\n");
  let key: Bytes = utf8(`AWS4${r.secretAccessKey}`);
  for (const part of [day, r.region, "s3", "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  return {
    "x-amz-content-sha256": hash,
    "x-amz-date": at,
    authorization: `AWS4-HMAC-SHA256 Credential=${r.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

/** What `proveConditions` needs of a storage, on a path of its own. */
interface Probe {
  get(): Promise<RemoteFile | undefined>;
  put(bytes: Uint8Array, version: string | undefined): Promise<void>;
  drop(): Promise<void>;
}

/** Some storages ignore the condition without a word; others never recognise the version they gave. */
async function proveConditions(probe: Probe, rest: Net["rest"]): Promise<void> {
  const accepts = (text: string, version: string | undefined) =>
    probe.put(utf8(text), version).then(
      () => true,
      (error) => {
        if (error instanceof KeepError && error.code === "conflict") return false;
        throw error;
      },
    );
  const unsafe = () => new KeepError("unsafe");
  try {
    if (!(await accepts("1", undefined))) throw unsafe();
    if (await accepts("2", undefined)) throw unsafe();
    // The version it gives must be one it takes back; one failure may only be of a moment.
    for (let i = 0; ; i++) {
      const file = await probe.get();
      if (i === RETRIES) throw unsafe();
      if (file && (await accepts("3", '"another-version"'))) throw unsafe();
      if (file && (await accepts("4", file.version))) {
        // And no longer be good once the file has changed.
        if (await accepts("5", file.version)) throw unsafe();
        return;
      }
      await rest(REST_MS);
    }
  } finally {
    // A few bytes that say nothing: not a reason to fail.
    await probe.drop().catch(() => {});
  }
}
const probeName = () => `probe-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;

function s3Remote(t: S3Target, app: string, net: Net): Remote {
  // The bucket in the path, not in the host: every compatible storage has it, with one certificate.
  const call = async (
    method: string,
    path: string,
    payload: Uint8Array = new Uint8Array(),
    extra: Record<string, string> = {},
  ) => {
    const url = `${t.endpoint}/${encodePath(`${t.bucket}/${path}`)}`;
    return ask(net, url, {
      method,
      headers: { ...(await signS3({ ...t, method, url, payload, now: new Date() })), ...extra },
      ...(method === "PUT" ? { body: payload } : {}),
    });
  };
  const get = async (path: string) => {
    const a = await call("GET", path);
    if (a.status === 404) {
      if (a.text().includes("NoSuchBucket")) throw new KeepError("not-found", "NoSuchBucket", 404);
      return undefined;
    }
    if (!a.ok) throw refused(a);
    return a;
  };
  const main = filePath(t, app);
  const read = async (path: string) => {
    const a = await get(path);
    return a && { bytes: a.bytes, version: etag(a) };
  };
  const write = async (path: string, bytes: Uint8Array, version: string | undefined) => {
    const a = await call("PUT", path, bytes, { ...BINARY, ...condition(version) });
    if (a.ok) return;
    // The file was deleted since it was read: read again, and make it anew.
    throw a.status === 404 && version !== undefined
      ? new KeepError("conflict", "conflict", 404)
      : refused(a);
  };
  return {
    read: () => read(main),
    write: (bytes, version) => write(main, bytes, version),
    async readPart(name) {
      return (await get(partPath(t, app, name)))?.bytes;
    },
    async writePart(name, bytes) {
      const a = await call("PUT", partPath(t, app, name), bytes, BINARY);
      if (!a.ok) throw refused(a);
    },
    check() {
      const path = partPath(t, app, probeName());
      return proveConditions(
        {
          get: () => read(path),
          put: (bytes, version) => write(path, bytes, version),
          // The only thing ever deleted: an object of its own, made a moment ago.
          drop: async () => void (await call("DELETE", path)),
        },
        net.rest,
      );
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function openRemote(
  target: Target,
  app: string,
  {
    fetch = (url, init) => globalThis.fetch(url, init),
    signal,
    rest = sleep,
  }: { fetch?: Fetch; signal?: AbortSignal; rest?: (ms: number) => Promise<void> } = {},
): Remote {
  const net = { fetch, signal, rest };
  return target.kind === "github"
    ? githubRemote(target, app, { ...net, unreachable: "network" })
    : s3Remote(target, app, { ...net, unreachable: "cors" });
}
