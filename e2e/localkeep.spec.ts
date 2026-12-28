import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  type FakeStorage,
  fakeGitea,
  fakeGithub,
  fakeGitlab,
  fakeS3,
  fakeWebdav,
} from "../src/__tests__/fakes.js";

declare global {
  var refuse: (() => void) | undefined;
  var notes: {
    keep: import("../src/types.js").Keep;
    put(note: object): Promise<void>;
    remove(id: string): Promise<void>;
    clear(): Promise<void>;
    all(): Promise<{ id: string; text: string; file?: Blob | ArrayBuffer }[]>;
  };
}

/** The storage's answers to a context's requests, those of the courier page included, with the CORS of a bucket. */
async function serve(context: BrowserContext, storage: FakeStorage, origins: string[] = []) {
  const { target } = storage;
  const site =
    "url" in target && target.url
      ? new URL(target.url).origin
      : target.kind === "s3"
        ? target.endpoint
        : "https://api.github.com";
  await context.route(`${site}/**`, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*, authorization",
      "access-control-allow-methods": "GET, HEAD, POST, PUT, DELETE, MKCOL",
      "access-control-expose-headers":
        "ETag, X-Gitlab-Blob-Id, X-Gitlab-Last-Commit-Id, X-Gitlab-Size",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    origins.push(request.frame().url());
    const answer = await storage.fetch(request.url(), {
      method: request.method(),
      headers: request.headers(),
      body: request.postDataBuffer() as Uint8Array<ArrayBuffer> | null,
    });
    await route.fulfill({
      status: answer.status,
      headers: { ...headers, ...Object.fromEntries(answer.headers) },
      body: Buffer.from(await answer.arrayBuffer()),
    });
  });
}

/**
 * WebKit stores a CryptoKey wrapped by a master key of the system's keychain, which macOS does not give to Playwright's
 * build without asking the person at the screen: `IDBObjectStore.put` blocks the page for ever. There, the key that
 * seals the settings is a plain object instead; Chromium runs the real one.
 */
function plainDeviceKey() {
  const { subtle } = crypto;
  type Plain = { raw: Uint8Array<ArrayBuffer> };
  const real = async (key: CryptoKey | Plain) =>
    "raw" in key ? subtle.importKey("raw", key.raw, "AES-GCM", false, ["encrypt", "decrypt"]) : key;
  const { encrypt, decrypt } = subtle;
  Object.assign(subtle, {
    generateKey: async () => ({ raw: crypto.getRandomValues(new Uint8Array(32)) }),
    encrypt: async (how: AesGcmParams, key: CryptoKey, data: BufferSource) =>
      encrypt.call(subtle, how, await real(key), data),
    decrypt: async (how: AesGcmParams, key: CryptoKey, data: BufferSource) =>
      decrypt.call(subtle, how, await real(key), data),
  });
}

/** What a page must never do: break its own policy, or fail without a word. */
const problems = new WeakMap<Page, string[]>();
async function open(context: BrowserContext, path = "/strict.html") {
  const page = await context.newPage();
  if (test.info().project.name === "webkit") await page.addInitScript(plainDeviceKey);
  const list: string[] = [];
  problems.set(page, list);
  page.on("pageerror", (error) => list.push(String(error)));
  page.on("console", (message) => {
    // A storage's 404 for a file that is not there yet, or the failure a test asked for; the icon Firefox looks for.
    if (message.type() === "error" && !/status of [45]\d\d|favicon\.ico/.test(message.text()))
      list.push(message.text());
  });
  await page.goto(path);
  await expect(page.locator("body[data-ready]")).toBeVisible();
  return page;
}
const add = async (page: Page, text: string) => {
  await page.getByLabel("Note").fill(text);
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.locator("#notes")).toContainText(text);
};
const connected = (page: Page) => expect(page.getByText(/^(Connected|Relié) /)).toBeVisible();

async function connect(page: Page, key?: string) {
  await page.getByLabel("Private repository").fill("me/data");
  await page.getByLabel("Access token").fill("T");
  if (key) await page.getByLabel("Encryption key").fill(key);
  await page.getByRole("button", { name: "Save and sync" }).click();
}
const setupCode = (page: Page) => page.evaluate(() => notes.keep.setupCode());
async function useCode(page: Page, code: string) {
  await page.getByText("I already set this up").click();
  await page.getByLabel("Setup code").fill(code);
  await page.getByRole("button", { name: "Use this code" }).click();
}
const syncNow = async (page: Page) => {
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByRole("status")).toContainText("Up to date");
};

test("two devices share their data through a page that cannot send anything itself", async ({
  context,
  browser,
}) => {
  const storage = fakeGithub();
  const origins: string[] = [];
  await serve(context, storage, origins);
  const pc = await open(context);
  await add(pc, "from the pc");
  // Off by default: nothing is loaded nor asked.
  expect(pc.frames()).toHaveLength(1);
  expect(storage.calls).toEqual([]);

  await connect(pc);
  await connected(pc);
  await expect(pc.getByRole("status")).toContainText("Last synced");
  expect(new Set(origins.map((url) => new URL(url).pathname))).toEqual(
    new Set(["/localkeep.html"]),
  );
  // The policy is in force: only the courier page gets out.
  const refused = await pc.evaluate(() =>
    fetch("https://api.github.com/repos/me/data").then(
      () => "sent",
      () => "refused",
    ),
  );
  expect(refused).toBe("refused");
  problems.set(pc, []);

  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await serve(other, storage);
  const phone = await open(other);
  await add(phone, "from the phone");
  await connect(phone, "A".repeat(43));
  await expect(phone.getByRole("alert")).toContainText("encrypted with another key");
  await expect(phone.getByLabel("Private repository")).toHaveValue("me/data");
  await phone
    .getByLabel("Encryption key")
    .fill((await pc.evaluate(() => notes.keep.readKey())) ?? "");
  await phone.getByRole("button", { name: "Save and sync" }).click();
  await connected(phone);
  await expect(phone.locator("#notes")).toContainText("from the pc");

  await syncNow(pc);
  await expect(pc.locator("#notes")).toContainText("from the phone");
  const written = storage.calls.filter((c) => c.method === "PUT").length;
  await syncNow(pc);
  expect(storage.calls.filter((c) => c.method === "PUT")).toHaveLength(written);
  for (const { bytes } of storage.files.values())
    expect(Buffer.from(bytes).toString("latin1")).not.toMatch(/from the/);
  // Opened again: still connected, and the credentials are not on the page.
  await pc.reload();
  await connected(pc);
  expect(problems.get(phone)).toEqual([]);
  await other.close();
});

