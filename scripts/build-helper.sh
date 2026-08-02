#!/usr/bin/env bash
# Builds the Swift helper and stages it at native/bin/macctl-helper.
#
# Default: universal binary (arm64 + x86_64), release configuration — this is what ships
# in the published npm package.
# --dev: current-arch-only debug-ish build, for fast local iteration.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
HELPER_DIR="${ROOT_DIR}/helper"
OUT_DIR="${ROOT_DIR}/native/bin"
OUT_BIN="${OUT_DIR}/macctl-helper"

DEV_MODE=false
for arg in "$@"; do
  case "$arg" in
    --dev) DEV_MODE=true ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--dev]" >&2
      exit 1
      ;;
  esac
done

cd "${HELPER_DIR}"

mkdir -p "${OUT_DIR}"

if [ "${DEV_MODE}" = true ]; then
  echo "==> Building macctl-helper (dev, current arch only)"
  swift build -c release
  BUILT_BIN="${HELPER_DIR}/.build/release/macctl-helper"
  if [ ! -f "${BUILT_BIN}" ]; then
    echo "error: expected build output at ${BUILT_BIN} but it does not exist" >&2
    exit 1
  fi
  cp "${BUILT_BIN}" "${OUT_BIN}"
else
  echo "==> Building macctl-helper (universal: arm64 + x86_64, release)"
  # Prefer SPM's built-in multi-arch flag, which produces a fat binary directly under
  # .build/apple/Products/Release/ — but that path shells out to XCBuild, which requires
  # a full Xcode.app install (not present with bare Command Line Tools). Fall back to
  # building each arch separately (plain `swift build`, no XCBuild dependency) and fusing
  # them with `lipo` ourselves, which works on CLT-only machines too.
  if swift build -c release --arch arm64 --arch x86_64 2>/tmp/macctl-helper-universal-build.log; then
    if [ -d "${HELPER_DIR}/.build/apple/Products/Release" ]; then
      BUILD_PRODUCTS_DIR="${HELPER_DIR}/.build/apple/Products/Release"
    else
      BUILD_PRODUCTS_DIR="${HELPER_DIR}/.build/release"
    fi
    BUILT_BIN="${BUILD_PRODUCTS_DIR}/macctl-helper"
    if [ ! -f "${BUILT_BIN}" ]; then
      echo "error: expected build output at ${BUILT_BIN} but it does not exist" >&2
      exit 1
    fi
    cp "${BUILT_BIN}" "${OUT_BIN}"
  else
    echo "SPM multi-arch build unavailable (likely missing XCBuild/full Xcode); falling back to per-arch build + lipo." >&2
    cat /tmp/macctl-helper-universal-build.log >&2 || true

    swift build -c release --arch arm64
    swift build -c release --arch x86_64
    ARM64_BIN="${HELPER_DIR}/.build/arm64-apple-macosx/release/macctl-helper"
    X86_64_BIN="${HELPER_DIR}/.build/x86_64-apple-macosx/release/macctl-helper"
    if [ ! -f "${ARM64_BIN}" ] || [ ! -f "${X86_64_BIN}" ]; then
      echo "error: per-arch build outputs missing (arm64: ${ARM64_BIN}, x86_64: ${X86_64_BIN})" >&2
      exit 1
    fi
    lipo -create -output "${OUT_BIN}" "${ARM64_BIN}" "${X86_64_BIN}"
  fi
fi

chmod +x "${OUT_BIN}"

echo "==> Codesigning"
if [ -n "${MACCTL_SIGN_ID:-}" ]; then
  codesign -s "${MACCTL_SIGN_ID}" --options runtime --force "${OUT_BIN}"
  echo "Signed with identity: ${MACCTL_SIGN_ID}"
else
  codesign -s - --force "${OUT_BIN}"
  echo "Signed ad-hoc (no MACCTL_SIGN_ID set)"
fi

echo "==> Done: ${OUT_BIN}"
lipo -archs "${OUT_BIN}" || true
