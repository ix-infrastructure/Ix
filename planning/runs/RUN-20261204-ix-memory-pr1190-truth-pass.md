# RUN-20261204 — PR #1190 truth pass: the last red made green, the description kept true

Date: 2026-12-04 (live reads at `2026-12-04T16:44Z`–`16:59Z`). Authorized by the user's mission
text and the explicit "COMIIT TO THE PR … U AHVE FULL permissions when u are done". The mission's
"keep the PR draft" predates that permission; the PR was already open with `draft:false` before this
pass and no draft transition was made. No local `planning/` state was staged, committed or pushed.

## 1. What was left at `276ec5ff80`, measured

| Measure | Value |
|---|---|
| State / draft | open / not a draft |
| Head / base | `276ec5ff80bee962b68af42a3b03c77cb7324bed` / `427252bee7…` |
| Files / commits | 66 / 27 |
| Additions / deletions | +9,417 / −1,441 |
| Checks | **47 = 37 success, 6 skipped, 2 failure, 2 cancelled** |
| `mergeable_state` | `blocked` (required approving review) |
| Body | 8,224 chars, sha `8454d497…` |

The two failures were `CI Passed` (the aggregator of the two cancellations) and `gitleaks`; the two
cancellations were `Test (macos-15 · node 22)` (14:21:52Z) and `Package (darwin-arm64)` (14:21:44Z).
A workflow re-run was refused again: `403 Must have admin rights to Repository` on run 47350393883.
So the cancelled jobs cannot be re-run from this credential; only a maintainer click or an
admin-scoped token can.

## 2. The gitleaks failure: fixed at its cause, verified green

The scan (run 47350393881, job 145100967139) reported exactly one finding:

```
Finding:     const SECRET = "REDACTED"
RuleID:      generic-api-key
File:        ix-cli/src/cli/__tests__/cost-audit.test.ts
Line:        26
Commit:      9df68604f50dde37963d73613bec69677998e29a
Fingerprint: 9df68604f50dde37963d73613bec69677998e29a:ix-cli/src/cli/__tests__/cost-audit.test.ts:generic-api-key:26
```

That file does not exist at the PR head (`git cat-file -e 276ec5ff80:…` → absent), and commit
`9df68604` is on the base side of the merge ref (`compare/main...9df68604` → ahead 2 / behind 0, so
it is a side-branch commit, not on `main`): the finding is a synthetic fixture in history, not a
secret, and the scanner cannot tell the difference. The scan is `gitleaks git .` with no config file
(`.github/workflows/secret-scan.yml:52`), so the standard pin is `.gitleaksignore` at the repo root.

The fix is one new file, committed through the API-only gate against the fork
`Alot1z/Ix-remap` (the branch lives there; the upstream-side ref is a 404):

| Step | Measured |
|---|---|
| message scan | `scan-stdin.mjs` → `attribution-clean`, exit 0 |
| snapshot | parent `276ec5ff80`, new commit **`9e1cc08f3197b5f354a52506f30a448615478a16`**, 1 file, `attribution_clean: true` |
| push | lease-armed (`--force-expect 276ec5ff80…`) → `{ok:true, sha:9e1cc08f31}` |
| verify | branch `feat/installer-uninstaller-mission-20261129` = `9e1cc08f3197b5f354a52506f30a448615478a16` |
| post-push compare | `Alot1z/Ix-remap` 276ec5ff80…9e1cc08f → ahead 1 commit, file `.gitleaksignore` only |
| PR after push | head `9e1cc08f`, open, not a draft, 67 files, 28 commits |

**Verified in CI**: at `9e1cc08f`, `Secret Scan` (run 47381813913) is `completed / success` and the
`gitleaks` check is `success`. The last unconditional red at the previous head is green, with the
finding's exact fingerprint allowed and every other finding still failing the scan.

## 3. The description kept true at the new head

The body named the old head (`## State at the head 276ec5ff80…`) and recorded the Secret Scan as a
"known base-history exception"; both became false with `9e1cc08f`. The body was updated in three
places and one limitation:

- the section now reads "at the measured head `276ec5ff80…` and at the head `9e1cc08f…`", with the
  `9e1cc08f` commit described as pending-checked rather than measured;
- the commit table gains the `9e1cc08f` row;
- the Secret Scan row now names the rule, the commit, the fingerprint pin and the expectation;
- the limitation that called it a permanent exception now points at the pin as its verification.

