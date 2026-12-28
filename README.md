# localkeep

**[Presentation and live demo](https://localkeep.maxgfr.fr/)**

Backup and sync for web apps that keep everything in the browser. The user's IndexedDB or localStorage data goes,
encrypted on the device, to a storage **they** own: a private repository on GitHub, GitLab, Codeberg, Gitea or Forgejo,
any S3-compatible bucket, a WebDAV folder (Nextcloud, a NAS), a folder of the device (which Google Drive, iCloud, Dropbox
or OneDrive may sync), or a file. Off by default, no server of ours.

- Devices merge record by record from the version both started from: no `updatedAt`, no tombstones needed.
- Nothing is lost in silence: a version that loses a conflict is set aside, what a sync replaces is kept as a safety
  copy, a sync that would delete a lot asks first.
- One setup code connects the other apps and devices.
- A settings panel as a web component (English, French, others by `registerMessages`), under a strict CSP.

## Install

```bash
npm install localkeep
```

Every [release](https://github.com/maxgfr/localkeep/releases) holds the same package, and a build for pages without a
bundler:

```html
<!-- or localkeep.min.js and localkeep-pqbox.min.js, side by side -->
<script type="module">
  import { createKeep, idbAdapter, mountPanel } from "./localkeep.min.js";
</script>
```

## Use

```ts
import { createKeep, idbAdapter } from "localkeep";
import { mountPanel } from "localkeep/panel";

const keep = createKeep({
  adapter: idbAdapter({
    app: "tick", // names the file, never changes
    schema: 1, // raise it when an older version of the app could not read the records
    open: () => openDatabase(), // the app's own connection
    stores: ["tasks", "lists"], // not the caches, not the secrets
    date: (_key, value) => value.updatedAt, // optional: the most recent wins a conflict
    label: (_key, value) => value.title, // optional: what the panel calls a record
  }),
  onApplied: () => refresh(), // a sync changed the data
});
mountPanel(document.querySelector("#settings"), keep, { lang: "en" });
// after each write of the app: keep.changed()
```

`localStorageAdapter({ app, schema, keys: ["settings"] })` (or `keys: { prefix: "tick:" }`) keeps localStorage entries
and merges JSON values field by field, but for one that holds a number JavaScript would write otherwise
(`9007199254740993`): both versions are then kept. `joinAdapters` puts several adapters together. Any other store is an
object with `app`, `schema`, `read()` and `apply()`: see `Adapter` in the types. `read()` must reject when it cannot
read: an empty map means that the user has nothing. `apply()` writes all or nothing, and gives up when its `signal` is
aborted. Give `owns(key)` too: the kinds of records this version keeps. A device still on an older version then leaves the
newer ones in the file, and a record that has just come and is gone when localkeep looks again was deleted by the user.
Without `owns`, it may be one that the app does not keep: it is deleted nowhere, and comes back.

**Stores with `autoIncrement`**: two devices give the same numbers to different records, and nothing in a database tells
which records refer to which. `idbAdapter` refuses such a store, in the console as soon as it is made and at each sync,
until it is in `standalone` (no other record refers to it: a record whose number is taken gets another one) or in
`randomIds` (the app gives each record a random id of its own: never renumbered). Otherwise leave the store out.

An adapter that makes something else of what it is given (sealed again, normalised) calls `wrote()`, a member of what
`apply()` receives, once that is written, then returns `false`: the sync reads everything once more and sends what the
app holds, in place of what it gave. A restore or an import is over then.

`idbAdapter` writes in one transaction. It refuses a value that its store would file under another key (`migrate`
changed the id), and gives up after a few seconds of comparing large blobs: the error is `conflict`, the next sync tries
again. An adapter of yours that keeps its records in several places, which it cannot write in one go, says which record goes
where with `place(key)`: `apply()` is then given those of one place at a time, and `read(place)` may read that one only.
If `migrate` reads JSON text and writes it
again, the numbers beyond 2^53 are yours to keep.

A record is saved exactly as the browser's structured clone would keep it, but for three things. A property that holds
`undefined` counts as none, as in JSON; in a list or a `Map`, `undefined` stays. An object found in two places of a
record becomes two equal ones: a `Map` whose keys are objects also held elsewhere no longer finds them. A view on a part
of a buffer comes back as a view on a buffer of that part alone.

Without the panel, `keep` does everything: `state`, `subscribe`, `configure`, `sync`, `answer`, `setupCode`,
`exportFile`, `importFile`, `restoreCopy`, `restoreAside`, `pause`, `forget`, `disconnect`, `finishSetup`, `forgetSetup`.
`mountPanel(element, keep, { files: false })` hides the backup files, for an app that has its own export.
`files: "sealed"` makes none without a passphrase of at least 12 characters, for an app that keeps keys.

### Loading nothing while sync is off

`localkeep/switch` is a kilobyte, imports nothing and opens no database:

```ts
import { syncSwitch } from "localkeep/switch";

// ./sync.ts makes the keep: `export const keep = createKeep(…)`, `export { mountPanel } from "localkeep/panel"`
export const sync = syncSwitch("tick", () => import("./sync"));

if (sync.isSetUp()) void sync.load(); // when the app starts
sync.changed(); // after each write: does nothing while sync is off
const { keep, mountPanel } = await sync.load(); // to show the panel
await sync.forget(); // before "erase everything": the settings, the keys and the safety copies are gone from here,
// even while another tab holds the database; it rejects when some are left
```

Call `forget()` whether sync is on or not: safety copies outlive `disconnect()`, and hold what the user is erasing.

When another tab sets sync up, the module is loaded here too, and what is typed here is sent.

## What it does when things go wrong

- **A sync stops anywhere** (page closed, answer lost, storage failing): the next one works out how far it had gone and
  ends it. Each step is written down before it is taken, and each place of the app has its own. When the page closed
  while one was being written: as soon as one of its records is there as written, the others were written too, and what
  the user did to them since is kept as such, deletions included; a new record that is not there is only taken for
  deleted when another new one is there, and set aside; else it comes back. This needs `atomic`, and `place` when the
  adapter writes in several places. Without any such record, nothing tells whether the page closed just before, or the user
  changed or deleted them all before localkeep looked again (when a page opens, or at the next sync): those that are as
  before or gone are written again, a safety copy first, and of those that changed both versions are kept. Once the app
  has said that it wrote, nothing is left to work out: that is stored before anything else is read, and what came is
  then the user's to change and to delete.
- **A sync, an import or a restore tries again**, the app having refused or changed: its safety copy is the same one, with
  what the user typed meanwhile.
- **A setup with another storage stops after it put that one's records in the app**: nothing goes to any other storage
  (`state.suspended`), the one in use, disconnected and connected again included, nor to a third one, until the setup
  is finished or forgotten. Forgotten, those records stay and go there like any other.
- **A setup stops after it wrote on the storage**: its key was stored, sealed, before that. The panel (`state.unfinished`)
  offers to finish it, `finishSetup(id)`, or to forget it, `forgetSetup(id)`. Connecting to the same storage again, or to a
  new one, uses the key already here; when another key takes its place, it is kept in the same way. Only the user makes a
  key go. At 20 kept, a new setup is refused (`unfinished`) until one is used or forgotten.
- **The settings cannot be read** (`local`): they are left as they are, and nothing replaces them. When it lasts, `forget()`
  starts again from nothing.
- **A record changed on two devices**: `merge`, with the version both started from, else the most recent `date`, else
  always the same one of the two. The other version is set aside, in the file, for every device to put back. Past 100,
  those older than 90 days go. A `merge` that adds up (a counter) counts twice what came through two storages, from
  one put back to an older version, or from a backup file; and two devices that made the very same change count once.
  Keep each addition as a record of its own where that matters. In a folder of the device, two of them may write
  before the program that syncs it has brought one the other's file. So each record there says which changes of each
  device it holds: whichever file the program keeps, what was changed on one side only is taken, and what was changed
  on both is merged from the version they had in common. When this device no longer has that version (it keeps the
  last few), one of the two is set aside, and `merge` is not called.
- **A device was away for more than 1,000 versions, or the storage was put back to an older one**: what was deleted
  cannot be told from what is new, so nothing is deleted and both sides are joined. A folder is different: its file
  names its last 5,000 deletions, and an older file put there is brought up to date again. To go back to an older state,
  import a backup file or put a safety copy back.
- **Too much would go** (at least 5 records and more than a third of either side, or this device is suddenly empty): the
  sync asks. "Remove" covers the records it showed, in these versions, and asks again for any other; "keep" brings back
  all it asked about since the last complete sync, and merges the rest as usual. Without an answer, it asks at each sync,
  in every tab and after a reload, and none of those records goes on either side, whatever else changes; the question ends
  by itself once nothing of it is left to delete.
- **A large file cannot be read**: the record is listed as missing and keeps its place; a device that still has the
  content sends it again.
- **The storage sends elsewhere** (a renamed repository, a bucket of another region): never followed, nothing is sent
  there, and the error is `moved`.

**Nothing is ever deleted on the storage**, but the small object of the check below. `disconnect()` forgets the settings
here; the backup stays in `<folder>/<app>.lk` and `<folder>/<app>.parts/`, to delete there by hand. A large file (over
64 KB) that a record no longer uses stays too: another device, or an older version of the backup, may still need it. To
make room: sync every device, delete those two on the storage, and sync again: the new backup holds what is in use. The
large files of a version set aside are on the storage only: they cannot come back if it loses them.

Safety copies are in this browser only: 20, up to 100 when they are less than a week old.

## Service workers

Most of localkeep's weight is the encryption (350 KB compressed). A service worker that keeps the whole app would download
it for everyone. `localkeepCourier()` names that file `pqbox-<hash>.js`, so that it can be left out until it is used. With
vite-plugin-pwa:

```ts
workbox: {
  globIgnores: ["**/pqbox-*.js"],
  runtimeCaching: [{ urlPattern: /\/pqbox-[\w-]+\.js$/, handler: "CacheFirst", options: { cacheName: "pqbox" } }],
}
```

## Browsers

Syncing needs the [Web Locks](https://developer.mozilla.org/docs/Web/API/Web_Locks_API) (every browser since 2022, on
HTTPS or localhost): without them two tabs could sync at once, so it refuses with the error `unsupported`. Backup files
and safety copies work all the same.

The panel's colours follow the system, or `theme`, and take the app's with `--lk-accent`, `--lk-on-accent`, `--lk-bg`,
`--lk-fg`, `--lk-muted`, `--lk-line`, `--lk-danger`, `--lk-radius` and `--lk-font`.

Keys typed in the panel stay in it, but for Escape and Tab: the shortcuts of the app do not see them, unless they listen in
the capture phase. Those have to leave alone an event whose `composedPath()` holds the panel.

## Content Security Policy

The encryption is WebAssembly ([pqbox](https://github.com/maxgfr/pqbox)): the page needs
`script-src 'self' 'wasm-unsafe-eval'`. Then either

- **direct**: the page's `connect-src` allows the storage (`https:`), or
- **courier**: the page's policy stays closed. Serve `dist/localkeep.html` and `dist/localkeep-courier.js` side by side
  on the app's origin, allow `frame-src 'self'` and pass `courier: "/localkeep.html"`. That page, in a hidden frame
  loaded once sync is set up, makes the network calls under its own policy. With Vite, `plugins: [localkeepCourier()]`
  from `localkeep/vite` puts both files in place, in dev as in the build.

### What the courier does and does not guarantee

- It does five fixed operations on the app's own files (read and write, for the main file and the large ones, and the
  check made at setup), only for the page of the same origin that holds it, and only ever sees sealed bytes and the
  storage's credentials.
- While sync is off, it is not loaded, and the app's page can send nothing.
- It is **not** a wall against hostile code in the app's page. The frame has the same origin: such code could script it,
  or ask it to write to a storage of its own. The policy still stops an ordinary mistake or a stray `fetch`, as before;
  "this page cannot send anything" becomes "this page sends nothing but your sealed data, to the storage you chose".

## Security model

- Files are compressed, then sealed with XChaCha20-Poly1305 under a key made on the device, one subkey per app. The
  app's name is authenticated: a file cannot pass for another app's. Contents over 64 KB go to files of their own, under
  names that say nothing of them. A backup file with a passphrase uses Argon2id (64 MiB).
- The storage sees the app's name, the number of files, their sizes and when they change. It can delete them, or give
  back an older version: devices that already saw a newer one notice it and delete nothing because of it. A new device
  cannot tell.
- It also sees when each device asks: when the app opens or comes back, and after a change. For an app whose moments of
  use say something, `createKeep({ …, quiet: true })` leaves out the returns.
- The credentials and the key are stored in this browser, sealed by a key that cannot be exported. That protects a copy
  of the database, not against code running in the app's origin or someone using the unlocked browser.
- Safety copies, the labels and what is remembered of each sync are in clear in localkeep's own database, unless the app
  gives `atRest`: an AES-GCM key of 256 bits, always the same, that it keeps sealed under its user's password. Then all
  of it is sealed under that key, settings included, each entry bound to its name, and the names say nothing. Whoever
  reads the disk learns that sync is set up, and the number and the sizes of the entries. A wrong key, one missing or
  one too many, is refused (`local`) and changes nothing; `forget()` needs none. The app gives its records opened: do not
  sync a ciphertext and its lock, a change of password would edit every record.
- The key is the same for every app set up with one code, and the setup code holds the key and the credentials: treat it
  as a password. A lost key cannot be recovered. Use a token limited to one repository, or keys limited to one bucket.
- A plain backup file (no passphrase) is readable by anyone.

## Storages

|                          | Needs                                                                                                       | Limits (a file / in all) |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | ------------------------ |
| GitHub                   | a **private** repository, a fine-grained token with _Contents: read and write_ on it alone                  | 20 MB / 500 MB           |
| GitLab                   | a **private** project on gitlab.com or your own server, a token with the `api` scope                        | 20 MB / 500 MB           |
| Codeberg, Forgejo, Gitea | a **private** repository, a token with _repository: read and write_, limited to it where the site offers it | 20 MB / 500 MB           |
| S3                       | a bucket that supports conditional writes (checked at setup), its CORS settings                             | 100 MB / 5 GB            |
| WebDAV                   | an existing folder, on a server that keeps to `If-Match` (checked at setup) and lets the site in (CORS)     | 100 MB / 5 GB            |
| A folder of the device   | Chrome, Edge or another Chromium browser; the user chooses the folder                                       | 100 MB / 5 GB            |

Every week and at each change of theirs, CI runs them against real servers: GitLab, Gitea, Forgejo, RustFS and Versity for
S3, Nextcloud and Apache for WebDAV.

At setup, S3, WebDAV and folders are tried on a small `probe-…` file in the app's own folder, deleted at once: a storage that
ignores the version it is told to replace is refused before anything of the app is there. What is over a limit stays on the device and is listed by
name in the panel.

**The site must be let in (CORS).** GitHub, GitLab (your own too) and Codeberg do it already. The others are told to:

- **WebDAV**: allow the site's origin, the `GET`, `PUT`, `DELETE` and `MKCOL` methods, the `Authorization`,
  `Content-Type`, `If-Match` and `If-None-Match` headers, answer `OPTIONS` without a password, and expose `ETag`. On
  Nextcloud, the [WebAppPassword](https://apps.nextcloud.com/apps/webapppassword) app does all of it for the origins it is
  given.
- **Your own Gitea or Forgejo**: in `app.ini`, `[cors]` with `ENABLED = true`, `ALLOW_DOMAIN` set to the site, and
  `HEADERS = Content-Type,Authorization`.
- **S3**: the settings of the bucket:

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["GET", "PUT", "DELETE"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"]
  }
]
```

**A folder of the device** is the user's to choose, in the panel or with
`configure({ kind: "disk", handle: await showDirectoryPicker({ mode: "readwrite" }) })`. No token and no CORS: a program
that already syncs the folder (Google Drive, iCloud, Dropbox, OneDrive, Syncthing) brings it to the other devices. The
browser asks the user again from one visit to the next, unless they allowed the site on every visit or installed the app:
automatic syncs then wait (`permission`) for a press on "Sync now". The setup code holds the key alone, and the folder is
chosen on each device. The name of the folder, and what gives access to it, are in clear in localkeep's database, with
`atRest` too: only the browser can store them.

**WebDAV servers compare the version, then write**, and Nextcloud gives one version to all that is written in one second: of two devices that
sync in the same instant, one may write over the other. The next sync sees it, since the file does not go on from the one
it wrote, and joins both. Nothing is lost, but what was deleted in that instant may come back. All the others replace a
file only if nobody else did, except a folder, where each device has its own copy of the file.

## License

MIT