test("an S3 bucket, a large file, and a conflict set aside", async ({ context, browser }) => {
  const storage = fakeS3();
  await serve(context, storage);
  const pc = await open(context, "/direct.html");
  // Playwright's WebKit runs in private windows, whose databases take no Blob.
  await pc.evaluate((blob) => {
    const bytes = new Uint8Array(200_000).fill(7);
    return notes.put({ id: "song", text: "song", file: blob ? new Blob([bytes]) : bytes.buffer });
  }, test.info().project.name !== "webkit");
  await pc.getByRole("radio", { name: "S3" }).check();
  await expect(pc.getByText(/"AllowedOrigins"/)).toBeVisible();
  for (const [name, value] of [
    ["Endpoint", "https://s3.example.com"],
    ["Region", "auto"],
    ["Bucket", "b"],
    ["Access key ID", "AK"],
    ["Secret access key", "SK"],
  ] as const)
    await pc.getByLabel(name, { exact: true }).fill(value);
  await pc.getByRole("button", { name: "Save and sync" }).click();
  await connected(pc);
  expect([...storage.files.keys()].filter((path) => path.includes(".parts/"))).toHaveLength(1);

  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await serve(other, storage);
  const phone = await open(other, "/direct.html");
  await useCode(phone, await setupCode(pc));
  await connected(phone);
  await expect(phone.locator("#notes")).toContainText("song (200000 bytes)");
  const same = await phone.evaluate(async () => {
    const [note] = await notes.all();
    if (!note?.file) return false;
    const bytes = new Uint8Array(await new Response(note.file).arrayBuffer());
    return bytes.length === 200_000 && bytes.every((b) => b === 7);
  });
  expect(same).toBe(true);

  await pc.evaluate(() => notes.put({ id: "song", text: "by the pc", at: new Date(2030, 0, 2) }));
  await phone.evaluate(() =>
    notes.put({ id: "song", text: "by the phone", at: new Date(2030, 0, 1) }),
  );
  await syncNow(pc);
  await syncNow(phone);
  await expect(phone.locator("#notes")).toHaveText("by the pc");
  await phone.getByRole("button", { name: /^Put back by the phone/ }).click();
  await expect(phone.locator("#notes")).toHaveText("by the phone");
  await expect(phone.getByRole("button", { name: /^Put back by the phone/ })).toHaveCount(0);
  await syncNow(phone);
  await syncNow(pc);
  await expect(pc.locator("#notes")).toHaveText("by the phone");
  await expect(pc.getByRole("button", { name: /^Put back by the pc/ })).toBeVisible();

  // Disconnecting says where the backup stays, and leaves it there.
  const files = new Map(storage.files);
  await phone.getByRole("button", { name: "Disconnect" }).click();
  await expect(phone.getByText(/^The backup stays/)).toContainText(
    "s3.example.com/b/localkeep (notes.lk and notes.parts)",
  );
  await phone.getByRole("button", { name: "Disconnect" }).click();
  await expect(phone.getByRole("status")).toContainText("Disconnected");
  expect(storage.files).toEqual(files);
  await expect(phone.locator("#notes")).toHaveText("by the phone");
  for (const page of [pc, phone]) expect(problems.get(page)).toEqual([]);
  await other.close();
});

for (const [name, kind, make, fields] of [
  ["GitLab", "gitlab", fakeGitlab, { Address: "https://gitlab.com", Token: "Access token" }],
  ["Codeberg", "gitea", fakeGitea, { Address: "https://codeberg.org", Token: "Access token" }],
  ["WebDAV", "webdav", fakeWebdav, { Address: "", Token: "Password" }],
] as const)
  test(`two devices through ${name}, set up by hand on the first`, async ({ context, browser }) => {
    const storage = make();
    const { target } = storage as { target: Record<string, string> };
    const origins: string[] = [];
    await serve(context, storage, origins);
    const page = await open(context);
    await add(page, "one");
    // As above: no Blob in WebKit's private windows.
    await page.evaluate((blob) => {
      const file = new Blob(["x".repeat(70_000)]);
      const bytes = new Uint8Array(70_000).fill(120).buffer;
      return notes.put({ id: "big", text: "large", file: blob ? file : bytes });
    }, test.info().project.name !== "webkit");
    await page.locator(`#kind-${kind}`).check();
    await expect(page.getByLabel("Address")).toHaveValue(fields.Address);
    await page.getByLabel("Address").fill(target.url as string);
    if (kind === "webdav") await page.getByLabel("User name").fill(target.username as string);
    else await page.getByLabel("Private repository").fill(target.repo as string);
    await page.getByLabel(fields.Token).fill((target.token ?? target.password) as string);
    await page.getByRole("button", { name: "Save and sync" }).click();
    await connected(page);
    await expect(page.getByRole("alert")).toHaveText("");

    const other = await browser.newContext();
    await serve(other, storage, origins);
    const second = await open(other);
    await useCode(second, await setupCode(page));
    await connected(second);
    await expect(second.locator("#notes")).toContainText("large (70000 bytes)");
    await add(second, "two");
    await syncNow(second);
    await syncNow(page);
    await expect(page.locator("#notes")).toContainText("two");
    // The page itself never calls the storage.
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.filter((url) => !url.endsWith("/localkeep.html"))).toEqual([]);
    for (const p of [page, second]) expect(problems.get(p)).toEqual([]);
    await other.close();
  });

/** A real folder of the browser's own storage, in place of the one its window would let the user choose. */
const chooseInstead = (page: Page, name: string) =>
  page.addInitScript((name) => {
    const showDirectoryPicker = async () =>
      (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });
    Object.assign(globalThis, { showDirectoryPicker });
  }, name);

