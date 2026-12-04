/**
 * The CLI's own copy of facts the Shuru adapter also states: ADR-004 D1
 * forbids the core from importing an adapter.
 * `tests/cli/backend-wording.test.ts` asserts the two copies match.
 */

/** `/dev/kvm` is named because an ARM64 Linux container without it fails as an x86 host does. */
export const SHURU_PLATFORM_LIMIT = "Apple Silicon macOS or ARM64 Linux with `/dev/kvm`";

export const SHURU_INSTALL_COMMAND = "brew tap superhq-ai/tap && brew install shuru";

/** The only route on ARM64 Linux, where Homebrew publishes no build. */
export const SHURU_INSTALL_FALLBACK_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh";
