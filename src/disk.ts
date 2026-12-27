import { digest, hex } from "./bytes.js";
import { KeepError } from "./errors.js";
import { type Net, probeName, proveConditions } from "./net.js";
import type { Remote, RemoteFile } from "./remote.js";
import { filePath, partPath } from "./target.js";
import type { DiskTarget } from "./types.js";

/** Chromium's part of a handle, missing from the standard types. */
type Asking = FileSystemDirectoryHandle & {
  queryPermission?(how: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission?(how: { mode: "readwrite" }): Promise<PermissionState>;
};
const MODE = { mode: "readwrite" } as const;

/** The browser forgets, from one visit to the next, that the user let this page in. `ask`: a button was just pressed. */
export async function letIn(root: Asking, ask: boolean): Promise<void> {
  let state = (await root.queryPermission?.(MODE)) ?? "granted";
  // Rejects when the button was pressed too long ago: pressed again, it will do.
  if (state === "prompt" && ask)
    state = (await root.requestPermission?.(MODE).catch(() => undefined)) ?? "denied";
  if (state !== "granted") throw new KeepError("permission");
}

function failure(error: unknown): KeepError {
  if (error instanceof KeepError) return error;
  const { name = "", message = String(error) } = (error ?? {}) as Partial<Error>;
  if (name === "NotFoundError" || name === "TypeMismatchError") return new KeepError("not-found");
  if (name === "NotAllowedError" || name === "SecurityError") return new KeepError("permission");
  if (name === "QuotaExceededError") return new KeepError("quota");
  // Held by another program, or changed while it was read.
  if (name === "NoModificationAllowedError" || name === "NotReadableError")
    return new KeepError("busy");
  return new KeepError("server", message);
}

/**
 * A folder of this device, which another program may send elsewhere (Google Drive, iCloud, Dropbox, OneDrive, Syncthing).
 * The version of a file is its content. Compared, then written, as with WebDAV: when two devices write before that program
 * has brought one the other's file, the next sync joins both.
 */
export function diskRemote(t: DiskTarget, app: string, net: Net, root: Asking): Remote {
  const attempt = async <T>(work: () => Promise<T>): Promise<T> => {
    if (net.signal?.aborted) throw new KeepError("stopped");
    try {
      return await work();
    } catch (error) {
      throw failure(error);
    }
  };
  const split = (path: string) => {
    const names = path.split("/");
    return { name: names.pop() as string, above: names };
  };
  const folderOf = async (above: string[], create: boolean) => {
    let at: FileSystemDirectoryHandle = root;
    for (const name of above) at = await at.getDirectoryHandle(name, { create });
    return at;
  };
  const isMissing = (error: unknown) => (error as Error)?.name === "NotFoundError";
  const get = (path: string) =>
    attempt(async (): Promise<RemoteFile | undefined> => {
      const { name, above } = split(path);
      try {
        const file = await (await folderOf(above, false)).getFileHandle(name);
        const bytes = new Uint8Array(await (await file.getFile()).arrayBuffer());
        // Empty: made by a writing that did not end.
        return bytes.length > 0 ? { bytes, version: hex(await digest(bytes)) } : undefined;
      } catch (error) {
        if (!isMissing(error)) throw error;
        // No file there, or no folder any more: moved, or on a disk that was taken out. That one is no empty storage.
        await (root as unknown as { keys(): AsyncIterator<string> }).keys().next();
        return undefined;
      }
    });
  const put = (path: string, bytes: Uint8Array) =>
    attempt(async () => {
      const { name, above } = split(path);
      const file = await (await folderOf(above, true)).getFileHandle(name, { create: true });
      // Takes the file's place once it is closed: whoever reads it meanwhile has the whole of the one before.
      const writing = await file.createWritable();
      try {
        await writing.write(bytes as Uint8Array<ArrayBuffer>);
      } catch (error) {
        await writing.abort().catch(() => {});
        throw error;
      }
      await writing.close();
    });
  const replace = async (path: string, bytes: Uint8Array, version: string | undefined) => {
    if ((await get(path))?.version !== version) throw new KeepError("conflict");
    await put(path, bytes);
  };
  const main = filePath(t, app);
  return {
    read: () => get(main),
    write: (bytes, version) => replace(main, bytes, version),
    async readPart(name) {
      return (await get(partPath(t, app, name)))?.bytes;
    },
    writePart: (name, bytes) => put(partPath(t, app, name), bytes),
    check() {
      const path = partPath(t, app, probeName());
      return proveConditions(
        {
          get: () => get(path),
          put: (bytes, version) => replace(path, bytes, version),
          drop: () =>
            attempt(async () => {
              const { name, above } = split(path);
              await (await folderOf(above, false)).removeEntry(name);
            }),
        },
        net.rest,
      );
    },
  };
}
