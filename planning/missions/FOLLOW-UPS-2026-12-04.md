# Follow-ups — Ix memory and PR #1190 (2026-12-04)

Ranked by value = (unblocks a reviewable or publishable outcome) × (evidence gap it closes) ÷ effort.
Proposed only: nothing here is authorized by being listed.

## Done in the 2026-12-04 follow-up pass

- **Old item 1 — the Windows archive-lifecycle hang: fixed at its cause.** The hang was a user-store
  `certutil` trust of a throwaway CA with no timeout; the artifact had no `install.log`. `30e0951e9a`
  bounded every harness subprocess (installer 900 s, certutil/openssl 60–120 s), trusted in the
  machine Root store and wrote `phase.txt`; the 20-minute cancel became `FAIL install_exit` in 3m52s.
  `6aff29ae96` scoped `ssl-no-revoke` to the harness's isolated `HOME`, after which the installer
  passed end-to-end on Windows (`PASS install_exit` and every install check) and reached
  `phase: upgrade`. `276ec5ff80` fixed the last fixture bug (synthesized ZIP directories stored
  empty); that fix is unverified because `Package (darwin-arm64)` was cancelled and the lifecycle matrix was skipped. Reproduce with the Release
  dry run on the PR.
- **Old item 2 — self-locating cancellation: done.** `phase.txt` is written before
  `setup_mirror`/`install`/`upgrade`/`uninstall`/`guards`, and every subprocess is bounded; the
  artifact from a cancelled or failed job now names its phase.
- **Old item 3 — a generated PR-state owner: done in-repo.**
  `planning/evidence/EV-2026-12-04-ix-memory-pr1190-reconciliation2/PR-STATE.json` (with its generator
  beside it) carries the head, files, commits, separate failure and cancellation lists, and body sha.
  The PR body is deliberately self-contained because `planning/` is untracked, so it states the
  attempt-1 census instead of linking; the register/handoff/PROJECT-STATE still restate the headline
  figures, but each names the file as the owner.

- **Old item 5 — the 13 code files: done, measured (2026-12-04T15:49Z).** The 13 exact paths were
  force-included through the miner's own `--include-ignored` (its documented selection handling; no
  package patch, no hand-filed drawers). The run reported `Files: 328`, `Files processed: 12`,
  `Files skipped (already filed or other): 316`, `Drawers filed: 203`, exit 0; the idempotent re-run
  reported 0 processed / 328 skipped / 0 filed / exit 0. Twelve were filed (9 `.mjs` + 3 `.scala`);
  `core-ingestion/test-fixtures/mini-repo/src/Main.scala` (46 B) is skipped as "too short" by the
  50-byte ``DEFAULT_MIN_CHUNK_SIZE``. `ix_upstream` went 6,395 → 6,598 drawers, and the clone-path
  drawers a first (wrong) clone-root attempt had filed were deleted (final census `clone 0 /
  corpus 6,598`). See `planning/runs/RUN-20261204-ix-memory-pr1190-reconciliation2.md` §8.

## Proposed by the crawl-completion pass (2026-12-04T15:49Z; ranked separately, first = most valuable)

These are new proposals; the earlier ranking follows unchanged. Item 14 is the most valuable item
from the crawl-completion pass, which is why that section precedes the older table, and item 18 gives
the PR #1190 side its own follow-up.

