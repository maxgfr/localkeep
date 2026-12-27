import { type Bytes, b64url, concat, fromB64url, hex, u32, utf8 } from "./bytes.js";
import { KeepError } from "./errors.js";
import { isApp } from "./names.js";

/**
 * Every sealed format of localkeep, through pqbox (XChaCha20-Poly1305, HKDF-SHA-256, HMAC-SHA-256, Argon2id) and by its
 * docs/INTEGRATION.md. pqbox is WebAssembly: it loads with the first sync or the first protected backup.
 *
 *     "LK" ‖ version (1) ‖ kind ‖ length of the app's name ‖ app ‖ [salt] ‖ body
 *
 * All that comes before the body is authenticated with it, so a file of another app, or a part given as the main file,
 * does not open.
 */
export const FORMAT_VERSION = 1;

/** One purpose each; changing one is a new format version. */
export const LABELS = Object.freeze({
  fileKey: "localkeep/v1/file-key",
  file: "localkeep/v1/file",
  partKey: "localkeep/v1/part-key",
  part: "localkeep/v1/part",
  partNameKey: "localkeep/v1/part-name-key",
  partName: "localkeep/v1/part-name",
  backup: "localkeep/v1/backup",
} as const);

/** The kind byte of the header. */
export const KIND = Object.freeze({ file: 1, part: 2, plainBackup: 3, sealedBackup: 4 } as const);
type Kind = (typeof KIND)[keyof typeof KIND];

const ARGON2ID = Object.freeze({ mCost: 65_536, tCost: 3, pCost: 1, length: 32 });
const SALT_LENGTH = 16;

export type Pqbox = typeof import("pqbox");
let loading: Promise<Pqbox> | undefined;
export function loadPqbox(): Promise<Pqbox> {
  loading ??= import("pqbox").catch((error) => {
    loading = undefined;
    throw new KeepError("failed", `the encryption could not be loaded: ${String(error)}`);
  });
  return loading;
}

/** pqbox's context encoding: no two different lists of fields give the same bytes. */
export function ctx(label: string, ...fields: Uint8Array[]): Bytes {
  return concat(utf8(label), new Uint8Array(1), ...fields.flatMap((f) => [u32(f.length), f]));
}

export const newKey = async (): Promise<string> => b64url((await loadPqbox()).generateKey());

function header(kind: Kind, app: string): Bytes {
  const name = utf8(app);
  return concat(new Uint8Array([0x4c, 0x4b, FORMAT_VERSION, kind, name.length]), name);
}

/** The header's length once checked. */
function readHeader(bytes: Uint8Array, app: string, kinds: readonly Kind[]): number {
  if (bytes[0] !== 0x4c || bytes[1] !== 0x4b || bytes.length < 6)
    throw new KeepError("key", "not a localkeep file");
  if (bytes[2] !== FORMAT_VERSION) throw new KeepError("version", `format ${bytes[2]}`);
  const length = 5 + (bytes[4] as number);
  const name = new TextDecoder().decode(bytes.subarray(5, length));
  if (name !== app) throw new KeepError("other-app", isApp(name) ? name : undefined);
  if (!kinds.includes(bytes[3] as Kind)) throw new KeepError("key", "another kind of file");
  return length;
}

const subkey = (pq: Pqbox, key: string, label: string, app: string) =>
  pq.hkdfSha256(fromB64url(key), { info: ctx(label, utf8(app)), length: 32 });

async function open(
  bytes: Uint8Array,
  at: number,
  key: (pq: Pqbox) => Uint8Array,
  aad: Uint8Array,
  code: "key" | "passphrase",
) {
  const pq = await loadPqbox();
  const secret = key(pq);
  try {
    return pq.decrypt(secret, bytes.subarray(at), { aad }) as Bytes;
  } catch {
    throw new KeepError(code);
  }
}

export async function sealFile(key: string, app: string, plain: Uint8Array): Promise<Bytes> {
  const pq = await loadPqbox();
  const head = header(KIND.file, app);
  const secret = subkey(pq, key, LABELS.fileKey, app);
  return concat(head, pq.encrypt(secret, plain, { aad: ctx(LABELS.file, head) }));
}

export function openFile(key: string, app: string, bytes: Uint8Array): Promise<Bytes> {
  const at = readHeader(bytes, app, [KIND.file]);
  const aad = ctx(LABELS.file, bytes.subarray(0, at));
  return open(bytes, at, (pq) => subkey(pq, key, LABELS.fileKey, app), aad, "key");
}

/** A name that says nothing of the content, and never comes back: a file being deleted is not one being written. */
export async function partName(key: string, app: string, hash: string): Promise<string> {
  const pq = await loadPqbox();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const secret = subkey(pq, key, LABELS.partNameKey, app);
  return hex(pq.hmacSha256(secret, ctx(LABELS.partName, utf8(hash), salt)));
}

const partAad = (head: Uint8Array, hash: string) => ctx(LABELS.part, head, utf8(hash));

export async function sealPart(
  key: string,
  app: string,
  hash: string,
  plain: Uint8Array,
): Promise<Bytes> {
  const pq = await loadPqbox();
  const head = header(KIND.part, app);
  const secret = subkey(pq, key, LABELS.partKey, app);
  return concat(head, pq.encrypt(secret, plain, { aad: partAad(head, hash) }));
}

export function openPart(
  key: string,
  app: string,
  hash: string,
  bytes: Uint8Array,
): Promise<Bytes> {
  const at = readHeader(bytes, app, [KIND.part]);
  const aad = partAad(bytes.subarray(0, at), hash);
  return open(bytes, at, (pq) => subkey(pq, key, LABELS.partKey, app), aad, "key");
}

/** A backup file: sealed under a passphrase, or plain when there is none. */
export async function sealBackup(
  app: string,
  plain: Uint8Array,
  passphrase?: string,
): Promise<Bytes> {
  if (!passphrase) return concat(header(KIND.plainBackup, app), plain);
  const pq = await loadPqbox();
  const salt = pq.passwordGenerateSalt();
  const head = concat(header(KIND.sealedBackup, app), salt);
  const secret = pq.passwordDeriveKey(passphrase.normalize("NFC"), salt, ARGON2ID);
  return concat(head, pq.encrypt(secret, plain, { aad: ctx(LABELS.backup, head) }));
}

export async function openBackup(
  app: string,
  bytes: Uint8Array,
  passphrase?: string,
): Promise<Bytes> {
  const at = readHeader(bytes, app, [KIND.plainBackup, KIND.sealedBackup]);
  if (bytes[3] === KIND.plainBackup) return bytes.slice(at) as Bytes;
  if (!passphrase) throw new KeepError("passphrase");
  const body = at + SALT_LENGTH;
  const salt = bytes.slice(at, body);
  if (salt.length !== SALT_LENGTH) throw new KeepError("data", "the file is damaged");
  return open(
    bytes,
    body,
    (pq) => pq.passwordDeriveKey(passphrase.normalize("NFC"), salt, ARGON2ID),
    ctx(LABELS.backup, bytes.subarray(0, body)),
    "passphrase",
  );
}
