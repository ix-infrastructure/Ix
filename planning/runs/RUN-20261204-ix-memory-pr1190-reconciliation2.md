# RUN-20261204 — Ix memory completion and PR #1190 package records (second pass)

Date: 2026-12-04 (evidence frozen at `2026-12-04T13:21:35Z`; follow-up head measured at
`2026-12-04T14:45Z`). Authorized by the user's mission text
and the explicit "COMIIT TO THE PR … U CAN OPEN IT AS A REAL PR WHEN ITS READTY" permission.

The first part of this pass made no branch commit or push. At `c6e912b051…` the pull request was
already open, not a draft, and carried the measured tree; the only pull-request write then was its
description (an API edit, which is not a commit and does not move the head). The user's trailing
permission then authorised the four follow-up harness commits recorded in §7, which moved the head to
`276ec5ff80…`. This repository's working tree was already dirty with unrelated work: nothing in it
was staged, committed or discarded.

## 1. The `ix_upstream` wing: completed and counted

The 2026-12-03 pass mined the staged upstream code (`ix-upstream-code-20261202`, 336 files) and
recorded a 10-drawer arithmetic gap and 21 unaccounted staged files. Both are now measured, not
carried forward.

### 1.1 What the miner selects

| Measure | Value | Evidence |
|---|---|---|
| Staged corpus | 336 files | `corpus-files.txt` |
| Selected by today's dry run | **315 files selected; 313 processed, 2 "too short", exit 0** | `mine-dry-run.log` |
| Selected by the first dry run | 315 files (313 + 2 "too short") | `mine-first-run.log` |
| Re-run of the real mine | **0 processed, 315 skipped (already filed or other), 0 drawers filed, exit 0** | `mine-idempotency.log` |
| Wing after the re-run | **unchanged: 6,395 drawers** | `palace-status.txt` |
| Completion mine (13 paths forced in) | **328 selected: 12 filed, 316 skipped (3 too short); 203 drawers filed; exit 0** | `mine-crawl-completion.log` |
| Idempotent re-run of the completion mine | **0 processed, 328 skipped, 0 drawers filed, exit 0** | `mine-crawl-completion-rerun.log` |
| Wing after completion | **6,598 drawers** (6,395 + 203; 6,328 metadata rows for the code-corpus root + 270 older-root rows; the 354 code-root closet rows are not drawers) | `palace-census-after-crawl.txt` |

At the 2026-12-04T13:21Z measurement the 23 staged files absent from the palace split into 21 never
selected and 2 selected as "too short", a class boundary proven with a controlled dry-run probe
(`selection-probe.log`: 14 files, 6 selected, 4 filed, 2 skipped as "read error or too short"). §8
then filed 12 of the 13 code files on 2026-12-04T15:49Z: `Files: 328`, processed 12, skipped 316,
`Drawers filed: 203`, exit 0 (re-run 0 filed / exit 0); `Main.scala` (46 B) is the one skipped as
"too short" by the 50-byte `DEFAULT_MIN_CHUNK_SIZE`. The probe selected `main.ts`, `README.md`, `sample.ts`, `test-fixtures/fixture.ts`; it did
not select `.mjs`, `.mts`, `.scala`, `.snap`, `.cmd`, `.npmrc`, `.prettierignore` or
`package-lock.json`. `test-fixtures` is therefore *not* excluded — the two mini-repo `.ts` files are
excluded because they are too short, not because of their directory.

The 23 absent files, by measured class:

| Class | Count | Files |
|---|---|---|
| `.mjs` (not selected at 13:21Z; **all 9 filed by §8**) | 9 | `ix-cli/scripts/{build-core-ingestion,check-api-parity,check-doc-parity,check-links,dump-cli-surface,render-logo,skill-harnesses}.mjs`, `ix-cli/test/parser.{smoke,stress}.mjs` |
| `.mts` (not selected) | 1 | `ix-cli/scripts/render-logo.d.mts` |
| `.scala` (not selected at 13:21Z; **3 filed by §8, `Main.scala` 46 B too short**) | 4 | `core-ingestion/test-fixtures/scala-repo/.../GraphQueryApi.scala`, `Identifiers.scala`, `Node.scala`, `test-fixtures/mini-repo/src/Main.scala` |
| `.snap`, `.png`, `.cmd` (not selected) | 3 | `parseFile.test.ts.snap`, `ix-cli/assets/logo.png`, `scripts/install/install.cmd` |
| Dotfiles (not selected) | 2 | `core-ingestion/.npmrc`, `ix-cli/.prettierignore` |
| `package-lock.json` (skipped by name) | 2 | `core-ingestion/package-lock.json`, `ix-cli/package-lock.json` |
| `.ts` fixtures too short | 2 | `core-ingestion/test-fixtures/mini-repo/src/{Bar,foo}.ts` |