| # | Follow-up | Why it is worth the most | Effort | Depends on |
|---|---|---|---|---|
| 14 | **NEW — Clone↔corpus drift check with a per-file selection manifest** | §8's completion is over the 2026-12-02 corpus snapshot, not the clone tree at `d9003b64`: 5 of the 13 differ and `parser.stress.mjs` is absent there. A manifest (path, size, sha256) for the corpus and for the clone's same paths, plus a diff, would have caught §8.1's own error and is the only way a reader can tell which tree 6,598 describes. | S | none |
| 15 | **NEW — Measure hallway/tunnel upserts and report them** | The idempotent re-run still prints `+126 hallways / +7 entity tunnels` while `hallways --wing ix_upstream` stays 126, so the counters are upserts, not growth. One measured owner (count before/after, by type) keeps the "idempotent" claim honest for the graph as well as the drawers. | S | none |
| 16 | **NEW — Generate `corpus-selection.json` beside `make-pr-state.mjs`** | The selection record is hand-maintained and had already drifted from its own numbers: at 2026-12-04T13:21Z 336 corpus / 330 filed (all-roots: 313 current + 17 older root) / 23 missing (corpus); after the crawl 336 corpus / 325 corpus filed / 11 corpus missing, and 342 all roots. A generator from `find` + the census, like the PR-state owner, gives the split one owner and updates it on the next crawl automatically. | S | none |
| 17 | **NEW — Decide the 46-byte class policy** | `Main.scala` and `foo.ts` are both 46 B and the default 50-byte minimum decides both. Either lower the threshold (and file both) or keep it and record them as deliberately too short — the current records imply an impossibility where there is a lever. | S | none |
| 18 | **NEW — A PR-body claim check at the live head (PR #1190 side)** | The body (8,224 chars, sha `8454d497…`) makes no crawl-completeness or drawer claim today, which is why it was left untouched; a standing check that fails on any such sentence without a currently-measured owner keeps it true as the branch and the palace evolve, and gives the PR side of this work a follow-up of its own. | S | none |

## Ranked next

| # | Follow-up | Why it is worth the most | Effort | Depends on |
|---|---|---|---|---|
| 1 | **NEW — Get the two cancelled jobs re-run at `276ec5ff80` (maintainer or admin token)** | The head is final, and the only things standing between it and a complete verdict are two runner-side cancellations at 14:21:44Z/14:21:52Z. A **full workflow re-run** (not `rerun-failed-jobs`, which does not re-run jobs skipped after a cancelled dependency) is refused to this token (`403 Must have admin rights`); one maintainer click (or an admin-scoped token) closes `Test (macos-15 · node 22)`, `Package (darwin-arm64)`, the `CI Passed` aggregator and the whole `Archive lifecycle` matrix, including the unverified `276ec5ff80` fixture fix. | S | maintainer/admin action |
| 2 | **NEW — Add a gitleaks baseline or allowlist for the base-history finding** | `Secret Scan` is the only check that is red at every head, and it is red for a finding in `cost-audit.test.ts` that exists in base history and is untouched by this branch. A reviewed baseline entry (with the finding, path and reason) turns the last unconditional red into either green or a named, explainable exception; a re-run cannot clear it. | S | maintainer agreement on the allowlist entry |
| 3 | **Publish a candidate release artifact at `276ec5ff80` and run #978/#985 acceptance** | Still the largest release gap: every lifecycle result is local or a PR dry run, and the archives under test are snapshots of an earlier tree. Building from this head and running Linux/macOS/Windows install→upgrade→uninstall turns "proved in a harness" into "proved for the candidate", including the upgrade and uninstall phases the cancelled job never reached on Windows. | L | item 1 for the Windows leg |
| 4 | **UPDATE (2026-12-03 item 1) — Add a memory-coverage check, and split `ix_upstream` into rooms** | The 23-file boundary is measured but not enforced: a script that derives the corpus set, the palace `source_file` set and the non-selectable classes (from the probe) and fails on any selectable file that is missing would have caught the 21/23 discrepancy mechanically. In the same pass, split the one `general` room into `ix_cli`, `ix_core`, `ix_scripts`, `ix_skills`, `ix_docs` and measure retrieval on a fixed question set. | S–M | none |
| 5 | **DONE (2026-12-04T15:49Z) — Mine the 13 unselected code files** | Done, measured: all 13 exact paths were force-included through the miner's `--include-ignored`; 12 filed (9 `.mjs` + 3 `.scala`, 203 drawers), `Main.scala` (46 B) skipped as too short; the idempotent re-run filed 0 (328 skipped, exit 0). `ix_upstream` 6,395 → 6,598. See RUN-20261204-ix-memory-pr1190-reconciliation2 §8. | — | — |
| 6 | **Report drawers and closets separately in palace status, and never count raw rows again** | The 10-drawer gap was two different counts (raw rows vs drawers). 371 closet records carry `wing=ix_upstream`, so a raw-row audit says 6,766 where the status says 6,395; `ix_planning` shows the same 10-row difference. A status line that separates drawers from closets makes the coverage check read one number. | S | item 4 |
| 7 | **UPDATE (2026-12-03 item 11) — Pin the corpus identity inside the palace** | The wing does not record which upstream commit it was mined from (the export came from `9558f4e0`), so freshness is not checkable from the palace. Write one manifest record with the upstream SHA, file count, selection count and diff hash; then a freshness check can compare it with upstream main. | S | item 4 |
| 8 | **Make `mine --dry-run` emit a machine-readable selection report** | The dry run prints basenames and counters; the exclusion classes had to be reconstructed by diffing SQLite against `find`. A `--json` selection report (path, selected, reason) makes the boundary auditable by a script. | S | none |
| 9 | **Wire every installer fixture into a required CI job** | The POSIX/Windows suites, the archive-lifecycle matrix and the mount-boundary/stamp fixtures still run on one machine; that is what the "local-only" limitation means. A required job per platform closes it permanently. | M | item 1 |
| 10 | **Consolidate the harness's curl/trust setup under one owner** | `_curlrc` is written in `Harness.__init__`, `CURL_HOME`/`CURL_CA_BUNDLE` in `env()`, and the CA lifecycle is split across `setup_mirror`, `remove_ca` and `finish`. One `curl_env()`/`trust()` owner removes three mechanisms for one concern and makes the next Windows TLS failure a one-place fix. | S | none |
| 11 | **Real Homebrew integration with #1183** | `brew audit --strict`, `brew install`, `brew test` have never run, and the Formula conflict at `Formula/ix.rb:53` is still textual. A runner job plus one agreed command order closes both. | M | maintainer order decision |
| 12 | **Stabilize one full Vitest run and capture the aggregate** | Two full attempts have no aggregate summary, so no full-suite pass can be claimed. Shard it or run it on a native filesystem with a captured exit code. | M | none |
| 13 | **File the prepared SBOM issue and implement the npm PURL inventory** | Four-platform dry-run archives carry zero `pkg:npm` PURLs; the duplicate search is done and the issue is ready for approval. | M | explicit issue approval |

## Proposed by this pass (2026-12-04, second pass; ranked separately, first = most valuable)

This pass adds six proposals; the two sections above stand unchanged. Item 19 ranks above item 14 —
the PR description is this work's one public artifact and has been edited seven times, so it is now
the likeliest place for a false claim — and items 20–24 follow item 16. Item 2's gitleaks fix was
committed this pass (`9e1cc08f`), so it is marked done rather than proposed.

| # | Follow-up | Why it is worth the most | Effort | Depends on |
|---|---|---|---|---|
| 19 | **NEW — Generate the PR description's measured block, not just `PR-STATE.json`** | The body (8,224 chars, sha `8454d497…`) has been edited seven times this session and restates the head by hand: after `9e1cc08f` it still names `276ec5ff80`. `PR-STATE.json` is generated, the body is not, so the next push silently falsifies it. A `make-pr-body.mjs` that fills one delimited block from the live API (then `gh-pr.mjs edit`) gives the body the same single owner as the snapshot file, and item 18's check becomes mechanical. | S | none |
| 20 | **NEW — File or record the 8 class-unselected staged files** | §8's boundary is measured but not closed: 12 filed, 3 too short, and 8 still outside the miner's selection by class (2 dotfiles, 2 `package-lock.json`, `.snap`, `logo.png`, `install.cmd`, `render-logo.d.mts`). Either forced in with `--include-ignored` exact paths (as the 13 were) or recorded with the class reason each; today the record states the count and nothing acts on it. | S | none |
| 21 | **NEW — A census invariant script (`mp_audit.py`) beside the miner** | Two arithmetic defects this session were caught by hand: the "corpus 0" line and the 10-drawer rows-vs-drawers gap. A script that asserts clone-path rows = 0, per-wing drawers = status drawers, and closets counted separately would have failed on both mechanically; it is the enforcement item 6 and item 15 point at. | S | none |
| 22 | **NEW — Document and test the miner's exact-path force-include** | The 13-file boundary was discoverable only by reading `mempalace/miner.py:2016`; a README section plus one test that `--include-ignored` files exactly the named paths (and nothing else) turns the next boundary from a rollback into a documented call. The miner is not patched — only its contract is written down. | S | none |
| 23 | **NEW — A real installer smoke in CI per platform** | The shipped installers (`scripts/install/{install,uninstall}.{sh,ps1}`, `install.cmd`) have no job that runs them against a published release and then `ix --version`; `verify-install` and `verify-unix-install` are skipped, so only the Windows/Unix install jobs exercise their own path. A throwaway `IX_HOME` job per platform closes item 9's local-only limitation for the installer itself. | M | item 1 |
| 24 | **NEW — Bound the CI job timeout above the harness's 900 s subprocess bound** | `30e0951e9a` bounds each harness subprocess at 900 s, but the Release dry run was cancelled at its 20-minute job timeout; a working-but-slow install therefore reads as a hang again. The job's `timeout-minutes` must exceed the bound (or the bound must be lowered) — one line, and it is the difference between "diagnosable" and "cancelled". | S | none |

## Recommended order

Items 19 and 14 are the most valuable items today: 19 keeps the PR description true of the branch
(the one public artifact), and 14 decides which tree the crawl's 6,598 describes.

1. Item 14 (clone↔corpus drift check with a per-file selection manifest).
2. Items 1–2 (a complete verdict at the final head, and the last unconditional red made
   explainable).
3. Item 3 (candidate proof, including the Windows upgrade/uninstall the cancelled job never ran).
4. Items 4–8 (make the memory coverage checkable rather than measured once) and items 15–16
   (graph upserts, the selection owner).
5. Items 9–10 (CI ownership and one harness trust owner).
6. Items 11–13 and 17–18 (release-surface completeness, the 46-byte policy, the PR-body claim
   check), in parallel where independent.

## Explicit non-goals

- The user's requested skill/tool invocations (`fast-anything`, `mcpskills-cli`, `gortex`, `ponytail`,
  `Trueline`, and the listed MCP servers) were not exercised in the crawl-completion pass and are
  recorded as a limitation; the next pass either runs them or records the decision.

- No new upstream issue or PR without per-item approval.
- No commit or push without a measured, verified change; the four harness commits in the follow-up
  pass each changed the measured CI outcome or were recorded as having none (`62aefd7dc0`), and every
  message scan was `attribution-clean`.
- No palace re-keying or room split before the coverage check exists.
- No claim that the Windows candidate lifecycle is proven: the installer is proven in CI, while the
  upgrade fix and the uninstall/guard phases on Windows are not (the job was cancelled).
