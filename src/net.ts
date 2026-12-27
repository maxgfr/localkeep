import { type Bytes, hex, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";
import type { RemoteFile } from "./remote.js";

/** What every storage shares: one request, what its refusal means, and the proof that it keeps to a condition. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface Net {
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
export const RETRIES = 5;
export const REST_MS = 1_200;

export interface Ask {
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}
export interface Answer {
  ok: boolean;
  status: number;
  headers: Headers;
  bytes: Bytes;
  text(): string;
}

export async function ask(net: Net, url: string, a: Ask): Promise<Answer> {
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

export function refused(a: Answer): KeepError {
  const { status } = a;
  const as = (code: ConstructorParameters<typeof KeepError>[0]) =>
    new KeepError(code, `${code} (${status})`, status);
  if (status === 401) return as("auth");
  if (
    status === 423 ||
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
export function etag(a: Answer): string {
  const tag = a.headers.get("etag")?.replace(/^W\//, "");
  if (!tag) throw new KeepError("no-version");
  return tag;
}
export const condition = (version: string | undefined): Record<string, string> =>
  version === undefined ? { "if-none-match": "*" } : { "if-match": version };

/** A path as it goes in an address: each part percent-encoded, as S3 signs it. */
export const encodePart = (part: string) =>
  encodeURIComponent(part).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
export const encodePath = (path: string) => path.split("/").map(encodePart).join("/");

export const BINARY = { "content-type": "application/octet-stream" };

export function json<T>(a: Answer): T {
  try {
    return JSON.parse(a.text()) as T;
  } catch {
    throw new KeepError("server", "the storage answered something else", a.status);
  }
}

/** What `proveConditions` needs of a storage, on a path of its own. */
interface Probe {
  get(): Promise<RemoteFile | undefined>;
  put(bytes: Uint8Array, version: string | undefined): Promise<void>;
  drop(): Promise<void>;
}

/**
 * Some storages ignore the condition without a word; others never recognise the version they gave. Each try has a length
 * of its own: Nextcloud makes its version from the second and the size, and the same ones twice are no change to it.
 */
export async function proveConditions(probe: Probe, rest: Net["rest"]): Promise<void> {
  const accepts = (size: number, version: string | undefined) =>
    probe.put(utf8("0".repeat(size)), version).then(
      () => true,
      (error) => {
        if (error instanceof KeepError && error.code === "conflict") return false;
        throw error;
      },
    );
  const unsafe = () => new KeepError("unsafe");
  try {
    if (!(await accepts(1, undefined))) throw unsafe();
    if (await accepts(2, undefined)) throw unsafe();
    // The version it gives must be one it takes back; one failure may only be of a moment.
    for (let i = 0; ; i++) {
      const file = await probe.get();
      if (i === RETRIES) throw unsafe();
      if (file && (await accepts(3, '"another-version"'))) throw unsafe();
      if (file && (await accepts(4, file.version))) {
        // And no longer be good once the file has changed.
        if (await accepts(5, file.version)) throw unsafe();
        return;
      }
      await rest(REST_MS);
    }
  } finally {
    // A few bytes that say nothing: not a reason to fail.
    await probe.drop().catch(() => {});
  }
}
export const probeName = () => `probe-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
