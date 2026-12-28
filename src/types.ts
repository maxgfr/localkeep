import type { KeepErrorCode } from "./errors.js";

/**
 * The app's data: a stable key (`store/id`) to a value of the structured-clone family. Dates, maps, sets, buffers,
 * typed arrays, blobs, files, `undefined` and big integers come back exactly as they were.
 */
export type Records = Map<string, unknown>;

export interface Changes {
  put: Records;
  remove: string[];
  /**
   * What `read()` gave for each key above, absent when there was no such record. When the stored record is no longer
   * this one, it was changed meanwhile: write nothing and return `false`.
   */
  expected: Records;
  /** Aborted when the sync must stop: worth a look before a long wait. */
  signal?: AbortSignal | undefined;
  /**
   * Call it once it is written: refusing is then no longer writing nothing. An app that made something else of what it
   * was given (sealed again under its own key) calls it, then returns `false`: the sync reads everything once more and
   * sends what the app holds, as if the user had just changed it. Nothing is merged nor set aside for that.
   */
  wrote?(): void;
}

/** How the app gives its data and takes it back. Only the first four members are required. */
export interface Adapter {
  /** The app's short name (`tick`): lowercase letters, digits and `-`. It names the file and never changes. */
  app: string;
  /** Version of the data's shape. Raise it when an older version of the app could not read the records any more. */
  schema: number;
  /**
   * Everything to keep. Reject when it cannot be read: an empty map means the user has nothing. With `place()`, one of
   * the places is asked for just before and just after it is written: what is in the others may be left out.
   */
  read(place?: string): Promise<Records> | Records;
  /**
   * Writes all of it or, when it rejects, nothing. `false`: a record changed since it was read, nothing written; or, after
   * `wrote()`, written but not as given.
   */
  apply(changes: Changes): Promise<unknown> | unknown;
  /**
   * `apply` itself compares `expected` in the transaction that writes, the contents of the blobs included: two blobs of
   * the same size and type may differ. When it refuses, by `false` or by rejecting, it has written nothing. Otherwise
   * the records are read again and compared just before `apply`.
   */
  atomic?: boolean;
  /**
   * For data in several places, which cannot be written in one go: the one this record is in. `apply` is then given the
   * records of one place at a time, and writes them in one go.
   */
  place?(key: string): string;
  /**
   * One record changed on two devices: the merged value, or `undefined` to let the most recent win. `base` is the
   * version both started from, `undefined` when there is none.
   */
  merge?(key: string, base: unknown, local: unknown, remote: unknown): unknown;
  /**
   * When a record was last changed. Leave out records the app creates by itself, such as default settings. A text without
   * a time zone is read as UTC, on every device.
   */
  date?(key: string, value: unknown): Date | number | string | null | undefined;
  /** What the user calls a record, for the panel. */
  label?(key: string, value: unknown): string | undefined;
  /** Records that are never saved: caches, secrets. */
  skip?(key: string): boolean;
  /**
   * Whether this version of the app knows such a record; others stay in the file untouched. Give it whenever a later
   * version may keep more kinds of records than this one: a new record that is not there right after it was written is
   * then known to be deleted by the user. `undefined` tells nothing, as without `owns`.
   */
  owns?(key: string): boolean | undefined;
  /** A record of a file written by an older `schema`, in today's shape. */
  migrate?(key: string, value: unknown, from: number): unknown;
  /**
   * Two devices gave the same key to two different new records (auto-incremented ids): the same record under another
   * key, so that both are kept.
   */
  fork?(key: string, value: unknown, seed: number): [key: string, value: unknown] | undefined;
}

export interface GithubTarget {
  kind: "github";
  /** `owner/name` of a private repository. */
  repo: string;
  token: string;
  /** Folder of the files, `localkeep` by default. */
  folder: string;
}
export interface S3Target {
  kind: "s3";
  /** `https://s3.eu-west-3.amazonaws.com`: the bucket goes after it. */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  folder: string;
}
export interface GitlabTarget {
  kind: "gitlab";
  /** `https://gitlab.com`, or the address of another GitLab. */
  url: string;
  /** `owner/name` of a private project, with its groups if any. */
  repo: string;
  token: string;
  folder: string;
}
/** Codeberg, and any other Forgejo or Gitea. */
export interface GiteaTarget {
  kind: "gitea";
  /** `https://codeberg.org`, for example. */
  url: string;
  /** `owner/name` of a private repository. */
  repo: string;
  token: string;
  folder: string;
}
export interface WebdavTarget {
  kind: "webdav";
  /** An existing folder: `https://cloud.example.com/remote.php/dav/files/me` for Nextcloud. */
  url: string;
  username: string;
  password: string;
  folder: string;
}
/** A folder of this device, which the user chose: desktop Chrome, Edge and other Chromium browsers. */
export interface DiskTarget {
  kind: "disk";
  /** Which of the folders chosen in this browser: the browser alone knows where it is. */
  id: string;
  /** What the folder is called. */
  name: string;
  folder: string;
}
export type Target =
  GithubTarget | GitlabTarget | GiteaTarget | S3Target | WebdavTarget | DiskTarget;
