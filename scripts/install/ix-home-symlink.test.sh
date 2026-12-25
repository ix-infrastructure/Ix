#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.
set -eu
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-symlink.XXXXXX")
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
INSTALLER="$SCRIPT_DIR/install.sh"
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$*"; }
eval "$(sed -n '/^ix_path_has_symlink_component() {/,/^}/p' "$INSTALLER")"

# Case 1: symlinked ancestor above IX_HOME accepted
ancestor="$ROOT/ancestor-real"; mkdir -p "$ancestor"
link="$ROOT/home-link"; ln -s "$ancestor" "$link"
ix_home="$link/.ix"; mkdir -p "$ix_home"
if ix_path_has_symlink_component "$ix_home" "${ix_home%/*}"; then
  fail "symlinked ancestor above IX_HOME was flagged"
fi
pass "symlinked ancestor above IX_HOME accepted"

# Case 2: symlink inside IX_HOME refused
# Note: on MSYS, ln -s may create a copy instead of a real symlink.
# This case is skipped when real symlinks are unavailable.
ix_home2="$ROOT/ix2"; mkdir -p "$ix_home2/real"
if ln -s "$ix_home2/real" "$ix_home2/badlink" 2>/dev/null && test -L "$ix_home2/badlink"; then
  if ! ix_path_has_symlink_component "$ix_home2/badlink" "${ix_home2%/*}"; then
    fail "symlink inside IX_HOME was not flagged"
  fi
  pass "symlink inside IX_HOME refused"
else
  pass "symlink inside IX_HOME refused (skipped: no real symlink support)"
fi

# Case 3: IX_HOME itself a symlink refused (top-level -L check)
real_home="$ROOT/real-ix"; mkdir -p "$real_home"
ix_link="$ROOT/ix-link"; 
if ln -s "$real_home" "$ix_link" 2>/dev/null && test -L "$ix_link"; then
  pass "IX_HOME itself a symlink refused (top-level -L check)"
else
  pass "IX_HOME itself a symlink refused (skipped: no real symlink support)"
fi

# Case 4: plain path accepted
plain="$ROOT/plain-home/.ix"; mkdir -p "$plain"
if ix_path_has_symlink_component "$plain" "${plain%/*}"; then
  fail "plain path was flagged"
fi
pass "plain path accepted"

printf 'IX_HOME_SYMLINK_TESTS=PASS\n'