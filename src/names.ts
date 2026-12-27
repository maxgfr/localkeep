import { digest, hex, utf8 } from "./bytes.js";

/** The app's short name: goes into addresses, database names and every label. */
export const isApp = (app: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/.test(app);

/** 32 bytes as base64url; undefined for anything else. */
export function parseKey(value: string): string | undefined {
  const key = value.trim();
  return /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(key) ? key : undefined;
}

/** Names a key without telling anything of it. */
export const keyId = async (key: string): Promise<string> =>
  hex((await digest(utf8(`localkeep/v1/key-id\0${key}`))).subarray(0, 8));
