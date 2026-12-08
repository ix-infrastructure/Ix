#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

set -eu

SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
INSTALLER="$SCRIPT_DIR/install.sh"
TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-install-safety.XXXXXX")
# The installer deliberately refuses an IX_HOME beneath a system symlink
# (macOS /var -> /private/var, TMPDIR under /var/folders). Resolve the fixture
# root to its physical path so each case exercises the guard it names instead of
# the unrelated ancestor-symlink refusal.
TMP=$(CDPATH='' cd "$TMP_ROOT" && pwd -P)
trap 'rm -rf "$TMP_ROOT"' EXIT HUP INT TERM

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

run_case() {
  name=$1
  ix_home=$2
  expected=$3
  log="$TMP/$name.log"
  if HOME="$TMP/home" IX_HOME="$ix_home" IX_VERSION=0.14.0 IX_SKIP_BACKEND=1 sh "$INSTALLER" >"$log" 2>&1; then
    fail "$name: installer unexpectedly succeeded"
  fi
  if ! grep -F "$expected" "$log" >/dev/null 2>&1; then
    cat "$log" >&2
    fail "$name: expected fail-closed diagnostic '$expected'"
  fi
  printf 'PASS: %s\n' "$name"
}

mkdir -p "$TMP/home" "$TMP/real"

ln -s "$TMP/real" "$TMP/ancestor-link"
run_case ancestor-symlink "$TMP/ancestor-link/.ix" "symlinked or ambiguous IX_HOME"

ln -s "$TMP/real" "$TMP/final-link"
run_case final-symlink "$TMP/final-link" "symlinked or ambiguous IX_HOME"

ln -s "$TMP/missing-target" "$TMP/dangling-link"
run_case dangling-symlink "$TMP/dangling-link" "symlinked or ambiguous IX_HOME"

printf 'not a directory\n' > "$TMP/not-directory"
run_case non-directory "$TMP/not-directory" "IX_HOME is not a directory"

mkdir "$TMP/world-writable"
chmod 0777 "$TMP/world-writable"
run_case world-writable "$TMP/world-writable" "IX_HOME must not be group/world writable"

if [ "$(id -u)" -eq 0 ] && id nobody >/dev/null 2>&1; then
  mkdir "$TMP/foreign-owner"
  chown nobody "$TMP/foreign-owner"
  run_case foreign-owner "$TMP/foreign-owner" "IX_HOME must be owned by the current user"
fi

printf 'INSTALL_POSIX_SAFETY_TESTS=PASS\n'
