#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Ix — Uninstaller
#
# Removes everything installed by the Ix installer:
#   1. ix CLI
#   2. Backend Docker containers + volumes (optional)
#
# Usage:
#   curl -fsSL https://ix-infra.com/uninstall.sh | sh
#
# Options (env vars):
#   IX_KEEP_DATA=1    Keep ArangoDB data volume (default: remove everything)

set -eu

IX_HOME="${IX_HOME:-$HOME/.ix}"
CLI_DIR="$IX_HOME/cli"
CLI_OWNER_FILE="$IX_HOME/.ix-owner"
CLI_OWNER_MARKER='Ix-Managed-CLI: https://github.com/ix-infrastructure/Ix'
COMPOSE_DIR="$IX_HOME/backend"
COMPOSE_FILE="$COMPOSE_DIR/docker-compose.yml"
INSTALL_DIR="$IX_HOME/cli"
FAILED=0

info() { printf "  \033[32m[ok]\033[0m %s\n" "$*"; }
warn() { printf "  \033[33m[!!]\033[0m %s\n" "$*"; }

# The installer writes a two-line shim that points at this IX_HOME's release
# launcher. Match its content before removing a conventional `ix` path: the
# name alone does not establish ownership (it may be a user's own executable or
# a symlink managed by another package).
is_ix_launcher() {
  has_symlink_parent "$1" && return 1
  [ -f "$1" ] && [ ! -L "$1" ] || return 1
  actual=$(cat "$1") || return 1
  first=$(printf '%s\n' "$actual" | sed -n '1p')
  case "$first" in
    '#!/bin/sh'|'#!/usr/bin/env bash') ;;
    *) return 1 ;;
  esac
  [ "$(printf '%s\n' "$actual" | wc -l | tr -d ' ')" -eq 2 ] || return 1
  body=$(printf '%s\n' "$actual" | sed -n '2p')
  case "$body" in
    "exec \"$INSTALL_DIR/ix\" \"\$@\"") return 0 ;;
  esac
  js_target="$INSTALL_DIR/cli/dist/cli/main.js"
  case "$body" in
    "exec node \"$js_target\" \"\$@\"") return 0 ;;
  esac
  if command -v cygpath >/dev/null 2>&1; then
    js_msys=$(cygpath -u "$js_target" 2>/dev/null) || js_msys=
    if [ -n "$js_msys" ]; then
      case "$body" in
        "exec node \"$js_msys\" \"\$@\"") return 0 ;;
      esac
    fi
  fi
  # Git Bash installers 0.4.9 through 0.8.1 pointed at a version-nested
  # directory. Accept that exact shape, with a version-only middle component.
  legacy_prefix="exec node \"$INSTALL_DIR/ix-"
  legacy_suffix="-windows-amd64/cli/dist/cli/main.js\" \"\$@\""
  case "$body" in
    "$legacy_prefix"*"$legacy_suffix")
      legacy_version=${body#"$legacy_prefix"}
      legacy_version=${legacy_version%"$legacy_suffix"}
      case "$legacy_version" in
        ''|*[!0-9A-Za-z.+-]*) ;;
        [0-9]*) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# Check every parent directory without resolving the path. Reading or removing
