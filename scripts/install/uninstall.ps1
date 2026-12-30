# Copyright 2026 Ix Infrastructure Inc.

# -----------------------------------------------------------------------------
# Ix - Windows Uninstaller (PowerShell)
#
# Usage:
#   irm https://ix-infra.com/uninstall.ps1 | iex
# -----------------------------------------------------------------------------

$ErrorActionPreference = "Stop"

$IxHome = if ($env:IX_HOME) { $env:IX_HOME } else { "$env:USERPROFILE\.ix" }
$IxBin = Join-Path $IxHome "bin"
$CliDir = Join-Path $IxHome "cli"
$ComposeDir = Join-Path $IxHome "backend"
$ComposeFile = Join-Path $ComposeDir "docker-compose.yml"
$BackendVersion = Join-Path $IxHome ".backend-version"
$CliOwnerFile = Join-Path $IxHome ".ix-owner"
$CliOwnerMarker = "Ix-Managed-CLI: https://github.com/ix-infrastructure/Ix"
$Launcher = Join-Path $IxBin "ix.cmd"
$Failed = $false

function Write-Ok($msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow }

# Harden an owned directory: drop inherited ACEs and grant full control only to
# the current user, SYSTEM and Administrators.
function Set-IxHomeAcl($path) {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $hardened = New-Object System.Security.AccessControl.DirectorySecurity
    $hardened.SetAccessRuleProtection($true, $false)
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    foreach ($hardenedSid in @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544')) {
        # Construct from a SID: a string is resolved as an NTAccount name, which
        # some locales cannot map for well-known SIDs.
        $hardenedRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            (New-Object System.Security.Principal.SecurityIdentifier($hardenedSid)),
            [System.Security.AccessControl.FileSystemRights]::FullControl,
            $inheritance,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow)
        $hardened.AddAccessRule($hardenedRule)
    }
    Set-Acl -LiteralPath $path -AclObject $hardened -ErrorAction Stop
}

function Get-IxFullPathLiteral($path) {
    # [IO.Path]::GetFullPath rejects '*' and '?' on .NET Framework (measured:
    # "Invalid characters in path" for a literal home-* path), but both are
    # legal literal NTFS file name characters. Mask them so '.' and '..' still
    # normalize, then restore them: a refused uninstall of an existing literal
    # wildcard path is allowed, expanding it into neighbors is not.
    $masked = $path.Replace('*', [string][char]0xE000).Replace('?', [string][char]0xE001)
    $normalized = [IO.Path]::GetFullPath($masked)
    return $normalized.Replace([string][char]0xE000, '*').Replace([string][char]0xE001, '?')
}

function Test-IxReparsePoint($path) {
    try {
        $fullPath = Get-IxFullPathLiteral $path
        $root = [IO.Path]::GetPathRoot($fullPath)
        $current = $root
        $relative = $fullPath.Substring($root.Length)
        foreach ($component in ($relative -split '[\\/]+' | Where-Object { $_ })) {
            $current = Join-Path $current $component
            $entry = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
            if ($null -eq $entry) {
                # Enumerate the parent so dangling symlinks/junctions are
                # inspected as directory entries rather than treated as absent.
                $parent = [IO.Path]::GetDirectoryName($current)
                $leaf = [IO.Path]::GetFileName($current)
                if (-not (Test-Path -LiteralPath $parent -PathType Container)) { return $false }
                try {
                    $entry = Get-ChildItem -LiteralPath $parent -Force -ErrorAction Stop |
                        Where-Object { $_.Name -ieq $leaf } | Select-Object -First 1
                } catch {
                    return $true
                }
                if ($null -eq $entry) { return $false }
            }
            $attributes = $entry.Attributes
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $true }
        }
        return $false
    } catch {
        return $true
    }
}