test("a folder of the device, chosen once, and found again with the setup code", async ({
  context,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "only Chromium gives pages a folder of the device");
  const at = `#key=${"5c".repeat(32)}`;
  for (const path of ["/strict.html", `/strict.html?app=sealed${at}`]) {
    const page = await open(context, path);
    await chooseInstead(page, "Drive");
    await page.reload();
    await add(page, "one");
    await page.evaluate(() =>
      notes.put({ id: "big", text: "large", file: new Blob(["x".repeat(70_000)]) }),
    );
    await page.getByRole("radio", { name: "Local folder" }).check();
    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByText("Choose a folder first.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose the folder" })).toBeFocused();
    await page.getByRole("button", { name: "Choose the folder" }).click();
    await expect(page.locator("#place-now")).toHaveText("Drive");
    await page.getByRole("button", { name: "Save and sync" }).click();
    await connected(page);
    await expect(page.getByText("Drive: localkeep", { exact: true })).toBeVisible();

    // The browser keeps the way in from one visit to the next.
    await page.reload();
    await connected(page);
    await add(page, "two");
    await syncNow(page);
    const code = await setupCode(page);

    // Settings are changed without choosing it again.
    await page.locator("#change").click();
    await expect(page.locator("#place-now")).toHaveText("Drive");
    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByRole("status")).toContainText("Up to date");

    // A device that has nothing.
    await page.evaluate(async () => {
      await notes.keep.forget();
      await notes.clear();
    });
    await expect(page.locator("#notes li")).toHaveCount(0);
    await useCode(page, code);
    await expect(page.getByRole("status")).toContainText("“Drive” on the other device");
    await expect(page.getByRole("button", { name: "Choose the folder" })).toBeFocused();
    await expect(page.locator("#place-now")).toHaveText("None yet");
    await page.getByRole("button", { name: "Choose the folder" }).click();
    await page.getByRole("button", { name: "Save and sync" }).click();
    await connected(page);
    await expect(page.locator("#notes li")).toHaveCount(3);
    await expect(page.locator("#notes")).toContainText("large (70000 bytes)");
    // Nothing of it goes through the network, nor through the page that would call it.
    await expect(page.locator("iframe")).toHaveCount(0);
    expect(problems.get(page)).toEqual([]);
  }
});

test("a browser that gives no folder says so, and what else to do", async ({
  context,
  browserName,
}) => {
  const page = await open(context);
  await page.evaluate(() => Reflect.deleteProperty(globalThis, "showDirectoryPicker"));
  await page.reload();
  if (browserName !== "chromium")
    await expect(page.getByRole("radio", { name: "Local folder" })).toHaveCount(0);
  const target = { kind: "disk", id: "?", name: "Drive", folder: "localkeep" };
  const code = Buffer.from(JSON.stringify({ target, key: `${"A".repeat(42)}A` }));
  await page.evaluate(() => Object.assign(globalThis, { showDirectoryPicker: undefined }));
  await useCode(page, `localkeep1:${code.toString("base64url")}`);
  await expect(page.getByRole("alert")).toContainText("Use Chrome or Edge");
});

test("a token never goes to another site than its own", async ({ context }) => {
  const storage = fakeGitlab();
  await serve(context, storage);
  const elsewhere: string[] = [];
  await context.route(/codeberg\.org|gitlab\.example/, (route) => {
    elsewhere.push(route.request().url());
    return route.abort();
  });
  const page = await open(context);
  await page.locator("#kind-gitlab").check();
  await page.getByLabel("Private repository").fill("me/data");
  await page.getByLabel("Access token").fill("T");
  // Another kind has its own fields, and what was typed comes back with its kind.
  await page.locator("#kind-gitea").check();
  await expect(page.getByLabel("Access token")).toHaveValue("");
  await page.locator("#kind-gitlab").check();
  await expect(page.getByLabel("Access token")).toHaveValue("T");
  await page.getByRole("button", { name: "Save and sync" }).click();
  await connected(page);
  await page.locator("#change").click();
  await page.locator("#kind-gitea").check();
  await page.getByRole("button", { name: "Save and sync" }).click();
  await expect(page.locator("#token-wrong")).toBeVisible();
  await page.locator("#kind-gitlab").check();
  await page.getByLabel("Address").fill("https://gitlab.example");
  await page.getByRole("button", { name: "Save and sync" }).click();
  await expect(page.locator("#token-wrong")).toBeVisible();
  await expect(page.getByLabel("Access token")).toHaveValue("");
  expect(elsewhere).toEqual([]);
});

test("what is typed in the panel is no shortcut of the app", async ({ context }) => {
  const page = await open(context);
  await page.evaluate(() => {
    const typed: string[] = [];
    Object.assign(globalThis, { typed });
    for (const type of ["keydown", "keyup", "keypress"])
      window.addEventListener(type, (event) => typed.push((event as KeyboardEvent).key));
  });
  await page.getByLabel("Private repository").click();
  await page.keyboard.type("me/data1");
  await page.locator("#save").focus();
  await page.keyboard.press("s");
  await expect(page.getByLabel("Private repository")).toHaveValue("me/data1");
  const seen = () => page.evaluate(() => (globalThis as unknown as { typed: string[] }).typed);
  expect(await seen()).toEqual([]);
  // The app closes its dialog, and keeps the focus in it.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Shift+Tab");
  expect(await seen()).toEqual(expect.arrayContaining(["Escape", "Tab"]));
});

