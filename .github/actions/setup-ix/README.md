# Set up Ix

This composite action downloads the Ix CLI release for the current GitHub Actions
runner, verifies the asset against the checksum published with that release, and
adds the extracted `ix` command to `PATH`.

## Use

After this action is merged into Ix, reference it from another repository using
the full commit SHA:

```yaml
- uses: ix-infrastructure/Ix/.github/actions/setup-ix@<full-commit-sha>
  with:
    version: latest
```

`version` defaults to `latest`. The action tries GitHub's release API first and
falls back to the `/releases/latest` web redirect if the API is unavailable or
rate-limited. To install an exact release, use its version with or without the
`v` prefix:

```yaml
- uses: ix-infrastructure/Ix/.github/actions/setup-ix@<full-commit-sha>
  with:
    version: 0.12.0
    sha256: <expected-64-character-sha256>
```

The action always verifies the checksum published alongside the release asset.
That checksum is distributed with the asset, so it detects a damaged or
mismatched download but does not independently prove who published it: replacing
both the asset and its checksum would pass this check. The optional `sha256`
input adds a second check against a checksum supplied by the caller.

Use `sha256` with an exact `version`, not `latest`. A checksum identifies one
platform's archive, so each operating system and architecture in a matrix needs
its own checksum. The resolved version is available as the action's `version`
output. This action does not yet verify GitHub artifact attestations; before
adding that check, confirm attestations exist for the oldest supported release.

## Supported runners

| Runner | Ix asset |
| --- | --- |
| Linux x64 | `linux-amd64` |
| Linux ARM64 | `linux-arm64` |
| macOS ARM64 | `darwin-arm64` |
| Windows x64 | `windows-amd64` |

Other operating-system and architecture combinations fail with an explicit
error. Ix requires Node.js 22 or newer. Set up Node.js in the calling workflow
before this action: resolving `latest` on Linux and macOS uses Node.js, and the
installed CLI needs Node.js to run.
