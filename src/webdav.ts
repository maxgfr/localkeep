import { b64, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";
import {
  type Answer,
  ask,
  BINARY,
  condition,
  encodePath,
  etag,
  type Net,
  probeName,
  proveConditions,
  REST_MS,
  RETRIES,
  refused,
} from "./net.js";
import type { Remote } from "./remote.js";
import { filePath, partPath } from "./target.js";
import type { WebdavTarget } from "./types.js";

/** Accepted is not written: it may still fail. */
const isDone = (a: Answer) => a.ok && a.status !== 202;

/** Nextcloud gives the same version to all that is written to a file in one second. */
const SECOND_MS = 1_100;

/**
 * Nextcloud, ownCloud, a NAS, or any WebDAV server that keeps to `If-Match`, which `check` tries. They compare, then
 * write, and some tell versions apart by the second only: of two devices in the same instant, one may still write over
 * the other. The sync sees that the file does not go
 * on from the one it wrote, and joins both: what was deleted may come back, nothing is lost.
 */
export function webdavRemote(t: WebdavTarget, app: string, net: Net): Remote {
  const authorization = `Basic ${b64(utf8(`${t.username}:${t.password}`))}`;
  const call = (
    method: string,
    path: string,
    body?: Uint8Array,
    extra: Record<string, string> = {},
  ) =>
    ask(net, `${t.url}/${encodePath(path)}`, {
      method,
      headers: { authorization, ...extra },
      ...(body ? { body } : {}),
    });
  /** The folders above a file: a server makes none by itself. */
  const makeFolders = async (path: string) => {
    const names = path.split("/").slice(0, -1);
    for (let i = 1; i <= names.length; i++) {
      const a = await call("MKCOL", `${names.slice(0, i).join("/")}/`);
      // 405: it is there. 409 says that the one above is not, and the address is then not the right one.
      if (a.status === 409) throw new KeepError("not-found", "not-found (409)", 409);
      if (!a.ok && a.status !== 405) throw refused(a);
    }
  };
  const read = async (path: string) => {
    const a = await call("GET", path);
    if (a.status === 404) return undefined;
    if (!a.ok) throw refused(a);
    return a;
  };
  const file = async (path: string) => {
    const a = await read(path);
    return a && { bytes: a.bytes, version: etag(a) };
  };
  /** Nextcloud locks a file while it is written: the next one waits, and is then told what became of it. */
  const send = async (path: string, bytes: Uint8Array, extra: Record<string, string>) => {
    for (let i = 0; ; i++) {
      const a = await call("PUT", path, bytes, { ...BINARY, ...extra });
      if (a.status !== 423 || i === RETRIES) return a;
      await net.rest(REST_MS);
    }
  };
  const put = async (path: string, bytes: Uint8Array, extra: Record<string, string> = {}) => {
    let a = await send(path, bytes, extra);
    // No folder yet: 409 by the standard, 403 or 404 on some.
    if ([403, 404, 409].includes(a.status)) {
      await makeFolders(path);
      a = await send(path, bytes, extra);
    }
    if (!isDone(a)) throw refused(a);
  };
  const write = async (path: string, bytes: Uint8Array, version: string | undefined) => {
    if (version === undefined) return put(path, bytes, condition(version));
    // It was read: its folder is there, or it went away with it.
    const a = await send(path, bytes, condition(version));
    if (a.status === 404 || a.status === 409) throw new KeepError("conflict", "conflict", a.status);
    if (!isDone(a)) throw refused(a);
  };
  const main = filePath(t, app);
  return {
    read: () => file(main),
    write: (bytes, version) => write(main, bytes, version),
    async readPart(name) {
      return (await read(partPath(t, app, name)))?.bytes;
    },
    writePart: (name, bytes) => put(partPath(t, app, name), bytes),
    check() {
      const path = partPath(t, app, probeName());
      return proveConditions(
        {
          get: () => file(path),
          put: (bytes, version) => write(path, bytes, version),
          // The only thing ever deleted: a file of its own, made a moment ago.
          drop: async () => void (await call("DELETE", path)),
        },
        net.rest,
        SECOND_MS,
      );
    },
  };
}
