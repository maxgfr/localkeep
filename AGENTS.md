# localkeep

Backup and sync for local-first web apps. An app's records (`Map` of a stable key to a structured-clone value) in one
sealed file on the user's own storage, merged between devices. Losing data is the worst defect possible: when in doubt
keep both versions, or stop and ask.

## Commands

```bash
bun install --frozen-lockfile
bun run lint        # lint:fix writes
bun run typecheck
bun run test
bun run build       # build/ and dist/
bun run site        # the same, and _site/, the presentation page
bun run test:e2e    # after `site`; --project chromium, firefox or webkit
bun run release:files
```

## Where things are

- `src/types.ts` - the whole public API: `Adapter`, `Keep`, `KeepState`, targets; `src/errors.ts` - every error code
- `src/switch.ts` - `localkeep/switch`: whether there is something to load; must import nothing. `src/vite.ts` -
  `localkeep/vite`, the only file for Node (`tsconfig.node.json`)
- `src/keep.ts` - `createKeep`: state, settings, automatic syncs, one sync at a time across tabs (Web Locks,
  BroadcastChannel). The settings change through `change()` only, which reads them inside a lock of their own; `forget()`
  takes it too, and so does `switch.ts` without the module. What a sync or a setup uses is read once its lock is held. No
  key ever leaves the settings unless the user forgets it. Settings that cannot be read are an error, never none. A setup
  that wrote in the app and did not end (`applied`) holds back every other storage, in use or not, until it is finished or
  forgotten. Whatever the app or the panel asks takes its lock at once and reads nothing before it has it: tabs are served
  in the order they asked, so nothing brings back what `forget()` or `disconnect()` took away
- `src/engine.ts` - one sync, import, restore. The order of its steps is what makes an interruption harmless: read the
  file, read the app, merge, ask when much would go, write down what is set aside, safety copy, then for each place of
  the app journal, apply, base, read that place again (never two places at once, nor anything read before the base is
  stored: the user may act meanwhile). A new record that is not there then is in `guessed`: deleted by the user, and set
  aside. Only without `owns` may it be one that the app does not keep (`ignored`). Then large files (each name written
  down first), what is about to be sent, conditional write of the main file, base. `settle` tells from the journals how
  far an interrupted sync had gone, and must run before anything else writes in the app (a sync, an import, a restore,
  and when the page opens), and only for a page that closed: one that is there knows what it wrote; a record that is
  neither as before nor as written is `UNSURE`, and both versions are kept. What was asked stays in `asked:<backup>`
  until a sync comes to its end: none of it is deleted before without an answer. A storage may answer with an older
  version for a while: not seeing one's own writing proves nothing, nor does the revision number, only the file's log
  does (`unsettled`). All that is remembered of a storage goes by storage and key (`backupId`). A base that is known and
  cannot be had is not no base
- `src/merge.ts` - the three-way decision, `src/merge-json.ts` - inside a value
- `src/codec.ts` - values to canonical JSON and back, exactly; `src/file.ts` + `src/seal.ts` - format of the files, pqbox
  loaded on first use. A format change needs a new version byte, and older files must stay readable
- `src/remote.ts` - what a storage must do, five operations, with GitHub and S3 (its own SigV4); `src/forges.ts` - GitLab,
  Gitea and Forgejo; `src/webdav.ts`; `src/net.ts` - one request, what its refusals mean, and the check of conditional
  writes. Writes always conditional, nothing deleted, no redirect followed. GitLab compares the version, then commits:
  the empty file `<app>.parts/turn-<blob>`, taken by the commit that replaces that blob, is what makes only one win.
  `src/disk.ts` - a folder of the device: never through the courier, and its handle, which nothing can seal, is stored by
  `src/device.ts` under an id that the target holds. An empty file is none there: a writing that stopped leaves one.
  WebDAV and folders have no such thing: two devices in the same instant may both be told that they wrote, and the engine joins them.
  `src/target.ts` - settings, setup code. A new storage is a new `kind`, never a new field that changes
  what a known one means: an older version ignores the field, and would send the credentials to the wrong place. Of a kind it
  does not know, it says so (`kind`), and leaves the settings and the data as they are
- `src/device.ts` - the package's own IndexedDB (`localkeep:<app>`); with `atRest`, all of it goes through
  `src/at-rest.ts` (sealed values, MACs for names), and the database's mark is checked in every transaction before anything
  is read or written: nothing may be stored beside it. `src/adapters.ts` - ready-made adapters
- `src/courier*.ts`, `static/localkeep.html` - the page that makes the network calls for an app whose CSP forbids them
- `src/panel.ts`, `src/messages.ts` - `<localkeep-panel>`; no HTML from text and no inline style, so it works under
  Trusted Types and a strict CSP; every message in `en` and `fr`
- `build/` is the package that npm installs, `dist/` the single-file build (`scripts/bundle.ts`)
- `site/` - https://localkeep.maxgfr.fr/: static, but for a demo that runs two keeps of the built library in memory.
  `scripts/site.ts` assembles it with the version of `package.json`, `pages.yml` deploys it. In no package nor release; a
  push that only changes it releases nothing, the version being out
- In the file: `wanted`, contents a device could not read, for whoever has them to send again; `parts`, the name of every
  large file ever used. Nothing deletes any, on purpose: no device can know that no other needs it. One used again is
  read first: it may be gone
- `storages/real.test.ts`, `scripts/storage.sh <server>` - the same promises kept by real servers, in containers;
  `storages.yml` runs them all, every week too. A server that answers otherwise than its fake: the fake is wrong first
- Tests: `bun run test` (fake storages in `src/__tests__/fakes.ts`), `bun run site && bun run test:e2e` (Chromium,
  Firefox and WebKit, 2 workers). `losses.test.ts` has each way to lose data that was ever found; `converge.test.ts`
  runs random histories on three devices of two tabs with every fault at every step. After any change to the engine, run
  many of them: `LOCALKEEP_RUNS=200 bun test src/__tests__/converge.test.ts` takes five minutes (`LOCALKEEP_SEED` is the
  first one; a failure prints its seed and story). `meanwhile.test.ts`, with the same variables, has a user who edits
  and deletes at every step of a sync that writes in three places: run it by thousands, it is faster. A new rule there
  must fail when the code it watches is broken on purpose

## Release

Raise `version` in `package.json`, and push `main`. `release.yml` runs all of `ci.yml`, then:

- `scripts/release.sh` sends `localkeep.tgz` and the files of `dist/` to a draft of a GitHub release, and publishes it last,
  with its tag `v<version>`. A run that stops leaves nothing visible, and the next one, or "Re-run", starts again. A version
  that is out is never made again. The apps install the tarball from there
- `scripts/publish-npm.sh` publishes that same tarball on npm by trusted publishing: npm knows `release.yml` by its name, and
  there is no token. It skips a version npm has, and all of them until the package exists: the first one is published by
  hand, `npm publish localkeep.tgz` with the file of the release

## Conventions

- Strict TypeScript, double quotes, trailing commas (Biome); everything in English
- Conventional commits (`feat`, `fix`, `ci`…); a fix comes with the test that failed
- GitHub Actions pinned by commit
