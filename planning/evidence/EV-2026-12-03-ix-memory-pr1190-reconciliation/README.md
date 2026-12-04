# EV-2026-12-03 — Ix memory mining and PR #1190 reconciliation

This directory records the measurements and the authorized writes of
2026-12-03. The historical release-archive evidence in
`EV-2026-11-30-pr1190-release-archive/` is unchanged: it remains the record of
the archive build and its 36/`bfb99bfb…` live audit.

## What was measured

| Path | Meaning |
|---|---|
| `source/SOURCE-STATE.txt` | The pre-commit measurement of the isolated clone, the two historical records it supersedes, and the timestamp resolution |
| `source/GIT-STATUS.txt` | the 37-path measurement (the one tree a record may assert) plus the expanded 42-file `--untracked-files=all` list it supersedes, re-derived from `git diff b31674f6 4edfc882` |
| `CI.md` | Check-run state at the pushed session head, with the failing runs and their causes |

## Measurements

- Pre-commit: **37** changed/untracked paths (24 modified, 13 untracked
  directories collapsed; the one tree a record asserts), 0 staged, tracked-diff
  SHA-256 `11d4d2484a552e5536d731c81301cf0a9250269a398da3b4bdf932c209a5fd30` at
  `b31674f663b6618b0849d4621e9017b7061be8a5`. The expanded **42**-file
  `--untracked-files=all` list is **superseded** and is history only.
- Superseded intermediate: 36 / `bfb99bfb…`. Historical archive input:
  30 / `f2305fe9…`.
- Timestamp: `2026-12-01 08:57:06 +0100` = `07:57:06.391Z`; `recorded_at`
  `2026-12-01T07:57:31.375Z` is 24.98 s later, so the ordering was already
  consistent and no historical stamp was rewritten.
- Mining completion: the miner selected **315 of the 336 staged files** (the
  dry run reported 313 + 2 too short; 21 staged files are unaccounted for by
  the miner's selection). The real mine processed 238, skipped 77
  already-filed/unreadable files, filed **4,717 drawers** and exited 0; the
  wing ended at **6,395** (palace **11,462**) against a 6,125 projection. The
  arithmetic is 10 short (1,688 + 4,717 = 6,405 vs 6,395) — the same gap as
  the pre-pass 1,678 → 1,688 drift, recorded but unexplained; no prune seen.
- CI at `d9003b64`: 43 check-runs; `CI Passed` failed (five `Test` jobs,
  `install.sh on macos-15`, `Archive lifecycle (darwin-arm64)`; windows-amd64
  cancelled). `d28b8734` fixed four causes but still failed `CI` (the `/var`
  exemption missed the directory check and the verifier pin was stale),
  `Secret Scan` (a gitleaks finding from the base history), and the two
  install workflows. `3a1fb6ab` repins the verifier and completes the `/var`
  exemption; no green state is claimed.

## Authorized writes

Seven commits on `feat/installer-uninstaller-mission-20261129` in
`Alot1z/Ix-remap`, each pushed through the API-only commit tool with an exact
lease: `4edfc882…` (measured tree), `ed2a0154…` (CI portability),
`40297064…` (header/macOS fixtures), `e74aec15…` (real paths, ASCII
PowerShell, CodeQL), `91682b91…` (verifier pin), `d9003b64…` (SBOM import and
fixture cleanup), `d28b8734…` (macOS system-symlink allowlist, guarded
stamp-writer test, CI fixtures in CONTRIBUTING). PR #1190 remains **draft**.

## Memory

MemPalace wing `ix_upstream` was mined from the upstream clone's code
directories: 270 → **1,678** drawers; palace total **6,745**. A plain search for
"archive safety verifier" returns `upgrade.ts` (cosine 0.364, bm25 0.193),
and "write_version_stamp compass version" returns `upgrade.ts`
(cosine 0.667, bm25 0.879); the upstream corpus does not contain
`archive-safety.mjs` (that file is branch-only).
