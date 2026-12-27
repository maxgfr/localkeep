import { b64url, fromB64url, fromUtf8, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";
import { keyId, parseKey } from "./names.js";
import type { Target, TargetInput } from "./types.js";

export const DEFAULT_FOLDER = "localkeep";

/** An address credentials may be sent to: https, or this device itself. */
export function isSafeUrl(value: string): boolean {
  try {
    const u = new URL(value);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return (
      (u.protocol === "https:" || (u.protocol === "http:" && local)) && !u.username && !u.password
    );
  } catch {
    return false;
  }
}

/** The fields that cannot be used, by name; empty when `parseTarget` accepts them. */
export function wrongFields(input: unknown): string[] {
  return check(input).wrong;
}

/** One form for each address, however it was typed. */
function addressOf(value: string): string {
  if (!isSafeUrl(value)) return value;
  const { origin, pathname } = new URL(value);
  return origin + pathname.replace(/\/+$/, "");
}

/**
 * Gives what was typed its one form: read again, it no longer changes. Throws `invalid`, whose message names the field,
 * or `kind` for a storage of a later version.
 */
export function parseTarget(input: unknown): Target {
  const { target, wrong } = check(input);
  const { kind } = (input ?? {}) as { kind?: unknown };
  if (wrong[0] === "kind" && typeof kind === "string") throw new KeepError("kind", kind);
  if (!target || wrong.length > 0) throw new KeepError("invalid", wrong[0] ?? "target");
  return target;
}

function check(input: unknown): { target?: Target; wrong: string[] } {
  if (typeof input !== "object" || input === null) return { wrong: ["target"] };
  const given = input as Record<string, unknown>;
  const wrong: string[] = [];
  const text = (name: string, ok: (value: string) => boolean = (v) => v !== "", trim = true) => {
    const typed = typeof given[name] === "string" ? (given[name] as string) : "";
    const value = trim ? typed.trim() : typed;
    if (!ok(value)) wrong.push(name);
    return value;
  };
  const address = (name: string) => addressOf(text(name, (v) => isSafeUrl(v) && !/[?#]/.test(v)));
  const folder = (typeof given.folder === "string" ? given.folder : "").replace(
    /^[\s/]+|[\s/]+$/g,
    "",
  );
  const place = { folder: folder || DEFAULT_FOLDER };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refused in a path
  if (/[\\\u0000-\u001f]/.test(folder) || /(^|\/)\.{0,2}(\/|$)/.test(place.folder))
    wrong.push("folder");
  let target: Target;
  switch (given.kind) {
    case "github": {
      const repo = (typeof given.repo === "string" ? given.repo.trim() : "")
        .replace(/^https:\/\/github\.com\//, "")
        .replace(/(\.git|\/)+$/, "");
      if (!/^[\w.-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo)) wrong.push("repo");
      target = { kind: "github", repo, token: text("token", isHeaderSafe), ...place };
      break;
    }
    case "gitlab":
    case "gitea": {
      const url = address("url");
      let repo = typeof given.repo === "string" ? given.repo.trim() : "";
      if (url && repo.startsWith(`${url}/`)) repo = repo.slice(url.length + 1);
      repo = repo.replace(/(\.git|\/)+$/, "");
      const groups = given.kind === "gitlab" ? "{1,20}" : "";
      if (!new RegExp(`^(?!\\.)[\\w.-]+(/(?!\\.{1,2}(/|$))[\\w.-]+)${groups}$`).test(repo))
        wrong.push("repo");
      target = { kind: given.kind, url, repo, token: text("token", isHeaderSafe), ...place };
      break;
    }
    case "webdav":
      target = {
        kind: "webdav",
        url: address("url"),
        // The first colon ends it.
        username: text("username", (v) => v !== "" && !v.includes(":")),
        // As it is: a space may be part of it.
        password: text("password", undefined, false),
        ...place,
      };
      break;
    case "s3":
      target = {
        kind: "s3",
        endpoint: address("endpoint"),
        region: text("region", isHeaderSafe),
        bucket: text("bucket", (v) => /^[\w.-]+$/.test(v) && !/^\.{1,2}$/.test(v)),
        accessKeyId: text("accessKeyId", isHeaderSafe),
        secretAccessKey: text("secretAccessKey"),
        ...place,
      };
      break;
    case "disk":
      target = { kind: "disk", id: text("id"), name: text("name"), ...place };
      break;
    default:
      return { wrong: ["kind"] };
  }
  return { target, wrong };
}
const isHeaderSafe = (value: string) => /^[\x21-\x7e]+$/.test(value);

/** Where the app's file goes, below the repository or the bucket. */
export const filePath = (target: Target, app: string): string => `${target.folder}/${app}.lk`;
export const partPath = (target: Target, app: string, name: string): string =>
  `${target.folder}/${app}.parts/${name}`;

/** The kind of a storage that a later version stored: kept as it is, told from the others, and never synced. */
const later = (t: never) => (t as Target).kind;

/** Names the storage without its credentials: two storages never have the same name, but for two folders of this device. */
export function nameOf(t: Target): string {
  const host = (url: string) => url.replace(/^https:\/\//, "");
  switch (t.kind) {
    case "github":
      return `${t.repo}/${t.folder}`;
    case "gitlab":
    case "gitea":
      return `${host(t.url)}/${t.repo}: ${t.folder}`;
    case "webdav":
      return `${t.username}@${host(t.url)}: ${t.folder}`;
    case "s3":
      return `${host(t.endpoint)}/${t.bucket}/${t.folder}`;
    case "disk":
      return `${t.name}: ${t.folder}`;
    default:
      return later(t);
  }
}

/** What was last synced with a storage and a key is remembered under this: nothing of it is for another key. */
export const backupId = async (t: Target, key: string): Promise<string> =>
  `${targetId(t)}#${await keyId(key)}`;

export function targetId(t: Target): string {
  // Each part apart: they all may hold slashes, and an address holds its own escapes.
  const named = (...parts: string[]) => JSON.stringify([t.kind, ...parts, t.folder]);
  switch (t.kind) {
    case "github":
      return `github:${t.repo.toLowerCase()}/${t.folder}`;
    case "gitlab":
    case "gitea":
      return named(t.url, t.repo.toLowerCase());
    case "webdav":
      // The same address is another place for another user, on some servers.
      return named(t.url, t.username);
    case "s3":
      return `s3:${t.endpoint}/${t.bucket}/${t.folder}`;
    case "disk":
      return named(t.id);
    default:
      return `${later(t)}:${JSON.stringify(t)}`;
  }
}

const SETUP_PREFIX = "localkeep1:";

/** `id` of a folder that is still to be chosen: a code cannot say where it is on another device. */
export const NOWHERE = "?";

export function writeSetupCode(given: TargetInput, key: string): string {
  const parsed = parseTarget(given);
  const target = parsed.kind === "disk" ? { ...parsed, id: NOWHERE } : parsed;
  return SETUP_PREFIX + b64url(utf8(JSON.stringify({ target, key })));
}

/** Throws `invalid` for what is not a whole setup code, `kind` for one that only a later version can read. */
export function readSetupCode(code: string): { target: Target; key: string } {
  const packed = code.replace(/\s/g, "");
  try {
    if (packed.startsWith(SETUP_PREFIX)) {
      const { target, key } = JSON.parse(fromUtf8(fromB64url(packed.slice(SETUP_PREFIX.length))));
      const parsed = parseKey(String(key));
      if (parsed) return { target: parseTarget(target), key: parsed };
    }
  } catch (error) {
    if (error instanceof KeepError && error.code === "kind") throw error;
    // Cut, or not one of ours
  }
  throw new KeepError("invalid", "code");
}
