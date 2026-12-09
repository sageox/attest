#!/bin/sh
# Guest-side half of the attest-base recipe: runs INSIDE the Shuru VM, and the
# disk state it leaves behind becomes the `attest-base` checkpoint.
#
# The image carries exactly two things: Node, and a launchable Chromium. No
# product content (ADR-001 forbids product-specific defaults in a shipped
# artifact) and no second browser copy.
#
# Chromium lives in the ONE base image every session boots (ADR-006) rather
# than in an optional tier: one image, one provenance story, no tier
# machinery. It comes from Debian's `chromium` package because that package
# pulls its own dependency closure (no hand-maintained twenty-package list)
# and is a variant proven over months of daily runs on the same trixie
# aarch64 rootfs shuru ships. On an x86-64 host the guest is the x86_64 trixie
# rootfs, and the same package resolves for amd64.
#
# Node comes from the official tarball rather than NodeSource/apt because apt
# resolves a moving target at build time — the same recipe would produce a
# different image next month, and the archive has no arm64-safe way to pin a
# point release without also pinning a snapshot mirror.

set -eu

RECIPE_DIR="${1:-/attest-recipe}"
# shellcheck source=node-version.env
. "$RECIPE_DIR/node-version.env"

VERSION="$ATTEST_BASE_NODE_VERSION"
case "$(uname -m)" in
  aarch64) ARCH=linux-arm64; NODE_SHA256="$ATTEST_BASE_NODE_SHA256_ARM64" ;;
  x86_64) ARCH=linux-x64; NODE_SHA256="$ATTEST_BASE_NODE_SHA256_X64" ;;
  *)
    echo "attest-base: no Node tarball is pinned for guest architecture $(uname -m)" >&2
    exit 1
    ;;
esac
TARBALL="node-v${VERSION}-${ARCH}.tar.xz"
URL="https://nodejs.org/dist/v${VERSION}/${TARBALL}"

echo "attest-base: fetching ${URL}"
cd /tmp
curl -fsSL -o "$TARBALL" "$URL"

echo "attest-base: verifying sha256"
echo "${NODE_SHA256}  ${TARBALL}" | sha256sum -c -

# Unpacked under /usr/local so `node`/`npm` land on the default PATH without a
# profile edit — a checkpoint boots a bare command, not a login shell, so
# anything that depends on shell rc files would not be on PATH for tests.
echo "attest-base: installing to /usr/local"
tar -xJf "$TARBALL" -C /usr/local --strip-components=1 \
  --exclude=CHANGELOG.md --exclude=LICENSE --exclude=README.md

# The tarball is ~50 MB compressed and the checkpoint captures whatever is on
# disk, so leaving it in /tmp would inflate every boot for no benefit.
rm -f "$TARBALL"

# Chromium from Debian's archive. --no-install-recommends keeps the closure to
# what the browser actually needs; fonts-noto-color-emoji is added back by hand
# because without it emoji render as tofu in every screenshot.
#
# chromium-sandbox is deliberately NOT installed: it is a privileged setuid
# helper, and the disposable microVM is already the isolation boundary.
#
# Two consequences bind every launch of this browser, and both are properties of
# the shuru guest rather than of Chromium, so they cannot be fixed here:
#   * --no-sandbox --disable-setuid-sandbox — without chromium-sandbox present,
#     Chromium refuses to start at all.
#   * --disable-dev-shm-usage — the guest has NO /dev/shm (its /dev is a bare
#     devtmpfs with no tmpfs mounted under it), and Chromium aborts with SIGABRT
#     on "Unable to access(W_OK|X_OK) /dev/shm" without this flag. It redirects
#     shared memory to /tmp, which is already tmpfs in this guest, so the usual
#     disk-backed penalty of that flag does not apply. (Mounting a tmpfs on
#     /dev/shm at session start also works, but a mount cannot be baked into a
#     checkpoint, so it would be per-boot work for no gain.)
#
# The apt lists are removed afterwards for the same reason the Node tarball is:
# the checkpoint captures whatever is on disk, and every session pays for it.
echo "attest-base: installing chromium"
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends chromium fonts-noto-color-emoji
apt-get clean
rm -rf /var/lib/apt/lists/*

# Just the version field of `chromium --version` ("Chromium 150.0.7871.100 built
# on Debian GNU/Linux 13 (trixie)"): the trailing distro clause is the same on
# every image this recipe builds, so it carries no provenance, and a bare version
# matches ATTEST_BASE_NODE_VERSION's shape. An empty result is a failed build
# rather than an image that cannot say which browser it carries — `set -e` cannot
# see it, because the pipeline's status is the last stage's.
CHROMIUM_VERSION="$(chromium --version | awk '{print $2}')"
[ -n "$CHROMIUM_VERSION" ] || {
  echo "attest-base: chromium is installed but reported no version" >&2
  exit 1
}

# Provenance breadcrumb: a checkpoint carries no metadata of its own, so this
# file is the only way a running session (or a staleness check) can tell which
# recipe produced the image it booted from.
#
# ATTEST_BASE_REVISION is the load-bearing field. It is a digest of THIS RECIPE'S
# OWN BYTES, so any change to what the image contains changes it automatically —
# no version number for a human to forget to bump. The adapter pins the revision
# it ships and refuses a session whose image reports a different one, which is
# what stops a user layer built on a superseded base from silently running an
# outdated runtime.
#
# The two-level construction (per-file digest, then a digest of the listing) is
# mirrored exactly by computeAttestBaseRevision() in
# src/backends/shuru/base-image.ts. Keep the file list, the order, the single
# space, the trailing newline per line, and the 16-char truncation identical in
# both places: a divergence presents as permanent, inexplicable staleness.
REVISION=$(
  for f in node-version.env provision.sh; do
    printf '%s %s\n' "$f" "$(sha256sum "$RECIPE_DIR/$f" | cut -d' ' -f1)"
  done | sha256sum | cut -c1-16
)

# ATTEST_BASE_CHROMIUM_VERSION is descriptive, not load-bearing: apt resolves a
# moving target, so the exact build differs between two images the revision
# digest calls identical. It exists so a report, a diagnostic, or a bug triage
# can name the browser build that produced a screenshot. Never gate on it;
# gate on ATTEST_BASE_REVISION (ADR-006 rejects folding the resolved build into
# the digest: the host must be able to compute the expected revision from
# recipe bytes alone).
mkdir -p /etc/attest
cat > /etc/attest/base-release <<EOF
ATTEST_BASE_REVISION=${REVISION}
ATTEST_BASE_NODE_VERSION=${VERSION}
ATTEST_BASE_NODE_ARCH=${ARCH}
ATTEST_BASE_CHROMIUM_VERSION=${CHROMIUM_VERSION}
EOF

echo "attest-base: node $(node --version), npm $(npm --version), chromium ${CHROMIUM_VERSION}"
