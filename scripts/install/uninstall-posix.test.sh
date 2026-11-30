#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Hermetic regression tests for the POSIX uninstaller. Every path is under a
# temporary root; Docker is replaced by a recorder and never contacts a daemon.

set -eu

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ix-uninstall-posix.XXXXXX")"
SCRIPT_DIR="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
UNINSTALLER="$SCRIPT_DIR/uninstall.sh"
FAKE_BIN="$ROOT/fake-bin"
mkdir -p "$FAKE_BIN"
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$*"; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }

cat > "$FAKE_BIN/docker" <<'DOCKER'
#!/bin/sh
printf '%s\n' "$*" >> "$IX_DOCKER_LOG"
[ "${IX_DOCKER_FAIL:-0}" = "1" ] && exit 42
exit 0
DOCKER
chmod +x "$FAKE_BIN/docker"

run_uninstaller() {
  home=$1
  ix_home=$2
  shift 2
  HOME="$home" IX_HOME="$ix_home" PATH="$FAKE_BIN:/usr/bin:/bin" \
    IX_DOCKER_LOG="$ROOT/docker.log" "$@" "$UNINSTALLER"
}

# Normal removal: only Ix payload is removed; user state and unrelated files
# survive, and the exact installer-owned PATH block is removed.
home="$ROOT/normal-home"
ix_home="$home/.ix"
mkdir -p "$home/.local/bin" "$home/.bashrc-dir" "$ix_home/cli" "$ix_home/backend"
cat > "$home/.local/bin/ix" <<SHIM
#!/bin/sh
exec "$ix_home/cli/ix" "\$@"
SHIM
printf 'cli payload\n' > "$ix_home/cli/ix"
printf 'compose\n' > "$ix_home/backend/docker-compose.yml"
printf 'user config\n' > "$ix_home/config.yaml"
printf 'workspace state\n' > "$ix_home/workspaces.json"
cat > "$home/.bashrc" <<'RC'
# user-owned path
export PATH="$HOME/custom:$PATH"
# Added by Ix installer
export PATH="$HOME/.local/bin:$PATH"
# user-owned footer
RC
cat > "$home/.zshrc" <<'RC'
# Added by Ix installer
export PATH="$HOME/.local/bin:$PATH"
# Added by Ix installer
export PATH="$HOME/.local/bin:$PATH"
RC
cat > "$home/.profile" <<'RC'
# Added by Ix installer
export PATH="$HOME/.local/bin:/opt/user-bin:$PATH"
RC
export IX_DOCKER_LOG="$ROOT/docker.log"
if ! run_uninstaller "$home" "$ix_home" env IX_KEEP_DATA=1; then fail 'normal uninstall exited non-zero'; fi
[ ! -e "$home/.local/bin/ix" ] || fail 'Ix launcher remains'
[ ! -e "$ix_home/cli" ] || fail 'Ix CLI payload remains'
[ ! -e "$ix_home/backend/docker-compose.yml" ] || fail 'compose file remains after successful stop'
[ -f "$ix_home/config.yaml" ] || fail 'user config was removed'
[ -f "$ix_home/workspaces.json" ] || fail 'workspace state was removed'
[ -d "$ix_home" ] || fail 'IX_HOME with user data was removed'
grep -Fq "export PATH=\"\$HOME/custom:\$PATH\"" "$home/.bashrc" || fail 'unrelated PATH entry was changed'
grep -Fq '# user-owned footer' "$home/.bashrc" || fail 'unrelated rc content was changed'
! grep -Fq '# Added by Ix installer' "$home/.bashrc" || fail 'Ix PATH block remains in bashrc'
! grep -Fq '# Added by Ix installer' "$home/.zshrc" || fail 'duplicate Ix PATH blocks remain in zshrc'
grep -Fq "export PATH=\"\$HOME/.local/bin:/opt/user-bin:\$PATH\"" "$home/.profile" || fail 'user-edited PATH line was removed'
grep -Fq 'down' "$ROOT/docker.log" || fail 'Docker down was not called'
! grep -Fq 'down -v' "$ROOT/docker.log" || fail 'IX_KEEP_DATA=1 removed volumes'
pass 'removes owned payload, preserves user data, and removes only exact PATH blocks'

