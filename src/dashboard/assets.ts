/**
 * Locates the built dashboard SPA relative to this module, so the answer never
 * depends on cwd or an env var: `./spa` when compiled to `dist/dashboard`
 * (packaged), then `./spa/dist` when running from source (dev build). Packaged
 * is checked first because it is what a consumer gets.
 *
 * {@link SPA_ASSET_ROUTES} is the whole security model: a server looks the
 * request path up in the map and joins the fixed filename it finds, so no
 * segment of a request ever reaches the filesystem.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Served at `/` and `/index.html`. */
export const SPA_SHELL_FILENAME = "index.html";

export interface SpaAsset {
  /** Never derived from a request. */
  readonly file: string;
  /** A stylesheet served as `text/plain` is ignored by the browser and a module
   *  script with a non-JavaScript type is refused; both render a blank page. */
  readonly contentType: string;
}

/**
 * `bundle.js.map` is listed because `build.mjs --watch` emits a linked source
 * map that DevTools requests. The published build has no map, so the route
 * 404s there.
 */
export const SPA_ASSET_ROUTES: ReadonlyMap<string, SpaAsset> = new Map<string, SpaAsset>([
  ["/bundle.js", { file: "bundle.js", contentType: "text/javascript; charset=utf-8" }],
  ["/bundle.js.map", { file: "bundle.js.map", contentType: "application/json; charset=utf-8" }],
  ["/style.css", { file: "style.css", contentType: "text/css; charset=utf-8" }],
  ["/scenario.css", { file: "scenario.css", contentType: "text/css; charset=utf-8" }],
]);

/** A directory counts as a built SPA only with all of these:
 *  `src/dashboard/spa` itself holds the shell and `style.css` as sources, so
 *  checking for `index.html` alone would select a directory with no bundle. */
export const REQUIRED_SPA_FILES: readonly string[] = [
  SPA_SHELL_FILENAME,
  "bundle.js",
  "style.css",
  "scenario.css",
];

/** `searched` lists every directory considered, so a caller can say where it
 *  looked. */
export interface SpaAssetsResolution {
  readonly dir?: string;
  readonly searched: readonly string[];
}

export function spaAssetsComplete(dir: string): boolean {
  return REQUIRED_SPA_FILES.every((file) => existsSync(join(dir, file)));
}

/**
 * `from` exists for tests; production callers pass nothing and anchor on this
 * module's own directory.
 */
export function resolveSpaAssets(from?: string): SpaAssetsResolution {
  const here = from ?? fileURLToPath(new URL(".", import.meta.url));
  const searched = [join(here, "spa"), join(here, "spa", "dist")];
  const dir = searched.find(spaAssetsComplete);
  return dir !== undefined ? { dir, searched } : { searched };
}
