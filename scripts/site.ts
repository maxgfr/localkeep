/**
 * `_site/`: the presentation page with its demo, which runs the built library. After `bun run build`; GitHub Pages
 * serves it, and no package nor release holds any of it.
 */
import { cp, rm } from "node:fs/promises";

const OUT = "_site";
const { version } = await Bun.file("package.json").json();

await rm(OUT, { recursive: true, force: true });
await cp("site", OUT, { recursive: true });
for (const file of ["localkeep.min.js", "localkeep-pqbox.min.js"])
  await cp(`dist/${file}`, `${OUT}/${file}`);
const page = await Bun.file("site/index.html").text();
await Bun.write(`${OUT}/index.html`, page.replaceAll("%VERSION%", version));
const { success, logs } = await Bun.build({
  entrypoints: ["site/demo.js"],
  outdir: OUT,
  target: "browser",
  format: "esm",
  minify: true,
  banner: "/*! With fake-indexeddb, Apache-2.0: https://github.com/dumbmatter/fakeIndexedDB */",
});
if (!success) throw new Error(logs.join("\n"));