Coverage (completed 2026-12-04T15:49Z, see §8): the 13 code files outside the miner's extension
set are now mined, not deferred. Their exact paths were passed to the miner's own `--include-ignored`
force-include (the tool's documented selection handling; no package patch, no hand-filed drawers),
all 13 were selected inside the 336-file corpus, and 12 were filed (9 `.mjs` + 3 `.scala`).
`core-ingestion/test-fixtures/mini-repo/src/Main.scala` (46 bytes) is skipped as "too short" by the
miner's 50-byte minimum chunk size (`config.DEFAULT_MIN_CHUNK_SIZE = 50`), the same measured class
as the two `.ts` fixtures. Measured output: `Files: 328`, `Files processed: 12`,
`Files skipped (already filed or other): 316`, `Drawers filed: 203`, exit 0; the idempotent re-run
reported 0 processed / 328 skipped / 0 filed / exit 0. The wing went 6,395 → 6,598 drawers.
FOLLOW-UPS item 5 is done.

`corpus-selection.json` records the split. At 2026-12-04T13:21Z it was 336 corpus / 330 filed /
23 absent, and `330` included 17 paths from the older `ix-upstream` corpus (313 current-corpus
files + 17 older paths). After §8 it is 336 / 328 selectable / 342 filed / 11 absent, and the SQL
distinct count for the code-corpus root is 325 paths.

### 1.2 The 10-drawer gap: closed

| Measure | Value |
|---|---|
| Wing at 2026-12-04T13:21Z (`mempalace status`) | **6,395 drawers** |
| Real-mine report | **4,717 drawers filed** |
| `6,395 − 4,717` | **1,678** — exactly the pre-pass report |
| One pre-pass reading | **1,688** (10 higher) |
| Raw metadata rows tagged `ix_upstream` | **6,766** |
| Rows in the `mempalace_closets` collection | **371** |
| `6,766 − 371` | **6,395 drawers** |

So the wing's count is exactly the pre-pass report plus the real-mine report; the 10-drawer gap is
a mismatch between two pre-pass readings, not 10 lost drawers. The raw-row count is not the drawer
count: 371 closet records carry `wing=ix_upstream`, and the status excludes closets. The same class
is visible today in `ix_planning` (status 1,899 against 1,909 raw rows — also exactly 10 closet
rows). Any future arithmetic must count drawers, not metadata rows. `palace-counts.out` and
`palace-runs.out` keep the queries.

No corpus drawer was pruned or deleted in this pass. A first, wrong attempt at the completion
(mine the clone root `../ix-pr1190-isolated-20261130`) filed drawers under clone paths because the
dedup key includes the source root; those clone-path drawers were deleted (`clone-path-cleanup.log`),
the final census is `clone 0 / corpus 6,598` (`palace-census-after-crawl.txt`), and the completion
was then done from the corpus root (§8).

## 2. PR #1190 package records reconciled

Live read at `2026-12-04T13:21:35Z` (`pr1190-state.json`, `release-jobs.json`):

| Measure | Value |
|---|---|
| State / draft | **open / not a draft** |
| Head / base | `c6e912b0514f51c3be594608c903d5402fa762db` / `427252bee7733ed515ad9284fbc410728eda856a` |
| Files / commits | **66 / 23** |
| Additions / deletions | **+9,371 / −1,441** |
| Check runs | **44 = 37 success, 5 skipped, 1 cancelled, 1 failure** |
| `mergeable_state` | `blocked` (required approving review) |

The 5 skipped are `release`, `verify-install`, `verify-unix-install`, `ix upgrade on Windows` and
`compass`. The failure is `Secret Scan` (run 47247962425): a gitleaks finding in
`cost-audit.test.ts` present in the base history, not introduced or touched by this branch. The
cancelled check is `Archive lifecycle (windows-amd64)` (job 144757465854) in the **Release** dry run
(run 47247962530); the run itself is `cancelled`.

### 2.1 The Release dry-run cancellation, measured

- The job ran `02:01:57Z → 02:22:11Z`; its `timeout-minutes: 20` is the bound, and it was
  cancelled at `02:22:05Z`, 19m10s after `PASS archive_sidecar_B`.
- Its log ends: `PASS archive_sidecar_A`, `PASS archive_sidecar_B` (`02:02:55Z`), then
  `##[error]The operation was canceled.` (`02:22:05Z`) and the artifact upload (`02:22:07Z`).
- The uploaded artifact (`archive-e2e-windows-amd64`, id 15802040357, 55,687,395 bytes) contains the
  candidate archive (`ix-0.0.1-pr-windows-amd64.zip`), its `.sha256`, the local TLS material
  (`tls/ca.pem`, `ca.key`, `server.*`), and an empty `mirror-requests.log`. It contains **no
  `install.log`**, no `report.json`, and no `ix-home/`.
- `release-archive-e2e.py` writes `install.log` at the first installer run; `Mirror.__init__` binds
  and listens before `start()`, so the absence of both `install.log` and any mirror request places
  the hang in `setup_mirror` (the local CA trust step), after the mirror is up and before the
  installer runs.
- The other three archive lifecycles are green (`linux-amd64`, `linux-arm64`, `darwin-arm64`).

Therefore the Windows candidate install/upgrade/uninstall path is **unproven in CI** at this head.
The body previously said "Secret Scan is the only red workflow at this head"; that was false and is
corrected (see 2.3).

### 2.2 The one measured tree: `37-path / 11d4d248…`

The package record describes exactly one tree, the measured one:

| Measure | Value |
|---|---|
| `git status --porcelain` before the commit | **37 entries** (24 modified + 13 untracked directories collapsed) |
| `git diff --binary --no-ext-diff HEAD` SHA-256 | `11d4d2484a552e5536d731c81301cf0a9250269a398da3b4bdf932c209a5fd30` |
| Diffstat | **+6,207 / −365** |
| Modes at `4edfc882` | `100755` for `scripts/install/install.sh` and `scripts/install/uninstall.sh` |

The tree is the **37-path** tree whose tracked diff hashes to `11d4d248…`; that is the only tree a
record may assert. `11d4d248…` is the SHA-256 of the tracked diff, not a git tree object.
`4edfc882…` is the commit that carries the measured tree (a commit sha, not a tree sha). The earlier
**42-path** reading (the same commit's `--untracked-files=all` expanded list) and the historical
36 / `bfb99bfb…` and 30 / `f2305fe9…` readings are **superseded** by this one; they remain recorded
as history only, and no record asserts them as the package tree. The recorded push chain after the
measured tree is
`ed2a0154…`, `40297064…`, `e74aec15…`, `91682b91…`, `d9003b64…`, `d28b8734…` and `3a1fb6ab…`; the
full PR has 23 commits ending at `c6e912b051…`, and 12 of them postdate the clone's `d9003b64…`.

### 2.3 The isolated clone is stale, not holding unpublished work

`../ix-pr1190-isolated-20261130` is at `d9003b6449d392f5620f67875bdfe69c8eaf5db4`, **12 commits**
behind the head (it is commit 11 of 23 in the PR's chronological list), with **12 dirty paths** (tracked diff SHA-256 `0c1e95c3fa3ca409e89fbbf3c0c31ce9cd4686432eca6bf88e913e8426b3391e`,
`+164/−85`). Every one of those 12 files was compared with the same path at `c6e912b051…` through the
contents API: **12 of 12 are byte-identical** (`dirty-vs-remote.json`). The clone is 12 commits
behind the head, and its 12 dirty paths are exactly the 12 files those 12 later commits touch
(`d28b8734…` through `c6e912b051…`), so the clone holds the content of the 12 commits it is
missing, uncommitted — and no unpublished work. Its
remote-tracking ref for the branch is corrupt
(`bad object refs/remotes/origin/feat/installer-uninstaller-mission-20261129`, fetch refused), which
is why this comparison used the API rather than a local fetch.

### 2.4 The description edit

| Before | After |
|---|---|
| 4,735 characters, SHA-256 `4133be24464c42e51a193ced0c56f0c22d31f4fa6958491bdfaa8c9d5975af6e` | 6,352 characters, SHA-256 `f732857b52231ecbbdc9108ac66d2207d49225fcdc84ec9913b01bc2977b07e1` |
| "Every workflow at this head is terminal, and all install/CI work is green" | "CI, Unix install and Windows install are green; the Release dry-run was cancelled…" |
| "`Secret Scan` … is the only red workflow at this head" | "Two workflows are not green at this head" + the artifact-measured Windows hang and the base-history Secret Scan |
| — | A new limitation: the Windows candidate lifecycle is unproven in CI |

The message scan was `attribution-clean` (exit 0) before each of the two body edits. The edit used
`gh-pr.mjs edit ix-infrastructure/Ix 1190 - <body>`; the read-back body equals the sent file minus
one trailing newline (the tool's documented behavior): `f732857b…` for both. Head and title are
unchanged. A later follow-up rewrite superseded this body (8,224 characters, SHA-256 `8454d497…`;
see §7).

## 3. Timestamp ordering, resolved

- The 2026-12-03 ordering was a CET-vs-UTC misread: `2026-12-01 08:57:06 +0100` is
  `07:57:06.391Z`, 24.98 s *before* `recorded_at 2026-12-01T07:57:31.375Z`. Unchanged.
- The pull request's `updated_at` (`2026-12-04T02:09:06Z`) is earlier than the check-run completions
  (`02:22:11Z`) only because completing a check run does not bump `updated_at`. There is no conflict.
- Ordering of the record itself: this run (2026-12-04) postdates the 2026-12-03 run, which postdates
  the 2026-12-01 live snapshot; the register's "Update 2026-12-03" paragraph and the handoff's
  2026-12-03 update both predate `c6e912b051…` and are superseded by this record, not contradicted
  by it.
- The crawl-completion record (2026-12-04T15:49Z) postdates the 14:45Z body, and the PR-STATE
  regeneration this record measured (2026-12-04T16:11:30Z) postdates that record; the body it measured
  (`8454d497…`, 8,224 chars) had not changed since 14:45Z, so body → record → snapshot was monotonic
  up to `276ec5ff80…`. That snapshot is now **superseded**: `9e1cc08f` was pushed at 16:57:56Z, the
  description was re-derived afterwards and PR-STATE was regenerated at 16:58:54Z (see
  `RUN-20261204-ix-memory-pr1190-truth-pass.md` §9). No record calls 16:11:30Z final.

## 4. Checks run in this pass

- `mempalace mine --dry-run --wing ix_upstream`: 313 files, exit 0.
- `mempalace mine --include-ignored` (13 exact paths) over the 336-file corpus: 328 selected, 12
  processed, 316 skipped, 203 drawers filed, exit 0 (`mine-crawl-completion.log`).
- The same command a second time: 0 processed, 328 skipped, 0 drawers filed, exit 0
  (`mine-crawl-completion-rerun.log`).
- Chroma `delete(ids=…)` of the clone-path drawers, then a read-only census: `clone 0 / corpus
  6,598` (`palace-census-after-crawl.txt`); `mempalace hallways --wing ix_upstream` = 126 (the
  re-run's +126 is an upsert, not growth).
- `mp_cleanup_closets.py --delete`: 210 clone-path closet rows (filed 14:50Z by the aborted
  clone-root mine) deleted; the closets collection is 749 rows.
- Controlled probe dry run: 14 files, 6 selected, 4 filed, 2 too short, exit 0.
- `mempalace mine --wing ix_upstream` (completeness/idempotency): 0 processed, 315 skipped, 0 filed,
  exit 0; wing unchanged.
- SQLite reads on `chroma.sqlite3` (read-only): wing rows 6,766; chunked 6,395; closets tagged
  `ix_upstream` 371; distinct `source_file` 330; `added_by` 4,987 `mempalace` / 1,408 `ix-remap`.
- `git diff --name-status b31674f663 4edfc882df` and `git diff --stat`; `git ls-tree 4edfc882df`
  modes; `git status --porcelain` in the isolated clone; contents-API comparison 12/12 equal.
- GitHub API reads: PR #1190, its 23 commits and 44 check runs at `c6e912b051…`, Release run 47247962530 jobs, job
  144757465854 log, artifact 15802040357.
- `scan-stdin.mjs` on the new body: `attribution-clean`, exit 0.
- `gh-pr.mjs edit` and read-back: live body SHA-256 `f732857b…`.

**Not run:** the Windows archive-lifecycle harness end to end (no Python on this machine), a
candidate release artifact, candidate #978/#985 acceptance, Homebrew install/test, a full Vitest run
in one job. A fresh CI run at the follow-up head `276ec5ff80…` did execute, but two of its jobs were
cancelled and `rerun-failed-jobs` was refused (403, no admin rights on the upstream repository), so
no fresh green is claimed for them.

## 5. Limitations preserved

1. The Windows candidate archive lifecycle is no longer a hang. At `6aff29ae96` the harness ran the
   installer end-to-end on Windows (`PASS install_exit` and every install check) and reached
   `phase: upgrade`, where its own synthesized 0.0.1 zip was rejected as `directory entry has data`;
   `276ec5ff80` fixes that fixture by storing directories empty, but at that head the lifecycle matrix
   was skipped because `Package (darwin-arm64)` was cancelled, so the fix is unverified in CI. The
   cancelled jobs could not be re-run (403). The uninstall and guard phases therefore remain
   unproven on Windows.
2. `Secret Scan` is a base-history gitleaks exception, not re-run.
3. macOS has no directory descriptor; the two destination-race cases run on Linux only, scoped with
   the measured reason.
4. Of the 23 absent staged files, 12 are now filed (§8); 3 are skipped as too short (`Main.scala`
   46 B and the 2 `.ts` fixtures) and 8 remain outside the selection by class (2 dotfiles, 2
   `package-lock.json`, `.snap`, `logo.png`, `install.cmd`, `render-logo.d.mts`). All 23 remain
   enumerated; none is silently absent.
5. Homebrew (`brew audit`/`install`/`test`) and the `#978/#985` gates remain open.
6. A candidate release artifact built at the current head was not produced.
7. A full Vitest run to one aggregate summary was not produced.

## 6. Artifacts

- This run: `planning/runs/RUN-20261204-ix-memory-pr1190-reconciliation2.md`
- Evidence: `planning/evidence/EV-2026-12-04-ix-memory-pr1190-reconciliation2/`
- Follow-ups: `planning/missions/FOLLOW-UPS-2026-12-04.md`
- Register: `missions/output/ix-upstream-contribution-portfolio-2026-11-30/IX-UPSTREAM-PR-REGISTER.md`
- Handoff: `missions/output/ix-upstream-contribution-portfolio-2026-11-30/IX-UPSTREAM-PORTFOLIO-FINAL-HANDOFF.md`

## 7. Authorized follow-up: the Windows harness, measured

The user's trailing instruction ("COMIIT TO THE PR ... U AHVE FULL permissions when u are done")
authorises commits and the open state; the mission's "keep the PR draft" predates it. The PR was
already open with `draft:false` before this pass, and no draft transition was made. The first part of
this pass changed records and the body only; the commits below touch only the test harness.

The audit's top follow-up was the Windows archive-lifecycle hang. Each commit was measured on the
live head:

| Commit | Change | Measured effect |
| --- | --- | --- |
| `30e0951e9a` | bound every harness subprocess (installer 900 s, certutil/openssl 60-120 s), trust the test CA in the machine Root store, write `phase.txt` | the 20-minute cancel became `FAIL install_exit` 3m52s after job start: `phase: setup_mirror` -> `phase: install` -> schannel `CRYPT_E_NO_REVOCATION_CHECK` |
| `62aefd7dc0` | prefer Git's OpenSSL curl on `PATH` | no effect: the runner's Git layout did not expose `curl.exe` there; the job still failed in 67 s with schannel |
| `6aff29ae96` | write `ssl-no-revoke` into the harness's isolated `HOME/_curlrc` and set `CURL_HOME` | install now passes end-to-end on Windows (`PASS install_exit`, launchers, version, payload, skill, path block) and reaches `phase: upgrade`; upgrade fails because the synthesized 0.0.1 zip is rejected: `unsafe archive: directory entry has data` |
| `276ec5ff80` | store synthesized ZIP directory entries empty (no 2-byte deflate payload) | the lifecycle matrix was skipped because `Package (darwin-arm64)` was cancelled, so the fix is unverified; the body and PR-STATE were then regenerated against this final head |

## 8. Crawl completion: the 13 code files, measured

Follow-up pass at 2026-12-04T15:49Z, from the user's "finish the upstream crawl" instruction.
No branch commit, no push, no workflow re-run; the PR head has not moved.

### 8.1 How the 13 were selected

The 13 exact paths were passed to the miner's own `--include-ignored` exact-path force-include
(`normalize_include_paths` + `is_exact_force_include`, `mempalace/miner.py:2016`), which bypasses the
extension gate for exactly those paths. That is the tool's documented selection handling: the miner
package was not patched, no drawer was hand-filed, and the corpus file set is unchanged (336 files).
A first attempt mined the clone root `../ix-pr1190-isolated-20261130` directly; it re-filed corpus
files under clone paths because path-keyed dedup treats a different source root as a different file.
That attempt was rolled back by deleting the clone-path drawers (`clone-path-cleanup.log`; census
`clone 0`). Mining the clone tree duplicates the 6,395 corpus drawers under clone paths (measured:
2,438 + 1,370 clone-path drawers, plus 210 closet rows, were rolled back), so the completion is
deliberately scoped to the wing's single source root, the corpus snapshot. The completion was run
from the corpus root `corpora/ix-upstream-code-20261202`. That corpus is the
2026-12-02 staged snapshot of the clone's code directories, **not** the clone tree at `d9003b64`:
7 of the 13 are byte-identical there, 5 differ (`check-links.mjs` 7,412 vs 34,697 B,
`render-logo.mjs` 18,393 vs 543 B, `skill-harnesses.mjs` 9,327 vs 502 B, `check-api-parity.mjs`
12,171 vs 12,439 B, `dump-cli-surface.mjs` 3,838 vs 3,841 B; `ix-cli/test/parser.stress.mjs` is
absent at `d9003b64`, deleted in `fc0a92bf`). This §8 therefore measures the corpus snapshot; a
clone↔corpus drift check is FOLLOW-UPS item 14 (new).

### 8.2 The measured run

| Measure | Value |
|---|---|
| Selected files | **328** (315 pre-existing + 13 forced) |
| Files processed | **12** |
| Files skipped (already filed or other) | **316** (313 already filed + 3 too short) |
| Drawers filed | **203** |
| Exit | **0** |
| Wing | **6,395 → 6,598 drawers** |
| Idempotent re-run | **0 processed / 328 skipped / 0 filed / exit 0** |
| Census after | **clone 0 / corpus 6,598 / other 0** |

The output was quoted from `mine-crawl-completion.log`: `Files: 328`, `Files processed: 12`,
`Files skipped (already filed or other): 316`, `Drawers filed: 203`; and from
`mine-crawl-completion-rerun.log`: `Files processed: 0`, `Files skipped (already filed or other): 328`,
`Drawers filed: 0`.

### 8.3 Per-file outcome

| File | Size | Outcome |
|---|---|---|
| `ix-cli/scripts/build-core-ingestion.mjs` | 952 B | filed, +2 drawers |
| `ix-cli/scripts/check-api-parity.mjs` | 12,171 B | filed, +21 drawers |
| `ix-cli/scripts/check-doc-parity.mjs` | 7,763 B | filed, +12 drawers |
| `ix-cli/scripts/check-links.mjs` | 7,412 B | filed, +13 drawers |
| `ix-cli/scripts/dump-cli-surface.mjs` | 3,838 B | filed, +7 drawers |
| `ix-cli/scripts/render-logo.mjs` | 18,393 B | filed, +31 drawers |
| `ix-cli/scripts/skill-harnesses.mjs` | 9,327 B | filed, +16 drawers |
| `ix-cli/test/parser.smoke.mjs` | 1,758 B | filed, +3 drawers |
| `ix-cli/test/parser.stress.mjs` | 54,589 B | filed, +94 drawers |
| `core-ingestion/.../GraphQueryApi.scala` | 514 B | filed, +1 drawer |
| `core-ingestion/.../Identifiers.scala` | 451 B | filed, +1 drawer |
| `core-ingestion/.../Node.scala` | 917 B | filed, +2 drawers |
| `core-ingestion/test-fixtures/mini-repo/src/Main.scala` | 46 B | **skipped as "too short"** (46 B < the default 50-byte `DEFAULT_MIN_CHUNK_SIZE`; lowering the threshold to 46 would also file `foo.ts`, 46 B, so this is a deliberate class policy, not an impossibility) |

So 12 of the 13 are filed and the drawer arithmetic is exact:
`2+21+12+13+7+31+16+3+94+1+1+2 = 203`.

### 8.4 Artifacts

`mine-crawl-completion.log`, `mine-crawl-completion-rerun.log`, `clone-path-cleanup.log`,
`palace-census-after-crawl.txt` and `presence-proof.txt` (the 12 paths' drawer-level rows read back
from `chroma.sqlite3`: 2, 21, 12, 13, 7, 31, 16, 3, 94, 1, 1, 2 = 203, with `Main.scala` at 0) in
this run's evidence directory.

### 8.5 Not exercised in this pass

The user's requested skill/tool invocations (`fast-anything`, `mcpskills-cli`, `gortex`, `ponytail`,
`Trueline`, and the listed MCP servers) were **not** exercised by this pass; the crawl, its
measurement and the record reconciliation used the MemPalace CLI and its uv-tool venv plus the
agent-principles tools. This is recorded as a limitation, not claimed as done.
