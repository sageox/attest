/**
 * Sessions on this machine, the `@sageox/attest/backends/host` entry point.
 * Nothing under `src/` outside this directory may import it (ADR-004 D1).
 */

export {
  type HostSession,
  type HostSessionProviderOptions,
  type PreparedHostSession,
  hostSessionProvider,
} from "./provider.js";
