/**
 * The CLI's own copy of facts the Shuru adapter also states: ADR-004 D1
 * forbids the core from importing an adapter.
 * `tests/cli/backend-wording.test.ts` asserts the two copies match.
 */

/** `/dev/kvm` is named because a Linux container without it fails as an unsupported host does. */
export const SHURU_PLATFORM_LIMIT =
  "Apple Silicon macOS, or ARM64 Linux or x86-64 Linux with `/dev/kvm`";

/**
 * Fully qualified on purpose: Homebrew 6+ refuses `brew install shuru` from an
 * untrusted tap, and a qualified install trusts only this formula
 * (https://docs.brew.sh/Tap-Trust). Older Homebrew accepts the same command.
 */
export const SHURU_INSTALL_COMMAND = "brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru";

/** The only route on Linux, where Homebrew publishes no build. */
export const SHURU_INSTALL_FALLBACK_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh";

/** The usual fix when this user cannot open `/dev/kvm`: most distributions give it to `kvm`. */
export const SHURU_KVM_GROUP_COMMAND = 'sudo usermod -aG kvm "$USER"';
