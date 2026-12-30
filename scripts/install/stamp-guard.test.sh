#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Version stamps must never write through symlinked paths or hardlinks.

set -eu

SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
INSTALLER="$SCRIPT_DIR/install.sh"
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-stamp-guard.XXXXXX")
# macOS TMPDIR sits under /var -> /private/var. The installer refuses any
# IX_HOME beneath a system symlink, so resolve the fixture root to the path the
# guard will actually see.
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
pass() { printf 'PASS: %s\n' "$1"; }

path_helper=$(sed -n '/^ix_path_has_symlink_component() {/,/^}/p' "$INSTALLER")
[ -n "$path_helper" ] || fail 'ix_path_has_symlink_component helper not found'
eval "$path_helper"
stamp_helper=$(sed -n '/^write_version_stamp() {/,/^}/p' "$INSTALLER")
[ -n "$stamp_helper" ] || fail 'write_version_stamp helper not found'
eval "$stamp_helper"

mkdir -p "$ROOT/ix-home" "$ROOT/external"
IX_HOME="$ROOT/ix-home"
external="$ROOT/external/keep.txt"
printf 'user-owned data\n' > "$external"

ln -s "$external" "$IX_HOME/.backend-version"
if write_version_stamp "$IX_HOME/.backend-version" '9.9.9'; then
  fail 'accepted a live symlink backend stamp'
fi
[ -L "$IX_HOME/.backend-version" ] || fail 'replaced the live symlink'
[ "$(cat "$external")" = 'user-owned data' ] || fail 'wrote through the live symlink'
pass 'rejects a live symlink destination without modifying its target'

rm "$IX_HOME/.backend-version"
ln -s "$ROOT/external/missing.txt" "$IX_HOME/.backend-version"
if write_version_stamp "$IX_HOME/.backend-version" '9.9.9'; then
  fail 'accepted a dangling symlink backend stamp'
fi
[ -L "$IX_HOME/.backend-version" ] || fail 'replaced the dangling symlink'
[ ! -e "$ROOT/external/missing.txt" ] || fail 'created a file through the dangling symlink'
pass 'rejects a dangling symlink destination'

# A symlinked parent inside the IX_HOME boundary is rejected.
ln -s "$ROOT/external" "$IX_HOME/linked-compass"
if write_version_stamp "$IX_HOME/linked-compass/.version" '9.9.9'; then
  fail 'accepted a symlinked parent below IX_HOME for the Compass stamp'
fi
[ ! -e "$ROOT/external/.version" ] || fail 'wrote through a symlinked parent below IX_HOME'
pass 'rejects a symlinked parent below IX_HOME for the Compass stamp'

# A host symlink above IX_HOME is allowed.
ln -s "$ROOT/ix-home" "$ROOT/ix-home-link"
IX_HOME="$ROOT/ix-home-link"
if ! write_version_stamp "$IX_HOME/.version-allowed" '9.9.9'; then
  fail 'rejected a symlinked ancestor above IX_HOME'
fi
IX_HOME="$ROOT/ix-home"
pass 'allows a symlinked ancestor above IX_HOME'

printf 'shared inode data\n' > "$ROOT/external/hardlink-target"
rm "$IX_HOME/.backend-version"
ln "$ROOT/external/hardlink-target" "$IX_HOME/.backend-version"
write_version_stamp "$IX_HOME/.backend-version" '9.9.9' || fail 'could not replace a regular hardlink stamp safely'
[ "$(cat "$ROOT/external/hardlink-target")" = 'shared inode data' ] || fail 'modified the external hardlink target'
[ "$(cat "$IX_HOME/.backend-version")" = '9.9.9' ] || fail 'did not write the new backend stamp'
pass 'replaces a hardlink stamp without modifying its other link'

# shellcheck disable=SC2016 # the single quotes are the point: match the literal installer source
grep -Fq 'write_version_stamp "$IX_HOME/.backend-version" "$BACKEND_VER"' "$INSTALLER" || fail 'backend stamp does not use the safe writer'
# shellcheck disable=SC2016 # the single quotes are the part of the installer line being matched
grep -Fq 'write_version_stamp "$IX_HOME/cli/compass/.version" "$VERSION+release"' "$INSTALLER" || fail 'Compass stamp does not use the safe writer'
pass 'both POSIX version stamps use the guarded writer'

printf '\nSTAMP_GUARD_TESTS=6/6\n'
