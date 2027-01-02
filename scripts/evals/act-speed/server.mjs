import { createServer } from "node:http";
import { HELDOUT_PAGES } from "./heldout.mjs";
import { HARNESS_JS, PAGES as MAIN_PAGES } from "./pages.mjs";

const PAGES = { ...MAIN_PAGES, ...HELDOUT_PAGES };

// Fixed, because Stagehand's act cache keys on the full URL: a port that moved
// between runs would turn every repeat run into a miss.
export const PORT = Number(process.env.ACT_SPEED_PORT ?? 48611);
export const ORIGIN = `http://127.0.0.1:${PORT}`;

/** Serves one variant (1 or 2) of every page at the same URLs. */
export function serve(variant) {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", ORIGIN).pathname;
    if (path === "/harness.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(HARNESS_JS);
      return;
    }
    const page = PAGES[path];
    if (!page) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page(variant));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", () => resolve(server));
  });
}