export type TargetKind = Target["kind"];
type Loose<T> = T extends Target ? Omit<T, "folder"> & { folder?: string } : never;
/** A target as an app or a form gives it. */
export type TargetInput =
  | Loose<Target>
  /** As `showDirectoryPicker({ mode: "readwrite" })` gives it. */
  | { kind: "disk"; handle: FileSystemDirectoryHandle; folder?: string };

/** A sync that would remove a lot, or whose device is suddenly empty, waits for the user. */
export interface Question {
  /** Records it would remove from this device. */
  here: number;
  /** Records it would remove from the storage, and so from the other devices. */
  there: number;
  /** This device has nothing left although it had records at the last sync. */
  empty: boolean;
  /** The first few, as the user calls them. */
  labels: string[];
}

export interface Skipped {
  key: string;
  label: string;
  /** Bytes; 0 when unknown. */
  size: number;
  /** `file`: over the limit for one file. `total`: no room left. `missing`: its content is not on the storage. */
  reason: "file" | "total" | "missing";
}

/** A version that lost when a record was changed on two devices. Kept in the file, for every device. */
export interface AsideItem {
  id: string;
  key: string;
  label: string;
  at: Date;
}

/** What a sync, an import or a restore was about to replace or delete here. Kept in this browser only. */
export interface SafetyCopy {
  id: string;
  at: Date;
  reason: "sync" | "import" | "restore";
  count: number;
  labels: string[];
  /** The app's `schema` then: the records are brought to today's when they are put back. */
  schema: number;
}

export interface KeepFailure {
  code: KeepErrorCode;
  message: string;
}

export interface KeepState {
  /** False until the stored settings are read, and again for a moment when everything is forgotten, in any tab. */
  ready: boolean;
  /** Where the data is kept, without the credentials; undefined when sync is off. */
  target:
    | {
        kind: TargetKind;
        name: string;
        /** Of a folder of this device only: another one may have the same name. */
        id?: string;
      }
    | undefined;
  /** Names the encryption key without telling anything of it: it changes when the key does. */
  keyId: string | undefined;
  /**
   * A setup that stopped after it may have written on the storage, or, with `left`, what was in use before another key
   * took its place. Its key may exist here only: use it with `finishSetup(id)`, or give it up with
   * `forgetSetup(id)`. The last one, when there are several.
   */
  unfinished: { id: string; kind: TargetKind; name: string; left: boolean } | undefined;
  /** Syncs by itself. */
  auto: boolean;
  /** The ids of all the setups that did not end, and of those with `left`: `unfinished` is one of them. */
  setups: readonly string[];
  /**
   * Nothing syncs with `target`, nor with any other storage, automatically or not: the setup in `unfinished` put its
   * storage's records in the app before it stopped, and they would go there. Until `finishSetup`, or `forgetSetup`, which
   * lets them; a `disconnect` changes nothing to it.
   */
  suspended: boolean;
  syncing: boolean;
  /** When this device last synced. */
  last: Date | undefined;
  /** Why the last sync or setup failed; undefined once one succeeded, or the setup was given up. */
  error: KeepFailure | undefined;
  /** Set when a sync waits for `answer()`, after a reload too, until a sync finds nothing of it left to delete. */
  question: Question | undefined;
  /** What is on this device but could not be saved, or the other way round. */
  skipped: readonly Skipped[];
  aside: readonly AsideItem[];
  copies: readonly SafetyCopy[];
}

export type SyncResult =
  | {
      status: "done" /** Records changed here. */;
      applied: number /** The file was written. */;
      wrote: boolean;
    }
  | { status: "question"; question: Question }
  | { status: "error"; error: KeepFailure };

export interface ImportResult {
  added: number;
  replaced: number;
  removed: number;
  /** Records that differ from the file's and were kept as they are here. */
  kept: number;
  /** Records of the file that the app refused, when there are any: they were left out. */
  refused?: number;
}

