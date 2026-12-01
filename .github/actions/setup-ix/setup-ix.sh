#!/usr/bin/env bash
# Copyright 2026 Ix Infrastructure Inc.

set -euo pipefail

fail() {
  echo "::error::$*" >&2
  exit 1
}

case "${RUNNER_OS:-}/${RUNNER_ARCH:-}" in
  Linux/X64) target="linux-amd64"; archive_extension="tar.gz" ;;
  Linux/ARM64) target="linux-arm64"; archive_extension="tar.gz" ;;
  macOS/ARM64) target="darwin-arm64"; archive_extension="tar.gz" ;;
  macOS/X64)
    fail "Ix does not publish an asset for macOS x64."
    ;;
  Windows/*)
    fail "The Windows setup step must use setup-ix.ps1."
    ;;
  *)
    fail "Unsupported runner platform: ${RUNNER_OS:-unknown}/${RUNNER_ARCH:-unknown}."
    ;;
esac

version_input="${IX_VERSION:-latest}"
if [[ "$version_input" == "latest" ]]; then
  latest_tag=""
  if release_json="$(curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors \
    https://api.github.com/repos/ix-infrastructure/Ix/releases/latest 2>/dev/null)"; then
    latest_tag="$(node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(r.tag_name || "")' \
      <<< "$release_json" 2>/dev/null || true)"
  fi
  if [[ -z "$latest_tag" ]]; then
    location="$(curl -fsSI https://github.com/ix-infrastructure/Ix/releases/latest 2>/dev/null \
      | tr -d '\r' \
      | sed -n 's/^[Ll]ocation:[[:space:]]*//p' \
      | tail -1 || true)"
    latest_tag="$(sed -n 's#.*/releases/tag/v\([^/?]*\).*#\1#p' <<< "$location")"
  fi
  if [[ -z "$latest_tag" ]]; then
    fail "Could not resolve the latest Ix release. Set the action's version input to an exact release, for example version: 0.14.0, to install that release instead."
  fi
  version="${latest_tag#v}"
else
  version="$version_input"
  version="${version#v}"
fi

if [[ ! "$version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
  fail "Invalid Ix version '$version_input'. Use 'latest' or a semantic version such as '0.14.0'."
fi

expected_sha256="${IX_SHA256:-}"
if [[ -n "$expected_sha256" && ! "$expected_sha256" =~ ^[[:xdigit:]]{64}$ ]]; then
  fail "The sha256 input must contain exactly 64 hexadecimal characters."
fi

asset_name="ix-${version}-${target}.${archive_extension}"
release_url="https://github.com/ix-infrastructure/Ix/releases/download/v${version}"
runner_temp="${RUNNER_TEMP:-${TMPDIR:-.}}"
install_root="$(mktemp -d "${runner_temp%/}/ix-setup-${version}.XXXXXX")"
archive_path="$install_root/$asset_name"
checksum_path="$archive_path.sha256"

curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors \
  -o "$archive_path" "$release_url/$asset_name" \
  || fail "Could not download Ix release asset '$asset_name'."
curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors \
  -o "$checksum_path" "$release_url/$asset_name.sha256" \
  || fail "Could not download the published checksum for '$asset_name'."

published_sha256="$(awk 'NR == 1 { print substr($0, 1, 64); exit }' "$checksum_path")"
if [[ ! "$published_sha256" =~ ^[[:xdigit:]]{64}$ ]]; then
  fail "The published checksum for '$asset_name' is missing or malformed."
fi

if command -v sha256sum >/dev/null 2>&1; then
  actual_sha256="$(sha256sum "$archive_path" | cut -d ' ' -f 1)"
elif command -v shasum >/dev/null 2>&1; then
  actual_sha256="$(shasum -a 256 "$archive_path" | cut -d ' ' -f 1)"
else
  fail "This runner has neither sha256sum nor shasum available."
fi

published_sha256="$(printf '%s' "$published_sha256" | tr '[:upper:]' '[:lower:]')"
actual_sha256="$(printf '%s' "$actual_sha256" | tr '[:upper:]' '[:lower:]')"
if [[ "$actual_sha256" != "$published_sha256" ]]; then
  fail "The downloaded asset checksum does not match the release's published checksum."
fi

if [[ -n "$expected_sha256" ]]; then
  expected_sha256="$(printf '%s' "$expected_sha256" | tr '[:upper:]' '[:lower:]')"
  if [[ "$actual_sha256" != "$expected_sha256" ]]; then
    fail "The downloaded asset checksum does not match the sha256 input."
  fi
fi

extract_root="$install_root/extracted"
mkdir -p "$extract_root"
tar -xzf "$archive_path" -C "$extract_root"
cli_directory="$extract_root/ix-${version}-${target}"
if [[ ! -x "$cli_directory/ix" ]]; then
  fail "The Ix archive did not contain an executable at '$cli_directory/ix'."
fi

if [[ -z "${GITHUB_PATH:-}" || -z "${GITHUB_OUTPUT:-}" ]]; then
  fail "GITHUB_PATH and GITHUB_OUTPUT must be set by the GitHub Actions runner."
fi
printf '%s\n' "$cli_directory" >> "$GITHUB_PATH"
printf 'version=%s\n' "$version" >> "$GITHUB_OUTPUT"
echo "Installed Ix $version for $target."
