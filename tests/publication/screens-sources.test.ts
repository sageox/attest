import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchSource, nextAppSources } from "../../src/publication/screens/sources.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.length = 0;
});

function app(files: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "attest-sources-"));
  roots.push(root);
  for (const file of files) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), "export default function Page() {}\n");
  }
  return root;
}

describe("nextAppSources and matchSource", () => {
  it("maps a templated route to the page file, through route groups and dynamic folders", async () => {
    const root = app([
      "examples/shop/app/(account)/login/page.tsx",
      "examples/shop/app/(store)/shop/[shop_id]/page.tsx",
      "examples/shop/app/(store)/shop/[shop_id]/orders/returns/page.tsx",
      "examples/shop/app/(store)/cart/[cart_id]/page.tsx",
      "examples/shop/app/(account)/settings/[tab]/page.tsx",
      "examples/shop/app/(account)/settings/billing/page.tsx",
      "examples/shop/app/docs/[[...slug]]/page.mdx",
      "examples/shop/app/api/health/route.ts",
      "examples/shop/app/api/docs/page.tsx",
      "examples/shop/app/café/page.tsx",
      "examples/shop/app/_components/page.tsx",
    ]);
    const sources = await nextAppSources(root, ["examples/shop/app"]);
    const cases: Array<[string, string | undefined]> = [
      ["/login", "examples/shop/app/(account)/login/page.tsx"],
      ["/shop/:id", "examples/shop/app/(store)/shop/[shop_id]/page.tsx"],
      // The client keeps a prefixed id's type; it still names one record.
      [
        "/shop/shop_:id/orders/returns",
        "examples/shop/app/(store)/shop/[shop_id]/orders/returns/page.tsx",
      ],
      ["/cart/:id", "examples/shop/app/(store)/cart/[cart_id]/page.tsx"],
      ["/settings/billing", "examples/shop/app/(account)/settings/billing/page.tsx"],
      ["/settings/notifications", "examples/shop/app/(account)/settings/[tab]/page.tsx"],
      ["/docs", "examples/shop/app/docs/[[...slug]]/page.mdx"],
      ["/docs/guides/install", "examples/shop/app/docs/[[...slug]]/page.mdx"],
      ["/nowhere", undefined],
      ["/api/health", undefined],
      ["/api/docs", "examples/shop/app/api/docs/page.tsx"],
      // Captured routes are percent-encoded; folder names are not.
      ["/caf%C3%A9", "examples/shop/app/café/page.tsx"],
    ];
    for (const [route, want] of cases) expect(matchSource(route, sources), route).toBe(want);
  });

  it("never matches an id to a static folder", async () => {
    const root = app(["app/team/new/page.tsx"]);
    expect(matchSource("/team/:id", await nextAppSources(root, ["app"]))).toBeUndefined();
  });

  it("returns nothing for a directory that does not exist", async () => {
    expect(await nextAppSources(tmpdir(), ["no/such/app"])).toEqual([]);
  });
});
