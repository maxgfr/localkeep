import { type Bytes, b64, digest, fromB64, hex, utf8 } from "./bytes.js";
import { diskRemote } from "./disk.js";
import { KeepError } from "./errors.js";
import { giteaRemote, gitlabRemote } from "./forges.js";
import {
  type Answer,
  type Ask,
  ask,
  BINARY,
  condition,
  encodePart,
  encodePath,
  etag,
  type Fetch,
  json,
  type Net,
  probeName,
  proveConditions,
  REST_MS,
  RETRIES,
  refused,
} from "./net.js";
import { filePath, partPath } from "./target.js";
import type { GithubTarget, S3Target, Target, TargetKind } from "./types.js";
import { webdavRemote } from "./webdav.js";

export type { Fetch } from "./net.js";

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
 * in one JSON request, as the other git servers do, and a repository is meant to stay under a few GB with everything it ever held.
 */
export const LIMITS: Record<TargetKind, { file: number; total: number }> = {
  github: { file: 20e6, total: 500e6 },
  gitlab: { file: 20e6, total: 500e6 },
  gitea: { file: 20e6, total: 500e6 },
  s3: { file: 100e6, total: 5e9 },
  webdav: { file: 100e6, total: 5e9 },
  disk: { file: 100e6, total: 5e9 },
};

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
    root,
  }: {
    fetch?: Fetch;
    signal?: AbortSignal;
    rest?: (ms: number) => Promise<void>;
    /** The folder of a `disk`. */
    root?: FileSystemDirectoryHandle | undefined;
  } = {},
): Remote {
  // Where the address is the user's own, no answer may also be a server that does not let this site in.
  const own: Net = { fetch, signal, rest, unreachable: "cors" };
  const known: Net = { ...own, unreachable: "network" };
  switch (target.kind) {
    case "github":
      return githubRemote(target, app, known);
    case "gitlab":
      return gitlabRemote(target, app, own);
    case "gitea":
      return giteaRemote(target, app, own);
    case "webdav":
      return webdavRemote(target, app, own);
    case "s3":
      return s3Remote(target, app, own);
    case "disk":
      // Chosen in another browser, or forgotten by this one.
      if (!root) throw new KeepError("not-found");
      return diskRemote(target, app, own, root);
  }
}
