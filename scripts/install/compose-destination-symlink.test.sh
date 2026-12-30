#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# The backend and Compose paths must be rejected when any component is a link.

set -eu

SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
INSTALLER="$SCRIPT_DIR/install.sh"
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-compose-guard.XXXXXX")
# macOS TMPDIR sits under /var -> /private/var; resolve the fixture root so the
# installer guard sees the physical path.
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$1"; }

path_helper=$(sed -n '/^ix_path_has_symlink_component() {/,/^}/p' "$INSTALLER")
[ -n "$path_helper" ] || fail 'ix_path_has_symlink_component helper not found'
eval "$path_helper"

IX_HOME="$ROOT/home/.ix"
COMPOSE_DIR="$IX_HOME/backend"
COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
mkdir -p "$IX_HOME"
if ix_path_has_symlink_component "$COMPOSE_DIR" "${IX_HOME%/}" || ix_path_has_symlink_component "$COMPOSE_FILE" "${IX_HOME%/}"; then
  fail 'rejected ordinary Compose paths'
fi
pass 'accepts ordinary Compose paths'

mkdir -p "$ROOT/external"
printf 'user-owned compose data\n' > "$ROOT/external/docker-compose.yml"
ln -s "$ROOT/external" "$COMPOSE_DIR"
if ! ix_path_has_symlink_component "$COMPOSE_DIR" "${IX_HOME%/}"; then
  fail 'did not detect a symlinked Compose directory'
fi
[ "$(cat "$ROOT/external/docker-compose.yml")" = 'user-owned compose data' ] || fail 'changed external Compose data'
rm "$COMPOSE_DIR"
pass 'rejects a symlinked Compose directory'

mkdir -p "$COMPOSE_DIR"
rm -f "$COMPOSE_FILE"
ln -s "$ROOT/external/docker-compose.yml" "$COMPOSE_FILE"
if ! ix_path_has_symlink_component "$COMPOSE_FILE" "${IX_HOME%/}"; then
  fail 'did not detect a symlinked Compose file'
fi
[ "$(cat "$ROOT/external/docker-compose.yml")" = 'user-owned compose data' ] || fail 'changed the external Compose file'
rm "$COMPOSE_FILE"
pass 'rejects a symlinked Compose file'

rm -rf "$COMPOSE_DIR"
ln -s "$ROOT/external" "$ROOT/linked-home"
IX_HOME="$ROOT/linked-home/.ix"
COMPOSE_DIR="$IX_HOME/backend"
COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
if ix_path_has_symlink_component "$COMPOSE_DIR" "${IX_HOME%/}" || ix_path_has_symlink_component "$COMPOSE_FILE" "${IX_HOME%/}"; then
  fail 'rejected a symlinked ancestor above IX_HOME'
fi
pass 'allows a symlinked ancestor above IX_HOME'

mkdir -p "$IX_HOME"
ln -s "$ROOT/external" "$COMPOSE_DIR"
if ! ix_path_has_symlink_component "$COMPOSE_DIR" "${IX_HOME%/}"; then
  fail 'did not detect a symlink below IX_HOME'
fi
rm "$COMPOSE_DIR"
pass 'rejects a symlink below IX_HOME'

dir_guard=$(grep -n 'if ix_path_has_symlink_component "\$COMPOSE_DIR" "\${IX_HOME%/}"' "$INSTALLER" | head -1 | cut -d: -f1)
file_guard=$(grep -n 'if ix_path_has_symlink_component "\$COMPOSE_DIR/docker-compose.yml" "\${IX_HOME%/}"' "$INSTALLER" | head -1 | cut -d: -f1)
mkdir_line=$(grep -n 'mkdir -p "\$COMPOSE_DIR"' "$INSTALLER" | head -1 | cut -d: -f1)
[ -n "$dir_guard" ] && [ -n "$file_guard" ] && [ -n "$mkdir_line" ] || fail 'installer Compose guard or destination creation is missing'
[ "$dir_guard" -lt "$mkdir_line" ] && [ "$file_guard" -lt "$mkdir_line" ] || fail 'Compose destination checks do not precede creation'
pass 'installer checks Compose directory and file paths before creation or download'

printf '\nCOMPOSE_DESTINATION_TESTS=6/6\n'
