# Releasing

This runbook is for repository admins and release maintainers. Contributors
don't need it: see [CONTRIBUTING](../CONTRIBUTING.md).

A release is published by `.github/workflows/release.yml` when a `v*` tag is
pushed (see [Install layouts and the release](architecture.md#install-layouts-and-the-release)).
The workflow checks the tagged commit, builds every platform, then pauses for
an approval before it publishes. Two settings govern that path: who may create
or move a `v*` tag, and who approves the job that publishes. Neither can live
in the workflow. Both are repository settings, and only a repository admin can
change them. This page describes the workflow's gates, those settings, and how
to check them.

They govern the tag-triggered path only. They do not decide on their own who
can publish: anyone with write access can still change a release by other
routes (see [What these settings don't cover](#what-these-settings-dont-cover)).
Write access to the repository is the real boundary.

## What the workflow checks

`release.yml` runs these jobs in order on a tag push or a dispatch:

1. **`validate-release`** checks out the tag and refuses to go on unless the
   tagged commit is an ancestor of `main` and has a completed, successful
   `CI Passed` check run from GitHub Actions. It records the commit's SHA, and
   every later job works from that SHA.
2. **`compass`** builds the System Compass bundle once.
3. **`build`** packages the CLI on a native runner per platform. Each leg
   refuses to build unless the checked-out commit carries the tag being
   released.
4. **The `release` job** declares `environment: release`, so it waits for an
   approval in the `release` environment before any of its steps run. Once
   approved, it checks that the tag still exists on `origin` and still points
   at the commit `validate-release` checked, then attests the archives,
   creates the GitHub release and opens the Homebrew formula PR.
5. **`verify-install`** runs the Windows install check
   (`windows-install.yml`) against the published release.

Pull-request packaging dry runs skip `validate-release`'s checks, `compass`,
the `release` job and `verify-install`: they build and package only, and never
ask for an approval. A `dry_run` dispatch skips the `release` job and
`verify-install` the same way.

## Who approves a release

The `release` environment lists the repository admins individually as its
required reviewers. Any one of them can approve, but not the person who
started the run: the environment prevents self-review. So a release needs a
second admin, and with fewer than two available, it waits for an approval
nobody can give.

To change who can approve, edit the environment's required reviewers. If the
list grows, a GitHub team (for example `release-maintainers`) named in both the
environment and the tag ruleset turns adding or removing a maintainer into a
team membership change instead of an edit to either setting.

## Tag ruleset

The tag ruleset `release tags (v*)` (**Settings → Rules → Rulesets**):

| Setting | Value |
|---|---|
| Enforcement status | Active |
| Target tags | include by pattern `refs/tags/v*` |
| Rules | *Restrict creations*, *Restrict updates*, *Restrict deletions*, *Block force pushes* |
| Bypass list | the *Repository admin* role, mode *Always allow* |

With this in place, someone with write access but no admin role cannot push a
`v*` tag, so cannot start a release by pushing one, and cannot move or delete a
published tag to point a release at other code. It does not stop them from
dispatching the workflow or editing a release directly; see
[What these settings don't cover](#what-these-settings-dont-cover). An admin can
also edit or disable the ruleset, and the organization audit log records that.

The workflow itself never creates a tag, so the ruleset doesn't need to exempt
`github-actions[bot]`. The Homebrew step pushes a `chore/brew-update-v…`
branch, which the ruleset doesn't cover.

## The `release` environment

The `release` environment (**Settings → Environments → release**):

| Setting | Value |
|---|---|
| Required reviewers | the repository admins, listed individually |
| Prevent self-review | on |
| Allow administrators to bypass configured protection rules | on |
| Wait timer | none |
| Deployment branches and tags | *Selected branches and tags*, with one **tag** rule `v*` and no branch rule |
| Environment secrets | none: the `release` job publishes with the run's `GITHUB_TOKEN` |

Allowing no branch means the `release` job cannot run in the environment when
the run was started from `main` or any other branch. Only a run whose ref is a
`v*` tag can. A rule allowing `main` would let any commit on `main` deploy
under the `release` environment. The rule only binds jobs that name the
environment: a workflow on a branch that leaves `environment:` out is not
gated by it.

Because administrators may bypass the protection rules, an admin can start the
`release` job without a second admin's approval. Every required reviewer is
also an admin, so the approval is a check that a second person saw the
release, not a hard barrier. Turning the bypass off makes the approval
binding; nothing in the workflow depends on it either way.

Don't delete the environment. A job that names an environment which doesn't
exist makes GitHub create it with no protection rules, and the `release` job
would then publish without waiting.

## Cutting a release

A release maintainer tags a commit on `main` that has a successful `CI Passed`
check, and pushes the tag (CONTRIBUTING shows how to wait for that check):

```bash
git tag v0.4.9 <commit>
git push origin v0.4.9
```

The workflow validates the commit and builds every platform. The `release`
job then pauses with *Waiting for review*, and another admin approves it from
the run's page (**Review deployments**). Only after that approval does the job
recheck the tag and publish. A rejected or expired approval publishes nothing;
re-run the release from the tag to try again. A tag with a pre-release suffix
(`v0.9.0-rc.1`) matches `v*` too and is handled the same way.

Versions in the repository are not bumped by hand. The workflow stamps the
version from the tag.

## Re-running a release

Dispatch the workflow **from the tag**, not from `main`. The environment
admits `v*` tags only, so a dispatch from `main` stops at the `release` job.
A dispatch from the tag pauses for the same approval as a tag push:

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

That includes the gates themselves. Only tags cut after #1176 carry a
`release.yml` with `validate-release` and a `release` job that names the
environment; every tag cut before it lacks both. Re-dispatching any such
older tag runs its old `release.yml`, which publishes, or with `overwrite`
replaces the assets, with no approval. The ruleset blocks creating and moving tags, not
dispatching from tags that already exist.

## What these settings don't cover

The ruleset and the environment control the tag-triggered release and the
`release` job of tags cut after #1176. Anyone with write access can still
publish or change a release without either:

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

Check that the tag ruleset is `active`, targets `refs/tags/v*`, has the
creation, update, deletion and non-fast-forward rules, and lists only the
*Repository admin* role as a bypass actor. Check that the environment's
`required_reviewers` rule lists the admins you expect, with
`prevent_self_review` true, and that `deployment_branch_policy` has
`custom_branch_policies` true and `protected_branches` false. The response's
`can_admins_bypass` says whether admins may skip the approval. The environment
endpoint returns only those two policy booleans, not the patterns: the
`deployment-branch-policies` endpoint lists them. Check that it returns one
policy, named `v*` with type `tag`, and nothing else.
