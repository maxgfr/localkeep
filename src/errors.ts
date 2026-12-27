/** Why something was refused or failed. The panel has one plain sentence for each. */
export type KeepErrorCode =
  /** This device is offline. */
  | "offline"
  /** The storage could not be reached. */
  | "network"
  /** The bucket or the server could not be read from this page: unreachable, or its CORS settings are missing. */
  | "cors"
  /** The credentials were refused. */
  | "auth"
  /** The credentials work, but not for this file. */
  | "forbidden"
  /** The browser no longer lets this page in the folder of this device: a sync asked for by a button asks the user. */
  | "permission"
  /** This browser gives pages no folder of the device. */
  | "no-folders"
  /** The repository, bucket or folder does not exist, or the credentials do not see it. */
  | "not-found"
  /** The GitHub repository is public. */
  | "public"
  /** The storage does not tell which version of the file it gave: a write could lose another device's. */
  | "no-version"
  /** The storage writes over the file whatever version it was told to replace. */
  | "unsafe"
  /** The file changed since it was read; other devices kept writing. */
  | "conflict"
  /** The file was written with another key, or is damaged. */
  | "key"
  /** The file belongs to another app. */
  | "other-app"
  /** The file was written by a newer version of the app. */
  | "version"
  /** A setup code, or settings, of a later version name a kind of storage (`message`) that this one does not know. */
  | "kind"
  /** The file is over what this storage takes. */
  | "too-big"
  /** The storage is full. */
  | "quota"
  /** The storage asks to slow down. */
  | "busy"
  /** The storage answered with an error. */
  | "server"
  /** The storage is at another address: a repository that was renamed, a bucket of another region. */
  | "moved"
  /** Some of this device's data cannot be read or saved: `message` names the record. */
  | "data"
  /** This browser has no room left: nothing was changed. */
  | "local-full"
  /** This browser refuses to store the settings (encrypted), or to give them back. They are left as they are. */
  | "local"
  /**
   * A setup with another storage changed the app's data and did not end, or too many are kept here: finish one or give
   * it up first.
   */
  | "unfinished"
  /** This browser has no Web Locks: two tabs could sync at once, and take each other's work for deletions. */
  | "unsupported"
  /** The backup file needs a passphrase, or another one. */
  | "passphrase"
  /** `localkeep.html` did not answer. */
  | "courier"
  /** What was typed cannot be used: `message` names the field. */
  | "invalid"
  /** Stopped before the end: paused, or disconnected. */
  | "stopped"
  | "failed";

export class KeepError extends Error {
  override name = "KeepError";
  constructor(
    readonly code: KeepErrorCode,
    message: string = code,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Any failure as a `KeepError`; what the browser says of a full disk is recognised. */
export function asKeepError(error: unknown, otherwise: KeepErrorCode = "failed"): KeepError {
  if (error instanceof KeepError) return error;
  if ((error as { name?: string } | null)?.name === "QuotaExceededError")
    return new KeepError("local-full");
  return new KeepError(otherwise, error instanceof Error ? error.message : String(error));
}
