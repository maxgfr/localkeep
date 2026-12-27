import { createKeep, idbAdapter, mountPanel } from "./localkeep.min.js";

const params = new URLSearchParams(location.search);
const app = params.get("app") ?? "notes";

const db = await new Promise((resolve, reject) => {
  const request = indexedDB.open(app, 1);
  request.onupgradeneeded = () => request.result.createObjectStore("notes", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
db.onversionchange = () => db.close();
const run = (mode, work) =>
  new Promise((resolve, reject) => {
    const tx = db.transaction("notes", mode);
    const request = work(tx.objectStore("notes"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });

async function show() {
  const notes = await run("readonly", (s) => s.getAll());
  document.querySelector("#notes").replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement("li");
      item.textContent =
        note.text + (note.file ? ` (${note.file.size ?? note.file.byteLength} bytes)` : "");
      return item;
    }),
  );
}

/** An app sealed under a password would open its key with it; for the tests, it is in the address. */
const sealed = new URLSearchParams(location.hash.slice(1)).get("key");
const atRest =
  sealed &&
  (await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(sealed.match(/../g), (byte) => Number.parseInt(byte, 16)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  ));

const keep = createKeep({
  ...(atRest ? { atRest } : {}),
  adapter: idbAdapter({
    app,
    schema: 1,
    open: () => db,
    stores: ["notes"],
    date: (_, note) => note.at,
    label: (_, note) => note.text,
  }),
  ...(document.body.dataset.courier ? { courier: document.body.dataset.courier } : {}),
  onApplied: show,
});

const put = async (note) => {
  await run("readwrite", (s) => s.put({ id: crypto.randomUUID(), at: new Date(), ...note }));
  await show();
  keep.changed();
};
document.querySelector("#add").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = document.querySelector("#note");
  put({ text: input.value });
  input.value = "";
});

await show();
mountPanel(document.querySelector("#panel"), keep, {
  ...(params.get("lang") ? { lang: params.get("lang") } : {}),
  ...(params.get("theme") ? { theme: params.get("theme") } : {}),
});
/** For the tests. */
globalThis.notes = {
  keep,
  put,
  remove: (id) => run("readwrite", (s) => s.delete(id)).then(show),
  clear: () => run("readwrite", (s) => s.clear()).then(show),
  all: () => run("readonly", (s) => s.getAll()),
};
document.body.dataset.ready = "";
