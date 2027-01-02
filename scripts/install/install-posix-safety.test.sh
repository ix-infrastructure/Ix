#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

set -eu

SCRIPT_DIR=$(CDPATH='' cd "$(dirname "$0")" && pwd)
INSTALLER="$SCRIPT_DIR/install.sh"
TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/ix-install-safety.XXXXXX")
# Resolve the fixture root so host symlinks such as macOS /var -> /private/var
# do not affect the boundary cases.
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

FAKE_BIN="$TMP/fake-bin"
mkdir -p "$FAKE_BIN" "$TMP/home" "$TMP/real"
cat > "$FAKE_BIN/node" <<'NODE'
#!/bin/sh
if [ "$1" = "-v" ]; then echo v22.0.0; fi
exit 0
NODE
cat > "$FAKE_BIN/rg" <<'RG'
#!/bin/sh
exit 0
RG
chmod +x "$FAKE_BIN/node" "$FAKE_BIN/rg"

# Run the installer until an existing unowned cli/ stops it after the IX_HOME
# preflight. This exercises the permission and symlink checks without network.
run_preflight() {
  name=$1
  ix_home=$2
  log="$TMP/$name.log"
  set +e
  HOME="$TMP/home" IX_HOME="$ix_home" IX_VERSION=0.0.0-test IX_SKIP_BACKEND=1 \
    PATH="$FAKE_BIN:/usr/bin:/bin" sh "$INSTALLER" >"$log" 2>&1
  status=$?
  set -e
}

# A symlinked ancestor above IX_HOME is allowed; only the final component is
# checked. The unowned cli/ stops the installer before any download.
ln -s "$TMP/real" "$TMP/ancestor-link"
mkdir -p "$TMP/real/.ix/cli"
chmod 700 "$TMP/real/.ix"
run_preflight ancestor-symlink "$TMP/ancestor-link/.ix"
if grep -Fq "symlinked or ambiguous IX_HOME" "$TMP/ancestor-symlink.log"; then
  cat "$TMP/ancestor-symlink.log" >&2
  fail "ancestor-symlink: symlinked parent was refused"
fi
if ! grep -Fq "Refusing to replace an existing CLI payload" "$TMP/ancestor-symlink.log"; then
  cat "$TMP/ancestor-symlink.log" >&2
  fail "ancestor-symlink: installer did not reach the existing CLI payload guard"
fi
printf 'PASS: ancestor-symlink allowed\n'

ln -s "$TMP/real" "$TMP/final-link"
run_case final-symlink "$TMP/final-link" "symlinked or ambiguous IX_HOME"

ln -s "$TMP/missing-target" "$TMP/dangling-link"
run_case dangling-symlink "$TMP/dangling-link" "symlinked or ambiguous IX_HOME"

printf 'not a directory\n' > "$TMP/not-directory"
run_case non-directory "$TMP/not-directory" "IX_HOME is not a directory"

# A group-writable IX_HOME owned by the current user is tightened, not refused.
home="$TMP/group-writable-home"
ix_home="$home/.ix"
mkdir -p "$ix_home/cli"
chmod 775 "$ix_home"
set +e
HOME="$home" IX_HOME="$ix_home" IX_VERSION=0.0.0-test IX_SKIP_BACKEND=1 \
  PATH="$FAKE_BIN:/usr/bin:/bin" sh "$INSTALLER" >"$TMP/group-writable.log" 2>&1
set -e
if grep -Fq "world-writable or have special mode bits" "$TMP/group-writable.log"; then
  cat "$TMP/group-writable.log" >&2
  fail "group-writable: installer refused a group-writable IX_HOME"
fi
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) : ;;
  *)
    grep -Fq "Tightened IX_HOME permissions" "$TMP/group-writable.log" || {
      cat "$TMP/group-writable.log" >&2
      fail "group-writable: installer did not report tightening"
    }
    mode=$(stat -c '%a' "$ix_home" 2>/dev/null || stat -f '%Lp' "$ix_home" 2>/dev/null || echo gone)
    case "$mode" in
      755|750|700) : ;;
      *) fail "group-writable: installer left unsafe IX_HOME mode $mode" ;;
    esac
    ;;
esac
printf 'PASS: group-writable tightened\n'

mkdir "$TMP/world-writable"
chmod 0777 "$TMP/world-writable"
run_case world-writable "$TMP/world-writable" "IX_HOME must not be world-writable or have special mode bits"

if [ "$(id -u)" -eq 0 ] && id nobody >/dev/null 2>&1; then
  mkdir "$TMP/foreign-owner"
  chown nobody "$TMP/foreign-owner"
  run_case foreign-owner "$TMP/foreign-owner" "IX_HOME must be owned by the current user"
fi

# Old Git Bash launchers (0.4.9-0.8.1) used an env-bash shim pointing at a
# version-nested Windows directory. Install.sh must accept that exact shape,
# keep accepting the current flat shape, and reject near-matches.
eval "$(sed -n '/^is_ix_launcher() {/,/^}/p' "$INSTALLER")"
has_symlink_parent() { return 1; }
INSTALL_DIR="$TMP/launcher-install"
PLATFORM=windows-amd64
mkdir -p "$TMP/launcher-bin"
check_installer_launcher() {
  desc=$1
  expected=$2
  first=$3
  body=$4
  printf '%s\n%s\n' "$first" "$body" > "$TMP/launcher-bin/ix"
  if is_ix_launcher "$TMP/launcher-bin/ix"; then actual=accept; else actual=reject; fi
  if [ "$actual" != "$expected" ]; then
    fail "launcher '$desc': expected $expected, got $actual"
  fi
  printf 'PASS: launcher %s %s\n' "$desc" "$actual"
}
check_installer_launcher 'env-bash 0.4.9' accept '#!/usr/bin/env bash' "exec node \"$INSTALL_DIR/ix-0.4.9-windows-amd64/cli/dist/cli/main.js\" \"\$@\""
check_installer_launcher 'env-bash 0.8.1' accept '#!/usr/bin/env bash' "exec node \"$INSTALL_DIR/ix-0.8.1-windows-amd64/cli/dist/cli/main.js\" \"\$@\""
check_installer_launcher 'current flat shim' accept '#!/bin/sh' "exec node \"$INSTALL_DIR/cli/dist/cli/main.js\" \"\$@\""
check_installer_launcher 'near-match ../ version' reject '#!/usr/bin/env bash' "exec node \"$INSTALL_DIR/ix-../windows-amd64/cli/dist/cli/main.js\" \"\$@\""
check_installer_launcher 'near-match extra line' reject '#!/usr/bin/env bash' "exec node \"$INSTALL_DIR/ix-0.8.1-windows-amd64/cli/dist/cli/main.js\" \"\$@\" --bad"

printf 'INSTALL_POSIX_SAFETY_TESTS=PASS\n'
