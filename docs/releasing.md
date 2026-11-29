# Releasing

This runbook is for repository admins and release maintainers. Contributors
don't need it: see [CONTRIBUTING](../CONTRIBUTING.md).

A release is published by `.github/workflows/release.yml` when a `v*` tag is
pushed (see [Install layouts and the release](architecture.md#install-layouts-and-the-release)).
Two settings govern that path: who may create or move a `v*` tag, and who
approves the job that publishes. Neither can live in the workflow. Both are
repository settings, and only a repository admin can change them. This page
lists those settings and how to check them.

They govern the tag-triggered path only. They do not decide on their own who
can publish: anyone with write access can still change a release by other
routes (see [What these settings don't cover](#what-these-settings-dont-cover)).
Write access to the repository is the real boundary.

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
a `v*` tag, so cannot start a release by pushing one, and cannot move or delete
a published tag to point a release at other code. It does not stop them from
dispatching the workflow or editing a release directly; see
[What these settings don't cover](#what-these-settings-dont-cover). Admins are left off the bypass list on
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

Allowing no branch means a job that names the environment cannot run in it
when the run was started from `main` or any other branch. Only a run whose ref
is a `v*` tag can. A rule allowing `main` would let any commit on `main` deploy
under the `release` environment. The rule only binds jobs that name the
environment: a workflow on a branch that leaves `environment:` out is not
gated by it.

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

The workflow builds every platform, then the `release` job publishes. Until
#1176 lands, it publishes as soon as every `build` leg passes, with no
approval. Once #1176 lands, the `release` job waits for an approval instead,
and another member of `release-maintainers` approves it from the run's page
(**Review deployments**). A tag with a pre-release suffix (`v0.9.0-rc.1`)
matches `v*` too and is handled the same way.

Versions in the repository are not bumped by hand. The workflow stamps the
version from the tag.

## Re-running a release

Dispatch the workflow **from the tag**, not from `main`. Once #1176 lands, the
environment admits `v*` tags only, so a dispatch from `main` stops at the
`release` job. Until then, a dispatch from any ref publishes without approval:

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

That includes the environment gate itself. Only tags cut after #1176 carry a
`release.yml` whose `release` job names the environment. Re-dispatching any
older tag runs its old `release.yml`, which publishes, or with `overwrite`
replaces the assets, with no approval. The ruleset blocks creating and moving
tags, not dispatching from tags that already exist.

## What these settings don't cover

The ruleset and the environment control the tag-triggered release and, once
#1176 lands, the `release` job of tags cut after it. Anyone with write access
can still publish or change a release without either:

- **Directly.** The write role can create and edit releases, and upload or
  delete their assets, from the web UI or the releases API.
- **From a branch.** A workflow pushed on any branch can declare
  `permissions: contents: write` and publish with its own `GITHUB_TOKEN`. The
  environment has no secrets to withhold, so it gates only jobs that name it.
- **By dispatch.** `release.yml` can be dispatched from a branch whose copy of
  the workflow leaves `environment:` out, or from a tag cut before #1176 (see
  above), with `overwrite=true`.

So keep write access to people you would trust to publish. If published
assets must never change, GitHub's *immutable releases* repository setting
locks a release's assets and tag once it is published; check GitHub's
documentation for which releases it applies to. It also blocks the `overwrite`
re-run above, so a fix ships under a new tag.

## Checking the settings

An admin can read both settings back:

```bash
gh api repos/ix-infrastructure/Ix/rulesets                # lists the rulesets and their ids
gh api repos/ix-infrastructure/Ix/rulesets/<id>           # the tag ruleset's targets, rules and bypass actors
gh api repos/ix-infrastructure/Ix/environments/release
gh api repos/ix-infrastructure/Ix/environments/release/deployment-branch-policies
```

Check that the tag ruleset is `active`, targets `refs/tags/v*`, has the three
restrict rules and lists only the team as a bypass actor. Check that the
environment has the team as its only required reviewer, `prevent_self_review`
true, `can_admins_bypass` false, and `deployment_branch_policy` with
`custom_branch_policies` true and `protected_branches` false. The environment
endpoint returns only those two booleans, not the patterns: the
`deployment-branch-policies` endpoint lists them. Check that it returns one
policy, named `v*` with type `tag`, and nothing else.