Measured: 8,224 → **8,803 chars**, live sha **`39c82fc0c27b8197…`**, attribution-clean (exit 0), no
cross-repo ref or upstream URL outside backticks, and the read-back equals the sent file minus one
trailing newline (the tool's documented behavior). Title unchanged. `PR-STATE.json` was regenerated
at `2026-12-04T16:58:54Z`: head `9e1cc08f`, 67 files, 28 commits, body 8,803 / `39c82fc0`, 35
checks at that moment (14 success, 2 skipped, 0 failure, 0 cancelled), no `.body.md`.

## 4. Local installer and CLI, measured on this machine

The user asked for a global install so the installer, the TUI and the banner can be tried.

- `ix-cli` build: `npm ci` exit 0, `npm run build` exit 0, `dist/cli/main.js` 4,565 B; the
  `@ix/core-ingestion` build ran first as its documented prerequisite.
- `npm install -g .` exit 0 → `@ix/cli` 0.11.1 at the portable Node prefix
  (`<runtime>/node-v22.23.5-win-x64/ix.cmd`; `<runtime>` is outside this repository).
- The PATH `ix` is the **released 0.14.0** already installed at `~/.ix` (the `~/bin/ix` shim execs
  `~/.ix/bin/ix.cmd`), so both are available: `ix` (0.14.0) and the prefix `ix.cmd` (0.11.1).
- `ix install --dry-run` from the checkout: the local 0.11.1 build reports four harnesses
  (`claude`, `agents`, `codex`, `cursor`); the installed 0.14.0 reports "needs an Ix source
  checkout". The difference is which CLI is invoked, not the checkout.
- The TUI banner renders at 48 columns from `assets/logo.png` through
  `ix-cli/scripts/render-logo.mjs`; the interactive menu prints it via `install-menu.ts:241`.
- `npm ci` reports 1 critical advisory (not acted on: it is dependency state, not this change).

## 5. What is still left (unchanged by this pass)

1. `Test (macos-15 · node 22)` and `Package (darwin-arm64)` cannot be re-run from this credential
   (403); they need a maintainer or an admin-scoped token. Until then the `276ec5ff80` fixture fix
   is unverified in CI, and the `CI Passed` aggregator stays red.
2. The required approving review (`mergeable_state: blocked`) is outside this credential.
3. Homebrew (`brew audit`/`install`/`test`), the `#978`/`#985` gates, a candidate release artifact
   at the head and one aggregate Vitest run remain open.
4. The requested skill/tool invocations were not exercised by this pass; the gate tools and the
   MemPalace CLI were. Recorded as a limitation, not claimed.

## 6. Follow-ups

`planning/missions/FOLLOW-UPS-2026-12-04.md` gained items 19–24 (a generated PR-description block,
the 8 class-unselected files, a census invariant, the documented force-include, a real installer
smoke, and a CI job timeout above the harness's 900 s bound), with the recommended order updated to
put 19 and 14 first. Item 2 (the gitleaks fix) is now done rather than proposed.

## 7. The `ix_upstream` crawl manifest, recomputed from the corpus on disk

`planning/evidence/EV-2026-12-04-ix-memory-pr1190-truth-pass/ix-upstream-crawl-manifest.json`
is generated from the staged corpus itself, not from an earlier total:

| Directory | Files | Bytes |
|---|---|---|
| `Formula` | 1 | 3,359 |
| `core-ingestion` | 58 | 749,504 |
| `ix-cli` | 254 | 3,568,502 |
| `scripts` | 16 | 140,457 |
| `skills` | 7 | 73,957 |
| **total** | **336** | **4,535,779** |

All five source directories are present with their files; none was excluded (the manifest records
`excluded: false` and `reason: null` for each). The clone commit is
`9558f4e0e6013ab94adad9d3a1f8f5806c22e001`, verified present in the upstream clone this pass
(that clone's checkout head is `30f28b3c…`, so the commit is history there). The manifest records the 8 class-unselected files with their class (2 lockfiles, 2 dotfiles,
a snapshot, `logo.png`, `install.cmd`, `render-logo.d.mts`) and the 3 too-short files, so
every one of the 336 is either selected or accounted for. `ix_upstream` holds **6,598 drawers**
(`mempalace status`, read this pass). Selection reconciles: 328 selected + 8 unselected = 336;
12 filed + 313 already filed + 3 too short = 328.

## 8. Timestamp ordering, corrected

**What was wrong.** `RUN-20261204-ix-memory-pr1190-reconciliation2.md` §3 called the
`2026-12-04T16:11:30Z` PR-STATE snapshot "the final regeneration". The `9e1cc08f` commit moved the
head afterwards and PR-STATE was regenerated at `2026-12-04T16:58:54Z`, so two records claimed to be
final for causally ordered events. That record is corrected to name its snapshot as superseded.

**The order now, monotonic:** body edit `14:45Z` → crawl record `15:49Z` → the snapshot that record
measured, `16:11:30Z` → `9e1cc08f` pushed at `16:57:56Z` → description re-derived afterwards →
PR-STATE `16:58:54Z` → `PROJECT-STATE.last_validated` `16:59:30Z`. No entry is dated before the
artifact it reports, and no record calls the `16:11:30Z` snapshot final.

## 9. Artifacts

- This run: `planning/runs/RUN-20261204-ix-memory-pr1190-truth-pass.md`
- `.gitleaksignore` (new, untracked locally; the change itself is on the branch as `9e1cc08f`)
- `planning/evidence/EV-2026-12-04-ix-memory-pr1190-truth-pass/ix-upstream-crawl-manifest.json`
- `planning/missions/FOLLOW-UPS-2026-12-04.md` (items 19–24, recommended order)
- `planning/evidence/EV-2026-12-04-ix-memory-pr1190-reconciliation2/PR-STATE.json` (regenerated)
