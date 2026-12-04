# RUN-20261203 — Ix memory mining and PR #1190 reconciliation

Date: 2026-12-03. Authorized by the user's mission text ("COMIIT TO THE PR …
also U CAN OPEN IT AS A REAL PR WHEN ITS READTY"), which supersedes the
"don't commit or publish" sentence for this pass only. PR #1190 was **not**
undrafted: the six release limitations below remain open.

## 1. Upstream code mined into MemPalace

- Source: the upstream clone (exported with `git archive`; the clone's machine path is not recorded
  here), commit `9558f4e0e6013ab94adad9d3a1f8f5806c22e001`.
- Because MemPalace skips paths named `repo-upstream`, the code directories were
  exported with `git archive` into a neutral staging directory
  (`.agent-tools/mempalace/corpora/ix-upstream-code-20261202`, 336 files,
  5.1 MB): `ix-cli`, `core-ingestion`, `scripts`, `skills`, `Formula`.
- `mempalace --palace …/palace mine --wing ix_upstream --mode projects <staging>`
  raised the wing from **270 to 1,678 drawers**; the palace total went from
  **5,337 to 6,745 drawers** across nine wings. `status` exits 0.
- Retrieval: the corpus is the upstream clone at `9558f4e0` and does not
  contain `archive-safety.mjs` (that file exists only on the PR branch). A
  plain search for "archive safety verifier" returns `upgrade.ts`
  (cosine 0.364, bm25 0.193); "write_version_stamp compass version" returns
  `upgrade.ts` (cosine 0.667, bm25 0.879). (`--query-task code` is rejected
  by this palace's embedding model, so the verification used a plain query.)
- **Completion (2026-12-03):** the miner **selected 315 of the 336 staged
  files** (the dry run reported 313 processed + 2 too short; 21 staged files
  are not accounted for by the miner's selection), while the wing held only
  1,688 drawers. A real mine skipped 77 already-filed/unreadable files,
  processed 238, filed **4,717 drawers** and exited 0; the wing ended at
  **6,395** (palace **11,462**) against a dry-run projection of 6,125. The
  arithmetic does not close by 10: 1,688 + 4,717 = 6,405 vs 6,395 measured —
  the same 10-drawer discrepancy as the pre-pass 1,678 → 1,688 drift,
  recorded but **not explained**; no prune was observed.

## 2. PR #1190 measurements reconciled

The isolated clone `../ix-pr1190-isolated-20261130` was measured at
`b31674f663b6618b0849d4621e9017b7061be8a5` **before** the commits:

| Measure | Value |
|---|---|
| `git status --porcelain` | **37 paths** (24 modified, 13 untracked directories collapsed) |
| `git status --porcelain --untracked-files=all` | **42 paths** (24 modified, 18 untracked files) — the expanded view, **superseded** by the one 37-path tree a record may assert (`RUN-20261204-ix-memory-pr1190-reconciliation2.md` §2.2) |
| Staged paths | 0 |
| `git diff --binary --no-ext-diff HEAD -- \| sha256sum` | `11d4d2484a552e5536d731c81301cf0a9250269a398da3b4bdf932c209a5fd30` |

This supersedes the intermediate **36 / `bfb99bfb…`** record and the historical
**30 / `f2305fe9…`** archive snapshot; both remain recorded as history. The 42
paths are the `--untracked-files=all` expanded list of the same commit
(`git diff --name-status b31674f6 4edfc882`; see
`planning/evidence/EV-2026-12-03-ix-memory-pr1190-reconciliation/source/GIT-STATUS.txt`), and they
are **superseded** as a tree claim by the 37-path / `11d4d248…` tree in
`RUN-20261204-ix-memory-pr1190-reconciliation2.md` §2.2 — the only tree a record may assert.

### Timestamp ordering

The apparent conflict was a timezone comparison, not a stale record:
`2026-12-01 08:57:06 +0100` is `07:57:06.391Z`, and `recorded_at`
`2026-12-01T07:57:31.375Z` is 24.98 s **after** it. Every evidence mtime in the
release-archive directory is earlier than the stamp, so the historical record was
not re-stamped and the ordering is resolved.

## 3. Authorized commits (fork `Alot1z/Ix-remap`)

Branch `feat/installer-uninstaller-mission-20261129`; base
`b31674f663b6618b0849d4621e9017b7061be8a5`; parent of the first commit.

| Commit | Tree | What |
|---|---|---|
| `4edfc882dfb5c032edce5f5fa0b2f43e3220d239` | `dcf77e3e…` | the commit that carries the one measured 37-path tree (`11d4d248…`), +6,207/−365, 24 M / 18 A expanded; `100755` preserved on `install.sh`/`uninstall.sh`; blobs normalized to LF |
| `ed2a01540c2ee5ffb0a32fe71565496132e0e2a8` | `53bd3242…` | CI portability: physical `TMPDIR` for the POSIX fixture, `IX_HOME` ACL hardening on Windows |
| `40297064cea0f157fe69f102d5f5e248903731df` | `e74ac114…` | copyright contract: BOM removed, five headers added, fixture roots resolved to physical paths |
| `e74aec157fc7e89c4b1c557237cf7cc99f9ec0b2` | `95a16a39…` | macOS real-path verifier and destinations, ASCII PowerShell, `.ix-owner`, CodeQL descriptor reads, SC2016 |
| `91682b91889d2433b09ee6e7d1c151e4462f1fbc` | `bd0c0c5f…` | verifier SHA-256 pins updated to `45566e32…` |
| `d9003b6449d392f5620f67875bdfe69c8eaf5db4` | `2b837f28…` | SBOM `readFile` import restored; Windows fixture deletes its dangling junction as a leaf |
| `d28b8734e055b3ca36bed2c63cd89a997933c9da` | `f7f0c369…` | CI regression fix: macOS system-symlink allowlist in `ix-home.ts` and `archive-safety.mjs`, guarded stamp-writer test, CI fixtures in `CONTRIBUTING.md`; 4 files, +28/−15 |
| `3a1fb6ab845929296e9737299841b5cde839b375` | `a5e5fb65…` | Verifier repin (`4c29af9a…` in both installers) and the completed `/var` exemption (skip the directory check too); 6 files, +33/−18 |

Every push was API-only with the exact-lease guard; the pre-commit message scan
and the post-push range scan were `attribution-clean`. Two superseded local
commits (`91553b0a…`, `12aafaf2…`) never entered the branch history.

Live PR #1190 after the pushes: **draft**, head `3a1fb6ab…`, 66 files,
+9,303/−1,437, `mergeable_state` recomputing, base `427252be…`.

## 4. Checks run in this pass

- MemPalace `status` exit 0; `ix_upstream` search returns mined source.
- Copyright checker: all tracked source files carry the exact header.
- PowerShell 5.1 parser: `install.ps1`, `uninstall.ps1`,
  `uninstall-ownership.test.ps1`, `windows-path-safety.test.ps1`,
  `version-stamp-reparse.test.ps1` all `PARSE_OK` without a BOM.
- POSIX (WSL2 Ubuntu-24.04): stamp guard 5/5, installer safety 5/5 (plain and
  symlinked `TMPDIR`), compose destination 5/5, uninstall 16/16, mount boundary
  PASS, port conflict 6/6.
- Windows: ownership 5/5, version-stamp reparse 4/4, path safety 8/8 (recorded in
  the earlier EV), ACL probe `trusted_before=false`, `trusted_after=true`,
  `everyone_aces_after=0`.
- Archive verifier: preflight of the published
  `ix-0.14.0-darwin-arm64.tar.gz` passes (6,897 entries / 5,766 files), and the
  same verifier invoked through a junction now executes (the macOS `/var`
  no-op is reproduced by a path whose `realpath` differs from `argv[1]`).
- CI at `d9003b64` (live check-runs): 43 runs. `CI Passed` failed; all five
  `Test` matrix jobs failed on the stale `upgrade-compass-stamp-producers`
  test; `install.sh on macos-15` failed on the byte-pinned archive
  (`ENOENT … /dev/fd/12/Users`); `Archive lifecycle (darwin-arm64)` failed
  and `Archive lifecycle (windows-amd64)` was cancelled. Package (four
  platforms), CodeQL, docs, lint, harness smoke, Windows install, E2E and
  the remaining gates succeeded; the Windows `Test` job aborted in the runner
  (`pid reused`), not in a test.
- At `d28b8734` (run completed): `CI` failed — all five `Test` jobs still
  hit `path component is not a directory: /var`, and the installer jobs hit
  the stale verifier pin; `Secret Scan` failed on a gitleaks finding in
  `ix-cli/src/cli/__tests__/cost-audit.test.ts:26` that comes from the
  fetched base history, not this branch's commits; `Windows install and
  upgrade` and `Unix install` failed; `CodeQL`, `Security`, `Dependency
  Review` and the rest succeeded.
- At `3a1fb6ab`: repin plus the completed `/var` exemption; no workflow run
  had started at read time. Nothing in this record claims green CI; see
  `planning/evidence/EV-2026-12-03-ix-memory-pr1190-reconciliation/CI.md`.

## 5. Limitations preserved (draft retained)

1. A candidate release artifact built from the current tree was not produced.
2. Homebrew was not run against the combined formula.
3. Candidate post-publication #978/#985 gates remain open/failed.
4. Native macOS/Windows lifecycle was not executed end to end.
5. The full test suite was not run to an aggregate summary.
6. The full CI matrix is not green at the session head.

## 6. Artifacts

- Evidence: `planning/evidence/EV-2026-12-03-ix-memory-pr1190-reconciliation/`
- Follow-ups: `planning/missions/FOLLOW-UPS-2026-12-02.md`
- Technical package: `.agent-tools/skills/prompt-optimizer/output/ix-pr1190-contribution-workflow-2026-11-30/`
- Portfolio: `missions/output/ix-upstream-contribution-portfolio-2026-11-30/`
