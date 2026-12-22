#!/bin/sh
# Copyright 2026 Ix Infrastructure Inc.

# Exercises the installer's port-conflict policy without starting Docker or
# signalling a real process. The function under test is extracted verbatim
# from install.sh so this fixture stays aligned with the shipped implementation.

set -eu

ROOT="$(mktemp -d "${TMPDIR:-/tmp}/ix-port-conflict.XXXXXX")"
# macOS TMPDIR sits under /var -> /private/var; resolve the fixture root so the
# installer guard sees the physical path.
ROOT=$(CDPATH='' cd "$ROOT" && pwd -P)
SCRIPT_DIR="$(CDPATH='' cd "$(dirname "$0")" && pwd)"
INSTALLER="$SCRIPT_DIR/install.sh"
FAKE_BIN="$ROOT/bin"
NO_LSOF_BIN="$ROOT/no-lsof-bin"
mkdir -p "$FAKE_BIN" "$NO_LSOF_BIN"
trap 'rm -rf "$ROOT"' EXIT HUP INT TERM

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$*"; }

cat > "$FAKE_BIN/lsof" <<'LSOF'
#!/bin/sh
[ -n "${IX_LSOF_OUTPUT:-}" ] || exit 1
printf '%s\n' "$IX_LSOF_OUTPUT"
LSOF
cat > "$FAKE_BIN/kill" <<'KILL'
#!/bin/sh
printf '%s\n' "$*" >> "$IX_KILL_LOG"
exit 0
KILL
chmod +x "$FAKE_BIN/lsof" "$FAKE_BIN/kill"

function_source=$(sed -n '/^warn_port_conflict() {/,/^}/p' "$INSTALLER")
[ -n "$function_source" ] || fail 'warn_port_conflict function not found in install.sh'

warn() { printf '%s\n' "$*"; }
eval "$function_source"

assert_no_kill() {
  [ ! -s "$ROOT/kills.log" ] || fail "installer attempted to signal a process: $(cat "$ROOT/kills.log")"
}

IX_KILL_LOG="$ROOT/kills.log"
export IX_KILL_LOG

# No listener is a quiet no-op.
output=$(PATH="$FAKE_BIN:/usr/bin:/bin" IX_LSOF_OUTPUT='' warn_port_conflict)
[ -z "$output" ] || fail "unexpected warning with no listener: $output"
assert_no_kill
pass 'no listener is a no-op'

# An unrelated Node service must be reported, never terminated.
output=$(PATH="$FAKE_BIN:/usr/bin:/bin" IX_LSOF_OUTPUT='101' warn_port_conflict)
printf '%s' "$output" | grep -Fq 'PID(s): 101' || fail 'unrelated listener was not reported'
printf '%s' "$output" | grep -Fq 'will not terminate another process' || fail 'warning does not state the non-termination policy'
assert_no_kill
pass 'unrelated Node listener is reported and never killed'

# Multiple listeners are all reported; none is selected as a kill target.
output=$(PATH="$FAKE_BIN:/usr/bin:/bin" IX_LSOF_OUTPUT="101
202" warn_port_conflict)
printf '%s' "$output" | grep -Fq '101 202' || fail 'multiple listener PIDs were not reported'
assert_no_kill
pass 'multiple listeners are reported without signalling either process'

# Docker proxy is also left alone; Compose owns container lifecycle.
output=$(PATH="$FAKE_BIN:/usr/bin:/bin" IX_LSOF_OUTPUT='303' warn_port_conflict)
printf '%s' "$output" | grep -Fq 'PID(s): 303' || fail 'Docker proxy listener was not reported'
assert_no_kill
pass 'Docker proxy listener is not terminated'

# Malformed lsof output is diagnostic text only, never a PID passed to kill.
output=$(PATH="$FAKE_BIN:/usr/bin:/bin" IX_LSOF_OUTPUT='not-a-pid' warn_port_conflict)
printf '%s' "$output" | grep -Fq 'not-a-pid' || fail 'malformed listener output was not reported'
assert_no_kill
pass 'malformed listener output cannot become a kill target'

# Without lsof the installer makes no process-management attempt.
output=$(PATH="$NO_LSOF_BIN" IX_LSOF_OUTPUT='404' warn_port_conflict)
[ -z "$output" ] || fail "unexpected warning without lsof: $output"
assert_no_kill
pass 'missing lsof is a safe no-op'

printf '\nPORT_CONFLICT_FIXTURES=6/6\n'
