#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Linux integration regression for nested mounts in the real POSIX uninstaller.
# It runs only in a private user/mount namespace and never targets a host install.

set -eu

SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
UNINSTALLER="$SCRIPT_DIR/uninstall.sh"

if [ "${1:-}" != "--inner" ]; then
  if command -v unshare >/dev/null 2>&1 && unshare -Urnm true >/dev/null 2>&1; then
    exec unshare -Urnm sh "$0" --inner
  fi
  echo "SKIP nested-mount uninstaller test: user/mount namespaces are unavailable"
  exit 0
fi

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-uninstall-mount.XXXXXX")
# macOS TMPDIR sits under /var -> /private/var; resolve the fixture root so the
# installer/uninstaller guard sees the physical path.
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
HOME_DIR="$ROOT/home"
IX_HOME="$HOME_DIR/.ix"
MOUNT_DIR="$IX_HOME/cli/mounted"
BIND_DIR="$IX_HOME/cli/bind-mounted"
BIND_MOUNTED=0
trap 'umount "$BIND_DIR" 2>/dev/null || true; umount "$MOUNT_DIR" 2>/dev/null || true; rm -rf "$ROOT"' EXIT HUP INT TERM

mount --make-rprivate / 2>/dev/null || {
  echo "SKIP nested-mount uninstaller test: cannot make namespace mounts private"
  exit 0
}

mkdir -p "$HOME_DIR/.local/bin" "$MOUNT_DIR" "$BIND_DIR" "$ROOT/bind-source"
chmod 700 "$IX_HOME"
printf '%s\n' 'Ix-Managed-CLI: https://github.com/ix-infrastructure/Ix' > "$IX_HOME/.cli-owner"
printf 'cli payload\n' > "$IX_HOME/cli/ix"
printf '#!/bin/sh\nexec "%s/ix" "$@"' "$IX_HOME/cli" > "$HOME_DIR/.local/bin/ix"
chmod 700 "$HOME_DIR/.local/bin/ix"

if ! mount -t tmpfs -o size=1m ix-uninstall-test "$MOUNT_DIR"; then
  echo "SKIP nested-mount uninstaller test: tmpfs mount is unavailable"
  exit 0
fi
printf 'preserve this mounted data\n' > "$MOUNT_DIR/sentinel"
if mount --bind "$ROOT/bind-source" "$BIND_DIR" 2>/dev/null; then
  BIND_MOUNTED=1
  printf 'preserve this same-device bind-mounted data\n' > "$ROOT/bind-source/sentinel"
  source_device=$(stat -c '%d' "$ROOT/bind-source")
  bind_device=$(stat -c '%d' "$BIND_DIR")
  [ "$source_device" = "$bind_device" ] || { echo "FAIL bind mount did not retain the source device ID" >&2; exit 1; }
else
  echo "NOTE same-device bind-mount subcase unavailable; tmpfs subcase remains active"
fi

if HOME="$HOME_DIR" IX_HOME="$IX_HOME" PATH=/usr/bin:/bin sh "$UNINSTALLER" > "$ROOT/uninstall.log" 2>&1; then
  cat "$ROOT/uninstall.log"
  echo "FAIL uninstaller accepted a nested mount" >&2
  exit 1
fi

[ -f "$MOUNT_DIR/sentinel" ] || { cat "$ROOT/uninstall.log"; echo "FAIL mounted sentinel was deleted" >&2; exit 1; }
if [ "$BIND_MOUNTED" = "1" ]; then
  [ -f "$ROOT/bind-source/sentinel" ] && [ -f "$BIND_DIR/sentinel" ] || { cat "$ROOT/uninstall.log"; echo "FAIL same-device bind-mounted sentinel was deleted" >&2; exit 1; }
fi
[ -f "$HOME_DIR/.local/bin/ix" ] || { cat "$ROOT/uninstall.log"; echo "FAIL launcher was removed before mount refusal" >&2; exit 1; }
[ -f "$IX_HOME/cli/ix" ] || { cat "$ROOT/uninstall.log"; echo "FAIL CLI payload was changed before mount refusal" >&2; exit 1; }
grep -Fq 'contains a mount boundary' "$ROOT/uninstall.log" || { cat "$ROOT/uninstall.log"; echo "FAIL expected mount-boundary refusal was not reported" >&2; exit 1; }

echo "PASS actual POSIX uninstaller refuses nested mounts without deleting mounted data or changing launchers"
