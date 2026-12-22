#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Source-checkout compatibility wrapper. The actual installer is Node-based so
# `ix install` also works from release archives and Homebrew on Windows without
# Bash or Git Bash.

set -eu

SCRIPT_DIR="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$SCRIPT_DIR")"
RUNTIME="$ROOT/ix-cli/runtime/install-skill.mjs"

if [ ! -f "$RUNTIME" ]; then
  echo "error: bundled skill installer not found at $RUNTIME" >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js is required to install the Ix skill" >&2
  exit 1
fi

exec node "$RUNTIME" "$@"
