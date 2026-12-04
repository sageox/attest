import type { VerbContext } from "@sageox/attest";

export const verbs = {
  async open(_ctx: VerbContext): Promise<{ opened: boolean }> {
    return { opened: true };
  },
};
