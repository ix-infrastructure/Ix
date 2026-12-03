#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Failure-injection test: a downloadable archive with an intentionally wrong
# published checksum must be rejected before extraction or installation.
# All files and HOME/IX_HOME paths are isolated under a temporary directory.

set -eu

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ix-checksum-failure.XXXXXX")"
# macOS TMPDIR sits under /var -> /private/var; resolve the fixture root so the
# installer guard sees the physical path.
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
SCRIPT_DIR="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
INSTALLER="$SCRIPT_DIR/install.sh"
FAKE_BIN="$ROOT/fake-bin"
HOME_DIR="$ROOT/home with spaces"
IX_HOME_DIR="$ROOT/ix home with spaces"
INSTALLER_TMP="$ROOT/installer-tmp"
mkdir -p "$FAKE_BIN" "$HOME_DIR" "$INSTALLER_TMP"
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

cat > "$FAKE_BIN/curl" <<'CURL'
#!/bin/sh
output=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o)
      output=$2
      shift 2
      ;;
    -* )
      shift
      ;;
    * )
      url=$1
      shift
      ;;
  esac
done
if [ -n "$output" ]; then
  # install.sh rejects tiny downloads before checksum validation.
  dd if=/dev/zero of="$output" bs=1024 count=128 2>/dev/null
else
  # A syntactically valid but deliberately incorrect SHA-256 digest.
  printf '%064d  %s\n' 0 "${url%.sha256}"
fi
CURL
chmod +x "$FAKE_BIN/curl"

# Keep the prerequisite check hermetic and deterministic. This fixture fails
# at checksum verification, so it must never try to install a host Node runtime.
cat > "$FAKE_BIN/node" <<'NODE'
#!/bin/sh
if [ "$#" -eq 1 ] && { [ "$1" = "-v" ] || [ "$1" = "--version" ]; }; then
  echo "v22.22.3"
  exit 0
fi
exit 1
NODE
chmod +x "$FAKE_BIN/node"

# The installer may offer to install optional ripgrep. Keep this fixture
# hermetic: never invoke the host's sudo/apt, even when the test runner has a
# terminal and sudo could prompt for credentials.
cat > "$FAKE_BIN/sudo" <<'SUDO'
#!/bin/sh
exit 1
SUDO
chmod +x "$FAKE_BIN/sudo"

set +e
output=$(HOME="$HOME_DIR" IX_HOME="$IX_HOME_DIR" IX_VERSION=0.0.0 IX_SKIP_BACKEND=1 \
  TMPDIR="$INSTALLER_TMP" PATH="$FAKE_BIN:$PATH" sh "$INSTALLER" 2>&1)
status=$?
set -e

if [ "$status" -eq 0 ]; then
  printf 'FAIL installer accepted an archive with an incorrect checksum\n%s\n' "$output" >&2
  exit 1
fi
printf '%s' "$output" | grep -Fq 'Checksum mismatch' || {
  printf 'FAIL installer failed for a reason other than checksum mismatch\n%s\n' "$output" >&2
  exit 1
}
[ ! -e "$IX_HOME_DIR/cli" ] || {
  echo 'FAIL CLI payload was extracted despite checksum mismatch' >&2
  exit 1
}
[ ! -e "$HOME_DIR/.local/bin/ix" ] || {
  echo 'FAIL external launcher was installed despite checksum mismatch' >&2
  exit 1
}
if find "$IX_HOME_DIR" -maxdepth 1 -name '.cli-staging-*' -print -quit 2>/dev/null | grep -q .; then
  echo 'FAIL CLI staging directory remained after checksum mismatch' >&2
  exit 1
fi
if find "$INSTALLER_TMP" -mindepth 1 -print -quit 2>/dev/null | grep -q .; then
  echo 'FAIL temporary download directory remained after checksum mismatch' >&2
  exit 1
fi

echo 'PASS incorrect checksum is rejected before extraction or installation'
echo 'CHECKSUM_FAILURE_FIXTURE=1/1'