test("a file changed while a sync downloads another version of it is not replaced", async ({
  context,
  browser,
  browserName,
}) => {
  test.skip(browserName === "webkit", "the databases of Playwright's WebKit take no Blob");
  const storage = fakeS3();
  await serve(context, storage);
  const pc = await open(context, "/direct.html");
  const put = (page: Page, text: string, byte: number) =>
    page.evaluate(
      ([text, byte]) =>
        notes.put({
          id: "song",
          text,
          at: new Date(2030, 0, 1),
          file: new Blob([new Uint8Array(100_000).fill(byte)]),
        }),
      [text, byte] as const,
    );
  await put(pc, "song", 1);
  await pc.evaluate((target) => notes.keep.configure(target, { auto: false }), storage.target);
  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await serve(other, storage);
  const phone = await open(other, "/direct.html");
  await useCode(phone, await setupCode(pc));
  await connected(phone);
  await phone.evaluate(() => notes.keep.setAuto(false));
  await put(pc, "song", 2);
  await syncNow(pc);

  // Same size, same type, same everything but the content.
  let changed = false;
  storage.before = async (method, path) => {
    if (method === "GET" && path.includes(".parts/") && !changed) {
      changed = true;
      await put(phone, "song", 3);
    }
    return undefined;
  };
  await syncNow(phone);
  expect(changed).toBe(true);
  await syncNow(pc);
  const bytes = async (page: Page) =>
    page.evaluate(async () => {
      const [note] = await notes.all();
      return new Uint8Array(await new Response(note?.file).arrayBuffer())[99_999];
    });
  const winner = await bytes(phone);
  expect(await bytes(pc)).toBe(winner as number);
  // The other of the two is set aside, and comes back.
  await phone
    .getByRole("button", { name: /^Put back song/ })
    .first()
    .click();
  await expect.poll(() => bytes(phone)).toBe(winner === 3 ? 2 : 3);
  await other.close();
});

test("a key that was shown goes away with the storage it opens", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  await connect(page);
  await connected(page);
  await page.locator("#show-key").click();
  const shown = page.locator("#shown-key");
  await expect(shown).toHaveText((await page.evaluate(() => notes.keep.readKey())) as string);
  // Another tab moves to another storage, with another key.
  storage.files.clear();
  const second = await open(context);
  await connected(second);
  const key = `${"B".repeat(42)}A`;
  await second.evaluate(
    ([target, key]) => notes.keep.configure({ ...target, folder: "elsewhere" }, { key }),
    [storage.target, key] as const,
  );
  await expect(page.getByText(/^Connected .*elsewhere|elsewhere/).first()).toBeVisible();
  await expect(shown).toHaveCount(0);
  await page.locator("#show-key").click();
  await expect(shown).toHaveText(key);
});

test("no secret stays in the panel once the storage is disconnected or forgotten, in any tab", async ({
  context,
}) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  const key = `${"B".repeat(42)}A`;
  const field = (name: string) => page.locator(`#${name}`);
  const nothing = async () => {
    await expect(field("token")).toHaveValue("");
    for (const name of ["repo", "key", "export-pass", "import-pass"])
      await expect(field(name)).toHaveValue("");
    await page.getByText("I already set this up").click();
    await expect(field("code")).toHaveValue("");
    await page.getByText("I already set this up").click();
    const held = await page.evaluate(() => {
      const root = document.querySelector("localkeep-panel")?.shadowRoot;
      const inputs = [...(root?.querySelectorAll("input, textarea") ?? [])];
      const typed = inputs.map((i) => (i as HTMLInputElement).value);
      return [root?.textContent, ...typed].join(" ");
    });
    for (const secret of [key, "hunter2", "open sesame"]) expect(held).not.toContain(secret);
  };
  const second = await open(context);
  const ends = {
    disconnect: () => page.evaluate(() => notes.keep.disconnect()),
    forget: () => page.evaluate(() => notes.keep.forget()),
    "disconnect in the other tab": () => second.evaluate(() => notes.keep.disconnect()),
    "forget in the other tab": () => second.evaluate(() => notes.keep.forget()),
  };
  for (const [how, end] of Object.entries(ends))
    await test.step(how, async () => {
      storage.files.clear();
      await connect(page, key);
      await connected(page);
      await connected(second);
      await page.getByRole("button", { name: "Change the settings" }).click();
      await expect(field("key")).toHaveValue(key);
      await field("export-pass").fill("hunter2");
      await field("import-pass").fill("hunter2");
      await page.locator("#show-key").click();
      await expect(page.locator("#shown-key")).toHaveText(key);
      await end();
      await expect(page.getByText(/^Connected /)).toHaveCount(0);
      await nothing();
    });

  // Typed, not used yet: there is nothing else to tell that it was forgotten.
  await page.getByText("I already set this up").click();
  await field("code").fill("open sesame");
  await field("token").fill("hunter2");
  await second.evaluate(() => notes.keep.forget());
  await expect(field("token")).toHaveValue("");
  await nothing();
  expect(problems.get(page)).toEqual([]);
});

test("a setup that is given up takes its secrets away, whichever others stay", async ({
  context,
}) => {
  const storage = fakeGithub();
  storage.before = (method, path) =>
    method === "PUT" && path.endsWith(".lk") ? new Response("{}", { status: 500 }) : undefined;
  await serve(context, storage);
  const page = await open(context);
  await page.getByText("More").click();
  const attempt = async (folder: string, key: string) => {
    await page.getByLabel("Private repository").fill("me/data");
    await page.getByLabel("Access token").fill("T");
    await page.getByLabel("Encryption key").fill(key);
    await page.locator("#folder").fill(folder);
    await page.getByRole("button", { name: "Save and sync" }).click();
    await expect(page.getByRole("group", { name: /was not finished/ })).toContainText(folder);
    await expect(page.locator("#token")).toHaveValue("T");
  };
  await attempt("first", `${"B".repeat(42)}A`);
  await attempt("second", `${"C".repeat(42)}A`);
  await page.getByRole("button", { name: "Forget it and its key" }).click();
  await expect(page.getByRole("group", { name: /was not finished/ })).toContainText("first");
  for (const name of ["repo", "token", "key"])
    await expect(page.locator(`#${name}`)).toHaveValue("");
});

test("a sync that left something out does not say that all is up to date", async ({
  context,
  browser,
}) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const pc = await open(context);
  await pc.evaluate(() =>
    notes.put({ id: "song", text: "song", file: new Uint8Array(200_000).buffer }),
  );
  await connect(pc);
  await connected(pc);
  await expect(pc.getByRole("status")).toContainText("Up to date");
  const [part] = [...storage.files.entries()].filter(([path]) => path.includes(".parts/"));
  storage.files.delete(part?.[0] as string);

  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await serve(other, storage);
  const phone = await open(other);
  await useCode(phone, await setupCode(pc));
  await connected(phone);
  await expect(phone.getByRole("heading", { name: "Not saved" })).toBeVisible();
  const status = phone.getByRole("status");
  await expect(status).toContainText("Synced, except what is under “Not saved”");
  await expect(status).not.toContainText("Up to date");
  for (const [lang, said] of [
    ["fr", "Synchronisé, sauf"],
    ["en", "Synced, except"],
  ] as const) {
    await phone.evaluate(
      (lang) => document.querySelector("localkeep-panel")?.setAttribute("lang", lang),
      lang,
    );
    await expect(status).toContainText(said);
    await expect(status).not.toContainText(/Up to date|À jour/);
  }

  // Sent again by the device that has it.
  await pc.evaluate(() => notes.keep.sync());
  await syncNow(phone);
  await expect(phone.locator("#notes")).toContainText("song (200000 bytes)");
  await expect(status).not.toContainText("except");
  await other.close();
});

