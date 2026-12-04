import { parse as parseYaml } from "yaml";

import { type RunSpecV2, parseRunSpecV2 } from "../contracts/run-spec.js";

export type { RunSpecV2 as RunSpec };

export class RunspecParseError extends Error {
  constructor(filePath: string, variant: string, reason: string) {
    super(`cannot parse runspec from ${filePath} (variant=${variant}): ${reason}`);
    this.name = "RunspecParseError";
  }
}

/**
 * Fence info string: `yaml runspec=<variant>`, with no extra attributes, so
 * other ` ```yaml ` blocks in the body do not collide. Exactly one fence per
 * variant must exist. Every failure raises a RunspecParseError.
 */
export function extractRunspec(source: string, variant: string, filePath = "<inline>"): RunSpecV2 {
  const fences = findRunspecFences(source, variant);
  if (fences.length === 0) {
    throw new RunspecParseError(
      filePath,
      variant,
      `no \`\`\`yaml runspec=${variant}\`\`\` fenced block found in source`,
    );
  }
  if (fences.length > 1) {
    throw new RunspecParseError(
      filePath,
      variant,
      `multiple (${fences.length}) \`\`\`yaml runspec=${variant}\`\`\` blocks found; expected exactly one per variant`,
    );
  }
  const fence = fences[0];
  if (!fence.closed) {
    // An unclosed fence may still parse as YAML; report the truncation here,
    // where it is easy to diagnose.
    throw new RunspecParseError(
      filePath,
      variant,
      `\`\`\`yaml runspec=${variant}\`\`\` fence opened at line ${fence.lineNo} was not closed before EOF`,
    );
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(fence.body);
  } catch (e) {
    throw new RunspecParseError(filePath, variant, `yaml parse: ${(e as Error).message}`);
  }
  try {
    return parseRunSpecV2(parsed);
  } catch (e) {
    throw new RunspecParseError(filePath, variant, `schema: ${(e as Error).message}`);
  }
}

// Fences are found by a line walk rather than one regex: L2 files contain other
// fenced blocks, and a `[\s\S]*?` body match would run across them.
interface DiscoveredFence {
  body: string;
  closed: boolean;
  lineNo: number;
}

function findRunspecFences(source: string, variant: string): DiscoveredFence[] {
  const fenceOpen = new RegExp(`^\\s*\`\`\`yaml\\s+runspec=${escapeRegex(variant)}\\s*$`);
  const fenceClose = /^\s*```\s*$/;
  // Any other fence opener, tracked so its body and closing line are not
  // mistaken for ours.
  const fenceOther = /^\s*```/;

  const lines = source.split(/\r?\n/);
  const out: DiscoveredFence[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (fenceOpen.test(line)) {
      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const inner = lines[j] ?? "";
        if (fenceClose.test(inner)) {
          closed = true;
          break;
        }
        bodyLines.push(inner);
        j += 1;
      }
      out.push({ body: bodyLines.join("\n"), closed, lineNo: i + 1 });
      i = j + 1;
      continue;
    }
    // Markdown fences do not nest: the first closing line ends the block.
    if (fenceOther.test(line)) {
      let j = i + 1;
      while (j < lines.length) {
        if (fenceClose.test(lines[j] ?? "")) break;
        j += 1;
      }
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