export interface KeepOptions {
  adapter: Adapter;
  /**
   * Address of `localkeep.html`: the network calls then go through that page, for apps whose own Content Security
   * Policy forbids them. Left out, this page calls the storage directly.
   */
  courier?: string | URL;
  /**
   * For an app whose data is sealed on the device under a password: an AES-GCM key of 256 bits (`extractable: false` will
   * do) that it keeps sealed with its own data, and always the same: a change of password only seals it again. Nothing
   * localkeep stores can then be read without it, the names of the records included. Make the keep when the app is
   * unlocked, `close({ now: true })` it when it locks. On a database made with another key, with one or without, every operation is
   * refused (`local`) and nothing is changed, until `forget()`, which needs no key.
   */
  atRest?: CryptoKey;
  /**
   * For an app whose moments of use say something of their own: automatic syncs go when the app opens and after a
   * change, not each time the user comes back to it. What another device wrote then waits for one of these.
   */
  quiet?: boolean;
  /**
   * A sync, an import or a restore changed these records of the app's data, here or in another tab: read them again. One
   * that failed says so too, since it may have written some.
   */
  onApplied?(change: { keys: string[] /** Changed by this tab. */; here: boolean }): void;
}

export interface Keep {
  readonly app: string;
  /** See `KeepOptions.quiet`. */
  readonly quiet: boolean;
  readonly state: KeepState;
  /** Calls back on every change of `state`; returns the function that stops it. */
  subscribe(listener: (state: KeepState) => void): () => void;
  /**
   * Syncs with this target, then remembers it: settings the storage refuses are never stored. Without a key, the one this
   * device has for this target is used, from a setup that did not end too; else the one of the storage before, so that
   * it still opens what was left there; else one is made. Refused with `unfinished` while `state.suspended`,
   * but for the storage of that setup.
   */
  configure(target: TargetInput, options?: { key?: string; auto?: boolean }): Promise<SyncResult>;
  /** Goes on with `state.unfinished`. */
  finishSetup(id: string): Promise<SyncResult>;
  /**
   * Forgets that setup and its key: what it wrote on the storage can no longer be opened from here. What it put in the
   * app stays, and goes to the storage in use from then on.
   */
  forgetSetup(id: string): Promise<void>;
  sync(): Promise<SyncResult>;
  /** Tells that the app's data changed: a sync follows a little later when it is automatic. */
  changed(): void;
  setAuto(auto: boolean): Promise<void>;
  /** Stops automatic syncs, and waits until none is running, in any tab. */
  pause(): Promise<void>;
  /**
   * After a `question`: `keep` brings those records back on both sides, and those of earlier questions left unanswered;
   * `remove` goes ahead with these deletions and no others. Asks again when they are no longer the same; refused with `conflict` when another tab changed the storage.
   */
  answer(choice: "keep" | "remove"): Promise<SyncResult>;
  /**
   * Before the app erases everything: stops the syncs in every tab, then forgets all that is kept here (settings, keys,
   * safety copies), even when it cannot be read. The backup stays on the storage.
   */
  forget(): Promise<void>;
  /**
   * Forgets the settings here, and nothing else: the backup stays on the storage, in `state.target.name`. Rejects with
   * `conflict` when another tab changed the storage since.
   */
  disconnect(): Promise<void>;
  /** The target with its credentials, to change them; undefined when sync is off. */
  readTarget(): Promise<Target | undefined>;
  /** The encryption key of the files, undefined when sync is off. */
  readKey(): Promise<string | undefined>;
  /**
   * One text that sets up any other app or device. It holds the credentials and the key; of a folder of this device, the
   * key alone.
   */
  setupCode(): Promise<string>;
  /** With the code of a folder (`disk`), `handle` is that folder here; without it, refused as `invalid`, `handle`. */
  useSetupCode(code: string, handle?: FileSystemDirectoryHandle): Promise<SyncResult>;
  exportFile(options?: { passphrase?: string }): Promise<Blob>;
  /** `merge` adds what is missing here, and merges what differs or takes the newer one; `replace` makes this device's data the file's. */
  importFile(
    file: Blob,
    options?: { passphrase?: string; mode?: "merge" | "replace" },
  ): Promise<ImportResult>;
  /** Puts back what a sync, an import or a restore replaced or deleted here. */
  restoreCopy(id: string): Promise<void>;
  /** Puts a version that was set aside in place of the current one, which is set aside in turn. */
  restoreAside(id: string): Promise<void>;
  dismissAside(id: string): Promise<void>;
  /**
   * Stops listening and syncing. A setup goes on to its end, so that its settings are not lost: the promise resolves
   * then, and `onApplied` may still be called before. With `now`, for an app that locks: nothing more is sent, and a
   * setup that was running is offered again (`finishSetup`), or is to be typed again when it had written nothing.
   */
  close(options?: { now?: boolean }): Promise<void>;
}
