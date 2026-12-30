#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Item 1 (PR 1190 review): a 775 IX_HOME owned by the current user must be
# tightened (chmod go-w), not refused. World-writable or special-bit modes and
# foreign owners must still be refused.

set -eu

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ix-home-mode.XXXXXX")"
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
SCRIPT_DIR="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
INSTALLER="$SCRIPT_DIR/install.sh"
UNINSTALLER="$SCRIPT_DIR/uninstall.sh"
FAKE_BIN="$ROOT/fake-bin"
mkdir -p "$FAKE_BIN"
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$*"; }

cat > "$FAKE_BIN/docker" <<'DOCKER'
#!/bin/sh
printf '%s\n' "$*" >> "${IX_DOCKER_LOG:-/dev/null}"
exit 0
DOCKER
chmod +x "$FAKE_BIN/docker"
cat > "$FAKE_BIN/rg" <<'RG'
#!/bin/sh
exit 0
RG
chmod +x "$FAKE_BIN/rg"
cat > "$FAKE_BIN/node" <<'NODE'
#!/bin/sh
if [ "$1" = "-v" ]; then echo v22.0.0; fi
exit 0
NODE
chmod +x "$FAKE_BIN/node"

# 1) install.sh: 775 owned IX_HOME is tightened, not refused.
home="$ROOT/install-775-home"
ix_home="$home/.ix"
# An unowned cli directory stops the installer right after the mode check,
# so this test does not need the network or download a release.
mkdir -p "$ix_home/cli"
chmod 775 "$ix_home"
set +e
HOME="$home" IX_HOME="$ix_home" IX_VERSION=0.0.0-test IX_SKIP_BACKEND=1 PATH="$FAKE_BIN:/usr/bin:/bin" \
  sh "$INSTALLER" >"$ROOT/install-775.out" 2>&1
status=$?
set -e
if grep -Fq "must not be group/world writable" "$ROOT/install-775.out"; then
  fail "install.sh refused a 775 owned IX_HOME"
fi
if grep -Fq "must not be world-writable or have special mode bits" "$ROOT/install-775.out"; then
  # acceptable only if it also refused; but 775 has no world bit, so this is bad
  fail "install.sh treated 775 as world-writable/special"
fi
if grep -Fq "Tightened IX_HOME permissions" "$ROOT/install-775.out"; then
  pass "install.sh tightened a 775 owned IX_HOME"
else
  # On Windows/MSYS the POSIX stat branch is skipped; accept that case.
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) pass "install.sh skipped POSIX mode check on Windows shell (expected)" ;;
    *) fail "install.sh did not report tightening a 775 owned IX_HOME (status=$status)" ;;
  esac
fi
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) : ;;
  *)
    mode=$(stat -c '%a' "$ix_home" 2>/dev/null || stat -f '%Lp' "$ix_home" 2>/dev/null)
    case "$mode" in
      755|750|700) pass "install.sh left IX_HOME mode $mode (group/other write removed)" ;;
      *) fail "install.sh did not tighten IX_HOME mode (mode=$mode)" ;;
    esac
    ;;
esac

# 1b) install.sh: a setgid home (2755) must not make the installer refuse
# the IX_HOME it creates with an inherited setgid bit (2700).
home="$ROOT/install-setgid-home"
ix_home="$home/.ix"
mkdir -p "$home/.local/bin"
printf '#!/bin/sh\nexit 0\n' > "$home/.local/bin/ix"
chmod 2755 "$home"
set +e
HOME="$home" IX_HOME="$ix_home" IX_VERSION=0.0.0-test IX_SKIP_BACKEND=1 PATH="$FAKE_BIN:/usr/bin:/bin" \
  sh "$INSTALLER" >"$ROOT/install-setgid.out" 2>&1
status=$?
set -e
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) pass "setgid home check skipped on Windows shell (expected)" ;;
  *)
    if grep -Fq "world-writable or have special mode bits" "$ROOT/install-setgid.out"; then
      fail "install.sh refused an IX_HOME created under a setgid home"
    fi
    if grep -Fq "Cleared inherited setgid bit on IX_HOME" "$ROOT/install-setgid.out"; then
      pass "install.sh cleared inherited setgid bit on IX_HOME"
    else
      fail "install.sh did not clear inherited setgid bit on IX_HOME (status=$status)"
    fi
    mode=$(stat -c '%a' "$ix_home" 2>/dev/null || stat -f '%Lp' "$ix_home" 2>/dev/null)
    case "$mode" in
      700|750|755) pass "install.sh cleared setgid on new IX_HOME (mode $mode)" ;;
      *) fail "install.sh left setgid or unsafe mode on IX_HOME (mode=$mode)" ;;
    esac
    ;;
esac

# 2) uninstall.sh: 775 owned IX_HOME is tightened, not refused.
home="$ROOT/uninstall-775-home"
ix_home="$home/.ix"
mkdir -p "$ix_home/cli" "$home/.local/bin"
printf 'cli\n' > "$ix_home/cli/ix"
printf '#!/bin/sh\nexec "%s/cli/ix" "$@"\n' "$ix_home" > "$home/.local/bin/ix"
chmod 775 "$ix_home"
rm -f "$ROOT/docker.log"
set +e
HOME="$home" IX_HOME="$ix_home" PATH="$FAKE_BIN:/usr/bin:/bin" IX_DOCKER_LOG="$ROOT/docker.log" \
  sh "$UNINSTALLER" >"$ROOT/uninstall-775.out" 2>&1
status=$?
set -e
if grep -Fq "Refusing to uninstall from group/world-writable or special-mode IX_HOME" "$ROOT/uninstall-775.out"; then
  fail "uninstall.sh refused a 775 owned IX_HOME"
fi
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) pass "uninstall.sh skipped POSIX mode check on Windows shell (expected)" ;;
  *)
    if grep -Fq "Tightened IX_HOME permissions" "$ROOT/uninstall-775.out"; then
      pass "uninstall.sh tightened a 775 owned IX_HOME"
    else
      fail "uninstall.sh did not report tightening a 775 owned IX_HOME (status=$status)"
    fi
    mode=$(stat -c '%a' "$ix_home" 2>/dev/null || stat -f '%Lp' "$ix_home" 2>/dev/null || echo "gone")
    case "$mode" in
      755|750|700|gone) pass "uninstall.sh left IX_HOME mode $mode (safe)" ;;
      *) fail "uninstall.sh left unsafe IX_HOME mode $mode" ;;
    esac
    ;;
esac

# 3) install.sh: world-writable IX_HOME is still refused.
home="$ROOT/install-777-home"
ix_home="$home/.ix"
mkdir -p "$ix_home"
chmod 777 "$ix_home"
set +e
HOME="$home" IX_HOME="$ix_home" IX_VERSION=0.0.0-test IX_SKIP_BACKEND=1 PATH="$FAKE_BIN:/usr/bin:/bin" \
  sh "$INSTALLER" >"$ROOT/install-777.out" 2>&1
status=$?
set -e
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) pass "world-writable check skipped on Windows shell (expected)" ;;
  *)
    if [ "$status" -eq 0 ]; then fail "install.sh accepted a world-writable IX_HOME"; fi
    if grep -Fq "world-writable" "$ROOT/install-777.out"; then
      pass "install.sh refuses a world-writable IX_HOME"
    else
      fail "install.sh did not report world-writable refusal"
    fi
    ;;
esac

printf 'IX_HOME_MODE_775_TESTS=PASS\n'
