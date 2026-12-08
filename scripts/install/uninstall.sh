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
  expected=$(printf '#!/bin/sh\nexec "%s/ix" "$@"' "$INSTALL_DIR")
  actual=$(cat "$1") || return 1
  [ "$actual" = "$expected" ]
}

# Check every parent directory without resolving the path. Reading or removing
# a file below a symlinked bin directory would mutate an external target.
has_symlink_parent() {
  path_dir=${1%/*}
  [ "$path_dir" != "$1" ] || return 1
  case "$path_dir" in
    /*) current="/"; rest=${path_dir#/} ;;
    *) current=""; rest=$path_dir ;;
  esac
  while [ -n "$rest" ]; do
    component=${rest%%/*}
    if [ "$rest" = "$component" ]; then rest=""; else rest=${rest#*/}; fi
    [ -n "$component" ] || continue
    if [ "$current" = "/" ]; then current="/$component"; else current="${current%/}/$component"; fi
    [ -L "$current" ] && return 0
  done
  return 1
}

# IX_HOME is the ownership boundary for every payload path below. Refuse a
# symlink (including a dangling one) before touching the launcher or backend:
# otherwise a caller-provided IX_HOME could redirect cleanup into user data.
if [ -L "$IX_HOME" ]; then
  warn "Refusing to uninstall through an IX_HOME symlink: $IX_HOME"
  exit 1
fi
if [ -e "$IX_HOME" ] && [ ! -d "$IX_HOME" ]; then
  warn "Refusing to uninstall: IX_HOME is not a directory: $IX_HOME"
  exit 1
fi

echo ""
echo "╔══════════════════════════════════════════╗"
echo "║       Ix — Uninstall              ║"
echo "╚══════════════════════════════════════════╝"
echo ""

# ── 1. Remove ix CLI ────────────────────────────────────────────────────────

echo ""
echo "── Removing ix CLI ──"

# Remove only a launcher whose contents match the wrapper written by install.sh.
for ix_path in "/usr/local/bin/ix" "$HOME/.local/bin/ix"; do
  if [ -L "$ix_path" ]; then
    warn "Kept launcher symlink because it is not an Ix-managed wrapper: $ix_path"
  elif { [ -e "$ix_path" ] || [ -L "$ix_path" ]; } && has_symlink_parent "$ix_path"; then
    warn "Refusing to inspect or remove a launcher through a symlinked parent directory: $ix_path"
    FAILED=1
  elif [ -f "$ix_path" ]; then
    if is_ix_launcher "$ix_path"; then
      if rm -f "$ix_path" 2>/dev/null; then
        info "Removed $ix_path"
      else
        warn "Could not remove Ix launcher: $ix_path"
        FAILED=1
      fi
    else
      warn "Kept existing command because it is not the Ix launcher for $INSTALL_DIR: $ix_path"
    fi
  fi
done

if [ -L "$CLI_DIR" ]; then
  warn "Kept CLI payload because it is a symlink: $CLI_DIR"
  FAILED=1
elif [ -d "$CLI_DIR" ]; then
  if rm -rf "$CLI_DIR"; then
    info "Removed $CLI_DIR"
  else
    warn "Could not remove CLI payload: $CLI_DIR"
    FAILED=1
  fi
elif [ -e "$CLI_DIR" ]; then
  warn "Kept CLI payload because it is not a directory: $CLI_DIR"
  FAILED=1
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
    if ! command -v docker >/dev/null 2>&1; then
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