function Test-IxHomeSecurity($path) {
    try {
        if (Test-IxReparsePoint $path) { return $false }
        $acl = Get-Acl -LiteralPath $path -ErrorAction Stop
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $currentSid = $identity.User.Value
        $adminSid = 'S-1-5-32-544'
        $ownerSid = if ($acl.Owner -match '^S-\d-') { $acl.Owner } else { ([System.Security.Principal.NTAccount]::new($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
        $isAdmin = @($identity.Groups | ForEach-Object { $_.Value }) -contains $adminSid
        if ($ownerSid -ne $currentSid -and -not ($ownerSid -eq $adminSid -and $isAdmin)) { return $false }

        $trustedSids = @($currentSid, 'S-1-5-18', $adminSid)
        $writeRights = [int64]([System.Security.AccessControl.FileSystemRights]::Write -bor
            [System.Security.AccessControl.FileSystemRights]::Modify -bor
            [System.Security.AccessControl.FileSystemRights]::FullControl -bor
            [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
            [System.Security.AccessControl.FileSystemRights]::Delete -bor
            [System.Security.AccessControl.FileSystemRights]::ChangePermissions -bor
            [System.Security.AccessControl.FileSystemRights]::TakeOwnership)
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
            $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
            if ($sid -eq 'S-1-3-0' -and ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
            if ($trustedSids -notcontains $sid -and (([int64]$rule.FileSystemRights -band $writeRights) -ne 0)) { return $false }
        }
        return $true
    } catch {
        return $false
    }
}

function Test-IxLegacyLauncher($content) {
    $normalized = $content -replace "`r`n", "`n"
    # Windows installers 0.7.0 through 0.8.x pointed at a version-nested
    # cli\ix-<version>-windows-amd64\ix.cmd. 0.9.0 through 0.9.1 used the flat
    # cli\ix.cmd path. Accept only those exact two-line launchers.
    if ($normalized -match '^@echo off\n"%~dp0\.\.\\cli\\ix-[0-9][0-9A-Za-z.+-]*-windows-amd64\\ix\.cmd" %\*\n?$') { return $true }
    if ($normalized -match '^@echo off\n"%~dp0\.\.\\cli\\ix\.cmd" %\*\n?$') { return $true }
    return $false
}

function Test-IxLauncher($path) {
    if (Test-IxReparsePoint $path) { return $false }
    try {
        $content = [IO.File]::ReadAllText($path)
    } catch {
        return $false
    }
    if (Test-IxLegacyLauncher $content) { return $true }
    # Current launchers carry an explicit marker. Accept the exact recovery
    # sentence emitted by the previous installer as a legacy ownership
    # signature so existing installations remain upgradeable/removable.
    $hasOwnershipMarker = $content -match '(?m)^REM Ix installer-managed launcher\r?$'
    $hasLegacyOwnershipSignature = $content -match "(?m)^echo   An 'ix upgrade' from a version before 0\.9\.0 moved the CLI and left\r?$"
    return (
        ($hasOwnershipMarker -or $hasLegacyOwnershipSignature) -and
        ($content -match '(?m)^if not exist "%~dp0\.\.\\cli\\ix\.cmd" goto :ix_missing\r?$') -and
        ($content -match '(?m)^"%~dp0\.\.\\cli\\ix\.cmd" %\*\r?$') -and
        ($content -match '(?m)^:ix_missing\r?$')
    )
}

function Test-IxCliOwner {
    if (Test-IxReparsePoint $CliOwnerFile) { return $false }
    if (-not (Test-Path -LiteralPath $CliOwnerFile -PathType Leaf)) { return $false }
    try { return ([IO.File]::ReadAllText($CliOwnerFile).Trim() -ceq $CliOwnerMarker) } catch { return $false }
}

# Delete an Ix-owned tree without ever recursing through a junction or symlink.
# Reparse points are unlinked as leaves; only ordinary directories are walked.
function Remove-IxTree($path) {
    $entry = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    $attributes = $entry.Attributes
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
            # Measured on a real junction: this unlinks the reparse point itself
            # and leaves its target intact (link=False, target=True).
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

# IX_HOME is the ownership boundary. Refuse the whole operation if any path
# component, including an ancestor, is a reparse point. Inspection failures
# fail closed inside Test-IxReparsePoint rather than being treated as missing.
if (Test-IxReparsePoint $IxHome) {
    Write-Warn "Refusing to uninstall through a symlinked or inaccessible IX_HOME path: $IxHome"
    exit 1
}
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
if (-not (Test-IxHomeSecurity -Path $IxHome)) {
    $tightened = $false
    try {
        $acl = Get-Acl -LiteralPath $IxHome -ErrorAction Stop
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $currentSid = $identity.User.Value
        $ownerSid = if ($acl.Owner -match '^S-\d-') { $acl.Owner } else { ([System.Security.Principal.NTAccount]::new($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
        $isAdmin = @($identity.Groups | ForEach-Object { $_.Value }) -contains 'S-1-5-32-544'
        if ($ownerSid -eq $currentSid -or ($ownerSid -eq 'S-1-5-32-544' -and $isAdmin)) {
            Set-IxHomeAcl $IxHome
            $tightened = (Test-IxHomeSecurity -Path $IxHome)
        }
    } catch {
        $tightened = $false
    }
    if (-not $tightened) {
        Write-Warn "Refusing to uninstall because IX_HOME is not owned by the current user or trusted administrators, or its ACL grants untrusted write access: $IxHome"
        exit 1
    }
    Write-Host "  [ok] Tightened IX_HOME ACL (restricted to current user, SYSTEM, Administrators): $IxHome"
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
$composeKept = $false
if (Test-Path -LiteralPath $ComposeFile -PathType Leaf) {
    # The Compose marker, the Ix image content signature used by uninstall.sh,
    # or the Ix-managed launcher in this home is the proof that this backend
    # belongs to Ix (measured in uninstall-windows.test.ts: a marked
    # installation removes its Compose file; measured in
    # windows-path-safety.test.ps1: a bare file is kept and Docker is never
    # invoked for it).
    $composeMarked = Select-String -LiteralPath $ComposeFile -Quiet -Pattern '^# Ix-Managed-Compose: https://github\.com/ix-infrastructure/Ix$'
    $composeHasIxImages = (Select-String -LiteralPath $ComposeFile -Quiet -Pattern 'ix-memory-layer') -and
        (Select-String -LiteralPath $ComposeFile -Quiet -Pattern 'ix')
    $composeOwned = $composeMarked -or $composeHasIxImages -or ((Test-Path -LiteralPath $Launcher) -and (Test-IxLauncher $Launcher))
    if (-not $composeOwned) {
        Write-Warn "Kept unmarked Compose file because Ix cannot prove it owns this backend: $ComposeFile"
        $Failed = $true
        $composeKept = $true
    } else {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            # PowerShell 5.1 turns docker's stderr progress into ErrorRecords;
            # flatten them like install.ps1 does and read the real exit code.
            if ($env:IX_KEEP_DATA -eq "1") {
                & docker compose -f $ComposeFile down 2>&1 | ForEach-Object { "$_" } | Out-Null
            } else {
                & docker compose -f $ComposeFile down -v 2>&1 | ForEach-Object { "$_" } | Out-Null
            }
            $dockerExit = $LASTEXITCODE
        } catch {
            $dockerExit = 1
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($dockerExit -ne 0) {
            Write-Warn "Could not stop the backend; kept $ComposeFile (docker compose down exited with code $dockerExit)"
            $Failed = $true
            $composeKept = $true
        } else {
            try {
                Remove-Item -LiteralPath $ComposeFile -Force
                Write-Ok "Stopped backend and removed its Compose file"
            } catch {
                Write-Warn "Could not remove $ComposeFile ($($_.Exception.Message))"
                $Failed = $true
                $composeKept = $true
            }
        }
    }
} else {
    Write-Host "  (no backend compose file found - skipping)"
}

# -- 2. Remove CLI payload and launcher --------------------------------------

Write-Host ""
Write-Host "-- Removing ix CLI --"

if ($composeKept -and (Test-Path -LiteralPath $Launcher)) {
    # Keep the Ix launcher so a later run can still prove and remove the
    # remaining backend; removing the CLI payload below does not touch it.
    Write-Warn "Kept $Launcher so the remaining backend can be removed on a later run"
} elseif (Test-Path -LiteralPath $Launcher) {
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
        # Preserving a user-owned launcher is the safe outcome, not an
        # incomplete uninstall: the test asserts exit 0 and the preserved file
        # (measured in uninstall-windows.test.ts).
        Write-Warn "Kept existing command because it is not the Ix-managed launcher: $Launcher"
    }
}

if (Test-Path -LiteralPath $CliDir) {
    # The path under IX_HOME is the ownership boundary: a missing or foreign
    # launcher does not make cli/ foreign. The measured contract removes the
    # payload and only unlinks a junction inside it, never its target
    # (uninstall-windows.test.ts, external-data case).
    try {
        Remove-IxTree $CliDir
        Write-Ok "Removed $CliDir"
        if (Test-IxCliOwner) {
            Remove-Item -LiteralPath $CliOwnerFile -Force
        }
    } catch {
        Write-Warn "Could not completely remove CLI payload: $($_.Exception.Message)"
        $Failed = $true
    }
} elseif (Test-IxCliOwner) {
    Remove-Item -LiteralPath $CliOwnerFile -Force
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
