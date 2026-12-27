/**
 * `dist/`: what an app without a bundler, or its `public/` folder, takes as it is.
 *
 * - `localkeep.min.js`: the library, its adapters and the panel in one ESM file; it imports the next one on use
 * - `localkeep-pqbox.min.js`: pqbox and its WebAssembly
 * - `localkeep-switch.min.js`: whether there is something to load, for a page that starts without the rest
 * - `localkeep.html` and `localkeep-courier.js`: the courier page
 */
import { cp, writeFile } from "node:fs/promises";

const PQBOX = "./localkeep-pqbox.min.js";
const { version } = await Bun.file("package.json").json();
const banner = `/*! localkeep ${version} | MIT | https://github.com/maxgfr/localkeep */\n`;

async function bundle(entry: string, out: string, external: string[] = []) {
  const { outputs, success, logs } = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    external,
  });
  const [file, ...more] = outputs;
  if (!success || !file || more.length > 0) throw new Error(`${entry}: ${logs.join("\n")}`);
  const code = (await file.text()).replaceAll('import("pqbox")', `import("${PQBOX}")`);
  if (/(from|import)\s*\(?["']pqbox["']/.test(code)) throw new Error(`${out} still names pqbox`);
  await writeFile(`dist/${out}`, banner + code);
  console.log(`${out} ${(code.length / 1024).toFixed(1)} kB`);
}

await cp("static", "dist", { recursive: true });
await bundle("scripts/all.ts", "localkeep.min.js", ["pqbox"]);
await bundle(Bun.resolveSync("pqbox", import.meta.dir), PQBOX.slice(2));
await bundle("src/switch.ts", "localkeep-switch.min.js");
await bundle("src/courier-main.ts", "localkeep-courier.js");
