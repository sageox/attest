/**
 * Two captures are the same screen iff same surface and same route and (equal
 * non-empty struct hash or dHash distance <= {@link SAME_SCREEN_DISTANCE}).
 * Groups are the single-link connected components.
 */
import { SAME_SCREEN_DISTANCE, hamming } from "./dhash.js";

export interface GroupableCapture {
  surface: string;
  route: string;
  dhash: string;
  structHash: string;
}

/** Capture indexes per group, groups ordered by first capture, members ascending. */
export function groupCaptures(captures: readonly GroupableCapture[]): number[][] {
  const parent = captures.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    for (let node = index; parent[node] !== root; ) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };
  // The earlier capture stays root, so a root is always its group's first member.
  const union = (a: number, b: number) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[Math.max(rootA, rootB)] = Math.min(rootA, rootB);
  };

  // Only captures on one surface + route can merge, so compare within buckets.
  const buckets = new Map<string, number[]>();
  for (const [index, capture] of captures.entries()) {
    const key = `${capture.surface}\n${capture.route}`;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [index]);
    else bucket.push(index);
  }
  for (const bucket of buckets.values()) {
    const byStruct = new Map<string, number>();
    // Only distinct dHashes need the pairwise distance scan, and a run's
    // repeated screens share most.
    const byDhash = new Map<string, number>();
    for (const index of bucket) {
      const { structHash, dhash } = captures[index];
      if (structHash !== "") {
        const first = byStruct.get(structHash);
        if (first === undefined) byStruct.set(structHash, index);
        else union(first, index);
      }
      const first = byDhash.get(dhash);
      if (first === undefined) byDhash.set(dhash, index);
      else union(first, index);
    }
    let components = new Set(bucket.map(find)).size;
    if (components <= 1) continue;
    const distinct = [...byDhash.entries()];
    distances: for (let i = 0; i < distinct.length; i++) {
      for (let j = i + 1; j < distinct.length; j++) {
        if (find(distinct[i][1]) === find(distinct[j][1])) continue;
        if (hamming(distinct[i][0], distinct[j][0]) <= SAME_SCREEN_DISTANCE) {
          union(distinct[i][1], distinct[j][1]);
          if (--components === 1) break distances;
        }
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let index = 0; index < captures.length; index++) {
    const root = find(index);
    const members = groups.get(root);
    if (members === undefined) groups.set(root, [index]);
    else members.push(index);
  }
  // Map iteration follows insertion, and each root is inserted at its first
  // (lowest) member, so groups come out ordered by first capture.
  return [...groups.values()];
}
