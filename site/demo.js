/**
 * Two devices in one page: two keeps of the built library, each with a database, locks and an app of its own, and one
 * storage between them. All of it is in memory. `scripts/site.ts` bundles this with fake-indexeddb (Apache-2.0).
 */
import { IDBFactory } from "fake-indexeddb";

const APP = "packing";
const ITEMS = ["Passport", "Train tickets", "Phone charger", "Rain jacket", "Toothbrush"];
const TARGET = { kind: "github", repo: "you/private-data", token: "demo" };
const REPO = `/repos/${TARGET.repo}`;

const $ = (selector, from = document) => from.querySelector(selector);
const el = (tag, props = {}, ...children) => {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
};

/** Readable: a question about records that are gone here can only name them by it. */
const keyOf = (text) =>
  `${text.toLowerCase().replace(/\s+/g, "-")}-${crypto.randomUUID().slice(0, 4)}`;

/** localkeep notes in localStorage that it is set up: here, that is in memory too. */
function forgetfulStorage() {
  const all = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => all.get(key) ?? null,
      setItem: (key, value) => void all.set(key, String(value)),
      removeItem: (key) => void all.delete(key),
    },
  });
}

/** A private repository in memory, that answers as GitHub does: only the version that was read is replaced. */
function storage(onWrite) {
  const files = new Map();
  let version = 0;
  const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
  return async (url, { method = "GET", body } = {}) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path === REPO) return json({ private: true, permissions: { push: true } });
    const name = path.slice(`${REPO}/contents/`.length);
    const file = files.get(name);
    if (method === "GET")
      return file
        ? json({ type: "file", encoding: "base64", ...file })
        : json({ message: "Not Found" }, 404);
    const { sha, content } = JSON.parse(body);
    if (sha !== file?.sha) return json({ message: "does not match" }, 409);
    files.set(name, { sha: `v${++version}`, content });
    onWrite(content, version);
    return json({}, file ? 200 : 201);
  };
}

/** The app of one device, and its keep. */
async function device(name, { createKeep, mergeJson }, fetch, onChange) {
  const box = $(`#${name}`);
  const title = `The ${name}`;
  const records = new Map();
  /** Changed here since the last sync, and by the last sync. */
  const edited = new Set();
  let fresh = new Set();

  // --- What is shown ---

  const list = el("ul");
  const said = el("p", { className: "said" });
  said.setAttribute("role", "status");
  const input = el("input", { autocomplete: "off", required: true, maxLength: 60 });
  input.setAttribute("aria-label", `New item on the ${name}`);
  input.placeholder = "Add an item";
  const form = el("form", {}, input, el("button", { textContent: "Add" }));
  const button = el("button", { type: "button", textContent: `Sync the ${name}` });
  box.append(
    el("h3", { id: `${name}-name`, textContent: title }),
    el("p", { className: "app", textContent: "Packing list" }),
    list,
    form,
    said,
    button,
  );

  const row = (key) => {
    const tick = el("input", { type: "checkbox" });
    const text = el("input", { className: "text", autocomplete: "off", maxLength: 60 });
    const drop = el("button", { type: "button", textContent: "×" });
    tick.onchange = () => edit(key, { done: tick.checked });
    text.onchange = () => {
      if (text.value.trim()) edit(key, { text: text.value.trim() });
      else show();
    };
    text.onkeydown = ({ key }) => key === "Enter" && text.blur();
    drop.onclick = () => {
      const next = item.nextElementSibling ?? item.previousElementSibling;
      edit(key);
      ($("button", next ?? undefined) ?? input).focus();
    };
    const tag = el("span", { className: "tag", textContent: "new" });
    const item = el("li", {}, tick, text, tag, drop);
    item.dataset.key = key;
    return item;
  };
  const show = () => {
    const rows = new Map([...list.children].map((item) => [item.dataset.key, item]));
    const sorted = [...records].sort(([, a], [, b]) => a.at0 - b.at0);
    for (const [key, item] of rows) if (!records.has(key)) item.remove();
    for (const [i, [key, { text, done }]] of sorted.entries()) {
      const item = rows.get(key) ?? row(key);
      if (list.children[i] !== item) list.insertBefore(item, list.children[i] ?? null);
      const [tick, field, tag, drop] = item.children;
      tick.checked = done;
      tick.setAttribute("aria-label", `${text}, packed`);
      if (document.activeElement !== field || fresh.has(key)) field.value = text;
      field.setAttribute("aria-label", "Name of the item");
      drop.setAttribute("aria-label", `Delete ${text}`);
      tag.hidden = !fresh.has(key);
      item.classList.toggle("fresh", fresh.has(key));
    }
    list.hidden = records.size === 0;
  };
  const say = (text) => {
    said.textContent = text;
  };
  const say0 = () => {
    const n = edited.size;
    say(
      n === 0 ? "Nothing to send." : `${n} ${n === 1 ? "change" : "changes"} here, not sent yet.`,
    );
  };

  // --- The app ---

  const edit = (key, change) => {
    if (change) {
      const now = records.get(key) ?? { text: "", done: false, at0: Date.now() };
      records.set(key, { ...now, ...change, at: Date.now() });
    } else records.delete(key);
    edited.add(key);
    fresh = new Set();
    show();
    say0();
    keep.changed();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text) edit(keyOf(text), { text });
    input.value = "";
  };

  // --- localkeep ---

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const content = (record) => record && { ...record, at: 0 };
  const adapter = {
    app: APP,
    schema: 1,
    atomic: true,
    read: () => new Map([...records].map(([key, value]) => [key, { ...value }])),
    apply({ put, remove, expected }) {
      const keys = [...put.keys(), ...remove];
      if (keys.some((key) => !same(records.get(key), expected.get(key)))) return false;
      for (const [key, value] of put) records.set(key, value);
      for (const key of remove) records.delete(key);
      return true;
    },
    owns: () => true,
    // Two fields of one item changed apart are both kept; the same one, and the most recent wins.
    merge(_key, base, here, there) {
      const merged = mergeJson(content(base), content(here), content(there));
      return merged && { ...merged, at: Math.max(here.at, there.at) };
    },
    date: (_key, value) => value.at,
    label: (_key, value) => value.text,
  };
  const locks = {
    request: (lock, ...rest) => navigator.locks.request(`${id}:${lock}`, ...rest),
  };
  const id = `${name}-${crypto.randomUUID()}`;
  const keep = createKeep(
    {
      adapter,
      // A key of this page's own: nothing of the browser's keychain is asked for.
      atRest: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]),
      onApplied({ keys }) {
        fresh = new Set([...fresh, ...keys]);
        show();
      },
    },
    { indexedDB: new IDBFactory(), locks, channel: undefined, fetch, online: () => true },
  );
  let aside = 0;
  let asked = false;
  let known = "";
  keep.subscribe((state) => {
    button.setAttribute("aria-disabled", String(state.syncing));
    if (state.syncing) {
      known = "syncing";
      return;
    }
    const now = JSON.stringify([state.last, state.question, state.error, state.aside.length]);
    if (now === known || !state.ready) return;
    const ended = known !== "";
    known = now;
    if (!ended) return;
    const { length } = state.aside;
    if (state.error) say("The sync failed: see the settings below.");
    else if (state.question) say("Suddenly empty. It asks what to do in the settings below.");
    else if (asked && fresh.size > 0) {
      edited.clear();
      say("Everything is back.");
    } else {
      const sent = edited.size > 0;
      edited.clear();
      const got = fresh.size;
      const took = `took in ${got} ${got === 1 ? "change" : "changes"}`;
      say(
        length > aside
          ? "Both had changed one item: the latest is shown, the other is in the settings below."
          : got > 0
            ? sent
              ? `Synced: sent its own, ${took}.`
              : `Synced: ${took}.`
            : sent
              ? "Synced: sent."
              : "Synced: nothing new.",
      );
    }
    aside = length;
    asked = !!state.question;
    if (state.question || state.error) onChange(name);
  });
  const sync = async () => {
    if (keep.state.syncing) return;
    fresh = new Set();
    show();
    return keep.sync();
  };
  button.onclick = () => void sync();
  return {
    keep,
    records,
    sync,
    edit,
    keys: () => [...records].sort(([, a], [, b]) => a.at0 - b.at0).map(([key]) => key),
    ready() {
      edited.clear();
      fresh = new Set();
      show();
      say("In sync.");
    },
  };
}

