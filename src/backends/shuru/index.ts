/**
 * Shuru backend adapter, the `@sageox/attest/backends/shuru` entry point.
 * Nothing under `src/` outside this directory may import it (ADR-004 D1).
 */

export {
  ATTEST_BASE_CHECKPOINT,
  type ShuruProviderConfig,
  type ShuruSecretBinding,
} from "./config.js";
export { shuruProvider } from "./provider.js";

// `stageSession` and the runtime-tree helpers stay unexported: project material
// is exactly the core-resolved file list (ADR-004 D3), so the provider takes
// configuration and nothing that names a tree of session content.