test("a copy that fails late shows no key of the storage before", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  await connect(page);
  await connected(page);
  // The browser takes its time to say no.
  await page.evaluate(() => {
    const writeText = () =>
      new Promise<void>((_, reject) => {
        globalThis.refuse = () => reject(new DOMException("no", "NotAllowedError"));
      });
    Object.defineProperty(navigator, "clipboard", { value: { writeText } });
  });
  const asked = () => page.waitForFunction(() => globalThis.refuse);
  const refuse = () =>
    page.evaluate(() => {
      globalThis.refuse?.();
      globalThis.refuse = undefined;
    });
  const field = page.getByLabel(/does not let the page copy/);
  await page.locator("#copy-key").click();
  await asked();
  await refuse();
  await expect(field).toHaveValue((await page.evaluate(() => notes.keep.readKey())) as string);

  await page.locator("#copy-key").click();
  await asked();
  await expect(field).toHaveCount(0);
  const second = await open(context);
  await connected(second);
  await second.evaluate(
    ([target, key]) => notes.keep.configure({ ...target, folder: "elsewhere" }, { key }),
    [storage.target, `${"B".repeat(42)}A`] as const,
  );
  await expect(page.getByText(/elsewhere/).first()).toBeVisible();
  await refuse();
  await expect(page.locator("#copy-key")).toBeEnabled();
  await expect(field).toHaveCount(0);

  // The key of the storage before is still here, and opens it.
  const left = page.getByRole("group", { name: /Another key was in use before/ });
  await left.getByRole("button", { name: "Use it again" }).click();
  await expect
    .poll(async () => page.evaluate(() => notes.keep.readTarget()))
    .toMatchObject({
      folder: "localkeep",
    });
  await expect(left).toContainText("elsewhere");
  await left.getByRole("button", { name: "Forget it and its key" }).click();
  await expect(left).toHaveCount(0);
  await connected(page);
  expect(problems.get(page)).toEqual([]);
});

test("nothing open about a storage stays when another tab moves to its namesake elsewhere", async ({
  context,
}) => {
  const storage = fakeS3();
  await serve(context, storage);
  // The same bucket and folder names, at another address.
  const twin = fakeS3();
  twin.target = { ...twin.target, endpoint: "https://s3.twin.example" } as typeof twin.target;
  await serve(context, twin);
  const page = await open(context);
  await page.evaluate((target) => notes.keep.configure(target), storage.target);
  await expect(page.getByText("s3.example.com/b/localkeep")).toBeVisible();
  await page.evaluate(() => {
    const writeText = () => Promise.reject(new DOMException("no", "NotAllowedError"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText } });
  });
  await page.locator("#copy-setup").click();
  const field = page.getByLabel(/does not let the page copy/);
  await expect(field).toHaveValue(/^localkeep1:/);
  await page.locator("#disconnect").click();
  await expect(page.locator("#disconnect-confirm")).toBeVisible();

  const second = await open(context);
  await connected(second);
  await second.evaluate((target) => notes.keep.configure(target), {
    ...storage.target,
    endpoint: "https://s3.twin.example",
  } as typeof storage.target);
  await expect(page.getByText("s3.twin.example/b/localkeep")).toBeVisible();
  await expect(field).toHaveCount(0);
  await expect(page.locator("#disconnect-confirm")).toHaveCount(0);
  expect(storage.files.size).toBe(1);
  expect(twin.files.size).toBe(1);
  expect(problems.get(page)).toEqual([]);
});

test("a setup that stopped half-way holds back the storage in use, and says so", async ({
  context,
  browser,
}) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const elsewhere = { ...storage.target, folder: "work" } as typeof storage.target;
  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  await serve(other, storage);
  const work = await open(other);
  await add(work, "from work");
  const key = `${"B".repeat(42)}A`;
  await work.evaluate(([target, key]) => notes.keep.configure(target, { key }), [
    elsewhere,
    key,
  ] as const);
  await other.close();

  const page = await open(context);
  await add(page, "personal");
  await connect(page);
  await connected(page);
  const error = { status: 500 };
  storage.before = (method, path) =>
    method === "PUT" && path.includes("work/") ? new Response("{}", error) : undefined;
  await page.evaluate(([target, key]) => notes.keep.configure(target, { key }), [
    elsewhere,
    key,
  ] as const);
  await expect(page.locator("#notes")).toContainText("from work");
  await expect(page.getByRole("alert")).toContainText("answered with an error");
  const box = page.getByRole("group", { name: /was not finished/ });
  await expect(box).toContainText("nothing goes to me/data/localkeep");
  const { length } = storage.calls;
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByRole("alert")).toContainText("is not finished");
  expect(storage.calls).toHaveLength(length);
  // Ended by the app, not by the panel: what it said before goes.
  delete storage.before;
  await page.evaluate(() => notes.keep.finishSetup(notes.keep.state.unfinished?.id as string));
  await expect(page.getByRole("alert")).toBeEmpty();
  await expect(page.getByText("me/data/work", { exact: true })).toBeVisible();
  expect(problems.get(page)).toEqual([]);
});

test("an app with its own export hides the backup files", async ({ context }) => {
  const page = await open(context);
  const file = page.getByRole("heading", { name: "Backup file" });
  await expect(file).toBeVisible();
  await page.evaluate(() =>
    document.querySelector("localkeep-panel")?.setAttribute("files", "false"),
  );
  await expect(file).toHaveCount(0);
  await expect(page.getByLabel("Private repository")).toBeVisible();
});