export async function start() {
  forgetfulStorage();
  const library = await import(new URL("localkeep.min.js", import.meta.url).href);
  const hex = $("#hex");
  const fetch = storage((content, version) => {
    const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    hex.textContent = [...bytes.subarray(0, 600)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join(" ");
    hex.getAnimations?.().forEach((animation) => void animation.cancel());
    $("#about").textContent = `Version ${version}, ${bytes.length} bytes. This is all it sees.`;
    hex.classList.remove("written");
    requestAnimationFrame(() => hex.classList.add("written"));
  });
  const choose = (name) => {
    $(`input[value="${name}"]`).checked = true;
    $("localkeep-panel").keep = devices[name].keep;
  };
  const [phone, laptop] = await Promise.all(
    ["phone", "laptop"].map((name) => device(name, library, fetch, choose)),
  );
  const devices = { phone, laptop };
  const at = Date.now() - 86_400_000;
  for (const [i, text] of ITEMS.entries())
    phone.records.set(keyOf(text), { text, done: i === 4, at0: at + i, at });
  library.mountPanel($("#panel"), phone.keep, { heading: 4 });

  const set = async (one, options) => {
    const { status, error } = await one.keep.configure(TARGET, { ...options, auto: false });
    if (status !== "done") throw new Error(error?.message ?? status);
    one.ready();
  };
  await set(phone);
  await set(laptop, { key: await phone.keep.readKey() });

  for (const input of document.querySelectorAll('input[name="which"]'))
    input.onchange = () => choose(input.value);
  /** The first item both devices have. */
  const common = (skip = 0) =>
    laptop.keys().filter((key) => phone.records.has(key))[skip] ?? laptop.keys()[0];
  $("#try-both").onclick = () => {
    const key = common();
    if (!key || !phone.records.has(key)) return;
    phone.edit(key, { done: !phone.records.get(key).done });
    laptop.edit(key, { text: "Passport and visa" });
  };
  $("#try-clash").onclick = async () => {
    const key = common(3);
    if (!key || !phone.records.has(key)) return;
    phone.edit(key, { text: "Umbrella" });
    // The latest wins: later by one tick of the clock at least.
    await new Promise((resolve) => setTimeout(resolve, 5));
    laptop.edit(key, { text: "Warm coat" });
  };
  $("#try-empty").onclick = () => {
    for (const key of phone.keys()) phone.edit(key);
  };
  $("#sync-both").onclick = async () => {
    for (const one of [phone, laptop, phone]) {
      await one.sync();
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  };
  $("#stage").hidden = false;
}
