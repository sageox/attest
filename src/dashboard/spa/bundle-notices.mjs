import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

// npm packages whose code esbuild copies into bundle.js. Their licenses require
// the notice to travel with each copy, so the bundle opens with their license
// texts and the build fails if the metafile shows any other package bundled.
export const BUNDLED_PACKAGES = ["zod"];

export async function licenseBanner() {
  const require = createRequire(import.meta.url);
  const notices = await Promise.all(
    BUNDLED_PACKAGES.map(async (name) => {
      const root = path.dirname(require.resolve(`${name}/package.json`));
      const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
      const license = await readFile(path.join(root, "LICENSE"), "utf8");
      return `${name}@${version}\n\n${license.trim()}`;
    }),
  );
  return `/*! Third-party code bundled into this file:\n\n${notices.join("\n\n---\n\n").replaceAll("*/", "* /")}\n*/`;
}

export function assertBundledPackagesAttributed(metafile) {
  const bundled = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    // The innermost node_modules segment names the package that owns the file
    // (a dependency nested under zod is not zod); pnpm's store dir is skipped.
    const owners = [...input.matchAll(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(?=\/)/g)]
      .map((m) => m[1])
      .filter((name) => name !== ".pnpm");
    if (owners.length > 0) bundled.add(owners.at(-1));
  }
  const missing = [...bundled].filter((name) => !BUNDLED_PACKAGES.includes(name));
  if (missing.length > 0)
    throw new Error(`bundle.js includes ${missing.join(", ")} with no license notice; add to BUNDLED_PACKAGES`);
}
