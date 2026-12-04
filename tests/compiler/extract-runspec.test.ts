import { describe, expect, it } from "vitest";

import { RunspecParseError } from "../../src/compiler/index.js";
import { extractRunspec } from "../../src/index.js";

const VALID = `# Doc

Some prose, and an UNRELATED yaml block that must be ignored:

\`\`\`yaml
frontmatter: example
\`\`\`

## Contract

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: register-account
operations:
  - call:
      surface: web
      module: registration
      verb: submit
    body:
      name: $NAME
\`\`\`
`;

describe("extractRunspec", () => {
  it("extracts the runspec fence past an unrelated yaml block and parses v2", () => {
    const spec = extractRunspec(VALID, "primary", "business-actions/register-account.md");
    expect(spec.version).toBe(2);
    expect(spec.source).toEqual({ kind: "action", id: "register-account" });
    expect(spec.operations[0]?.call).toEqual({
      surface: "web",
      module: "registration",
      verb: "submit",
    });
  });

  it("throws naming the file + variant when no matching fence exists", () => {
    expect(() => extractRunspec(VALID, "verification", "x.md")).toThrow(RunspecParseError);
    expect(() => extractRunspec(VALID, "verification", "x.md")).toThrow(
      /no ```yaml runspec=verification/,
    );
  });

  it("throws on two fences for the same variant (silent-shadow guard)", () => {
    const dup = `${VALID}\n${VALID}`;
    expect(() => extractRunspec(dup, "primary", "x.md")).toThrow(/multiple \(2\)/);
  });

  it("throws naming the open line when the runspec fence never closes before EOF", () => {
    // YAML is permissive enough that the half-body could parse, so the
    // unclosed-fence guard must fire first.
    const unclosed = `# Doc

\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: truncated
operations:
  - call:
      surface: web
      module: registration
      verb: submit
`;
    expect(() => extractRunspec(unclosed, "primary", "x.md")).toThrow(RunspecParseError);
    expect(() => extractRunspec(unclosed, "primary", "x.md")).toThrow(/was not closed before EOF/);
  });

  it("throws a schema error when the fence body violates the RunSpec v2 contract", () => {
    const bad = `\`\`\`yaml runspec=primary
version: 2
source:
  kind: action
  id: bad
operations:
  - call:
      surface: web
      module: registration
      verb: $INJECTED
\`\`\`
`;
    expect(() => extractRunspec(bad, "primary", "x.md")).toThrow(/schema:/);
  });
});