test("an app that keeps keys makes no backup file without a long passphrase", async ({
  context,
}) => {
  const page = await open(context);
  await add(page, "a key");
  await page.evaluate(() =>
    document.querySelector("localkeep-panel")?.setAttribute("files", "sealed"),
  );
  await expect(page.getByText("At least 12 characters")).toBeVisible();
  const made: string[] = [];
  page.on("download", (download) => made.push(download.suggestedFilename()));
  const passphrase = page.locator("#export-pass");
  for (const short of ["", "eleven char"]) {
    await passphrase.fill(short);
    await page.getByRole("button", { name: "Export to a file" }).click();
    await expect(page.getByRole("status")).toContainText("too short");
    await expect(passphrase).toBeFocused();
  }
  expect(made).toEqual([]);
  await passphrase.fill("twelve chars");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export to a file" }).click();
  const bytes = await readFile(await (await download).path());
  // The kind of a file sealed under a passphrase
  expect([...bytes.subarray(0, 4)]).toEqual([0x4c, 0x4b, 1, 4]);
  expect(problems.get(page)).toEqual([]);
});

test("the Vite plugin gives the courier page in dev and in the build", async () => {
  const { localkeepCourier } = await import("../src/vite.js");
  const plugin = localkeepCourier();
  const emitted = new Map<string, string>();
  await plugin.generateBundle.call({
    emitFile: ({ fileName, source }) => emitted.set(fileName, Buffer.from(source).toString()),
  });
  expect([...emitted.keys()]).toEqual(["localkeep.html", "localkeep-courier.js"]);
  expect(emitted.get("localkeep.html")).toContain("localkeep-courier.js");
  // The encryption has a name of its own, whatever the app calls its files, and nothing else takes it.
  const named = (given: object, ...moduleIds: string[]) => {
    const { chunkFileNames } = plugin.outputOptions(given) as {
      chunkFileNames: (chunk: { moduleIds: string[] }) => string;
    };
    return chunkFileNames({ moduleIds });
  };
  const vite = { chunkFileNames: "assets/[name]-[hash].js", format: "es" };
  const [pqbox, app] = ["/x/node_modules/pqbox/dist/index.js", "/x/src/app.js"];
  expect(plugin.outputOptions(vite)).toMatchObject({ format: "es" });
  expect(named(vite, "\0helper", pqbox)).toBe("assets/pqbox-[hash].js");
  expect(named({ chunkFileNames: () => "js/[hash].js" }, pqbox)).toBe("js/pqbox-[hash].js");
  expect(named({}, pqbox, app)).toBe("[name]-[hash].js");
  expect(named(vite)).toBe("assets/[name]-[hash].js");
  for (const base of ["/", "/app/", "./"]) {
    let handle: Parameters<Parameters<typeof plugin.configureServer>[0]["middlewares"]["use"]>[0] =
      () => {};
    plugin.configureServer({
      config: { base },
      middlewares: {
        use: (handler) => {
          handle = handler;
        },
      },
    });
    const get = (url: string) =>
      new Promise((resolve) => {
        let type = "";
        const response = {
          setHeader: (_: string, value: string) => {
            type = value;
          },
          end: (body: Uint8Array) => resolve([type, Buffer.from(body).toString()]),
        };
        handle({ url }, response, () => resolve("next"));
      });
    const at = base === "./" ? "/" : base;
    expect(await get(`${at}localkeep.html?v=1`)).toEqual([
      "text/html; charset=utf-8",
      emitted.get("localkeep.html"),
    ]);
    expect(await get(`${at}localkeep-courier.js`)).toEqual([
      "text/javascript; charset=utf-8",
      emitted.get("localkeep-courier.js"),
    ]);
    expect(await get(`${at}index.html`)).toBe("next");
  }
});

test("a setup that was not finished is shown, and goes on with its key", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  await add(page, "one");
  // Written, and its answer never came.
  storage.before = (method) => (method === "PUT" ? new Response("{}", { status: 500 }) : undefined);
  await connect(page);
  await expect(page.getByRole("alert")).not.toBeEmpty();
  await page.reload();
  await expect(page.getByRole("group", { name: /was not finished/ })).toBeVisible();
  delete storage.before;
  await page.getByRole("button", { name: "Finish the setup" }).click();
  await connected(page);
  await expect(page.getByRole("group", { name: /was not finished/ })).toHaveCount(0);
  expect(storage.files.size).toBe(1);
  expect(problems.get(page)).toEqual([]);
});

test("everything erased in the browser comes back with the setup code, for another app too", async ({
  context,
}) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  for (const text of ["one", "two", "three"]) await add(page, text);
  await connect(page);
  await connected(page);
  const code = await setupCode(page);
  expect(code).toMatch(/^localkeep1:/);

  await page.evaluate(async () => {
    notes.keep.close();
    localStorage.clear();
    for (const { name } of await indexedDB.databases())
      await new Promise((resolve) => {
        const request = indexedDB.deleteDatabase(name as string);
        request.onsuccess = request.onerror = resolve;
      });
  });
  await page.reload();
  await expect(page.locator("body[data-ready]")).toBeVisible();
  await expect(page.locator("#notes li")).toHaveCount(0);
  await expect(page.getByText(/^Off\./)).toBeVisible();
  await useCode(page, code.slice(0, 40));
  await expect(page.getByText("This is not a whole setup code.")).toBeVisible();
  await page.getByLabel("Setup code").fill(code);
  await page.getByRole("button", { name: "Use this code" }).click();
  await connected(page);
  await expect(page.locator("#notes li")).toHaveCount(3);

  const another = await open(context, "/strict.html?app=recipes");
  await add(another, "soup");
  await useCode(another, code);
  await connected(another);
  await expect(another.locator("#notes li")).toHaveCount(1);
  expect([...storage.files.keys()].sort()).toEqual(["localkeep/notes.lk", "localkeep/recipes.lk"]);
  expect(problems.get(page)).toEqual([]);
  expect(problems.get(another)).toEqual([]);
});

