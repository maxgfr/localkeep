import { type Bytes, concat, fromUtf8, hex, u32, utf8 } from "./bytes.js";
import { decode, encode, type Parts, readSource, type Tree } from "./codec.js";
import { KeepError } from "./errors.js";

/**
 * What localkeep stores on the device, sealed under a key of the app's (AES-256-GCM, a random IV each time) and bound to
 * the app and to the name it is stored under. The names tell nothing either: they are MACs.
 */
export interface Sealed {
  iv: Bytes;
  data: ArrayBuffer;
}

export interface Vault {
  /** What an entry is stored under. */
  place(name: string): Promise<string>;
  /** What the places of all names that start so start with, up to their first `:` included. */
  group(prefix: string): Promise<string>;
  seal(place: string, name: string, value: unknown): Promise<Sealed>;
  /** Rejects when it was not sealed with this key, for this app and this place. */
  open(place: string, sealed: Sealed): Promise<[name: string, value: unknown]>;
}

const LABEL = "localkeep/v1/at-rest";
/**
 * The only IV that is not random. What is encrypted with it is always the same, and never stored: 32 bytes that only
 * the key gives, for the MACs.
 */
const NAMES_IV = utf8("localkeep/v1");

export async function openVault(app: string, key: CryptoKey): Promise<Vault> {
  const zeros = new Uint8Array(32);
  const secret = await crypto.subtle.encrypt({ name: "AES-GCM", iv: NAMES_IV }, key, zeros);
  const how = { name: "HMAC", hash: "SHA-256" };
  const names = await crypto.subtle.importKey("raw", secret.slice(0, 32), how, false, ["sign"]);
  const known = new Map<string, Promise<string>>();
  const mac = (text: string) => {
    const made =
      known.get(text) ??
      crypto.subtle
        .sign("HMAC", names, utf8(`${app}\0${text}`))
        .then((bytes) => hex(new Uint8Array(bytes, 0, 16)));
    known.set(text, made);
    return made;
  };
  const group = (prefix: string) => mac(`group\0${prefix}`);
  const bound = (iv: Bytes, place: string) => ({
    name: "AES-GCM",
    iv,
    additionalData: utf8(`${LABEL}\0${app}\0${place}`),
  });
  return {
    group,
    async place(name) {
      const prefix = name.slice(0, name.indexOf(":") + 1) || name;
      return `${await group(prefix)}.${await mac(`name\0${name}`)}`;
    },
    async seal(place, name, value) {
      const parts: Parts = new Map();
      const tree = await encode([name, value], parts);
      const sizes = [...parts].map(([hash, { size }]) => [hash, size]);
      const json = utf8(JSON.stringify([tree, sizes]));
      const contents: Bytes[] = [];
      for (const { source } of parts.values()) contents.push(await readSource(source));
      const plain = concat(u32(json.length), json, ...contents);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return { iv, data: await crypto.subtle.encrypt(bound(iv, place), key, plain) };
    },
    async open(place, { iv, data }) {
      try {
        const plain = new Uint8Array(await crypto.subtle.decrypt(bound(iv, place), key, data));
        let at = 4 + new DataView(plain.buffer).getUint32(0);
        const [tree, sizes] = JSON.parse(fromUtf8(plain.subarray(4, at))) as [
          Tree,
          [string, number][],
        ];
        const parts = new Map<string, Uint8Array>();
        for (const [hash, size] of sizes) {
          parts.set(hash, plain.subarray(at, at + size));
          at += size;
        }
        return decode(tree, (hash) => parts.get(hash) as Uint8Array) as [string, unknown];
      } catch (error) {
        throw new KeepError("local", `sealed with another key: ${String(error)}`);
      }
    },
  };
}
