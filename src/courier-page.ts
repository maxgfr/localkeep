import { type CourierAnswer, OPERATIONS, PROTOCOL } from "./courier-protocol.js";
import { asKeepError, KeepError } from "./errors.js";
import { isApp } from "./names.js";
import { type Fetch, openRemote } from "./remote.js";
import { parseTarget } from "./target.js";

/**
 * The script of `localkeep.html`. It does the operations of `Remote` for the page that holds it, and nothing else:
 * no free-form request, no access to the app's storage.
 */

const isBytes = (value: unknown) => Object.prototype.toString.call(value) === "[object Uint8Array]";
const isPart = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** What each operation takes. */
const ARGS: Record<(typeof OPERATIONS)[number], (args: unknown[]) => boolean> = {
  read: (a) => a.length === 0,
  write: (a) => a.length === 2 && isBytes(a[0]) && (a[1] === undefined || typeof a[1] === "string"),
  readPart: (a) => a.length === 1 && isPart(a[0]),
  writePart: (a) => a.length === 2 && isPart(a[0]) && isBytes(a[1]),
  check: (a) => a.length === 0,
};

/** Well within the silence the other side allows, even when a hidden page's timers run once a minute. */
const ALIVE_MS = 20_000;

/** Answers the requests of one port. */
export function serve(port: MessagePort, fetch?: Fetch): void {
  const answer = (message: CourierAnswer) => port.postMessage(message);
  port.onmessage = async ({ data }: MessageEvent) => {
    const { id, op, target, app, args } = (data ?? {}) as Record<string, unknown>;
    if (typeof id !== "number") return;
    const beat = setInterval(() => answer({ alive: true }), ALIVE_MS);
    try {
      const name = OPERATIONS.find((known) => known === op);
      if (!name || !Array.isArray(args) || !ARGS[name](args) || !isApp(String(app)))
        throw new KeepError("courier", "request refused");
      const remote = openRemote(parseTarget(target), String(app), fetch ? { fetch } : {});
      const run = remote[name] as (...given: unknown[]) => Promise<unknown>;
      answer({ id, result: await run(...args) });
    } catch (error) {
      const { code, message, status } = asKeepError(error);
      answer({ id, error: { code, message, ...(status === undefined ? {} : { status }) } });
    } finally {
      clearInterval(beat);
    }
  };
  answer({ ready: PROTOCOL });
}

/** Only for the page that holds this one, of the same origin, once. */
export function listen(w: Window = window): void {
  if (w.parent === w) return;
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== w.location.origin || event.source !== w.parent) return;
    // Whatever its version: the page is told this one's, and says so when they differ.
    if (typeof event.data?.localkeep !== "number") return;
    const [port] = event.ports;
    if (!port) return;
    w.removeEventListener("message", onMessage);
    serve(port);
  };
  w.addEventListener("message", onMessage);
}