test("an app sealed at rest leaves nothing readable, and opens with its key only", async ({
  context,
}) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const address = (byte: string) => `/strict.html#key=${byte.repeat(32)}`;
  const page = await open(context, address("a1"));
  await add(page, "for my eyes only");
  await connect(page);
  await connected(page);
  // One that a file puts back: a safety copy, with a content and a label.
  await page.evaluate(async () => {
    const [note] = await notes.all();
    const old = await notes.keep.exportFile();
    await notes.put({ ...note, text: "for my eyes too", file: new TextEncoder().encode("eyes") });
    await notes.keep.sync();
    await notes.keep.importFile(old, { mode: "replace" });
    await notes.keep.sync();
  });
  expect(await page.evaluate(() => notes.keep.state.copies[0]?.labels)).toEqual([
    "for my eyes too",
  ]);
  const stored = (from: Page) =>
    from.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open("localkeep:notes");
        request.onsuccess = () => resolve(request.result);
      });
      const text: string[] = [];
      for (const store of db.objectStoreNames) {
        const from = db.transaction(store).objectStore(store);
        const read = <T>(request: IDBRequest<T>) =>
          new Promise<T>((resolve) => {
            request.onsuccess = () => resolve(request.result);
          });
        const [names, values] = await Promise.all([read(from.getAllKeys()), read(from.getAll())]);
        text.push(...names.map(String));
        for (const { iv, data, ...more } of values)
          text.push(new TextDecoder("latin1").decode(data), String(iv), JSON.stringify(more));
      }
      db.close();
      return text.join("\n");
    });
  const before = await stored(page);
  expect(before.length).toBeGreaterThan(1000);
  expect(before).not.toMatch(/eyes|me\/data|localkeep|settings|copies|base:/);

  await page.close();
  const wrong = await open(context, address("b2"));
  await expect(wrong.getByText("does not let the app store its settings")).toBeVisible();
  expect(await stored(wrong)).toBe(before);
  const again = await open(context, address("a1"));
  await connected(again);
  await syncNow(again);
  await again.close();

  // Without the key, all of it can still be forgotten.
  await wrong.evaluate(() => notes.keep.forget());
  await expect(wrong.getByText(/^Off\./)).toBeVisible();
  for (const one of [page, wrong, again]) expect(problems.get(one)).toEqual([]);
});

test("a device that is suddenly empty asks before it empties the others", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context);
  for (const text of ["one", "two"]) await add(page, text);
  await connect(page);
  await connected(page);
  await page.evaluate(() => notes.clear());
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByText(/This device has no data left/)).toBeVisible();
  await expect(page.getByText(/^For example: (one, two|two, one)$/)).toBeVisible();
  await expect(page.locator("#notes li")).toHaveCount(0);
  await page.getByRole("button", { name: "Bring everything back" }).click();
  await expect(page.locator("#notes li")).toHaveCount(2);
  await expect(page.getByText(/This device has no data left/)).toHaveCount(0);

  // The app erases everything: paused first, it stays erased when it opens again.
  await page.evaluate(async () => {
    await notes.keep.pause();
    await notes.clear();
  });
  await expect(page.getByRole("switch")).not.toBeChecked();
  await page.reload();
  await connected(page);
  await page.waitForTimeout(500);
  await expect(page.locator("#notes li")).toHaveCount(0);
});

test("two tabs: one syncs, the other shows it", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const first = await open(context);
  await add(first, "one");
  await connect(first);
  await connected(first);
  const second = await open(context);
  await connected(second);
  await second.evaluate(() => notes.keep.setAuto(false));
  await expect(first.getByRole("switch")).not.toBeChecked();
  await add(second, "two");
  await first.evaluate(async () => {
    const file = await notes.keep.exportFile();
    await notes.clear();
    await notes.keep.importFile(file);
  });
  await expect(second.locator("#notes li")).toHaveCount(2);
});

