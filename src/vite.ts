import { readFile } from "node:fs/promises";

/** A plugin of Vite 5 or later, by its shape: Vite itself is not needed here. */
export interface CourierPlugin {
  name: string;
  configureServer(server: {
    config: { base: string };
    middlewares: {
      use(
        handler: (
          request: { url?: string | undefined },
          response: {
            setHeader(name: string, value: string): unknown;
            end(body: Uint8Array): unknown;
          },
          next: (error?: unknown) => void,
        ) => void,
      ): unknown;
    };
  }): void;
  outputOptions<T extends object>(options: T): T;
  generateBundle(this: {
    emitFile(file: { type: "asset"; fileName: string; source: Uint8Array }): unknown;
  }): Promise<void>;
}

const FILES = { "localkeep.html": "text/html", "localkeep-courier.js": "text/javascript" };
const read = (name: string) => readFile(new URL(`../dist/${name}`, import.meta.url));

type Chunk = { moduleIds: string[] };
type Names = string | ((chunk: Chunk) => string);
const isPqbox = ({ moduleIds }: Chunk) =>
  moduleIds.length > 0 &&
  moduleIds.every((id) => /[\\/]pqbox[\\/]|^\0/.test(id)) &&
  moduleIds.some((id) => /[\\/]pqbox[\\/]/.test(id));

/**
 * The courier page and its script at the root of the app, in dev as in the build, always those of the installed
 * version: `createKeep({ courier: `${import.meta.env.BASE_URL}localkeep.html` })`.
 *
 * The encryption, most of what localkeep weighs, is named `pqbox-<hash>.js`: a service worker that keeps the whole app
 * can leave it out until sync is set up.
 */
export function localkeepCourier(): CourierPlugin {
  return {
    name: "localkeep-courier",
    configureServer({ config, middlewares }) {
      const base = config.base.startsWith("/") ? config.base : "/";
      middlewares.use((request, response, next) => {
        const path = request.url?.split(/[?#]/)[0];
        const found = Object.entries(FILES).find(([name]) => path === base + name);
        if (!found) return next();
        read(found[0]).then((body) => {
          response.setHeader("content-type", `${found[1]}; charset=utf-8`);
          response.end(body);
        }, next);
      });
    },
    outputOptions(options) {
      const { chunkFileNames: given } = options as { chunkFileNames?: Names };
      const names = (chunk: Chunk) => {
        const name = (typeof given === "function" ? given(chunk) : given) ?? "[name]-[hash].js";
        return isPqbox(chunk) ? name.replace(/[^/]*$/, "pqbox-[hash].js") : name;
      };
      return { ...options, chunkFileNames: names };
    },
    async generateBundle() {
      for (const fileName of Object.keys(FILES))
        this.emitFile({ type: "asset", fileName, source: await read(fileName) });
    },
  };
}
