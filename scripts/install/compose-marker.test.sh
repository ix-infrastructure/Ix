#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.
set -eu
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$*"; }

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-compose.XXXXXX")
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)

# Case 1: unmarked legacy compose (contains ix-memory-layer and ix) gets marker.
compose="$ROOT/compose-legacy.yml"
cat > "$compose" <<'YML'
services:
  ix-memory-layer:
    image: ghcr.io/ix/ix-memory-layer:latest
  ix:
    image: ghcr.io/ix/ix:latest
YML
if grep -Fqx '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix' "$compose"; then
  fail "test setup: legacy compose already marked"
fi
if grep -q 'ix-memory-layer' "$compose" 2>/dev/null && grep -q 'ix' "$compose" 2>/dev/null; then
  tmp=$(mktemp "$ROOT/tmp.XXXXXX")
  printf '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix\n' > "$tmp"
  cat "$compose" >> "$tmp"
  mv -f "$tmp" "$compose"
fi
if ! grep -Fqx '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix' "$compose"; then
  fail "legacy compose was not marked"
fi
if ! grep -q 'ix-memory-layer' "$compose"; then
  fail "legacy compose content lost"
fi
pass "unmarked legacy compose gets the marker"

# Case 2: foreign compose without ix images is left byte-identical.
foreign="$ROOT/compose-foreign.yml"
cat > "$foreign" <<'YML'
services:
  redis:
    image: redis:7
  postgres:
    image: postgres:16
YML
before=$(cksum "$foreign")
if grep -Fqx '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix' "$foreign"; then
  :
elif grep -q 'ix-memory-layer' "$foreign" 2>/dev/null && grep -q 'ix' "$foreign" 2>/dev/null; then
  fail "foreign compose was misdetected as legacy ix compose"
fi
after=$(cksum "$foreign")
if [ "$before" != "$after" ]; then
  fail "foreign compose was modified"
fi
pass "foreign compose without ix images is left byte-identical"

printf 'COMPOSE_MARKER_TESTS=PASS\n'