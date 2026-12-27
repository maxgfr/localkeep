/** Serves a small app that keeps its notes with localkeep, under the policies a real one would send. */
const port = Number(process.argv[2] ?? 4187);

const STRICT = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "frame-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
].join("; ");

const PAGES: Record<string, { policy?: string; courier?: string }> = {
  /** Its page cannot send anything: the courier does. */
  "/strict.html": { policy: STRICT, courier: "./localkeep.html" },
  /** Its page may call https. */
  "/direct.html": { policy: STRICT.replace("connect-src 'self'", "connect-src https:") },
  /** The server answers something else in place of the courier page, as a single-page app's fallback does. */
  "/lost.html": { policy: STRICT, courier: "./anything.html" },
};
const files: Record<string, string> = {
  "/app.js": "e2e/pages/app.js",
  "/app.css": "e2e/pages/app.css",
  "/localkeep.min.js": "dist/localkeep.min.js",
  "/localkeep-pqbox.min.js": "dist/localkeep-pqbox.min.js",
  "/localkeep.html": "dist/localkeep.html",
  "/localkeep-courier.js": "dist/localkeep-courier.js",
};

Bun.serve({
  port,
  hostname: "0.0.0.0",
  fetch(request) {
    const { pathname } = new URL(request.url);
    const page = PAGES[pathname];
    if (page)
      return new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Notes</title>
<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="./app.css">
<script type="module" src="./app.js"></script></head>
<body data-courier="${page.courier ?? ""}"><main><h1>Notes</h1>
<form id="add"><label>Note <input id="note" autocomplete="off"></label><button>Add</button></form>
<ul id="notes"></ul><div id="panel"></div></main></body></html>`,
        {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": page.policy ?? "",
          },
        },
      );
    // The presentation page, where GitHub Pages puts it.
    if (pathname.startsWith("/localkeep/")) {
      const name = pathname.slice("/localkeep/".length) || "index.html";
      return new Response(Bun.file(`_site/${name}`));
    }
    const file = files[pathname];
    if (file) return new Response(Bun.file(file));
    if (pathname === "/anything.html")
      return new Response("<!doctype html><title>Notes</title>", {
        headers: { "content-type": "text/html" },
      });
    return new Response("", { status: 404 });
  },
});
