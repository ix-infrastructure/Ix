# Releasing

This runbook is for repository admins and release maintainers. Contributors
don't need it: see [CONTRIBUTING](../CONTRIBUTING.md).

A release is published by `.github/workflows/release.yml` when a `v*` tag is
pushed (see [Install layouts and the release](architecture.md#install-layouts-and-the-release)).
Two questions decide who can publish one: who may create or move a `v*` tag,
and who approves the job that publishes. Neither answer can live in the
workflow. Both are repository settings, and only a repository admin can
change them. This page lists those settings and how to check them.

## The release maintainers

Use one GitHub team, `release-maintainers`, as the only group with release
rights. The tag ruleset and the `release` environment below both name the
team, so adding or removing a maintainer is a team membership change and never
an edit to either setting.

The team needs **at least two active members**. The environment prevents
self-review, so the person who pushed the tag cannot approve their own
release. With one member, every release waits for an approval nobody can
give.

## Tag ruleset

**Settings → Rules → Rulesets → New ruleset → New tag ruleset**:

| Setting | Value |
|---|---|
| Ruleset name | `release tags` |
| Enforcement status | Active |
| Bypass list | the `release-maintainers` team, mode *Always allow*. Nothing else: not *Repository admin*, not a deploy key, not an app |
| Target tags | include by pattern `refs/tags/v*` |
| Rules | *Restrict creations*, *Restrict updates*, *Restrict deletions* |

With this in place, someone with write access but outside the team cannot push
a `v*` tag, so cannot start a release, and cannot move or delete a published
tag to point a release at other code. Admins are left off the bypass list on
purpose: an admin who needs to release joins the team, which leaves a record
of it. An admin can still edit or disable the ruleset, and the organization
audit log records that.

The workflow itself never creates a tag. The `build` job refuses to build
unless the checked-out commit carries the tag being released, so the
ruleset doesn't need to exempt `github-actions[bot]`. The Homebrew step pushes
a `chore/brew-update-v…` branch, which the ruleset doesn't cover.

## The `release` environment

**Settings → Environments → New environment**, named `release`:

| Setting | Value |
|---|---|
| Required reviewers | the `release-maintainers` team |
| Prevent self-review | on |
| Allow administrators to bypass configured protection rules | off |
| Wait timer | none |
| Deployment branches and tags | *Selected branches and tags*, with one **tag** rule `v*` and no branch rule |
| Environment secrets | none: the `release` job publishes with the run's `GITHUB_TOKEN` |

Allowing no branch means a run started from `main`, or from any other branch,
cannot reach the environment. Only a run whose ref is a `v*` tag can. A rule
allowing `main` would let any commit on `main` deploy under the `release`
environment.

The environment only gates a job that names it. The `release` job in
`.github/workflows/release.yml` does not declare `environment: release` yet:
that change is #1176. Until it lands, the settings above have no effect, and
the `release` job publishes as soon as every `build` leg passes. Create the
environment before #1176 merges. A job that names an environment which doesn't
exist makes GitHub create it with no protection rules.

Pull-request dry runs and `dry_run` dispatches skip the `release` job, so they
never ask for an approval.

## Cutting a release

A release maintainer tags a commit on `main` and pushes the tag:

```bash
git tag v0.4.9 <commit>
git push origin v0.4.9
```

The workflow builds every platform, then the `release` job waits for an
approval. Another member of `release-maintainers` approves it from the run's
page (**Review deployments**). A tag with a pre-release suffix
(`v0.9.0-rc.1`) matches `v*` too and goes through the same approval.

Versions in the repository are not bumped by hand. The workflow stamps the
version from the tag.

## Re-running a release

Dispatch the workflow **from the tag**, not from `main`. The environment
admits `v*` tags only, so a dispatch from `main` can never publish:

```bash
gh workflow run release.yml --ref v0.4.9 -f tag=v0.4.9
```

If the release already exists and its assets must be replaced, add the
`overwrite` input. Without it, the publish step refuses to replace them:

```bash
gh workflow run release.yml --ref v0.4.9 -f tag=v0.4.9 -f overwrite=true
```

A dispatch runs `release.yml` as it was at the tag. A fix made to the workflow
after the tag doesn't apply to a re-run. Release that fix under a new tag.

## Checking the settings

An admin can read both settings back:

```bash
gh api repos/ix-infrastructure/Ix/rulesets                # lists the rulesets and their ids
gh api repos/ix-infrastructure/Ix/rulesets/<id>           # the tag ruleset's targets, rules and bypass actors
gh api repos/ix-infrastructure/Ix/environments/release
```

Check that the tag ruleset is `active`, targets `refs/tags/v*`, has the three
restrict rules and lists only the team as a bypass actor. Check that the
environment has the team as its only required reviewer, `prevent_self_review`
true, `can_admins_bypass` false, and one tag deployment policy, `v*`.
