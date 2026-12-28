import { KeepError, type KeepErrorCode } from "./errors.js";
import { type Messages, registerMessages, translator } from "./messages.js";
import { STYLE } from "./panel-style.js";
import { isSafeUrl, NOWHERE, readSetupCode, wrongFields } from "./target.js";
import type {
  ImportResult,
  Keep,
  KeepFailure,
  KeepState,
  TargetInput,
  TargetKind,
} from "./types.js";

export { type Messages, registerMessages } from "./messages.js";

const KINDS: readonly TargetKind[] = ["github", "gitlab", "gitea", "s3", "webdav", "disk"];
/** Chromium's, on a computer and on Android. */
type Picker = (how: { id: string; mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
const picker = () => (globalThis as { showDirectoryPicker?: Picker }).showDirectoryPicker;
type Typed =
  | "repo"
  | "token"
  | "endpoint"
  | "region"
  | "bucket"
  | "accessKeyId"
  | "secretAccessKey"
  | "url"
  | "username"
  | "password"
  | "folder"
  | "key";
/** `id` and `name` are those of a folder of this device, never typed. */
type Field = Typed | "id" | "name";
const FIELDS: Record<TargetKind, readonly Typed[]> = {
  github: ["repo", "token"],
  gitlab: ["url", "repo", "token"],
  gitea: ["url", "repo", "token"],
  s3: ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"],
  webdav: ["url", "username", "password"],
  disk: [],
};
const SECRET: readonly Field[] = ["token", "secretAccessKey", "password", "key"];
const HINTS: Partial<Record<Field | `${TargetKind}.${Field}`, keyof Messages>> = {
  repo: "repoHint",
  "github.token": "tokenHint",
  "gitlab.repo": "gitlabRepoHint",
  "gitlab.token": "gitlabTokenHint",
  "gitea.token": "giteaTokenHint",
  "gitea.url": "giteaUrlHint",
  "webdav.url": "webdavUrlHint",
  password: "passwordHint",
  endpoint: "endpointHint",
  folder: "folderHint",
  key: "keyHint",
};
/** Where most accounts are: written in the form from the start. */
const SITES: Partial<Record<TargetKind, string>> = {
  gitlab: "https://gitlab.com",
  gitea: "https://codeberg.org",
};
/** Where each site makes a token. */
const TOKEN_PAGES: Partial<Record<TargetKind, string>> = {
  github: "https://github.com/settings/personal-access-tokens/new",
  gitlab: "/-/user_settings/personal_access_tokens?name=localkeep&scopes=api",
  gitea: "/user/settings/applications",
};
const EXAMPLES: Partial<Record<Field | `${TargetKind}.${Field}`, string>> = {
  repo: "me/my-data",
  endpoint: "https://s3.eu-west-3.amazonaws.com",
  region: "eu-west-3",
  "webdav.url": "https://cloud.example.com/remote.php/dav/files/me",
  folder: "localkeep",
};

const siteOf = (url: unknown): string => {
  try {
    return new URL(String(url)).origin;
  } catch {
    return "";
  }
};

type Child = Node | string | false | undefined;
type Props = Record<string, string | number | boolean | undefined | ((event: Event) => void)>;

/** An element from its attributes and children: never from HTML text, so a page may require Trusted Types. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") element.addEventListener(name, value);
    else if (name === "value") (element as HTMLInputElement).value = String(value);
    else if (name === "checked") (element as HTMLInputElement).checked = true;
    else element.setAttribute(name, value === true ? "" : String(value));
  }
  element.append(...children.filter((c): c is Node | string => c !== undefined && c !== false));
  return element;
}

/**
 * Outside of here, a key typed in a field seems to come from the panel itself: an app that leaves fields alone would take
 * it for one of its shortcuts. Only those that close a dialog or go round it are for the app.
 */
const keepKeys = (event: Event) => {
  if (!["Escape", "Tab"].includes((event as KeyboardEvent).key)) event.stopPropagation();
};

type Said = [key: keyof Messages, values?: Record<string, string | number>];

/** What `files="sealed"` asks for: whoever has the file can try passphrases on it for as long as they like. */
const SEALED_LENGTH = 12;

const Base = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/**
 * `<localkeep-panel>`: set its `keep` property. Attributes: `lang` (the page's by default), `theme` (`light`, `dark`,
 * the system's by default), `heading` (level of its title, 2 by default), `files` (`false` hides the backup files,
 * `sealed` makes none without a passphrase of 12 characters).
 */
export class LocalkeepPanel extends Base {
  static observedAttributes = ["lang", "theme", "heading", "files"];

  #keep: Keep | undefined;
  #unsubscribe: (() => void) | undefined;
  #root: ShadowRoot | undefined;
  /** What each part was last drawn from: a part is drawn again only when it changed, so typing is never lost. */
  #drawn = new Map<string, { from: string; node: HTMLElement }>();

  #kind: TargetKind = "github";
  #values: Partial<Record<Field, string>> = {};
  /** What was typed for the other kinds: a token never goes to another site than its own. */
  #others: Partial<Record<TargetKind, Partial<Record<Field, string>>>> = {};
  /** The site in use, and what opens it. */
  #lent: { site: string; secrets: string[] } | undefined;
  #handle: FileSystemDirectoryHandle | undefined;
  #wrong: readonly string[] = [];
  #code = "";
  #passphrase = { export: "", import: "" };
  #mode: "merge" | "replace" = "merge";
  #file: File | undefined;
  /** Kept from one drawing to the next: a file cannot be put back in another one. */
  #fileInput: HTMLInputElement | undefined;
  /** Open parts, by name. */
  #open = new Set<string>();
  #busy = false;
  /** What the last action came to: in words only once shown, in the language and the state of then. */
  #said: Said | undefined;
  #failure: { code: KeepErrorCode; message: string } | undefined;
  #key: string | undefined;
  /** The storage and the key that what is open, typed, said, shown or left to copy by hand is about. */
  #of: string | undefined;
  /** The setups that did not end: once one is given up, what was typed for it goes too, whichever others stay. */
  #setups: readonly string[] = [];
  /** How many times all of that went away: what was asked for before must not be shown after. */
  #wiped = 0;
  /** A text the browser did not let the page copy. */
  #uncopied: string | undefined;

  get keep(): Keep | undefined {
    return this.#keep;
  }
  set keep(keep: Keep | undefined) {
    if (keep === this.#keep) return;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#keep = keep;
    this.#wipe();
    if (this.isConnected) this.#connect();
  }

  connectedCallback(): void {
    // Set before the element was defined.
    if (Object.hasOwn(this, "keep")) {
      const given = (this as { keep?: Keep }).keep;
      Reflect.deleteProperty(this, "keep");
      this.keep = given;
    }
    if (!this.#root) {
      this.#root = this.attachShadow({ mode: "open" });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      this.#root.adoptedStyleSheets = [sheet];
      for (const type of ["keydown", "keypress", "keyup"])
        this.#root.addEventListener(type, keepKeys);
    }
    this.#connect();
  }
  disconnectedCallback(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }
  attributeChangedCallback(): void {
    this.#draw();
  }

  #connect() {
    if (this.#keep && !this.#unsubscribe)
      this.#unsubscribe = this.#keep.subscribe(() => this.#draw());
    this.#draw();
  }

  get #lang(): string {
    return (
      this.getAttribute("lang") ||
      this.parentElement?.closest("[lang]")?.getAttribute("lang") ||
      document.documentElement.lang ||
      "en"
    );
  }

  // --- Doing things ---

  /** One action at a time; what it says, or why it failed, is read out. */
  async #act(work: () => Promise<Said | undefined>) {
    if (this.#busy) return;
    this.#busy = true;
    this.#said = undefined;
    this.#failure = undefined;
    this.#uncopied = undefined;
    this.#draw();
    try {
      this.#said = await work();
    } catch (error) {
      this.#failure =
        error instanceof KeepError
          ? { code: error.code, message: error.message }
          : { code: "failed", message: String(error) };
    } finally {
      this.#busy = false;
      this.#draw();
      if (this.#uncopied !== undefined) this.#focus("by-hand");
    }
  }

  async #copy(give: () => Promise<string | undefined>): Promise<Said | undefined> {
    const wiped = this.#wiped;
    const text = (await give()) ?? "";
    const copied = await navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
    // Of the storage before: neither shown nor said to be the right one.
    if (wiped !== this.#wiped) return undefined;
    if (copied) return ["copied"];
    this.#uncopied = text;
    return undefined;
  }
  #download(name: string, file: Blob) {
    const url = URL.createObjectURL(file);
    const link = h("a", { href: url, download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  #t(...args: Parameters<ReturnType<typeof translator>>): string {
    return translator(this.#lang)(...args);
  }
  #when(date: Date): string {
    return new Intl.DateTimeFormat(this.#lang, { dateStyle: "medium", timeStyle: "short" }).format(
      date,
    );
  }
  #toggle(name: string, on = !this.#open.has(name)) {
    if (on) this.#open.add(name);
    else this.#open.delete(name);
    this.#draw();
  }
  #focus(id: string) {
    this.#root?.querySelector<HTMLElement>(`#${id}`)?.focus();
  }

  #clear() {
    this.#values = {};
    this.#others = {};
    this.#lent = undefined;
    this.#handle = undefined;
  }
  /** No secret outlives the settings it belongs to, and nothing said about a storage is taken for another's. */
  #wipe() {
    this.#wiped++;
    this.#clear();
    this.#code = "";
    this.#passphrase = { export: "", import: "" };
    this.#wrong = [];
    this.#key = undefined;
    this.#uncopied = undefined;
    this.#said = undefined;
    this.#failure = undefined;
    this.#open.clear();
  }

  #connectWith(run: (keep: Keep) => ReturnType<Keep["sync"]>) {
    const keep = this.#keep;
    if (!keep) return;
    void this.#act(async () => {
      const result = await run(keep);
      if (result.status === "error") {
        if (result.error.code === "invalid") {
          this.#wrong = [result.error.message];
          return undefined;
        }
        // Any other is shown from the state, whoever ends it.
        if (result.error.code === "stopped") throw new KeepError("stopped");
        return undefined;
      }
      this.#clear();
      this.#code = "";
      this.#wrong = [];
      this.#open.clear();
      return result.status === "done" ? ["upToDate"] : undefined;
    });
  }

  #submit = (event: Event) => {
    event.preventDefault();
    const kind = this.#kind;
    const disk = kind === "disk";
    const handle = disk ? this.#handle : undefined;
    const given: Record<string, unknown> = { kind, ...(handle ? { handle } : {}) };
    for (const name of [
      ...FIELDS[kind],
      ...(disk ? (["id", "name"] as const) : []),
      "folder" as const,
    ])
      given[name] = this.#values[name] ?? "";
    if (this.#lent && "url" in given && siteOf(given.url) !== this.#lent.site)
      for (const name of ["token", "password"] as const)
        if (this.#lent.secrets.includes(String(given[name]))) {
          // Typed for the site before: shown as missing.
          given[name] = "";
          this.#values[name] = "";
        }
    const key = this.#values.key?.trim();
    // One that was chosen, here or before.
    this.#wrong = wrongFields(handle ? { ...given, id: "new", name: "new" } : given).map((name) =>
      name === "id" || name === "name" ? "place" : name,
    );
    if (this.#wrong.length > 0) {
      this.#draw();
      this.#focus(this.#wrong[0] as string);
      return;
    }
    this.#connectWith((keep) =>
      keep.configure(given as unknown as TargetInput, {
        ...(key ? { key } : {}),
        ...(keep.state.target ? { auto: keep.state.auto } : {}),
      }),
    );
  };

  // --- Drawing ---

  #draw() {
    const root = this.#root;
    const keep = this.#keep;
    if (!root) return;
    if (!keep) return;
    const { state } = keep;
    // Set up otherwise, disconnected or forgotten, here or in another tab.
    const of = state.ready ? JSON.stringify([state.target, state.keyId]) : undefined;
    if (of !== this.#of || this.#setups.some((id) => !state.setups.includes(id))) this.#wipe();
    this.#of = of;
    this.#setups = state.setups;
    const lang = this.#lang;
    const active = root.activeElement;
    const focused = active?.id;
    const focusable = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    const caret = focusable && active.type !== "file" ? active.selectionStart : null;

    let panel = root.querySelector<HTMLElement>(".panel");
    if (!panel) {
      panel = h("div", { class: "stack panel" });
      root.append(panel);
    }
    const editing = !state.target || this.#open.has("edit");
    const show = <T>(name: string, from: T, draw: (from: T) => HTMLElement | undefined) =>
      this.#part(panel as HTMLElement, name, [lang, this.#busy, from], () => draw(from));

    show("title", this.getAttribute("heading") ?? "2", (level) => {
      const title = h("h2", { "aria-level": level }, this.#t("title"));
      return title;
    });
    show("status", [state.target, state.ready], () => this.#status(state));
    this.#live(panel, state);
    show("by-hand", this.#uncopied ?? null, () => this.#byHand());
    show("question", state.question, () => this.#question(state));
    show("unfinished", [state.unfinished, state.suspended, state.target], () =>
      this.#unfinished(state),
    );
    show("actions", [state.target, state.auto, state.syncing], () => this.#actions(state));
    show(
      "form",
      [
        this.#wiped,
        state.ready,
        editing,
        !!state.target,
        this.#kind,
        this.#handle?.name,
        this.#wrong,
        [...this.#open],
      ],
      () => (state.ready && editing ? this.#form(state) : undefined),
    );
    show("skipped", state.skipped, () => this.#skipped(state));
    show("aside", state.aside, () => this.#aside(state));
    show("share", [state.target, this.#key], () => this.#share(state));
    const files = this.getAttribute("files");
    show("backup", [this.#wiped, files, this.#open.has("replace")], () =>
      files === "false" ? undefined : this.#backup(files === "sealed"),
    );
    show("copies", state.copies, () => this.#copies(state));
    show("disconnect", [state.target, this.#open.has("disconnect")], () => this.#disconnect(state));

    // Where the reader was, when what they were in was drawn again.
    if (focused && root.activeElement?.id !== focused) {
      this.#focus(focused);
      const now = root.activeElement;
      if (caret !== null && (now instanceof HTMLInputElement || now instanceof HTMLTextAreaElement))
        now.setSelectionRange(caret, caret);
    }
  }

  #part(panel: HTMLElement, name: string, from: unknown, draw: () => HTMLElement | undefined) {
    const now = JSON.stringify(from) ?? "";
    const before = this.#drawn.get(name);
    if (before?.from === now) return;
    const node = draw() ?? h("div", { hidden: true });
    this.#drawn.set(name, { from: now, node });
    if (before) before.node.replaceWith(node);
    else panel.append(node);
  }

  #button(
    text: string,
    id: string,
    click: () => void,
    { kind = "", ...props }: Props & { kind?: string } = {},
  ) {
    const busy = this.#busy;
    return h(
      "button",
      {
        type: "button",
        id,
        class: kind,
        // Still focusable: the keyboard does not lose its place while something runs.
        "aria-disabled": busy ? "true" : undefined,
        click: () => {
          if (!this.#busy) click();
        },
        ...props,
      },
      text,
    );
  }

  #status({ ready, target }: KeepState): HTMLElement {
    const t = this.#t.bind(this);
    if (!ready) return h("div", { hidden: true });
    if (!target) return h("div", { class: "stack" }, h("p", {}, t("off")), h("p", {}, t("lead")));
    return h(
      "div",
      {},
      h("p", {}, h("strong", {}, t("on", { kind: t(target.kind) }))),
      h("p", { class: "hint" }, target.name),
    );
  }

  /** These two stay in place: a screen reader only reads what changes inside. */
  #live(panel: HTMLElement, state: KeepState) {
    let status = this.#drawn.get("live")?.node;
    let alert = this.#drawn.get("alert")?.node;
    if (!status || !alert) {
      status = h("p", { role: "status", class: "hint" });
      alert = h("div", { role: "alert", class: "error" });
      panel.append(status, alert);
      this.#drawn.set("live", { from: "", node: status });
      this.#drawn.set("alert", { from: "", node: alert });
    }
    const t = this.#t.bind(this);
    const last = state.last ? t("last", { when: this.#when(state.last) }) : t("never");
    const said = state.syncing
      ? t("syncing")
      : [this.#outcome(state), state.target && last].filter(Boolean).join(" · ");
    if (status.textContent !== said) status.textContent = said;
    const failure = this.#failure ?? (state.syncing ? undefined : state.error);
    const why = failure ? this.#why(failure) : "";
    if (alert.textContent !== why) alert.textContent = why;
  }
  /** True as long as it stands there: a sync that comes later may leave something out. */
  #outcome({ error, question, skipped }: KeepState): string {
    if (!this.#said) return "";
    const [key, values] = this.#said;
    if (key !== "upToDate") return this.#t(key, values);
    if (error || question) return "";
    return this.#t(skipped.length > 0 ? "partly" : "upToDate");
  }
  #why({ code, message }: KeepFailure): string {
    const said = this.#t(`error.${code}`);
    // Only these messages say something the user can act on: the record's name.
    return code === "data" && message !== code ? `${said} (${message})` : said;
  }

  #question({ question }: KeepState): HTMLElement | undefined {
    if (!question) return undefined;
    const t = this.#t.bind(this);
    const answer = (choice: "keep" | "remove") => this.#connectWith((keep) => keep.answer(choice));
    const { here, there, empty, labels } = question;
    const text = empty
      ? t("askEmpty")
      : [here > 0 && t("askHere", { n: here }), there > 0 && t("askThere", { n: there })]
          .filter(Boolean)
          .join(" ");
    return h(
      "div",
      { class: "stack box", role: "group", "aria-labelledby": "ask" },
      h("p", { id: "ask" }, text),
      labels.length > 0 &&
        h("p", { class: "hint" }, t("askExamples", { labels: labels.join(", ") })),
      h(
        "div",
        { class: "row" },
        this.#button(t("askKeep"), "ask-keep", () => answer("keep"), { kind: "main" }),
        this.#button(t("askRemove"), "ask-remove", () => answer("remove"), { kind: "danger" }),
      ),
    );
  }

  /** Its key may exist nowhere else: said until it is used or given up. */
  #unfinished({ unfinished, suspended, target }: KeepState): HTMLElement | undefined {
    if (!unfinished) return undefined;
    const t = this.#t.bind(this);
    return h(
      "div",
      { class: "stack box", role: "group", "aria-labelledby": "unfinished" },
      h(
        "p",
        { id: "unfinished" },
        t(unfinished.left ? "left" : "unfinished", { kind: t(unfinished.kind) }),
      ),
      h("p", { class: "hint" }, unfinished.name),
      h("p", { class: "hint" }, t(unfinished.left ? "leftHint" : "unfinishedHint")),
      suspended &&
        h("p", {}, target ? t("suspendedHint", { name: target.name }) : t("suspendedAlone")),
      h(
        "div",
        { class: "row" },
        this.#button(
          t(unfinished.left ? "leftBack" : "finish"),
          "finish",
          () => this.#connectWith((keep) => keep.finishSetup(unfinished.id)),
          {
            kind: "main",
          },
        ),
        this.#button(
          t("giveUp"),
          "give-up",
          () =>
            void this.#act(async () => {
              await this.#keep?.forgetSetup(unfinished.id);
              return undefined;
            }),
          { kind: "danger" },
        ),
      ),
    );
  }

  #actions({ target, auto, syncing }: KeepState): HTMLElement | undefined {
    if (!target) return undefined;
    const t = this.#t.bind(this);
    return h(
      "div",
      { class: "stack" },
      h(
        "div",
        { class: "row" },
        this.#button(t("syncNow"), "sync", () => this.#connectWith((keep) => keep.sync()), {
          kind: "main",
          ...(syncing ? { "aria-disabled": "true" } : {}),
        }),
        this.#button(t("change"), "change", () => void this.#edit(), {
          "aria-expanded": String(this.#open.has("edit")),
        }),
      ),
      h(
        "div",
        {},
        h(
          "label",
          { class: "pick" },
          h("input", {
            type: "checkbox",
            role: "switch",
            id: "auto",
            checked: auto,
            "aria-describedby": "auto-hint",
            change: (event) => {
              const on = (event.target as HTMLInputElement).checked;
              void this.#act(async () => {
                await this.#keep?.setAuto(on);
                return undefined;
              });
            },
          }),
          t("auto"),
        ),
        h(
          "p",
          { class: "hint", id: "auto-hint" },
          t(this.#keep?.quiet ? "autoHintQuiet" : "autoHint"),
        ),
      ),
    );
  }

  async #edit() {
    if (this.#open.has("edit")) return this.#toggle("edit", false);
    const wiped = this.#wiped;
    const target = await this.#keep?.readTarget();
    const key = await this.#keep?.readKey();
    if (!target || wiped !== this.#wiped) return;
    const { kind, ...values } = target;
    // One of a later version cannot be shown here.
    if (FIELDS[kind]) {
      this.#clear();
      this.#kind = kind;
      this.#values = { ...values, key: key ?? "" };
      const { url, token = "", password = "" } = this.#values;
      if (url) this.#lent = { site: siteOf(url), secrets: [token, password].filter(Boolean) };
    }
    this.#wrong = [];
    this.#toggle("edit", true);
    this.#focus(`kind-${this.#kind}`);
  }

  #form({ target }: KeepState): HTMLElement {
    const t = this.#t.bind(this);
    const shown = this.#open.has("shown");
    const input = (name: Typed) => {
      const wrong = this.#wrong.includes(name);
      const of = `${this.#kind}.${name}` as const;
      const hint = HINTS[of] ?? HINTS[name];
      const said = [hint && `${name}-hint`, wrong && `${name}-wrong`].filter(Boolean).join(" ");
      const why = t(
        name === "url"
          ? "invalid.endpoint"
          : name === "repo" || name === "folder" || name === "endpoint" || name === "key"
            ? `invalid.${name}`
            : "invalid.required",
      );
      return h(
        "div",
        { class: "field" },
        h("label", { for: name }, t(name)),
        h("input", {
          id: name,
          type: SECRET.includes(name) && !shown ? "password" : "text",
          inputmode: name === "endpoint" || name === "url" ? "url" : "text",
          autocomplete: "off",
          autocapitalize: "none",
          spellcheck: "false",
          placeholder: EXAMPLES[of] ?? EXAMPLES[name],
          value: this.#values[name] ?? "",
          "aria-invalid": wrong ? "true" : undefined,
          "aria-describedby": said || undefined,
          input: (event) => {
            this.#values[name] = (event.target as HTMLInputElement).value;
            if (name === "url")
              this.#root?.getElementById("token-page")?.setAttribute("href", this.#tokenPage());
          },
        }),
        hint && h("p", { class: "hint", id: `${name}-hint` }, t(hint)),
        wrong && h("p", { class: "wrong", id: `${name}-wrong` }, why),
      );
    };
    const details = (name: string, summary: string, ...children: Child[]) => {
      const node = h(
        "details",
        { open: this.#open.has(name) },
        h("summary", { id: `${name}-summary` }, summary),
        ...children,
      );
      node.addEventListener("toggle", () => {
        if (node.open !== this.#open.has(name)) this.#toggle(name, node.open);
      });
      return node;
    };
    const wrongCode = this.#wrong.includes("code");
    return h(
      "div",
      { class: "stack" },
      !target &&
        details(
          "have",
          t("haveCode"),
          h(
            "form",
            {
              novalidate: true,
              submit: (event) => {
                event.preventDefault();
                if (!this.#isOfDisk()) this.#connectWith((keep) => keep.useSetupCode(this.#code));
              },
            },
            h(
              "div",
              { class: "field" },
              h("label", { for: "code" }, t("code")),
              h("textarea", {
                id: "code",
                rows: 3,
                autocomplete: "off",
                autocapitalize: "none",
                spellcheck: "false",
                value: this.#code,
                "aria-invalid": wrongCode ? "true" : undefined,
                "aria-describedby": wrongCode ? "code-hint code-wrong" : "code-hint",
                input: (event) => {
                  this.#code = (event.target as HTMLTextAreaElement).value;
                },
              }),
              h("p", { class: "hint", id: "code-hint" }, t("codeHint")),
              wrongCode && h("p", { class: "wrong", id: "code-wrong" }, t("invalid.code")),
            ),
            h("div", { class: "row" }, this.#send(t("useCode"), "use-code")),
          ),
        ),
      h(
        "form",
        { novalidate: true, submit: this.#submit },
        h(
          "fieldset",
          {},
          h("legend", {}, t("where")),
          h(
            "div",
            { class: "kinds" },
            // Where the browser has no folder to offer, one already in use still shows.
            ...KINDS.filter((kind) => kind !== "disk" || picker() || kind === this.#kind).map(
              (kind) =>
                h(
                  "label",
                  { class: "pick" },
                  h("input", {
                    type: "radio",
                    name: "kind",
                    id: `kind-${kind}`,
                    value: kind,
                    checked: kind === this.#kind,
                    change: () => {
                      this.#pick(kind);
                      this.#wrong = [];
                      this.#failure = undefined;
                      this.#draw();
                    },
                  }),
                  t(kind),
                ),
            ),
          ),
        ),
        ...FIELDS[this.#kind].map(input),
        this.#kind === "disk" && this.#place(),
        TOKEN_PAGES[this.#kind] &&
          h(
            "a",
            {
              class: "link",
              id: "token-page",
              href: this.#tokenPage(),
              target: "_blank",
              rel: "noreferrer",
            },
            t("tokenLink", { kind: t(this.#kind) }),
          ),
        this.#kind === "s3" && this.#cors(),
        this.#kind === "webdav" &&
          h("p", { class: "hint" }, t("webdavCors", { site: location.origin })),
        input("key"),
        details("more", t("more"), input("folder")),
        h(
          "label",
          { class: "pick" },
          h("input", {
            type: "checkbox",
            id: "shown",
            checked: shown,
            change: () => this.#toggle("shown"),
          }),
          t("showSecrets"),
        ),
        h(
          "div",
          { class: "row" },
          this.#send(t("save"), "save"),
          !!target &&
            this.#button(t("cancel"), "cancel", () => {
              this.#clear();
              this.#toggle("edit", false);
              this.#focus("change");
            }),
        ),
      ),
    );
  }
  /** The code of a folder says neither where it is here nor how to get in: the form asks for it, with its key. */
  #isOfDisk(): boolean {
    try {
      const { target, key } = readSetupCode(this.#code);
      if (target.kind !== "disk") return false;
      if (!picker()) throw new KeepError("no-folders");
      this.#kind = "disk";
      this.#values = { folder: target.folder, key };
      this.#handle = undefined;
      this.#code = "";
      this.#wrong = [];
      this.#failure = undefined;
      this.#open.delete("have");
      this.#said = ["diskSame", { name: target.name }];
    } catch (error) {
      if (!(error instanceof KeepError) || error.code !== "no-folders") return false;
      this.#said = undefined;
      this.#failure = error;
    }
    this.#draw();
    this.#focus("place");
    return true;
  }
  #place(): HTMLElement {
    const t = this.#t.bind(this);
    const { name, id } = this.#values;
    const chosen = this.#handle?.name ?? (id && id !== NOWHERE ? name : undefined);
    const wrong = this.#wrong.includes("place");
    return h(
      "div",
      { class: "field" },
      h(
        "div",
        { class: "row" },
        this.#button(t("diskChoose"), "place", () => void this.#choose(), {
          "aria-describedby": wrong ? "place-now place-hint place-wrong" : "place-now place-hint",
        }),
        h("span", { id: "place-now" }, chosen ?? t("diskNone")),
      ),
      h("p", { class: "hint", id: "place-hint" }, t("diskHint")),
      wrong && h("p", { class: "wrong", id: "place-wrong" }, t("invalid.place")),
    );
  }
  async #choose() {
    const wiped = this.#wiped;
    // Rejects when the user closes the browser's window without choosing: nothing changes then.
    const handle = await picker()?.({ id: "localkeep", mode: "readwrite" }).catch(() => undefined);
    if (!handle || wiped !== this.#wiped) return;
    this.#handle = handle;
    this.#wrong = [];
    this.#draw();
    this.#focus("place");
  }
  #pick(kind: TargetKind): void {
    const { key = "", folder = "", ...own } = this.#values;
    this.#others[this.#kind] = own;
    this.#kind = kind;
    this.#values = { url: SITES[kind] ?? "", ...this.#others[kind], key, folder };
  }
  /** On the site typed, once it is one. */
  #tokenPage(): string {
    const page = TOKEN_PAGES[this.#kind] ?? "";
    const { url = "" } = this.#values;
    return this.#kind === "github"
      ? page
      : (isSafeUrl(url) ? url.replace(/\/+$/, "") : SITES[this.#kind]) + page;
  }
  #send(text: string, id: string) {
    return h(
      "button",
      { type: "submit", id, class: "main", "aria-disabled": this.#busy ? "true" : undefined },
      text,
    );
  }

  #cors(): HTMLElement {
    const t = this.#t.bind(this);
    const settings = JSON.stringify(
      [
        {
          AllowedOrigins: [location.origin],
          AllowedMethods: ["GET", "PUT", "DELETE"],
          AllowedHeaders: ["*"],
          ExposeHeaders: ["ETag"],
        },
      ],
      null,
      2,
    );
    return h(
      "div",
      { class: "stack" },
      h("p", { class: "hint" }, t("s3Rights")),
      h("p", { class: "hint" }, t("cors")),
      h("pre", { tabindex: 0, id: "cors", role: "region", "aria-label": "CORS" }, settings),
      h(
        "div",
        { class: "row" },
        this.#button(t("copyCors"), "copy-cors", () => {
          void this.#act(() => this.#copy(async () => settings));
        }),
      ),
    );
  }

  #skipped({ skipped }: KeepState): HTMLElement | undefined {
    if (skipped.length === 0) return undefined;
    const t = this.#t.bind(this);
    const size = (bytes: number) =>
      new Intl.NumberFormat(this.#lang, {
        style: "unit",
        unit: "megabyte",
        maximumFractionDigits: 1,
      }).format(bytes / 1e6);
    const text = { file: "skippedFile", total: "skippedTotal", missing: "skippedMissing" } as const;
    return this.#section(
      "skippedTitle",
      h(
        "ul",
        {},
        ...skipped.map((s) =>
          h("li", {}, t(text[s.reason], { label: s.label, size: size(s.size) })),
        ),
      ),
    );
  }

  #section(title: keyof Messages, ...children: Child[]): HTMLElement {
    const id = `s-${title}`;
    // One below the panel's own title.
    const level = Number(this.getAttribute("heading") ?? 2) + 1;
    return h(
      "section",
      { "aria-labelledby": id },
      h("h3", { id, "aria-level": level }, this.#t(title)),
      ...children,
    );
  }

  #aside({ aside }: KeepState): HTMLElement | undefined {
    if (aside.length === 0) return undefined;
    const t = this.#t.bind(this);
    return this.#section(
      "asideTitle",
      h("p", { class: "hint" }, t("asideHint")),
      h(
        "ul",
        {},
        ...aside.map((item) => {
          const named = { label: item.label, when: this.#when(item.at) };
          return h(
            "li",
            { class: "item" },
            h("div", {}, item.label, h("p", { class: "hint" }, named.when)),
            h(
              "div",
              { class: "row" },
              this.#button(
                t("restore"),
                `aside-${item.id}`,
                () =>
                  void this.#act(async () => {
                    await this.#keep?.restoreAside(item.id);
                    return ["restored"];
                  }),
                { "aria-label": t("restoreNamed", named) },
              ),
              this.#button(
                t("dismiss"),
                `dismiss-${item.id}`,
                () =>
                  void this.#act(async () => {
                    await this.#keep?.dismissAside(item.id);
                    return undefined;
                  }),
                { "aria-label": t("dismissNamed", named) },
              ),
            ),
          );
        }),
      ),
    );
  }

  #share({ target }: KeepState): HTMLElement | undefined {
    if (!target) return undefined;
    const t = this.#t.bind(this);
    const key = async () => (await this.#keep?.readKey()) ?? "";
    return h(
      "div",
      { class: "stack panel" },
      this.#section(
        "keyTitle",
        h("p", { class: "hint" }, t("keyWarning")),
        this.#key !== undefined && h("p", { class: "mono", id: "shown-key" }, this.#key),
        h(
          "div",
          { class: "row" },
          this.#button(t("copyKey"), "copy-key", () => {
            void this.#act(() => this.#copy(key));
          }),
          this.#button(t("saveKey"), "save-key", () => {
            void this.#act(async () => {
              const text = `localkeep key (${target.name})\n${await key()}\n`;
              this.#download("localkeep-key.txt", new Blob([text], { type: "text/plain" }));
              return undefined;
            });
          }),
          this.#button(t(this.#key === undefined ? "showKey" : "hideKey"), "show-key", () => {
            void this.#act(async () => {
              const wiped = this.#wiped;
              const now = this.#key === undefined ? await key() : undefined;
              if (wiped === this.#wiped) this.#key = now;
              return undefined;
            });
          }),
        ),
      ),
      this.#section(
        "setupTitle",
        h("p", { class: "hint" }, t("setupWarning")),
        h(
          "div",
          { class: "row" },
          this.#button(t("copySetup"), "copy-setup", () => {
            void this.#act(() => this.#copy(async () => this.#keep?.setupCode()));
          }),
        ),
      ),
    );
  }
  /** The browser refused: the text to be copied by hand. */
  #byHand(): HTMLElement | undefined {
    if (this.#uncopied === undefined) return undefined;
    return h(
      "div",
      { class: "field" },
      h("label", { for: "by-hand" }, this.#t("copyFailed")),
      h("textarea", { id: "by-hand", rows: 4, readonly: true, value: this.#uncopied }),
    );
  }

  #backup(sealed: boolean): HTMLElement {
    const t = this.#t.bind(this);
    const passphrase = (use: "export" | "import") =>
      h(
        "div",
        { class: "field" },
        h("label", { for: `${use}-pass` }, t("passphrase")),
        h("input", {
          id: `${use}-pass`,
          type: "password",
          autocomplete: "off",
          value: this.#passphrase[use],
          "aria-describedby": use === "export" ? "pass-hint" : undefined,
          input: (event) => {
            this.#passphrase[use] = (event.target as HTMLInputElement).value;
          },
        }),
        use === "export" &&
          h(
            "p",
            { class: "hint", id: "pass-hint" },
            t(sealed ? "passphraseNeeded" : "passphraseHint"),
          ),
      );
    this.#fileInput ??= h("input", {
      id: "file",
      type: "file",
      change: (event) => {
        this.#file = (event.target as HTMLInputElement).files?.[0];
      },
    });
    const file = this.#fileInput;
    const asking = this.#open.has("replace");
    const run = () =>
      void this.#act(async () => {
        const { import: pass } = this.#passphrase;
        this.#open.delete("replace");
        if (!this.#file) return undefined;
        const done = await this.#keep?.importFile(this.#file, {
          mode: this.#mode,
          ...(pass ? { passphrase: pass } : {}),
        });
        this.#passphrase.import = "";
        this.#file = undefined;
        this.#fileInput = undefined;
        this.#mode = "merge";
        if (!done) return done;
        const result = done as ImportResult;
        return [result.refused ? "importedPartly" : "imported", { ...result }];
      });
    return this.#section(
      "fileTitle",
      h(
        "form",
        {
          novalidate: true,
          submit: (event) => {
            event.preventDefault();
            const { export: pass } = this.#passphrase;
            if (sealed && [...pass.normalize("NFC")].length < SEALED_LENGTH) {
              void this.#act(async () => ["passphraseShort"]);
              this.#focus("export-pass");
              return;
            }
            void this.#act(async () => {
              const file = await this.#keep?.exportFile(pass ? { passphrase: pass } : {});
              if (!file) return undefined;
              const day = new Date().toISOString().slice(0, 10);
              this.#download(`${this.#keep?.app}-${day}.localkeep`, file);
              return ["exported"];
            });
          },
        },
        passphrase("export"),
        h("div", { class: "row" }, this.#send(t("export"), "export")),
      ),
      h(
        "form",
        {
          novalidate: true,
          submit: (event) => {
            event.preventDefault();
            if (!this.#file) {
              void this.#act(async () => ["chooseFile"]);
              this.#focus("file");
            } else if (this.#mode === "replace") {
              this.#toggle("replace", true);
              this.#focus("import-confirm");
            } else run();
          },
        },
        h("div", { class: "field" }, h("label", { for: "file" }, t("file")), file),
        passphrase("import"),
        h(
          "fieldset",
          {},
          h("legend", {}, t("importMode")),
          h(
            "div",
            { class: "kinds" },
            ...(["merge", "replace"] as const).map((mode) =>
              h(
                "label",
                { class: "pick" },
                h("input", {
                  type: "radio",
                  name: "mode",
                  id: `mode-${mode}`,
                  value: mode,
                  checked: mode === this.#mode,
                  change: () => {
                    this.#mode = mode;
                  },
                }),
                t(mode === "merge" ? "importMerge" : "importReplace"),
              ),
            ),
          ),
        ),
        asking &&
          h(
            "div",
            { class: "stack box", role: "group", "aria-labelledby": "replace-ask" },
            h("p", { id: "replace-ask" }, t("importReplaceAsk")),
            h(
              "div",
              { class: "row" },
              this.#button(t("importReplace"), "import-confirm", run, { kind: "danger" }),
              this.#button(t("cancel"), "import-cancel", () => {
                this.#toggle("replace", false);
                this.#focus("import");
              }),
            ),
          ),
        !asking && h("div", { class: "row" }, this.#send(t("import"), "import")),
      ),
    );
  }

  #copies({ copies }: KeepState): HTMLElement | undefined {
    if (copies.length === 0) return undefined;
    const t = this.#t.bind(this);
    const reason = { sync: "copySync", import: "copyImport", restore: "copyRestore" } as const;
    return this.#section(
      "copiesTitle",
      h("p", { class: "hint" }, t("copiesHint")),
      h(
        "ul",
        {},
        ...copies.map((copy) => {
          const label = t(reason[copy.reason]);
          const when = this.#when(copy.at);
          const labels = copy.labels.join(", ") + (copy.count > copy.labels.length ? "…" : "");
          return h(
            "li",
            { class: "item" },
            h(
              "div",
              {},
              `${label} · ${when}`,
              h("p", { class: "hint" }, t("copyItems", { n: copy.count, labels })),
            ),
            this.#button(
              t("restore"),
              `copy-${copy.id}`,
              () =>
                void this.#act(async () => {
                  await this.#keep?.restoreCopy(copy.id);
                  return ["restored"];
                }),
              { "aria-label": t("restoreNamed", { label, when }) },
            ),
          );
        }),
      ),
    );
  }

  #disconnect({ target }: KeepState): HTMLElement | undefined {
    if (!target) return undefined;
    const t = this.#t.bind(this);
    if (!this.#open.has("disconnect"))
      return h(
        "section",
        {},
        h(
          "div",
          { class: "row" },
          this.#button(
            t("disconnect"),
            "disconnect",
            () => {
              this.#toggle("disconnect", true);
              this.#focus("disconnect-cancel");
            },
            { kind: "danger" },
          ),
        ),
      );
    return h(
      "section",
      { class: "stack", "aria-labelledby": "disconnect-ask" },
      h("p", { id: "disconnect-ask" }, t("disconnectAsk")),
      h("p", {}, t("disconnectStays", { name: target.name, app: this.#keep?.app ?? "" })),
      h(
        "div",
        { class: "row" },
        this.#button(
          t("disconnect"),
          "disconnect-confirm",
          () =>
            void this.#act(async () => {
              await this.#keep?.disconnect();
              this.#open.clear();
              return ["disconnected"];
            }),
          { kind: "danger" },
        ),
        this.#button(t("cancel"), "disconnect-cancel", () => {
          this.#toggle("disconnect", false);
          this.#focus("disconnect");
        }),
      ),
    );
  }
}