# a file below a symlinked bin directory would mutate an external target.
has_symlink_parent() {
  path_dir=${1%/*}
  [ "$path_dir" != "$1" ] || return 1
  boundary=${2-}
  # Allow host symlinks above HOME or IX_HOME (for example /home -> /data/home).
  if [ -z "$boundary" ]; then
    case "$path_dir" in
      "$HOME"|"$HOME"/*) boundary=$HOME ;;
      "$IX_HOME"|"$IX_HOME"/*) boundary=$IX_HOME ;;
    esac
  fi
  has_symlink_component "$path_dir" "$boundary"
}

# Reject any symlink/reparse-like path component in the IX_HOME path, not only
# the final directory. A path such as /home/user/link/.ix otherwise follows
# the link and makes every cleanup operation target an external tree. Parent
# references are rejected too: they make lexical component checks ambiguous.
has_symlink_component() {
  path=$1
  boundary=${2-}
  case "$path" in
    ..|../*|*/..|*/../*) return 0 ;;
  esac
  case "$path" in
    /*) current="/"; rest=${path#/} ;;
    *) current="."; rest=$path ;;
  esac
  boundary_real=""
  if [ -n "$boundary" ]; then
    if command -v realpath >/dev/null 2>&1; then
      boundary_real=$(realpath "$boundary" 2>/dev/null || printf '%s' "$boundary")
    elif command -v readlink >/dev/null 2>&1; then
      boundary_real=$(readlink -f "$boundary" 2>/dev/null || printf '%s' "$boundary")
    else
      boundary_real=$boundary
    fi
  fi
  while [ -n "$rest" ]; do
    component=${rest%%/*}
    if [ "$rest" = "$component" ]; then rest=""; else rest=${rest#*/}; fi
    [ -n "$component" ] || continue
    [ "$component" = "." ] && continue
    if [ "$current" = "/" ]; then current="/$component"; else current="${current%/}/$component"; fi
    if [ -n "$boundary_real" ]; then
      case "$current" in
        "$boundary_real"|"$boundary_real"/*) ;;
        "$boundary"|"$boundary"/*) ;;
        *) continue ;;
      esac
      if [ "$current" = "$boundary_real" ] || [ "$current" = "$boundary" ]; then
        continue
      fi
    fi
    [ -L "$current" ] && return 0
  done
  return 1
}

# Snapshot the platform mount table. Linux mountinfo includes mount IDs, so it
# detects bind mounts even when they share the parent filesystem's device ID.
# macOS has no `mount -p` (measured: illegal option -- p on macOS 15); its
# default table lists `device on mount-point (type, options)`.
mount_snapshot() {
  case "$(uname -s)" in
    Linux) [ -r /proc/self/mountinfo ] && cat /proc/self/mountinfo ;;
    Darwin) command -v mount >/dev/null 2>&1 && mount ;;
    *) return 1 ;;
  esac
}

# Parse one mount table snapshot. The same parser is applied to both snapshots
# so the guard cannot accidentally accept a format change between reads.
parse_mount_snapshot() {
  MOUNT_FORMAT=$1 MOUNT_TARGET=$2 awk '
    function decode(s, out, i, c, e, code) {
      out = ""
      for (i = 1; i <= length(s);) {
        c = substr(s, i, 1)
        if (c != sprintf("%c", 92)) { out = out c; i++; continue }
        e = substr(s, i + 1, 3)
        if (length(e) != 3 || e !~ /^[0-7][0-7][0-7]$/ ||
            (e != "040" && e != "011" && e != "012" && e != "134")) {
          bad = 1
          return ""
        }
        code = substr(e, 1, 1) * 64 + substr(e, 2, 1) * 8 + substr(e, 3, 1)
        out = out sprintf("%c", code)
        i += 4
      }
      return out
    }
    function beneath(path, root) {
      if (path == root) return 1
      if (root == "/") return substr(path, 1, 1) == "/"
      return substr(path, 1, length(root) + 1) == root "/"
    }
    BEGIN {
      target = ENVIRON["MOUNT_TARGET"]
      format = ENVIRON["MOUNT_FORMAT"]
      if (target == "" || substr(target, 1, 1) != "/") bad = 1
    }
    {
      line = $0
      sub(/^[[:space:]]+/, "", line)
      sub(/[[:space:]]+$/, "", line)
      if (line == "" || (format == "fstab" && line ~ /^#/)) next
      records++
      if (format == "linux") {
        separator = index(line, " - ")
        if (!separator) { bad = 1; next }
        before = split(substr(line, 1, separator - 1), left, /[[:space:]]+/)
        after = split(substr(line, separator + 3), right, /[[:space:]]+/)
        if (before < 6 || after < 3 || left[1] !~ /^[0-9]+$/ ||
            left[2] !~ /^[0-9]+$/ || left[3] !~ /^[0-9]+:[0-9]+$/) {
          bad = 1
          next
        }
        raw = left[5]
      } else if (format == "darwin") {
        separator = index(line, " on ")
        if (!separator) { bad = 1; next }
        rest = substr(line, separator + 4)
        opening = index(rest, " (")
        if (!opening) { bad = 1; next }
        raw = substr(rest, 1, opening - 1)
      } else if (format == "fstab") {
        count = split(line, fields, /[[:space:]]+/)
        if (count != 6) { bad = 1; next }
        raw = fields[2]
      } else { bad = 1; next }
      mount_path = decode(raw)
      if (bad || substr(mount_path, 1, 1) != "/") { bad = 1; next }
      if (beneath(mount_path, target)) found = 1
    }
    END {
      if (bad || records == 0) exit 2
      if (found) exit 1
      exit 0
    }
  '
}

# Refuse recursive cleanup if CLI_DIR itself or any descendant is a mount.
# Decode the kernel/fstab octal escapes before comparing path components. Read
# the table twice and require an identical snapshot to reduce (not eliminate)
# the check-to-delete race. Any unsupported OS, missing tool, malformed record,
# unreadable table or changing snapshot fails closed.
assert_no_nested_mounts() {
  target=$1
  os=$(uname -s) || return 1
  command -v awk >/dev/null 2>&1 || return 1
  case "$os" in
    Linux) format=linux ;;
    Darwin) format=darwin ;;
    MINGW*|MSYS*|CYGWIN*) return 0 ;;
    *) return 1 ;;
  esac

  first=$(mount_snapshot) || return 1
  [ -n "$first" ] || return 1
  if ! printf '%s\n' "$first" | parse_mount_snapshot "$format" "$target"; then return 1; fi

  second=$(mount_snapshot) || return 1
  [ "$first" = "$second" ] || return 1
  printf '%s\n' "$second" | parse_mount_snapshot "$format" "$target" || return 1
}

# IX_HOME is the ownership boundary for every payload path below. Refuse a
# symlink (including a dangling one) before touching the launcher or backend:
# otherwise a caller-provided IX_HOME could redirect cleanup into user data.
if [ -L "$IX_HOME" ]; then
  warn "Refusing to uninstall through a symlinked or ambiguous IX_HOME path: $IX_HOME"
  exit 1
fi
if [ -e "$IX_HOME" ] && [ ! -d "$IX_HOME" ]; then
  warn "Refusing to uninstall: IX_HOME is not a directory: $IX_HOME"
  exit 1
fi
if [ -d "$IX_HOME" ]; then
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      # NTFS ACLs are checked by uninstall.ps1; POSIX stat bits are not an
      # authoritative ownership/permission view on these shells.
      ;;
    *)
      if ! command -v id >/dev/null 2>&1 || ! command -v stat >/dev/null 2>&1; then
        warn "Cannot verify IX_HOME ownership and permissions without id and stat."
        exit 1
      fi
      IX_CURRENT_UID=$(id -u) || exit 1
      if IX_HOME_OWNER=$(stat -c '%u' "$IX_HOME" 2>/dev/null) && IX_HOME_MODE=$(stat -c '%a' "$IX_HOME" 2>/dev/null); then
        :
      else
        IX_HOME_OWNER=$(stat -f '%u' "$IX_HOME" 2>/dev/null) || { warn "Cannot determine IX_HOME owner: $IX_HOME"; exit 1; }
        IX_HOME_MODE=$(stat -f '%Lp' "$IX_HOME" 2>/dev/null) || { warn "Cannot determine IX_HOME permissions: $IX_HOME"; exit 1; }
      fi
      case "$IX_HOME_OWNER" in ""|*[!0-9]*) warn "IX_HOME owner metadata is invalid: $IX_HOME"; exit 1 ;; esac
      case "$IX_HOME_MODE" in ""|*[!0-7]*) warn "IX_HOME permission metadata is invalid: $IX_HOME"; exit 1 ;; esac
      if [ "$IX_HOME_OWNER" != "$IX_CURRENT_UID" ]; then
        warn "Refusing to uninstall: IX_HOME belongs to uid $IX_HOME_OWNER, not current uid $IX_CURRENT_UID: $IX_HOME"
        exit 1
      fi
      IX_HOME_MODE_VALUE=$(printf '%d' "0$IX_HOME_MODE")
      # Clear an inherited setgid bit on an owned directory; world-write,
      # setuid and sticky bits remain refusal conditions.
      if [ $((IX_HOME_MODE_VALUE & 00002)) -ne 0 ] || [ $((IX_HOME_MODE_VALUE & 05000)) -ne 0 ]; then
        warn "Refusing to uninstall from world-writable or special-mode IX_HOME: $IX_HOME (mode $IX_HOME_MODE)"
        exit 1
      fi
      if [ $((IX_HOME_MODE_VALUE & 02000)) -ne 0 ]; then
        if ! chmod g-s "$IX_HOME" 2>/dev/null; then
          warn "Could not clear the setgid bit on IX_HOME: $IX_HOME (mode $IX_HOME_MODE)"
          exit 1
        fi
        info "Cleared inherited setgid bit on IX_HOME: $IX_HOME"
        IX_HOME_MODE_VALUE=$((IX_HOME_MODE_VALUE & ~02000))
      fi
      if [ $((IX_HOME_MODE_VALUE & 00020)) -ne 0 ]; then
        if ! chmod go-w "$IX_HOME" 2>/dev/null; then
          warn "Could not tighten permissions on IX_HOME: $IX_HOME (mode $IX_HOME_MODE)"
          exit 1
        fi
        info "Tightened IX_HOME permissions (removed group/other write): $IX_HOME"
      fi
      ;;
  esac
fi

# Check mount boundaries before removing launchers, stopping Docker or touching
# any managed payload. A nested mount may contain user data unrelated to Ix;
# `rm -rf` can delete its contents before failing to remove the mountpoint.
if [ -L "$CLI_DIR" ]; then
  warn "Refusing to uninstall through a symlinked CLI directory: $CLI_DIR"
  exit 1
elif [ -d "$CLI_DIR" ]; then
  if has_symlink_component "$CLI_DIR" "${IX_HOME%/}"; then
    warn "Refusing to uninstall through an ambiguous CLI path: $CLI_DIR"
    exit 1
  fi
  IX_HOME_REAL_RAW=$(CDPATH='' cd -P "$IX_HOME" && pwd -P && printf X) || {
    warn "Cannot resolve IX_HOME before checking mount boundaries: $IX_HOME"
    exit 1
  }
  IX_HOME_REAL=${IX_HOME_REAL_RAW%?X}
  CLI_DIR_REAL_RAW=$(CDPATH='' cd -P "$CLI_DIR" && pwd -P && printf X) || {
    warn "Cannot resolve the CLI directory before checking mount boundaries: $CLI_DIR"
    exit 1
  }
  CLI_DIR_REAL=${CLI_DIR_REAL_RAW%?X}
  if [ "$CLI_DIR_REAL" != "$IX_HOME_REAL/cli" ] || ! assert_no_nested_mounts "$CLI_DIR_REAL"; then
    warn "Refusing to uninstall because the CLI path is unexpected or contains a mount boundary: $CLI_DIR"
    exit 1
  fi
fi

echo ""
echo "╔══════════════════════════════════════════╗"
echo "║       Ix — Uninstall              ║"
echo "╚══════════════════════════════════════════╝"
echo ""

# ── 1. Remove ix CLI ────────────────────────────────────────────────────────

echo ""
echo "── Removing ix CLI ──"

# A CLI tree is removable only when one of the conventional launchers proves
# that this IX_HOME is the target of an installer-generated Ix shim. A custom
# IX_HOME may contain an unrelated `cli` directory; its location/name alone is
# not evidence that the installer owns its contents.
CLI_OWNED=0
FOREIGN_LAUNCHER=0
if [ -f "$CLI_OWNER_FILE" ] && [ ! -L "$CLI_OWNER_FILE" ] && [ "$(cat "$CLI_OWNER_FILE" 2>/dev/null)" = "$CLI_OWNER_MARKER" ]; then
  CLI_OWNED=1
fi

# Remove only a launcher whose contents match the wrapper written by install.sh.
for ix_path in "/usr/local/bin/ix" "$HOME/.local/bin/ix"; do
  if [ -L "$ix_path" ]; then
    warn "Kept launcher symlink because it is not an Ix-managed wrapper: $ix_path"
    FOREIGN_LAUNCHER=1
  elif { [ -e "$ix_path" ] || [ -L "$ix_path" ]; } && has_symlink_parent "$ix_path"; then
    warn "Refusing to inspect or remove a launcher through a symlinked parent directory: $ix_path"
    FAILED=1
    FOREIGN_LAUNCHER=1
  elif [ -f "$ix_path" ]; then
    if is_ix_launcher "$ix_path"; then
      CLI_OWNED=1
      if rm -f "$ix_path" 2>/dev/null; then
        info "Removed $ix_path"
      else
        warn "Could not remove Ix launcher: $ix_path"
        FAILED=1
      fi
    else
      warn "Kept existing command because it is not the Ix launcher for $INSTALL_DIR: $ix_path"
      FOREIGN_LAUNCHER=1
    fi
  fi
done

# A foreign command at a conventional launcher path may intentionally depend
# on the existing payload. Do not remove the tree merely because an ownership
# marker remains from an earlier install.
if [ "$FOREIGN_LAUNCHER" = "1" ]; then CLI_OWNED=0; fi

if [ "$CLI_OWNED" != "1" ] && { [ -e "$CLI_DIR" ] || [ -L "$CLI_DIR" ]; }; then
  warn "Kept CLI payload because no Ix-managed launcher proves ownership: $CLI_DIR"
  FAILED=1
elif [ -L "$CLI_DIR" ]; then
  warn "Kept CLI payload because it is a symlink: $CLI_DIR"
  FAILED=1
elif [ -d "$CLI_DIR" ]; then
  if rm -rf "$CLI_DIR"; then
    info "Removed $CLI_DIR"
    if [ -f "$CLI_OWNER_FILE" ] && [ ! -L "$CLI_OWNER_FILE" ] && [ "$(cat "$CLI_OWNER_FILE" 2>/dev/null)" = "$CLI_OWNER_MARKER" ]; then
      rm -f "$CLI_OWNER_FILE" || { warn "Could not remove CLI ownership marker: $CLI_OWNER_FILE"; FAILED=1; }
    fi
  else
    warn "Could not remove CLI payload: $CLI_DIR"
    FAILED=1
  fi
elif [ -e "$CLI_DIR" ]; then
  warn "Kept CLI payload because it is not a directory: $CLI_DIR"
  FAILED=1
elif [ "$CLI_OWNED" = "1" ] && [ -f "$CLI_OWNER_FILE" ] && [ ! -L "$CLI_OWNER_FILE" ]; then
  rm -f "$CLI_OWNER_FILE" || { warn "Could not remove CLI ownership marker: $CLI_OWNER_FILE"; FAILED=1; }
fi

# The installer owns this version stamp at the IX_HOME root. Remove only a
# regular file; a symlink or non-file at the same name is not ours to follow.
if [ -L "$IX_HOME/.backend-version" ]; then
  warn "Kept backend version stamp because it is a symlink: $IX_HOME/.backend-version"
  FAILED=1
elif [ -f "$IX_HOME/.backend-version" ]; then
  if rm -f "$IX_HOME/.backend-version"; then
    info "Removed $IX_HOME/.backend-version"
  else
    warn "Could not remove backend version stamp: $IX_HOME/.backend-version"
    FAILED=1
  fi
fi

# ── 2. Stop and remove backend ──────────────────────────────────────────────

echo ""
echo "── Removing backend ──"

if [ -L "$COMPOSE_DIR" ]; then
  warn "Kept backend because its directory is a symlink: $COMPOSE_DIR"
  FAILED=1
elif [ -d "$COMPOSE_DIR" ]; then
  if [ -L "$COMPOSE_FILE" ]; then
    warn "Kept backend because its compose file is a symlink: $COMPOSE_FILE"
    FAILED=1
  elif [ -f "$COMPOSE_FILE" ]; then
    compose_owned=0
    if grep -Fqx '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix' "$COMPOSE_FILE"; then
      compose_owned=1
    elif grep -q 'ix-memory-layer' "$COMPOSE_FILE" 2>/dev/null && grep -q 'ix' "$COMPOSE_FILE" 2>/dev/null; then
      compose_owned=1
    fi
    if [ "$compose_owned" != "1" ]; then
      warn "Kept unmarked Compose file because Ix cannot prove it owns this backend: $COMPOSE_FILE"
      FAILED=1
    elif ! command -v docker >/dev/null 2>&1; then
      warn "Docker is unavailable; kept $COMPOSE_FILE so the backend can be removed later"
      FAILED=1
    else
      if [ "${IX_KEEP_DATA:-}" = "1" ]; then
        if docker compose -f "$COMPOSE_FILE" down; then
          info "Stopped backend containers (data volume preserved)"
          if rm -f "$COMPOSE_FILE"; then rmdir "$COMPOSE_DIR" 2>/dev/null || true; else warn "Could not remove $COMPOSE_FILE"; FAILED=1; fi
        else
          warn "Docker could not stop the backend; kept $COMPOSE_FILE for recovery"
          FAILED=1
        fi
      else
        if docker compose -f "$COMPOSE_FILE" down -v; then
          info "Stopped backend and removed data volumes"
          if rm -f "$COMPOSE_FILE"; then rmdir "$COMPOSE_DIR" 2>/dev/null || true; else warn "Could not remove $COMPOSE_FILE"; FAILED=1; fi
        else
          warn "Docker could not stop the backend; kept $COMPOSE_FILE for recovery"
          FAILED=1
        fi
      fi
    fi
  elif [ -e "$COMPOSE_FILE" ]; then
    warn "Kept backend compose path because it is not a regular file: $COMPOSE_FILE"
    FAILED=1
  else
    rmdir "$COMPOSE_DIR" 2>/dev/null || true
  fi
else
  echo "  (no backend directory found — skipping)"
fi

# Remove only the exact two-line block written by ensure_path() in install.sh.
# A generic ~/.local/bin reference may belong to the user and is never removed.
remove_ix_path_block() {
  for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
    [ -f "$rc" ] || continue
    if [ -L "$rc" ]; then
      warn "Kept shell startup file because it is a symlink: $rc"
      FAILED=1
      continue
    elif has_symlink_parent "$rc"; then
      warn "Kept shell startup file because its parent path contains a symlink: $rc"
      FAILED=1
      continue
    fi
    tmp=$(mktemp "${rc}.ix-uninstall.XXXXXX") || {
      warn "Could not create a temporary file to update $rc"
      FAILED=1
      continue
    }
    if ! cp -p "$rc" "$tmp"; then
      rm -f "$tmp"
      warn "Could not preserve permissions while updating $rc"
      FAILED=1
      continue
    fi
    if ! awk \
      -v marker='# Added by Ix installer' \
      -v path_line='export PATH="$HOME/.local/bin:$PATH"' '
        pending {
          if ($0 == path_line) { pending = 0; next }
          print marker
          pending = 0
        }
        $0 == marker { pending = 1; next }
        { print }
        END { if (pending) print marker }
      ' "$rc" > "$tmp"; then
      rm -f "$tmp"
      warn "Could not inspect shell startup file: $rc"
      FAILED=1
      continue
    fi
    if cmp -s "$rc" "$tmp"; then
      rm -f "$tmp"
    elif mv "$tmp" "$rc"; then
      info "Removed Ix PATH block from $rc"
    else
      rm -f "$tmp"
      warn "Could not update shell startup file: $rc"
      FAILED=1
    fi
  done
}
remove_ix_path_block

# ── 3. Clean up IX_HOME ─────────────────────────────────────────────────────

echo ""
echo "── Cleaning up ──"

# Remove IX_HOME if empty
if [ -d "$IX_HOME" ] && [ ! -L "$IX_HOME" ]; then
  if rmdir "$IX_HOME" 2>/dev/null; then
    info "Removed $IX_HOME"
  else
    warn "$IX_HOME is not empty — kept (remove manually if desired)"
  fi
fi

if [ "$FAILED" = "1" ]; then
  warn "Uninstall was incomplete. Review the warnings above and retry after resolving them."
  exit 1
fi
echo ""
echo "  Done. Ix has been uninstalled."
echo ""
echo ""
