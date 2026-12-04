import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** One page file and the route pattern it serves, segment by segment. */
export interface RouteSource {
  /** Repo-relative, `/`-separated path of the page file. */
  file: string;
  segments: RouteSegment[];
}

export type RouteSegment =
  | { kind: "static"; value: string }
  | { kind: "dynamic" }
  /** `[...x]` needs one or more segments; `[[...x]]` takes zero or more. */
  | { kind: "catch-all"; optional: boolean };

const PAGE_FILE = /^page\.(?:tsx|ts|jsx|js|mdx)$/;
// Build output and dependencies, never app source. An `api` folder can hold
// real pages; its route handlers are `route.ts`, which PAGE_FILE never matches.
const SKIPPED = new Set(["node_modules", ".next"]);

function segmentOf(folder: string): RouteSegment | null {
  // (group) folders and @slot parallel routes add no URL segment.
  if ((folder.startsWith("(") && folder.endsWith(")")) || folder.startsWith("@")) return null;
  if (folder.startsWith("[[...") && folder.endsWith("]]"))
    return { kind: "catch-all", optional: true };
  if (folder.startsWith("[...") && folder.endsWith("]"))
    return { kind: "catch-all", optional: false };
  if (folder.startsWith("[") && folder.endsWith("]")) return { kind: "dynamic" };
  return { kind: "static", value: folder.normalize("NFC") };
}

/**
 * Every page under the given Next.js app-router directories (repo-relative),
 * in a stable order. Private folders (`_x`) and route handlers are skipped.
 */
export async function nextAppSources(
  repoRoot: string,
  appDirs: readonly string[],
): Promise<RouteSource[]> {
  const out: RouteSource[] = [];
  async function walk(dir: string, segments: RouteSegment[]): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isFile() && PAGE_FILE.test(entry.name)) {
        out.push({
          file: relative(repoRoot, join(dir, entry.name)).split(sep).join("/"),
          segments,
        });
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED.has(entry.name) || entry.name.startsWith("_")) continue;
      const segment = segmentOf(entry.name);
      await walk(join(dir, entry.name), segment === null ? segments : [...segments, segment]);
    }
  }
  for (const appDir of appDirs) await walk(join(repoRoot, appDir), []);
  return out;
}

// A templated route marks ids as `:id`, or `<type>_:id` for a prefixed one.
function isId(segment: string): boolean {
  return segment === ":id" || segment.endsWith("_:id");
}

function matches(pattern: readonly RouteSegment[], parts: readonly string[]): boolean {
  const [head, ...rest] = pattern;
  if (head === undefined) return parts.length === 0;
  if (head.kind === "catch-all") return head.optional || parts.length > 0;
  const [part, ...remaining] = parts;
  if (part === undefined) return false;
  if (head.kind === "static" && head.value !== part) return false;
  return matches(rest, remaining);
}

// Static segments beat dynamic ones, which beat catch-alls: `/settings/danger`
// is its own page even where `/settings/[tab]` would also match.
function specificity(pattern: readonly RouteSegment[]): number[] {
  return pattern.map((segment) =>
    segment.kind === "static" ? 2 : segment.kind === "dynamic" ? 1 : 0,
  );
}

function moreSpecific(a: readonly RouteSegment[], b: readonly RouteSegment[]): boolean {
  const [left, right] = [specificity(a), specificity(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? -1) - (right[index] ?? -1);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

// A captured route is percent-encoded (`/caf%C3%A9`) while a folder name is
// not (`café`); compare both decoded and in one Unicode form.
function decodeSegment(part: string): string {
  try {
    return decodeURIComponent(part).normalize("NFC");
  } catch {
    return part;
  }
}

/** The file that serves a templated route, or undefined when none does. Ties go to the earlier source. */
export function matchSource(route: string, sources: readonly RouteSource[]): string | undefined {
  const parts = route
    .split("/")
    .filter((part) => part !== "")
    .map(decodeSegment);
  // An id segment only matches a dynamic folder: it never names a static page.
  let best: RouteSource | undefined;
  for (const source of sources) {
    if (!matches(source.segments, parts)) continue;
    const staticOnId = source.segments.some(
      (segment, index) => segment.kind === "static" && isId(parts[index] ?? ""),
    );
    if (staticOnId) continue;
    if (best === undefined || moreSpecific(source.segments, best.segments)) best = source;
  }
  return best?.file;
}
