#!/usr/bin/env bash
# Host-side half of the attest-base recipe. Re-runnable: `--force` replaces an
# existing checkpoint, otherwise an existing attest-base is left alone so a
# rebuild during a test run cannot yank the image out from under it.
#
# ADR-004 D10: the ADAPTER owns getting the daemon's runtime into the session
# image. attest-base is that artifact — ours to build, ship and maintain, not
# an example users copy.
#
# Usage:
#   scripts/attest-base/build.sh [--force] [--name NAME]

set -euo pipefail

RECIPE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECKPOINT_NAME="attest-base"
FORCE=0

# Kept equal to DEFAULT_MEMORY_MB in src/backends/shuru/config.ts: the browser
# check below is only worth running under the budget real sessions boot with.
SESSION_MEMORY_MB=4096

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --name) CHECKPOINT_NAME="$2"; shift 2 ;;
    -h|--help) sed -n '1,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

command -v shuru >/dev/null 2>&1 || {
  # The hint is gated on OS, arch and (on Linux) /dev/kvm: Homebrew publishes no
  # Linux build and Shuru ships no Intel Mac build, so the wrong install line
  # installs a binary that cannot boot this image.
  host_os="$(uname -s)"
  host_desc="$host_os $(uname -m)"
  install_hint=""
  case "$host_desc" in
    "Darwin arm64")
      install_hint="brew tap superhq-ai/tap && brew install superhq-ai/tap/shuru"
      ;;
    "Linux aarch64" | "Linux arm64" | "Linux x86_64")
      # The microVM boots through KVM, so a container or nested guest with no
      # /dev/kvm cannot run this image either.
      if [ -e /dev/kvm ]; then
        install_hint="curl -fsSL https://raw.githubusercontent.com/superhq-ai/shuru/main/install.sh | sh"
      else
        host_desc="$host_desc without /dev/kvm"
      fi
      ;;
  esac
  if [ -z "$install_hint" ]; then
    echo "shuru does not run on $host_desc: attest-base needs Apple Silicon macOS, or ARM64 or x86-64 Linux with /dev/kvm." >&2
    echo "Build the image on one of those hosts, or register a session backend of your own (the platform limit is the adapter's, not Attest's)." >&2
    exit 1
  fi
  echo "shuru is not on PATH. Install it first ($install_hint)." >&2
  exit 1
}

# shuru rejects any --mount whose source is outside the CWD it was invoked from
# ("Only paths within CWD can be mounted"), so the build runs from the repo root
# wherever it was called from.
cd "$RECIPE_DIR/../.."

checkpoint_exists() {
  shuru checkpoint list | awk 'NR>1 {print $1}' | grep -qx "$1"
}

# --allow-net plus the --allow-host entries cover exactly the recipe's fetches:
# the Node tarball and apt's Chromium. The checkpoint carries no network grant
# of its own; sessions booted from it get only the allowlist the adapter passes
# (ADR-004 D6).
#
# The Debian archive is plain HTTP. On shuru 0.6.3 an armed --allow-host
# allowlist does not block plain-HTTP apt traffic to a listed host.
#
# No --disk-size: on shuru 0.6.3 it sizes the rootfs on a fresh boot only, and
# `run --from <checkpoint>` ignores it. The default 4096 MB here is therefore
# every session's disk, and no adapter option can raise it later. The browser
# image uses about 1.1 GB of it.
#
# The recipe directory is mounted read-only: a writable host mount would give
# the build write access to the developer's filesystem (ADR-004 D9).
build_checkpoint() {
  echo "building checkpoint '$1' (this downloads Node and Chromium inside the VM)"
  time shuru checkpoint create "$1" \
    --allow-net \
    --allow-host nodejs.org \
    --allow-host deb.debian.org \
    --allow-host security.debian.org \
    --mount "${RECIPE_DIR}:/attest-recipe:ro" \
    -- sh /attest-recipe/provision.sh /attest-recipe
}