test("a backup file, by the keyboard", async ({ context, browserName }) => {
  const page = await open(context);
  await add(page, "one");
  await page.getByLabel("Passphrase").first().fill("corrèct horse");
  const download = page.waitForEvent("download");
  await page.keyboard.press("Enter");
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^notes-\d{4}-\d\d-\d\d\.localkeep$/);
  const path = await file.path();
  await expect(page.getByRole("status")).toHaveText("Backup file created — check your downloads");

  await page.evaluate(() => notes.clear());
  await add(page, "two");
  await page.getByLabel("File to import").setInputFiles(path);
  await page.getByRole("button", { name: "Import the file" }).click();
  await expect(page.getByRole("alert")).toHaveText("Wrong or missing passphrase.");
  await page.getByLabel("Passphrase").nth(1).fill("corrèct horse");
  await page.getByRole("radio", { name: "Replace everything" }).check();
  await page.getByRole("button", { name: "Import the file" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Replace everything" })).toBeFocused();
  await expect(page.locator("#notes")).toHaveText("two");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toHaveText(/^1 added, 0 replaced, 1 removed/);
  await expect(page.locator("#notes")).toHaveText("one");
  await page.getByRole("button", { name: /^Put back Before an import/ }).click();
  await expect(page.locator("#notes li")).toHaveCount(2);
  expect(problems.get(page)).toEqual([]);

  // The whole form can be reached and sent without a mouse. Safari only tabs to fields by default.
  if (browserName === "webkit") return;
  await serve(context, fakeGithub());
  await page.getByRole("radio", { name: "GitHub" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.type("me/data");
  await page.keyboard.press("Tab");
  await page.keyboard.type("T");
  await page.keyboard.press("Enter");
  await connected(page);
});

test("what is refused says why, and what was typed stays", async ({ context }) => {
  const storage = fakeGithub({ private: false });
  await serve(context, storage);
  const page = await open(context);
  await page.getByRole("button", { name: "Save and sync" }).click();
  await expect(page.getByText("Write the repository as owner/name.")).toBeVisible();
  await expect(page.getByLabel("Private repository")).toBeFocused();
  await connect(page);
  await expect(page.getByRole("alert")).toContainText("This repository is public");
  await expect(page.getByLabel("Access token")).toHaveValue("T");
  await page.reload();
  await expect(page.getByLabel("Private repository")).toHaveValue("");
  expect(storage.files.size).toBe(0);
});

test("a setup code of a later version, for a storage unknown here, says to update", async ({
  context,
}) => {
  const page = await open(context, "/strict.html?lang=en");
  const target = { kind: "sftp", host: "nas.example", token: "T", folder: "localkeep" };
  const code = Buffer.from(JSON.stringify({ target, key: `${"A".repeat(42)}A` }));
  await page.locator("#have-summary").click();
  await page.locator("#code").fill(`localkeep1:${code.toString("base64url")}`);
  await page.locator("#use-code").click();
  await expect(page.getByRole("alert")).toContainText("does not know that kind of storage");
  await expect(page.getByRole("status")).not.toContainText("Up to date");
});

test("a courier page that is not there is said, not waited for forever", async ({ context }) => {
  await context.clock.install();
  const page = await open(context, "/lost.html");
  await connect(page);
  await expect(page.locator("iframe")).toHaveCount(1);
  await page.clock.runFor(16_000);
  await expect(page.getByRole("alert")).toContainText("localkeep.html");
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("the courier page answers its own origin only", async ({ context, baseURL }) => {
  const page = await context.newPage();
  const { port } = new URL(baseURL as string);
  const ask = (from: string) =>
    page.goto(`http://${from}:${port}/app.css`).then(() =>
      page.evaluate(
        (url) =>
          new Promise<string>((resolve) => {
            const frame = document.createElement("iframe");
            frame.src = url;
            frame.onload = () => {
              const { port1, port2 } = new MessageChannel();
              port1.onmessage = ({ data }) => resolve(JSON.stringify(data));
              frame.contentWindow?.postMessage({ localkeep: 1 }, "*", [port2]);
              setTimeout(() => resolve("silence"), 1_000);
            };
            document.body.append(frame);
          }),
        `http://localhost:${port}/localkeep.html`,
      ),
    );
  expect(await ask("localhost")).toBe('{"ready":1}');
  expect(await ask("127.0.0.1")).toBe("silence");
});

test("what the panel has nothing to say about takes no room", async ({ context }) => {
  const storage = fakeGithub();
  await serve(context, storage);
  const page = await open(context, "/strict.html?lang=en");
  await page.setViewportSize({ width: 390, height: 800 });
  const check = async () => {
    // Still there for a screen reader, which reads what comes in them.
    await expect(page.getByRole("status")).toHaveCount(1);
    await expect(page.getByRole("alert")).toHaveCount(1);
    const gaps = await page.locator("localkeep-panel").evaluate((panel) => {
      const parts = [...((panel.shadowRoot as ShadowRoot).querySelector(".panel")?.children ?? [])]
        .filter((part) => part.textContent !== "" && part.getClientRects().length > 0)
        .map((part) => part.getBoundingClientRect());
      return parts.slice(1).map((part, i) => part.top - (parts[i]?.bottom ?? 0));
    });
    expect(gaps.length).toBeGreaterThan(2);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(25);
  };
  await expect(page.getByText("I already set this up")).toBeVisible();
  await check();
  await page.evaluate((target) => notes.keep.configure(target), storage.target);
  await expect(page.locator("#sync")).toBeVisible();
  await check();
});

for (const lang of ["en", "fr"] as const)
  for (const theme of ["light", "dark"] as const)
    test(`the panel is accessible and fits, in ${lang}, ${theme}`, async ({
      context,
      browserName,
    }, info) => {
      const storage = fakeGithub();
      await serve(context, storage);
      const page = await open(context, `/strict.html?lang=${lang}`);
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width: 320, height: 800 });
      const check = async (name: string) => {
        const { violations } = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
          .analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join("\n")}`)).toEqual(
          [],
        );
        const over = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(over).toBeLessThanOrEqual(0);
        const small = await page.locator("localkeep-panel").evaluate((panel) =>
          [
            ...(panel.shadowRoot as ShadowRoot).querySelectorAll(
              "button, summary, a, input, textarea, .pick",
            ),
          ]
            .filter((e) => !e.closest(".pick") || e.matches(".pick"))
            .filter((e) => e.getClientRects().length > 0)
            .filter((e) => e.getBoundingClientRect().height < 44)
            .map((e) => e.outerHTML),
        );
        expect(small).toEqual([]);
        // Taking a picture adds a style of Playwright's own, which the page's policy refuses in WebKit.
        const before = [...(problems.get(page) ?? [])];
        await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
        problems.get(page)?.splice(0, Number.POSITIVE_INFINITY, ...before);
      };
      await page.locator("#have-summary").click();
      await page.locator("#more-summary").click();
      await page.locator("#save").click();
      await expect(page.locator("#repo-wrong")).toBeVisible();
      await check("form");
      const refused = { status: 500 };
      storage.before = (method) => (method === "PUT" ? new Response("{}", refused) : undefined);
      await page.evaluate((target) => notes.keep.configure(target), storage.target);
      await expect(page.locator("#unfinished")).toBeVisible();
      await check("unfinished");
      delete storage.before;
      await page.locator("#give-up").click();
      await expect(page.locator("#unfinished")).toHaveCount(0);
      const kinds = ["gitlab", "gitea", "s3", "webdav"];
      for (const kind of browserName === "chromium" ? [...kinds, "disk"] : kinds) {
        await page.locator(`#kind-${kind}`).check();
        await page.locator("#save").click();
        await expect(page.locator(".wrong").first()).toBeVisible();
        await check(kind);
      }
      await page.locator("#kind-github").check();
      await page.locator("#repo").fill("me/data");
      await page.locator("#token").fill("T");
      await page.evaluate(async () => {
        for (let i = 0; i < 8; i++) await notes.put({ id: `${i}`, text: `note ${i}` });
      });
      await page.locator("#save").click();
      await connected(page);
      await page.locator("#show-key").click();
      await expect(page.locator("#shown-key")).toHaveText(/^[\w-]{43}$/);
      await page.evaluate(async () => {
        const file = await notes.keep.exportFile();
        await notes.put({ id: "1", text: "changed" });
        await notes.keep.importFile(file, { mode: "replace" });
        for (let i = 0; i < 6; i++) await notes.remove(`${i}`);
      });
      await page.locator("#sync").click();
      await expect(page.locator("#ask")).toBeVisible();
      await page.locator("#disconnect").click();
      await check("on");
      await page.locator("#change").click();
      await expect(page.locator("#repo")).toHaveValue("me/data");
      await check("edit");
      expect(problems.get(page)).toEqual([]);
    });
