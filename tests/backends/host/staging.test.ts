import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { stageExecutorPackages } from "../../../src/backends/host/staging.js";
import type { ExecutorPackage } from "../../../src/index.js";
import { bindExecutorPackage } from "../../../src/runtime/index.js";

const root = mkdtempSync(join(tmpdir(), "attest-host-staging-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Stands in for the running Attest: Node itself imports the staged package, and it cannot read
// TypeScript sources.
const attest = join(root, "attest.mjs");
writeFileSync(attest, "export class MissingSessionResourceError extends Error {}\n");
mkdirSync(join(root, "backends/host"), { recursive: true });
writeFileSync(
  join(root, "backends/host/index.js"),
  'export const hostSessionProvider = () => "host";\n',
);

const text = (path: string, content: string) =>
  ({ path, content: { kind: "text", text: content } }) as const;
const phone: ExecutorPackage = {
  name: "@acme/attest-exec-phone",
  version: "1.2.3",
  files: [
    text(
      "package.json",
      JSON.stringify({
        name: "@acme/attest-exec-phone",
        version: "1.2.3",
        type: "module",
        exports: "./index.js",
      }),
    ),
    text(
      "index.js",
      `import { MissingSessionResourceError } from "@sageox/attest";
import { hostSessionProvider } from "@sageox/attest/backends/host";
export const phoneProvider = () => hostSessionProvider({ name: "phone" });
export const createPhone = () => ({ id: "phone", error: MissingSessionResourceError });`,
    ),
  ],
};
const entry = {
  id: "phone",
  config: {},
  evidence: {},
  runtime: { module: phone.name, exportName: "createPhone" },
  package: { name: phone.name, version: phone.version },
};

describe("an executor installed from npm", () => {
  it("loads by name beside its own host provider, and every session shares one Attest", async () => {
    const errorFrom = async (session: string): Promise<unknown> => {
      const source = await stageExecutorPackages(
        [phone],
        join(root, session),
        pathToFileURL(attest).href,
      );
      const factory = (await bindExecutorPackage(entry, source)) as unknown as () => {
        error: unknown;
      };
      return factory().error;
    };
    const first = await errorFrom("a");
    expect(first).toBeTypeOf("function");
    expect(await errorFrom("b")).toBe(first);
  });

  it("cannot write outside its own folder", async () => {
    const escaping = { ...phone, files: [text("../../evil.js", "")] };
    await expect(stageExecutorPackages([escaping], root)).rejects.toThrow(
      /not a normalized relative path/,
    );
  });
});