# A file named ix in the user's bin directory is not necessarily the launcher
# installed by Ix. Preserve unrelated executables rather than deleting by name.
home="$ROOT/foreign-launcher-home"
ix_home="$home/.ix"
mkdir -p "$home/.local/bin" "$ix_home"
cat > "$home/.local/bin/ix" <<'FOREIGN'
#!/bin/sh
echo user-owned command
FOREIGN
chmod +x "$home/.local/bin/ix"
if ! run_uninstaller "$home" "$ix_home" env; then fail 'foreign-launcher uninstall exited non-zero'; fi
[ -f "$home/.local/bin/ix" ] || fail 'unrelated user launcher was removed'
grep -Fq 'user-owned command' "$home/.local/bin/ix" || fail 'unrelated user launcher was modified'
pass 'preserves an unrelated regular executable named ix'

# A symlink at the same conventional name is also not an Ix-owned launcher.
home="$ROOT/symlink-launcher-home"
ix_home="$home/.ix"
target="$ROOT/foreign-launcher-target"
mkdir -p "$home/.local/bin" "$ix_home"
printf 'protected target\n' > "$target"
ln -s "$target" "$home/.local/bin/ix"
if ! run_uninstaller "$home" "$ix_home" env; then fail 'symlink-launcher uninstall exited non-zero'; fi
[ -L "$home/.local/bin/ix" ] || fail 'unrelated launcher symlink was removed'
[ -f "$target" ] || fail 'unrelated launcher symlink target was modified'
pass 'preserves an unrelated launcher symlink and its target'

# The exact wrapper written by install.sh is removed, while its target is
# removed only as part of the owned CLI payload above.
home="$ROOT/managed-launcher-home"
ix_home="$home/.ix"
mkdir -p "$home/.local/bin" "$ix_home/cli"
cat > "$home/.local/bin/ix" <<SHIM
#!/bin/sh
exec "$ix_home/cli/ix" "\$@"
SHIM
chmod +x "$home/.local/bin/ix"
if ! run_uninstaller "$home" "$ix_home" env; then fail 'managed-launcher uninstall exited non-zero'; fi
[ ! -e "$home/.local/bin/ix" ] || fail 'Ix-managed launcher remains'
pass 'removes the exact installer-owned launcher wrapper'

# A managed launcher below a symlinked parent is outside the cleanup boundary.
# Do not read or unlink it through the link; report incomplete cleanup instead.
home="$ROOT/symlink-bin-home"
ix_home="$home/.ix"
external_bin="$ROOT/external-user-bin"
mkdir -p "$external_bin/bin" "$ix_home/cli" "$home"
ln -s "$external_bin" "$home/.local"
cat > "$external_bin/bin/ix" <<SHIM
#!/bin/sh
exec "$ix_home/cli/ix" "\$@"
SHIM
chmod +x "$external_bin/bin/ix"
if run_uninstaller "$home" "$ix_home" env; then fail 'symlinked launcher parent was reported as a complete uninstall'; fi
[ -L "$home/.local" ] || fail 'symlinked user bin directory was changed'
[ -f "$external_bin/bin/ix" ] || fail 'launcher under symlinked parent was removed'
pass 'refuses to inspect or remove a launcher through a symlinked parent'

# IX_KEEP_DATA=0 is the only path that requests volume deletion.
home="$ROOT/remove-data-home"
ix_home="$home/.ix"
mkdir -p "$ix_home/backend"
printf 'compose\n' > "$ix_home/backend/docker-compose.yml"
if ! run_uninstaller "$home" "$ix_home" env IX_KEEP_DATA=0; then fail 'remove-data uninstall exited non-zero'; fi
grep -Fq 'down -v' "$ROOT/docker.log" || fail 'IX_KEEP_DATA=0 did not request volume removal'
pass 'IX_KEEP_DATA=0 requests Docker volume removal'

# The installer creates a backend version stamp directly under IX_HOME. It is
# Ix-owned and should not strand an otherwise empty installation directory.
home="$ROOT/stamp-only-home"
ix_home="$home/.ix"
mkdir -p "$ix_home"
printf '1.2.3\n' > "$ix_home/.backend-version"
if ! run_uninstaller "$home" "$ix_home" env; then fail 'stamp-only uninstall exited non-zero'; fi
[ ! -e "$ix_home" ] || fail 'IX_HOME remained after removing its only Ix-owned stamp'
pass 'removes the installer-owned backend version stamp'

