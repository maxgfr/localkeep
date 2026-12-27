import type { KeepErrorCode } from "./errors.js";
import type { Remote } from "./remote.js";
import type { Target } from "./types.js";

/** Version of the messages between a page and `localkeep.html`: both must come from the same release. */
export const PROTOCOL = 1;
export const OPERATIONS = [
  "read",
  "write",
  "readPart",
  "writePart",
  "check",
] as const satisfies readonly (keyof Remote)[];

export interface CourierRequest {
  id: number;
  op: (typeof OPERATIONS)[number];
  target: Target;
  app: string;
  args: unknown[];
}
export type CourierAnswer =
  | { ready: number }
  /** Now and then during a request: silence means that the page is dead. */
  | { alive: true }
  | { id: number; result: unknown }
  | { id: number; error: { code: KeepErrorCode; message: string; status?: number } };
