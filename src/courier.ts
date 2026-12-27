import { type CourierAnswer, type CourierRequest, PROTOCOL } from "./courier-protocol.js";
import { asKeepError, KeepError } from "./errors.js";
import type { Remote, RemoteFile } from "./remote.js";
import type { Target } from "./types.js";

/** How long the page may take to open, then to say again that it is at work: it may have died without a word. */
const READY_MS = 15_000;
const SILENCE_MS = 180_000;

interface Connection {
  ask(request: Omit<CourierRequest, "id">): Promise<unknown>;
  /** Takes the page away: all that was asked rejects at once. */
  drop(error: KeepError): void;
}

/** Opens `localkeep.html` in a hidden frame. */
function connect(address: string | URL): Connection {
  const url = new URL(address, document.baseURI);
  if (url.origin !== location.origin)
    throw new KeepError("courier", "localkeep.html must be on the app's own origin");
  const { port1, port2 } = new MessageChannel();
  const page = document.createElement("iframe");
  page.hidden = true;
  page.title = "localkeep";
  page.setAttribute("aria-hidden", "true");
  page.tabIndex = -1;
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drop = (_: KeepError) => {};
  const gone = new Promise<never>((_, reject) => {
    drop = (error) => {
      clearTimeout(timer);
      port1.close();
      page.remove();
      reject(error);
    };
  });
  gone.catch(() => {});
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  /** From now on, silence means that the page is dead. */
  const listen = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => drop(new KeepError("courier", `${url.pathname} did not answer`)), ms);
  };
  const ready = new Promise<void>((resolve) => {
    port1.onmessage = ({ data }: MessageEvent<CourierAnswer>) => {
      if ("ready" in data) {
        clearTimeout(timer);
        if (data.ready === PROTOCOL) return resolve();
        const why = `${url.pathname} is of another version of localkeep`;
        return drop(new KeepError("courier", why));
      }
      if ("alive" in data) return listen(SILENCE_MS);
      const call = waiting.get(data.id);
      waiting.delete(data.id);
      if (waiting.size === 0) clearTimeout(timer);
      if ("error" in data)
        call?.reject(new KeepError(data.error.code, data.error.message, data.error.status));
      else call?.resolve(data.result);
    };
  });
  listen(READY_MS);
  page.onload = () => {
    page.onload = null;
    page.contentWindow?.postMessage({ localkeep: PROTOCOL }, location.origin, [port2]);
  };
  page.src = url.href;
  (document.body ?? document.documentElement).append(page);

  return {
    drop,
    async ask(request) {
      await Promise.race([ready, gone]);
      const id = ++last;
      const done = new Promise<unknown>((resolve, reject) => waiting.set(id, { resolve, reject }));
      listen(SILENCE_MS);
      port1.postMessage({ id, ...request } satisfies CourierRequest);
      return Promise.race([done, gone]);
    },
  };
}

/**
 * The storage, through a hidden page of the same origin that has its own Content Security Policy. Loaded at the first
 * request. It is given sealed bytes and the storage's credentials, never the key nor the app's data.
 */
export function courier(address: string | URL): {
  remote(target: Target, app: string, signal?: AbortSignal): Remote;
  close(): void;
} {
  let connection: Connection | undefined;
  const close = () => {
    connection?.drop(new KeepError("stopped"));
    connection = undefined;
  };
  return {
    close,
    remote(target, app, signal) {
      const call = async <T>(op: CourierRequest["op"], ...args: unknown[]): Promise<T> => {
        if (signal?.aborted) throw new KeepError("stopped");
        // What it is doing ends with the page, whether it still answers or not.
        signal?.addEventListener("abort", close);
        try {
          connection ??= connect(address);
          return (await connection.ask({ op, target, app, args })) as T;
        } catch (cause) {
          const error = asKeepError(cause, "courier");
          if (error.code === "courier") close();
          throw error;
        } finally {
          signal?.removeEventListener("abort", close);
        }
      };
      return {
        read: () => call<RemoteFile | undefined>("read"),
        write: (bytes, version) => call("write", bytes, version),
        readPart: (name) => call<Uint8Array | undefined>("readPart", name),
        writePart: (name, bytes) => call("writePart", name, bytes),
        check: () => call("check"),
      };
    },
  };
}
