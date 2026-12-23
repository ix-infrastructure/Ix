# Copyright 2026 Ix Infrastructure Inc.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Write-GitHubFileLine {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Value
    )
    $utf8WithoutBom = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false
    [System.IO.File]::AppendAllText($Path, $Value + [Environment]::NewLine, $utf8WithoutBom)
}

function Invoke-Download {
    param(
        [Parameter(Mandatory = $true)][string]$Uri,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    & curl.exe -fsSL --retry 3 --retry-delay 2 --retry-all-errors -o $Destination $Uri
    if ($LASTEXITCODE -ne 0) {
        throw "Could not download '$Uri' (curl exit code $LASTEXITCODE)."
    }
}

if ($env:RUNNER_OS -ne "Windows" -or $env:RUNNER_ARCH -ne "X64") {
    throw "Unsupported runner platform: $($env:RUNNER_OS)/$($env:RUNNER_ARCH). Ix publishes a Windows x64 asset only."
}

$versionInput = if ($env:IX_VERSION) { $env:IX_VERSION.Trim() } else { "latest" }
if ($versionInput -eq "latest") {
    $version = ""
    try {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/ix-infrastructure/Ix/releases/latest" `
            -Headers @{ Accept = "application/vnd.github+json" } -ErrorAction Stop
        $version = [string]$release.tag_name -replace "^v", ""
    }
    catch {}
    if (-not $version) {
        try {
            $headers = & curl.exe -fsSI "https://github.com/ix-infrastructure/Ix/releases/latest" 2>$null
            if ($LASTEXITCODE -eq 0) {
                foreach ($line in $headers) {
                    if ($line -match '^[Ll]ocation:\s*\S*/releases/tag/v([^/?\s]+)') {
                        $version = $Matches[1]
                        break
                    }
                }
            }
        }
        catch {}
    }
    if (-not $version) {
        throw "Could not resolve the latest Ix release. Set the action's version input to an exact release, for example version: 0.14.0, to install that release instead."
    }
}
else {
    $version = $versionInput -replace "^v", ""
}

$semverPattern = "^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$"
if ($version -notmatch $semverPattern) {
    throw "Invalid Ix version '$versionInput'. Use 'latest' or a semantic version such as '0.14.0'."
}

$expectedSha256 = if ($env:IX_SHA256) { $env:IX_SHA256.Trim() } else { "" }
if ($expectedSha256 -and $expectedSha256 -notmatch "^[0-9a-fA-F]{64}$") {
    throw "The sha256 input must contain exactly 64 hexadecimal characters."
}

$assetName = "ix-$version-windows-amd64.zip"
$releaseUrl = "https://github.com/ix-infrastructure/Ix/releases/download/v$version"
$installRoot = Join-Path $env:RUNNER_TEMP "ix-setup-$version-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $installRoot | Out-Null
$archivePath = Join-Path $installRoot $assetName
$checksumPath = "$archivePath.sha256"

Invoke-Download -Uri "$releaseUrl/$assetName" -Destination $archivePath
Invoke-Download -Uri "$releaseUrl/$assetName.sha256" -Destination $checksumPath

$checksumLine = Get-Content -LiteralPath $checksumPath | Select-Object -First 1
if ($checksumLine -notmatch "^([0-9a-fA-F]{64})(?:\s+.*)?$") {
    throw "The published checksum for '$assetName' is missing or malformed."
}
$publishedSha256 = $Matches[1].ToLowerInvariant()
$actualSha256 = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()

if ($actualSha256 -ne $publishedSha256) {
    throw "The downloaded asset checksum does not match the release's published checksum."
}
if ($expectedSha256 -and $actualSha256 -ne $expectedSha256.ToLowerInvariant()) {
    throw "The downloaded asset checksum does not match the sha256 input."
}

$extractRoot = Join-Path $installRoot "extracted"
New-Item -ItemType Directory -Path $extractRoot | Out-Null
& tar.exe -xf $archivePath -C $extractRoot
if ($LASTEXITCODE -ne 0) {
    throw "Could not extract '$assetName' (tar exit code $LASTEXITCODE)."
}
$cliDirectory = Join-Path $extractRoot "ix-$version-windows-amd64"
if (-not (Test-Path -LiteralPath (Join-Path $cliDirectory "ix.cmd") -PathType Leaf)) {
    throw "The Ix archive did not contain ix.cmd at '$cliDirectory'."
}
if (-not $env:GITHUB_PATH -or -not $env:GITHUB_OUTPUT) {
    throw "GITHUB_PATH and GITHUB_OUTPUT must be set by the GitHub Actions runner."
}

Write-GitHubFileLine -Path $env:GITHUB_PATH -Value $cliDirectory
Write-GitHubFileLine -Path $env:GITHUB_OUTPUT -Value "version=$version"
Write-Output "Installed Ix $version for windows-amd64."
