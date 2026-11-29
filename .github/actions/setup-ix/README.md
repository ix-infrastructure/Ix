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

`version` defaults to `latest`. To install an exact release, use its version with
or without the `v` prefix:

```yaml
- uses: ix-infrastructure/Ix/.github/actions/setup-ix@<full-commit-sha>
  with:
    version: 0.12.0
    sha256: <expected-64-character-sha256>
```

The action always verifies the checksum published alongside the release asset.
The optional `sha256` input adds a second check against a caller-provided
expected checksum. The resolved version is available as the action's `version`
output.

## Supported runners

| Runner | Ix asset |
| --- | --- |
| Linux x64 | `linux-amd64` |
| Linux ARM64 | `linux-arm64` |
| macOS ARM64 | `darwin-arm64` |
| Windows x64 | `windows-amd64` |

Other operating-system and architecture combinations fail with an explicit
error. Ix itself requires Node.js 22 or newer; set up Node.js in the calling
workflow before running `ix`.