# Never follow IX_HOME itself when it is a symlink.
home="$ROOT/home-link-root"
target="$ROOT/external-ix-home"
mkdir -p "$home/.local/bin" "$target/cli" "$target/backend"
printf 'launcher\n' > "$home/.local/bin/ix"
printf 'protected\n' > "$target/cli/user-data"
printf 'compose\n' > "$target/backend/docker-compose.yml"
ln -s "$target" "$home/ix-link"
if run_uninstaller "$home" "$home/ix-link" env; then fail 'IX_HOME symlink was accepted'; fi
[ -L "$home/ix-link" ] || fail 'IX_HOME symlink was removed'
[ -f "$target/cli/user-data" ] || fail 'IX_HOME symlink target was modified'
[ -f "$home/.local/bin/ix" ] || fail 'uninstaller continued after refusing IX_HOME symlink'
pass 'refuses IX_HOME symlink without touching its target or launcher'

# A symlinked CLI directory is preserved, and its external target is untouched.
home="$ROOT/cli-link-home"
ix_home="$home/.ix"
target="$ROOT/external-cli"
mkdir -p "$ix_home" "$target"
printf 'protected\n' > "$target/user-data"
ln -s "$target" "$ix_home/cli"
if run_uninstaller "$home" "$ix_home" env; then fail 'CLI symlink should report partial removal'; fi
[ -L "$ix_home/cli" ] || fail 'CLI symlink was removed'
[ -f "$target/user-data" ] || fail 'CLI symlink target was modified'
pass 'preserves a symlinked CLI payload and its external target'

# A backend directory symlink must not be passed to Docker Compose.
home="$ROOT/backend-link-home"
ix_home="$home/.ix"
target="$ROOT/external-backend"
mkdir -p "$ix_home" "$target"
printf 'compose\n' > "$target/docker-compose.yml"
ln -s "$target" "$ix_home/backend"
rm -f "$ROOT/docker.log"
if run_uninstaller "$home" "$ix_home" env; then fail 'backend symlink should report partial removal'; fi
[ -L "$ix_home/backend" ] || fail 'backend symlink was removed'
[ -f "$target/docker-compose.yml" ] || fail 'backend target compose file was modified'
[ ! -f "$ROOT/docker.log" ] || fail 'Docker was invoked through backend symlink'
pass 'preserves a symlinked backend and never invokes Docker through it'

# A compose-file symlink must not be read by Docker or unlinked by cleanup.
home="$ROOT/compose-link-home"
ix_home="$home/.ix"
target="$ROOT/external-compose.yml"
mkdir -p "$ix_home/backend"
printf 'protected compose\n' > "$target"
ln -s "$target" "$ix_home/backend/docker-compose.yml"
rm -f "$ROOT/docker.log"
if run_uninstaller "$home" "$ix_home" env; then fail 'compose symlink should report partial removal'; fi
[ -L "$ix_home/backend/docker-compose.yml" ] || fail 'compose symlink was removed'
[ -f "$target" ] || fail 'compose symlink target was modified'
[ ! -f "$ROOT/docker.log" ] || fail 'Docker was invoked with symlinked compose file'
pass 'preserves a symlinked compose file and never passes it to Docker'

# A nested symlink inside the owned CLI tree may be unlinked, but its target is
# never traversed or deleted by recursive payload removal.
home="$ROOT/nested-link-home"
ix_home="$home/.ix"
target="$ROOT/external-nested-data"
mkdir -p "$ix_home/cli" "$target"
printf 'protected\n' > "$target/user-data"
ln -s "$target" "$ix_home/cli/linked-data"
if ! run_uninstaller "$home" "$ix_home" env; then fail 'nested-link uninstall exited non-zero'; fi
[ ! -e "$ix_home/cli" ] || fail 'CLI payload was not removed'
[ -f "$target/user-data" ] || fail 'nested symlink target was deleted'
pass 'removes owned CLI tree without traversing nested symlink targets'

# Failed Docker shutdown must retain the compose file for recovery and return
# a failure rather than claiming that the backend was removed.
home="$ROOT/docker-failure-home"
ix_home="$home/.ix"
mkdir -p "$ix_home/backend"
printf 'compose\n' > "$ix_home/backend/docker-compose.yml"
rm -f "$ROOT/docker.log"
if run_uninstaller "$home" "$ix_home" env IX_DOCKER_FAIL=1; then fail 'Docker failure was reported as success'; fi
[ -f "$ix_home/backend/docker-compose.yml" ] || fail 'compose file was deleted after Docker failure'
pass 'retains compose configuration and fails when Docker shutdown fails'

printf '\nPOSIX_UNINSTALL_TESTS=13/13\n'
