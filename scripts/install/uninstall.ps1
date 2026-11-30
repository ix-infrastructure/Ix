# Copyright 2026 Ix Infrastructure Inc.

# ─────────────────────────────────────────────────────────────────────────────
# Ix — Windows Uninstaller (PowerShell)
#
# Usage:
#   irm https://ix-infra.com/uninstall.ps1 | iex
# ─────────────────────────────────────────────────────────────────────────────

$ErrorActionPreference = "Stop"

$IxHome = if ($env:IX_HOME) { $env:IX_HOME } else { "$env:USERPROFILE\.ix" }
$IxBin = Join-Path $IxHome "bin"
$CliDir = Join-Path $IxHome "cli"
$ComposeDir = Join-Path $IxHome "backend"
$ComposeFile = Join-Path $ComposeDir "docker-compose.yml"
$BackendVersion = Join-Path $IxHome ".backend-version"
$Launcher = Join-Path $IxBin "ix.cmd"
$Failed = $false

function Write-Ok($msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow }

function Test-IxReparsePoint($path) {
    try {
        $entry = Get-Item -LiteralPath $path -Force -ErrorAction Stop
        return (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
        return $false
    }
}

function Test-IxLauncher($path) {
    if (Test-IxReparsePoint $path) { return $false }
    try {
        $content = [IO.File]::ReadAllText($path)
    } catch {
        return $false
    }
    # Current launchers carry an explicit marker. Accept the exact recovery
    # sentence emitted by the previous installer as a legacy ownership
    # signature so existing installations remain upgradeable/removable.
    $hasOwnershipMarker = $content -match '(?m)^REM Ix installer-managed launcher\r?$'
    $hasLegacyOwnershipSignature = $content -match "(?m)^echo   An 'ix upgrade' from a version before 0\.9\.0 moved the CLI and left\r?$"
    return (
        ($hasOwnershipMarker -or $hasLegacyOwnershipSignature) -and
        ($content -match '(?m)^if not exist ".*cli\\ix\.cmd" goto :ix_missing\r?$') -and
        ($content -match '(?m)^".*cli\\ix\.cmd" %\*\r?$') -and
        ($content -match '(?m)^:ix_missing\r?$')
    )
}

# Delete an Ix-owned tree without ever recursing through a junction or symlink.
# Reparse points are unlinked as leaves; only ordinary directories are walked.
function Remove-IxTree($path) {
    $entry = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    $attributes = $entry.Attributes
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
            [IO.Directory]::Delete($path, $false)
        } else {
            [IO.File]::Delete($path)
        }
        return
    }

    if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
        foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($path)) {
            Remove-IxTree $child
        }
        [IO.Directory]::Delete($path, $false)
    } else {
        [IO.File]::Delete($path)
    }
}

function Remove-EmptyDirectory($path) {
    if (Test-IxReparsePoint $path) { return }
    try {
        $entries = [IO.Directory]::GetFileSystemEntries($path)
        if ($entries.Length -eq 0) {
            [IO.Directory]::Delete($path, $false)
            Write-Ok "Removed empty directory $path"
        }
    } catch {
        # A non-empty or inaccessible user directory is intentionally retained.
    }
}