/** Defines `<localkeep-panel>`; importing this module already did it. */
export function definePanel(): void {
  if (typeof customElements !== "undefined" && !customElements.get("localkeep-panel"))
    customElements.define("localkeep-panel", LocalkeepPanel);
}
definePanel();

export interface PanelOptions {
  lang?: string;
  theme?: "light" | "dark";
  /** Level of the panel's title: 2 by default. */
  heading?: number;
  /**
   * `false` hides the export and import of backup files, for an app that has its own. `"sealed"`: none is made without a
   * passphrase of at least 12 characters, for an app that keeps keys. Those made without one can still be imported.
   */
  files?: boolean | "sealed";
  /** Changes some words, in the language shown. */
  messages?: Partial<Messages>;
}

/** Puts the panel at the end of an element. Returns the function that takes it away. */
export function mountPanel(parent: Element, keep: Keep, options: PanelOptions = {}): () => void {
  const { lang, theme, heading, files, messages } = options;
  if (messages) registerMessages(lang ?? "en", messages);
  const panel = document.createElement("localkeep-panel") as LocalkeepPanel;
  if (lang) panel.setAttribute("lang", lang);
  if (theme) panel.setAttribute("theme", theme);
  if (files === false || files === "sealed") panel.setAttribute("files", String(files));
  if (heading) panel.setAttribute("heading", String(heading));
  panel.keep = keep;
  parent.append(panel);
  return () => panel.remove();
}