# Acceptance is booting the image and getting Node and a launchable Chromium
# back, not "saved". --dump-dom is the cheapest proof that the browser starts,
# renders and exits.
#
# Every launch arg is required in this guest:
#
#   --no-sandbox --disable-setuid-sandbox  chromium-sandbox is not installed
#                                          (see provision.sh), and Chromium
#                                          refuses to start without these.
#   --disable-dev-shm-usage                the guest has no /dev/shm, and
#                                          Chromium aborts (SIGABRT, exit 134)
#                                          without it. Shared memory goes to
#                                          /tmp, which is tmpfs here.
verify_checkpoint() {
  echo "verifying checkpoint '$1' boots and reports Node:"
  shuru run --from "$1" -- node --version
  shuru run --from "$1" -- cat /etc/attest/base-release
  echo "verifying Chromium launches headless:"
  # Captured, not piped into `grep -q`: under `pipefail` a grep that exits on
  # its first match can SIGPIPE the producer and report a working browser as a
  # broken one.
  #
  # Stderr is shown only on failure: a healthy headless start in this guest
  # still emits ~30 D-Bus `ERROR:` lines, because the VM has no system bus.
  local dom stderr_file
  # mktemp, not a predictable $$-suffixed name: the redirect below would follow
  # a pre-planted symlink in a shared /tmp.
  stderr_file=$(mktemp "${TMPDIR:-/tmp}/attest-base-verify.XXXXXX")
  dom=$(shuru run --from "$1" --memory "$SESSION_MEMORY_MB" -- \
    chromium --headless=new --no-sandbox --disable-setuid-sandbox \
    --disable-dev-shm-usage --dump-dom about:blank 2>"$stderr_file")
  case "$dom" in
    *"<html"*)
      rm -f "$stderr_file"
      echo "  rendered a DOM under --headless=new"
      ;;
    *)
      echo "chromium did not produce a DOM in '$1'; its stderr follows" >&2
      cat "$stderr_file" >&2
      rm -f "$stderr_file"
      return 1
      ;;
  esac
}

# Leaves NAME present only if it built and boots. `shuru checkpoint create`
# saves the guest's disk even when provisioning exits nonzero, so a failed build
# would otherwise leave a broken image that the next no-force run reports as
# "already exists".
build_and_verify() {
  if build_checkpoint "$1" && { echo; verify_checkpoint "$1"; }; then
    return 0
  fi
  if checkpoint_exists "$1"; then
    echo "build of '$1' failed; removing the partial checkpoint" >&2
    shuru checkpoint delete "$1" >/dev/null
  fi
  return 1
}

if ! checkpoint_exists "$CHECKPOINT_NAME"; then
  build_and_verify "$CHECKPOINT_NAME"
  shuru checkpoint list
  exit 0
fi

if [ "$FORCE" -eq 0 ]; then
  echo "checkpoint '$CHECKPOINT_NAME' already exists; pass --force to rebuild." >&2
  exit 0
fi

# --force must not leave the machine with no attest-base: a failure after
# deleting first (a nodejs.org outage, a bad checksum bump) would cost the
# working image and degrade the tier-1 suite to a skip. So the replacement is
# built and booted under a staging name, and the working image is deleted only
# once that verifies.
#
# shuru has no checkpoint rename, and a checkpoint layered `--from` another
# warns on every boot once its parent is deleted, so promotion is a second full
# build from the same pinned recipe (~226 s measured with Chromium) rather than
# a relayer.
STAGING_NAME="${CHECKPOINT_NAME}-staging-$$"

build_and_verify "$STAGING_NAME"

echo
echo "replacement verified; removing existing checkpoint '$CHECKPOINT_NAME'"
shuru checkpoint delete "$CHECKPOINT_NAME"

if ! build_and_verify "$CHECKPOINT_NAME"; then
  # The delete above has already happened and build_and_verify removed the
  # partial, so without a restore the machine has no attest-base at all.
  #
  # The restore is a copy-on-write layer on the verified staging image: no
  # second download, no recipe re-run. The parent is kept, because a layer whose
  # parent was deleted warns on every boot. This is a recovery state: the
  # operator re-runs --force once the cause is fixed to get a flat image back.
  echo >&2
  echo "promotion build of '$CHECKPOINT_NAME' failed; restoring it from the verified '$STAGING_NAME'" >&2
  # Create and verify are separate on purpose: joined with `&&`, a created but
  # unverified restore would fall through to the no-checkpoint message and stay
  # in place, and the next plain run would trust it. An unverified restore is
  # deleted instead.
  if shuru checkpoint create "$CHECKPOINT_NAME" --from "$STAGING_NAME" -- true >/dev/null; then
    if verify_checkpoint "$CHECKPOINT_NAME"; then
      echo "'$CHECKPOINT_NAME' is restored as a layer on '$STAGING_NAME' (kept on purpose: deleting a layer's parent makes every boot warn)." >&2
      echo "re-run 'scripts/attest-base/build.sh --force' once the build failure is fixed to get a flat image and drop '$STAGING_NAME'." >&2
      exit 1
    fi
    echo "the restored '$CHECKPOINT_NAME' did NOT verify; deleting it rather than leaving an unverified image a later run would trust." >&2
    shuru checkpoint delete "$CHECKPOINT_NAME" >/dev/null 2>&1 ||
      echo "could not delete the unverified '$CHECKPOINT_NAME' — delete it by hand with 'shuru checkpoint delete $CHECKPOINT_NAME' before the next run." >&2
  fi
  echo "this machine now has no '$CHECKPOINT_NAME'." >&2
  echo "the verified replacement is preserved as '$STAGING_NAME'; re-run 'scripts/attest-base/build.sh --force' to rebuild, then delete it with 'shuru checkpoint delete $STAGING_NAME'." >&2
  exit 1
fi

shuru checkpoint delete "$STAGING_NAME" >/dev/null
shuru checkpoint list