# IX_HOME is the ownership boundary. Refuse the whole operation if it, or one
# of the owned top-level directories, is a reparse point. This prevents even
# read-only probing from turning into cleanup through an external target.
$homeEntry = Get-Item -LiteralPath $IxHome -Force -ErrorAction SilentlyContinue
if ($null -eq $homeEntry) {
    # No IX_HOME means there is nothing to uninstall. LiteralPath also means
    # wildcard characters in a requested path are treated as ordinary text.
    Write-Host "  (IX_HOME does not exist - nothing to remove)"
    Write-Host "  Done. Ix has been uninstalled."
    exit 0
}
if (($homeEntry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    Write-Warn "Refusing to uninstall through an IX_HOME reparse point: $IxHome"
    exit 1
}
if (($homeEntry.Attributes -band [IO.FileAttributes]::Directory) -eq 0) {
    Write-Warn "Refusing to uninstall because IX_HOME is not a directory: $IxHome"
    exit 1
}

foreach ($ownedDirectory in @($IxBin, $CliDir, $ComposeDir)) {
    if (Test-IxReparsePoint $ownedDirectory) {
        Write-Warn "Refusing to uninstall through an Ix-owned directory reparse point: $ownedDirectory"
        exit 1
    }
}
if (Test-IxReparsePoint $ComposeFile) {
    Write-Warn "Refusing to pass or remove a reparse-point compose file: $ComposeFile"
    exit 1
}

Write-Host ""
Write-Host "+" + ("=" * 42) + "+" -ForegroundColor Cyan
Write-Host "|       Ix - Uninstall              |" -ForegroundColor Cyan
Write-Host "+" + ("=" * 42) + "+" -ForegroundColor Cyan
Write-Host ""

# -- 1. Stop backend ---------------------------------------------------------

Write-Host "-- Removing backend --"
if (Test-Path -LiteralPath $ComposeFile -PathType Leaf) {
    try {
        if ($env:IX_KEEP_DATA -eq "1") {
            & docker compose -f $ComposeFile down 2>&1 | Out-Null
        } else {
            & docker compose -f $ComposeFile down -v 2>&1 | Out-Null
        }
        if ($LASTEXITCODE -ne 0) {
            throw "docker compose down exited with code $LASTEXITCODE"
        }
        Remove-Item -LiteralPath $ComposeFile -Force
        Write-Ok "Stopped backend and removed its Compose file"
    } catch {
        Write-Warn "Could not stop the backend; kept $ComposeFile ($($_.Exception.Message))"
        $Failed = $true
    }
} else {
    Write-Host "  (no backend compose file found - skipping)"
}

# -- 2. Remove CLI payload and launcher --------------------------------------

Write-Host ""
Write-Host "-- Removing ix CLI --"
if (Test-Path -LiteralPath $CliDir) {
    try {
        Remove-IxTree $CliDir
        Write-Ok "Removed $CliDir"
    } catch {
        Write-Warn "Could not completely remove CLI payload: $($_.Exception.Message)"
        $Failed = $true
    }
}

if (Test-Path -LiteralPath $Launcher) {
    if (Test-IxReparsePoint $Launcher) {
        Write-Warn "Kept launcher reparse point: $Launcher"
        $Failed = $true
    } elseif (Test-IxLauncher $Launcher) {
        try {
            Remove-Item -LiteralPath $Launcher -Force
            Write-Ok "Removed $Launcher"
        } catch {
            Write-Warn "Could not remove Ix launcher: $($_.Exception.Message)"
            $Failed = $true
        }
    } else {
        Write-Warn "Kept existing command because it is not the Ix-managed launcher: $Launcher"
    }
}

# Remove only the exact PATH entry Ix added. Do not substring-match a different
# path that happens to contain the IX_HOME text.
$userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
if (-not [string]::IsNullOrEmpty($userPath)) {
    $targetPath = [IO.Path]::GetFullPath($IxBin).TrimEnd('\')
    $newPath = ($userPath -split ';' | Where-Object {
        $entry = $_.Trim().Trim('"').TrimEnd('\')
        -not [StringComparer]::OrdinalIgnoreCase.Equals($entry, $targetPath)
    }) -join ';'
    if ($newPath -ne $userPath) {
        [Environment]::SetEnvironmentVariable("PATH", $newPath, "User")
        Write-Ok "Removed $IxBin from user PATH"
    }
}

# -- 3. Remove the installer-owned version stamp -----------------------------

if (Test-IxReparsePoint $BackendVersion) {
    Write-Warn "Kept backend version stamp reparse point: $BackendVersion"
    $Failed = $true
} elseif (Test-Path -LiteralPath $BackendVersion -PathType Leaf) {
    try {
        Remove-Item -LiteralPath $BackendVersion -Force
        Write-Ok "Removed $BackendVersion"
    } catch {
        Write-Warn "Could not remove backend version stamp: $($_.Exception.Message)"
        $Failed = $true
    }
} elseif (Test-Path -LiteralPath $BackendVersion) {
    Write-Warn "Kept backend version stamp path because it is not a regular file: $BackendVersion"
    $Failed = $true
}

# Keep user data and custom tools. Only remove directories that are now empty.
Remove-EmptyDirectory $IxBin
Remove-EmptyDirectory $ComposeDir
Remove-EmptyDirectory $IxHome

Write-Host ""
if ($Failed) {
    Write-Warn "Ix uninstall was incomplete. Review the preserved paths above and retry after resolving them."
    exit 1
}

Write-Host "  Done. Ix has been uninstalled."
Write-Host "  Open a new terminal for PATH changes to take effect."
Write-Host ""
