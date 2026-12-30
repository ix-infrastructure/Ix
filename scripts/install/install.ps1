# Copyright 2026 Ix Infrastructure Inc.

# -----------------------------------------------------------------------------
# Ix - Windows Installer (PowerShell)
#
# Environment:
#   $env:IX_VERSION = "0.9.0-rc.1"   Install a specific release (default: latest
#                                    stable; required for a release candidate)
#   $env:IX_HOME    = "C:\ix"        Install root (default: $env:USERPROFILE\.ix)
#   $env:IX_SKIP_BACKEND = "1"       Install the CLI only, no Docker backend
# -----------------------------------------------------------------------------

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# -- Config -------------------------------------------------------------------

$GithubOrg = "ix-infrastructure"
$GithubRepo = "Ix"
$SourceRef = if ($env:IX_SOURCE_REF) { $env:IX_SOURCE_REF } else { "main" }
if ($SourceRef -notmatch '^[A-Za-z0-9._/-]+$' -or $SourceRef.Contains("..")) {
    throw "Invalid IX_SOURCE_REF: $SourceRef"
}
$GithubRaw = "https://raw.githubusercontent.com/$GithubOrg/$GithubRepo/$SourceRef"
$ArchiveVerifierSha256 = "db685943c94d7a38af7b51ac6c8b36fa7ba4feb633d836f139477994d0f29354"
$ArchiveVerifier = $null
$IxHome = if ($env:IX_HOME) { $env:IX_HOME } else { "$env:USERPROFILE\.ix" }
$IxBin = "$IxHome\bin"
$InstallDir = "$IxHome\cli"
$Launcher = Join-Path $IxBin "ix.cmd"
$ComposeDir = "$IxHome\backend"
$ComposeFile = Join-Path $ComposeDir "docker-compose.yml"
$BackendVersion = Join-Path $IxHome ".backend-version"
$CliOwnerFile = Join-Path $IxHome ".ix-owner"
$CliOwnerMarker = "Ix-Managed-CLI: https://github.com/ix-infrastructure/Ix"
$HealthUrl = "http://localhost:8090/v1/health"
$NodeMinMajor = 22

# One banner for every first-install surface. Generated from assets/logo.png by
# ix-cli/scripts/generate-banner-art.mjs; banner.txt holds the reference copy
# and banner-one-art.test.ts fails when these drift.
# >>> ix-banner (generated from assets/logo.png — do not edit) >>>
$IxBanner = @'
                            ..
                        ---..
                  ==--------
           ========= .  --
      *****==   ...... --
     ===**=------ ... =-     ##
   ======***      .. ==      ##
    ===    ***   -- ==       ##  ####  ###
      ===    **=-- ==        ##   #######
        ===    =-* =         **     ####
          ==   -=*==         **    ####**
           =====  *          **  ****  ****
             ===
'@
# <<< ix-banner <<<

# Installer payload/staging scratch files live under $IxHome. The small archive
# preflight helper is the exception: it is downloaded to the OS temp directory
# so it does not depend on the install destination it is about to validate.
#
# #349: on a profile at `C:\Users\Win 10`, Windows hands the installer a TEMP
# path in 8.3 short form and the run dies after extraction. The reporter
# confirmed that pointing TEMP and TMP at a path without a space lets the same
# install finish, so the short TEMP path is what breaks it.
#
# The issue quotes the error verbatim as
#   An object at the specified path C:\Users\WIN10\~1 does not exist.
# -- note the backslash before `~1`. Probably a copy artifact, since
# `C:\Users\WIN10~1` is the 8.3 alias of `C:\Users\Win 10` and a literal `~1`
# directory makes no sense, but it has not been confirmed with the reporter and
# the 8.3 reading depends on that one character. Quoted as written rather than
# normalised, because the whole point of the block below is which parts of this
# are established.
#
# $IxHome comes from USERPROFILE, which is the long form. $Staging was already
# there, so moving these two takes the script off TEMP completely.
#
# What is NOT established is which call fails, or why -- treat the mechanism as
# open until a fresh transcript says otherwise:
#   - The provider cmdlets this script runs on the zip (`Test-Path
#     -LiteralPath`, `Get-Item -LiteralPath`) resolve 8.3 segments fine on both
#     Windows PowerShell 5.1 and 7, and the reporter's transcript shows them
#     succeeding -- extraction completes before the error appears.
#   - The shared Node ZIP extractor now bypasses `Expand-Archive` entirely, so
#     provider resolution is not involved in archive member creation.
#   - That error string could not be reproduced from any cmdlet this script
#     calls; the ones that fail on a missing path say "Cannot find path".
# The likeliest remaining explanation is that 8.3 alias *creation* is disabled
# on that volume while TEMP still carries a stale short path, so nothing
# resolves it. Moving off TEMP fixes that reading too, which is why this is
# worth shipping ahead of the diagnosis.
#
# `ix upgrade` originally retained the same os.tmpdir()/TEMP exposure. #392
# moved its CLI and Compass download scratch under IX_HOME as well.
#
# The `.cli-staging-` prefix on both scratch names is deliberate:
# sweepUpgradeOrphans in upgrade.ts reclaims `.cli-staging-*` out of IX_HOME.
# It must not be `.cli-backup-`: that prefix is a *recovery* candidate there,
# and a leftover zip would be renamed over the install directory on the next
# upgrade.

# -- Helpers ------------------------------------------------------------------

function Pause-On-Failure {
    if ($Host.Name -eq "ConsoleHost") {
        Write-Host ""
        Read-Host "Press Enter to exit"
    }
}

function Write-Ok($msg) { Write-Host "  [ok] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow }
# Leaving TEMP also left the OS's own cleanup, so every exit has to clear its
# own scratch. sweepUpgradeOrphans covers a process killed outright, but it runs
# only from `ix upgrade` and only when an update is actually available -- and a
# first install that dies at the download leaves no `ix` on the machine to ever
# run it, so a partial multi-MB zip would sit in ~/.ix forever. Write-Err is the
# single exit for every failure below, which makes it the one place this has to
# be right.
#
# Rebuilds the two names from $IxHome and $PID rather than reading $tmp and
# $pullLog. README ships this as `irm ... | iex`, so the script body runs in the
# *caller's* scope -- the same hazard the $Matches note below already calls out.
# Every Write-Err above the assignments (and all of them, on the re-run path,
# where $pullLog is never assigned because the backend is already healthy) would
# otherwise read whatever the user's own session had in those names and delete
# it. $IxHome is assigned unconditionally at the top, long before any Write-Err
# is reachable, so it is always ours.
#
# -PathType Leaf so a *directory* sitting on either name is skipped rather than
# removed. (Not $Staging -- that is `.cli-staging-<pid>` with no suffix and
# cannot collide with the `.zip`/`.log` names built here.) Two measured cases:
# a stale directory squatting the exact name, where `Remove-Item -Force` on one
# with children throws, since there is no host UI for the prompt and
# -ErrorAction SilentlyContinue does not catch it; and a junction at that name,
# where the guard keeps the installer from deleting a reparse point it did not
# create, and turns 5.1's NullReferenceException into a clean skip. Neither
# host recurses into a junction's target without -Recurse, so that is not the
# risk being avoided.
#
# The whole body is wrapped because this runs *from the error path*: anything
# escaping lands in the trap and prints a second, meaningless error over the
# actionable one. Under `$ErrorActionPreference = "Stop"` the two statements
# fail on different inputs, which is why guarding one of them is not enough --
# with IX_HOME on a detached drive it is `Join-Path` that throws
# DriveNotFoundException, on both 5.1 and 7, before Test-Path is ever reached;
# with illegal characters in the path `Join-Path` returns and `Test-Path`
# throws ArgumentException, on 5.1 only. Best-effort cleanup must never be the
# loudest thing in the output.
function Remove-InstallerScratch {
    if (-not $IxHome) { return }
    try {
        # This helper lives outside IX_HOME, so clean it even if IX_HOME has
        # become unsafe. Never delete a helper path redirected through a reparse
        # point, including one introduced after the download check.
        if ($ArchiveVerifier -and -not (Test-IxReparsePoint $ArchiveVerifier) -and (Test-Path -LiteralPath $ArchiveVerifier -PathType Leaf)) {
            Remove-Item -LiteralPath $ArchiveVerifier -Force -ErrorAction SilentlyContinue
        }
        # Never let best-effort cleanup follow a redirected IX_HOME. The
        # reparse-point predicate is defined below and is available by the time
        # any installer error path can invoke this function.
        if (Test-IxReparsePoint $IxHome) { return }
        foreach ($name in @(".cli-staging-$PID.zip", ".cli-staging-$PID.zip.sha256", ".cli-staging-$PID.archive-safety.mjs", ".cli-staging-pull-$PID.log", ".ix-owner-$PID.tmp")) {
            $p = Join-Path $IxHome $name
            if (Test-Path -LiteralPath $p -PathType Leaf) {
                Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
            }
        }
        $staging = Join-Path $IxHome ".cli-staging-$PID"
        if (Test-Path -LiteralPath $staging) {
            try { Remove-IxTree $staging } catch { }
        }
    } catch {
        # Deliberately silent: see above.
    }
}

function Write-Err($msg) {
    Write-Host "  [error] $msg" -ForegroundColor Red
    Remove-InstallerScratch
    Pause-On-Failure
    exit 1
}

function Test-IxReparsePoint($path) {
    try {
        $fullPath = [IO.Path]::GetFullPath($path)
        $root = [IO.Path]::GetPathRoot($fullPath)
        $current = $root
        $relative = $fullPath.Substring($root.Length)
        foreach ($component in ($relative -split '[\\/]+' | Where-Object { $_ })) {
            $current = Join-Path $current $component
            $entry = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
            if ($null -eq $entry) {
                # File.GetAttributes follows a dangling symlink and reports it
                # as FileNotFoundException. Enumerating its parent sees the link
                # itself, so a broken target cannot be mistaken for a missing
                # path and then replaced or traversed by a later write.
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

# Version stamps are replaced through a temporary file in the same directory.
# This avoids writing through an existing symlink/junction or hardlink and keeps
# readers from observing a partially written stamp. Reparse checks cover every
# existing component, including dangling links; Windows does not expose a
# portable directory-handle-relative rename through PowerShell, so this is not
# a claim of race-free protection against a same-user path swap.
function Write-IxVersionStamp($path, $content) {
    $temporaryPath = $null
    $backupPath = $null
    try {
        $fullPath = [IO.Path]::GetFullPath($path)
        if (Test-IxReparsePoint $fullPath) {
            Write-Warning "Version stamp path contains a reparse point: $fullPath"
            return $false
        }
        $parent = [IO.Path]::GetDirectoryName($fullPath)
        if (-not (Test-Path -LiteralPath $parent -PathType Container) -or (Test-IxReparsePoint $parent)) {
            Write-Warning "Version stamp parent is missing or contains a reparse point: $parent"
            return $false
        }
        if ((Test-Path -LiteralPath $fullPath) -and -not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
            Write-Warning "Version stamp destination is not a regular file: $fullPath"
            return $false
        }

        $temporaryPath = Join-Path $parent (".ix-version-stamp-$PID-" + [Guid]::NewGuid().ToString("N") + ".tmp")
        [IO.File]::WriteAllText($temporaryPath, [string]$content, [Text.UTF8Encoding]::new($false))
        if (Test-IxReparsePoint $fullPath) {
            Write-Warning "Version stamp path changed to a reparse point before replacement: $fullPath"
            return $false
        }
        if (Test-Path -LiteralPath $fullPath) {
            if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) { return $false }
            $backupPath = "$temporaryPath.backup"
            [IO.File]::Replace($temporaryPath, $fullPath, $backupPath)
            [IO.File]::Delete($backupPath)
            $backupPath = $null
        } else {
            [IO.File]::Move($temporaryPath, $fullPath)
        }
        $temporaryPath = $null
        return $true
    } catch {
        Write-Warning "Version stamp write failed for '$path': $($_.Exception.Message)"
        return $false
    } finally {
        if ($temporaryPath -and (Test-Path -LiteralPath $temporaryPath -PathType Leaf)) {
            try { [IO.File]::Delete($temporaryPath) } catch { }
        }
        if ($backupPath -and (Test-Path -LiteralPath $backupPath -PathType Leaf)) {
            try { [IO.File]::Delete($backupPath) } catch { }
        }
    }
}

# Harden a directory the installer just created: drop inherited ACEs and grant
# full control only to the current user, SYSTEM and Administrators.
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
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
    $content = [IO.File]::ReadAllText($path)
    if (Test-IxLegacyLauncher $content) { return $true }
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

function Test-IxCliOwner {
    if (Test-IxReparsePoint $CliOwnerFile) { return $false }
    if (-not (Test-Path -LiteralPath $CliOwnerFile -PathType Leaf)) { return $false }
    try { return ([IO.File]::ReadAllText($CliOwnerFile).Trim() -ceq $CliOwnerMarker) } catch { return $false }
}

# Recursively remove an Ix-owned tree while unlinking reparse points as leaves.
# This avoids PowerShell 5.1 Remove-Item -Recurse following a junction in a
# previous installation or a partially extracted staging tree.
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
        foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($path)) { Remove-IxTree $child }
        [IO.Directory]::Delete($path, $false)
    } else {
        [IO.File]::Delete($path)
    }
}

trap {
    Write-Host ""
    Write-Host "Ix installer failed." -ForegroundColor Red
    Write-Host ""
    Write-Host "Error:"
    Write-Host "  $($_.Exception.Message)"
    Write-Host ""
    Remove-InstallerScratch
    Pause-On-Failure
    exit 1
}

# Refuse reparse points before any backend or CLI writes. The uninstaller uses
# the same ownership boundary, so installation must not populate an external
# target that a later safe uninstall would correctly refuse to traverse.
if (Test-IxReparsePoint $IxHome) {
    Write-Warn "Refusing to install through an IX_HOME reparse point: $IxHome"
    exit 1
}
if ((Test-Path -LiteralPath $IxHome) -and -not (Test-Path -LiteralPath $IxHome -PathType Container)) {
    Write-Warn "Refusing to install because IX_HOME is not a directory: $IxHome"
    exit 1
}
if (-not (Test-Path -LiteralPath $IxHome -PathType Container)) {
    try { New-Item -ItemType Directory -Force -Path $IxHome | Out-Null }
    catch { Write-Warn "Could not create IX_HOME: $IxHome"; exit 1 }
    # A fresh IX_HOME inherits its parent's ACL. CI temp roots and some shared
    # folders grant write to broad groups, which the trust check below refuses.
    # Harden the directory we just created to the installer's user, SYSTEM and
    # Administrators; pre-existing (possibly planted) directories still have to
    # pass the trust check unchanged.
    try { Set-IxHomeAcl $IxHome }
    catch { Write-Warn "Could not secure IX_HOME: $IxHome"; exit 1 }
}
if (Test-IxReparsePoint $IxHome) {
    Write-Warn "Refusing to install through an IX_HOME reparse point created during setup: $IxHome"
    exit 1
}
if (-not (Test-IxHomeSecurity $IxHome)) {
    $tightened = $false
    try {
        $acl = Get-Acl -LiteralPath $IxHome -ErrorAction Stop
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $currentSid = $identity.User.Value
        $ownerSid = if ($acl.Owner -match '^S-\d-') { $acl.Owner } else { ([System.Security.Principal.NTAccount]::new($acl.Owner)).Translate([System.Security.Principal.SecurityIdentifier]).Value }
        $isAdmin = @($identity.Groups | ForEach-Object { $_.Value }) -contains 'S-1-5-32-544'
        if ($ownerSid -eq $currentSid -or ($ownerSid -eq 'S-1-5-32-544' -and $isAdmin)) {
            Set-IxHomeAcl $IxHome
            $tightened = (Test-IxHomeSecurity $IxHome)
        }
    } catch {
        $tightened = $false
    }
    if (-not $tightened) {
        Write-Warn "Refusing to install because IX_HOME is not owned by the current user or trusted administrators, or its ACL grants untrusted write access: $IxHome"
        exit 1
    }
    Write-Host "  [ok] Tightened IX_HOME ACL (restricted to current user, SYSTEM, Administrators): $IxHome"
}
foreach ($ownedDirectory in @($IxBin, $InstallDir, $ComposeDir)) {
    if (Test-IxReparsePoint $ownedDirectory) {
        Write-Warn "Refusing to install through an Ix-owned directory reparse point: $ownedDirectory"
        exit 1
    }
    if ((Test-Path -LiteralPath $ownedDirectory) -and -not (Test-Path -LiteralPath $ownedDirectory -PathType Container)) {
        Write-Warn "Refusing to install because an Ix-owned directory path is not a directory: $ownedDirectory"
        exit 1
    }
}
if (Test-IxReparsePoint $BackendVersion) {
    Write-Warn "Refusing to overwrite a backend version stamp reparse point: $BackendVersion"
    exit 1
}
if (Test-IxReparsePoint $CliOwnerFile) {
    Write-Warn "Refusing to use a CLI ownership marker reparse point: $CliOwnerFile"
    exit 1
}
if ((Test-Path -LiteralPath $CliOwnerFile) -and -not (Test-Path -LiteralPath $CliOwnerFile -PathType Leaf)) {
    Write-Warn "Refusing to use a non-file CLI ownership marker path: $CliOwnerFile"
    exit 1
}
if (Test-IxReparsePoint $ComposeFile) {
    Write-Warn "Refusing to use a backend or Compose destination beneath a reparse point: $ComposeFile"
    exit 1
}
if ((Test-Path -LiteralPath $ComposeDir) -and -not (Test-Path -LiteralPath $ComposeDir -PathType Container)) {
    Write-Warn "Refusing to install because the backend destination is not a directory: $ComposeDir"
    exit 1
}
if ((Test-Path -LiteralPath $ComposeFile) -and -not (Test-Path -LiteralPath $ComposeFile -PathType Leaf)) {
    Write-Warn "Refusing to overwrite a non-file Compose destination: $ComposeFile"
    exit 1
}
$CliOwned = Test-IxCliOwner
if (Test-Path -LiteralPath $Launcher) {
    if ((Test-IxReparsePoint $Launcher) -or -not (Test-IxLauncher $Launcher)) {
        Write-Warn "Refusing to overwrite an existing command that is not the Ix-managed launcher: $Launcher"
        exit 1
    }
    $CliOwned = $true
}
if (Test-Path -LiteralPath $InstallDir) {
    if (-not $CliOwned) {
        Write-Warn "Refusing to replace an existing CLI payload without an Ix ownership marker or matching installer launcher: $InstallDir"
        exit 1
    }
}

function Test-Healthy([bool]$CheckCompose = $true) {
    try {
        # -UseBasicParsing, or Windows PowerShell hands the response to the IE
        # engine and stops the install on an interactive "Script Execution Risk"
        # prompt that defaults to No. It only fires once a backend is actually
        # up and returning a body - a first install has nothing listening, the
        # request fails outright, and the parse never happens. So this bites on
        # re-runs and upgrades, never on the machine you first tested. The
        # response is JSON that nothing here reads; only the status matters.
        $null = Invoke-WebRequest -Uri $HealthUrl -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
    } catch { return $false }
    if (-not $CheckCompose) { return $true }
    return (Test-ArangoHealthy)
}

# ArangoDB publishes no host port, so ask Compose for its container's health.
# No compose file, or no arangodb container, means some other stack serves the
# backend: the memory layer's health (503 while it cannot reach its database)
# is then the whole answer.
function Test-ArangoHealthy {
    $composeFile = "$ComposeDir\docker-compose.yml"
    if (-not (Test-Path $composeFile)) { return $true }
    try {
        $health = (docker compose -f "$composeFile" ps --format '{{.Health}}' arangodb 2>$null | Out-String).Trim()
    } catch { return $true }
    if ($LASTEXITCODE -ne 0) { return $true }
    return ([string]::IsNullOrEmpty($health) -or $health -eq "healthy")
}

function Get-LatestVersion {
    try {
        $release = Invoke-RestMethod "https://api.github.com/repos/$GithubOrg/$GithubRepo/releases/latest"
        $tag = $release.tag_name -replace '^v',''
        if ($tag) { return $tag }
    } catch { }
    # Second source, as in install.sh: the web redirect from /releases/latest to
    # /releases/tag/v<x>, which works when the API is rate-limited or blocked.
    # curl.exe rather than Invoke-WebRequest, whose redirect handling differs
    # between 5.1 and 7.
    try {
        $headers = curl.exe -fsSI "https://github.com/$GithubOrg/$GithubRepo/releases/latest" 2>$null
        foreach ($line in $headers) {
            if ($line -match '^[Ll]ocation:\s*\S*/releases/tag/v([^/?\s]+)') { return $Matches[1] }
        }
    } catch { }
    # Never guess. The old fallback named a stale version (0.6.0), so an
    # unreachable API quietly installed a months-old CLI.
    Write-Err "Could not find the latest Ix release: GitHub did not answer. Set IX_VERSION=<version> to install a specific release."
}

function Resolve-Version {
    # Mirrors resolve_version() in install.sh, IX_VERSION included. That
    # override is the only way to install a release candidate from either
    # script: /releases/latest excludes prereleases by design, so the network
    # path above always resolves to the last stable build no matter what was
    # tagged most recently.
    if ($env:IX_VERSION) { return $env:IX_VERSION }
    return Get-LatestVersion
}

function Test-DockerRunning {
    $output = cmd /c "docker info 2>&1"
    if ($LASTEXITCODE -eq 0) { return $true }

    Write-Host "Docker not reachable:"
    $output | ForEach-Object { Write-Host "  $_" }
    return $false
}

function Get-BackendLatestVersion {
    try {
        $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$GithubOrg/ix-memory-layer-dist/releases/latest" -ErrorAction Stop
        return $release.tag_name -replace '^v', ''
    } catch {
        return $null
    }
}

# Get-CompassLatestVersion was removed with Ix#376: the compass this script
# installs comes from the release tarball, so the latest ix-compass-dist release
# number was never the right thing to stamp it with. `ix upgrade` asks that
# question, at a point where it can also tell which series the bundle is in.

# ==============================================================================

Write-Host ""
Write-Host $IxBanner
Write-Host ""

$Version = Resolve-Version
$ArchiveVerifierUrl = "$GithubRaw/ix-cli/runtime/archive-safety.mjs"
$ArchiveVerifier = Join-Path ([IO.Path]::GetTempPath()) "ix-archive-safety-$PID.mjs"
Write-Host "Version: $Version"

# A WSL distro is a separate Linux install with its own IX_HOME. Say so rather
# than let a Windows install look like it covers the distro too.
if (Get-Command wsl.exe -ErrorAction SilentlyContinue) {
    Write-Host "WSL: a Linux install is separate - run install.sh inside the distro"
}

# -- Node --
Write-Host "`n-- Node.js --"

$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
    # Actually enforce $NodeMinMajor. Until now this check was existence-only,
    # so $NodeMinMajor was dead and a Windows user on an unsupported Node got
    # through the installer cleanly, then hit the CLI's own runtime guard on
    # their first `ix` command. install.sh has always enforced its floor.
    # [regex]::Match rather than -match: if `node -v` ever prints more than one
    # line, -match becomes the filter operator and leaves $Matches untouched --
    # which either throws on a null index, or silently reuses a stale $Matches
    # from the caller's scope, since README ships this as `irm ... | iex`.
    # @(...) rather than `| Select-Object -First 1`: -First halts the native
    # command with StopUpstreamCommandsException, which loses $LASTEXITCODE on
    # 7 and sets it to -1 on 5.1. Array-wrapping keeps the exit code, and
    # yields "" rather than AutomationNull when node prints nothing -- casting
    # AutomationNull to [string] hands Match() a real null, which throws.
    $nodeLines = @(& node -v)
    $nodeVer = if ($nodeLines.Count -gt 0) { $nodeLines[0] } else { "" }
    $nodeMatch = [regex]::Match($nodeVer, '^v?(\d+)')
    if (-not $nodeMatch.Success) {
        Write-Err "Could not read the Node version (node -v printed '$nodeVer'). Ix requires Node $NodeMinMajor or newer: https://nodejs.org/"
    }
    $nodeMajor = [int]$nodeMatch.Groups[1].Value
    if ($nodeMajor -lt $NodeMinMajor) {
        Write-Err "Node $nodeVer is too old. Ix requires Node $NodeMinMajor or newer: https://nodejs.org/"
    }
    Write-Ok "Node $nodeVer"
} else {
    Write-Err "Node not installed. Ix requires Node $NodeMinMajor or newer: https://nodejs.org/"
}

# -- Docker --
#
# `IX_SKIP_BACKEND` is not new: install.sh has honoured it since it was written,
# and it is the very thing install.sh *tells a Windows user to do* when it
# declines to install Docker for them ("To install the CLI only (no backend):
# IX_SKIP_BACKEND=1 sh install.sh"). This script never implemented it, so the
# advice pointed at a flag that did nothing here and there was no way to install
# the CLI against a memory layer that already exists - a remote endpoint, a
# backend on another host, or a machine where Docker is managed separately.
#
# Both sections are gated, not just the second: `Write-Err` exits, so an absent
# Docker ends the run before the CLI is ever unpacked.
$SkipBackend = $env:IX_SKIP_BACKEND -eq "1"

Write-Host "`n-- Docker --"

if ($SkipBackend) {
    Write-Host "  (skipped via IX_SKIP_BACKEND=1)"
} else {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        Write-Err "Docker not installed"
    }

    Write-Ok "Docker installed"

    if (-not (Test-DockerRunning)) {
        Write-Err "Docker not running"
    }

    Write-Ok "Docker running"
}

# -- Backend --
Write-Host "`n-- Backend --"
$composeFile = "$ComposeDir\docker-compose.yml"
$ComposeManaged = $true
if (-not $SkipBackend -and (Test-Path -LiteralPath $composeFile -PathType Leaf) -and
    -not (Select-String -LiteralPath $composeFile -Quiet -Pattern '^# Ix-Managed-Compose: https://github\.com/ix-infrastructure/Ix$')) {
    $legacy = $false
    try {
        $raw = Get-Content -LiteralPath $composeFile -Raw -ErrorAction Stop
        if ($raw -match 'ix-memory-layer' -and $raw -match 'ix') { $legacy = $true }
    } catch { $legacy = $false }
    if ($legacy) {
        $marker = '# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix'
        $tmp = "$composeFile.legacy-tmp"
        [System.IO.File]::WriteAllText($tmp, $marker + [Environment]::NewLine + $raw)
        Move-Item -LiteralPath $tmp -Destination $composeFile -Force
        Write-Host "  Migrated legacy Compose file by adding ownership marker: $composeFile"
        $ComposeManaged = $true
    } else {
        $ComposeManaged = $false
    }
}

if ($SkipBackend) {
    Write-Host "  (skipped via IX_SKIP_BACKEND=1)"
} elseif (Test-Healthy -CheckCompose:$ComposeManaged) {
    if ($ComposeManaged) {
        Write-Ok "Backend already running"
    } else {
        Write-Host "  Backend is healthy; preserving the unmarked Compose file without managing it"
    }
} else {
    if (-not $ComposeManaged) {
        Write-Err "Refusing to overwrite an unmarked Compose file while the backend is not healthy: $composeFile"
    }
    New-Item -ItemType Directory -Force -Path $ComposeDir | Out-Null

    Write-Host "Downloading compose..."
    # --fail: without it a 404 page is saved as the compose file and the
    # failure only shows up later, as a YAML error from docker compose.
    curl.exe -L --fail --show-error -o "$composeFile" "$GithubRaw/docker-compose.standalone.yml"
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Could not download the backend compose file"
    }
    Write-Ok "Compose ready"

    Write-Host "Starting backend..."

    # Capture the compose output so a failed pull can be diagnosed instead of
    # reported as a bare "Docker compose failed". Tee keeps it on screen too.
    $pullLog = Join-Path $IxHome ".cli-staging-pull-$PID.log"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        # ForEach-Object stringifies before Tee: on Windows PowerShell 5.1
        # docker writes progress to stderr, and `2>&1` turns those lines into
        # ErrorRecords, which the host renders as red NativeCommandError blocks
        # even on a successful install. "$_" flattens them to plain strings;
        # $LASTEXITCODE and docker's own text in the log are unaffected (the
        # log actually gets cleaner -- PowerShell's error framing stops being
        # written into it alongside docker's lines).
        docker compose -f "$composeFile" up -d --pull always 2>&1 |
            ForEach-Object { "$_" } |
            Tee-Object -FilePath $pullLog
    } finally {
        $ErrorActionPreference = $prevEap
    }

    if ($LASTEXITCODE -ne 0) {
        $pullOut = ""
        if (Test-Path $pullLog) { $pullOut = Get-Content $pullLog -Raw }
        Remove-Item $pullLog -Force -ErrorAction SilentlyContinue

        Write-Host ""
        # Match 429 only where it is HTTP status text. A bare 429 also matches
        # ordinary pull progress -- "429.4MB/1.02GB" -- which would send a GHCR
        # denial to the Docker Hub branch and give exactly the wrong advice,
        # the bug this whole change exists to fix. Both spellings are needed:
        # Docker Hub's edge limiter can surface as "error parsing HTTP 429
        # response body: ... Too Many Requests (HAP429)", which carries neither
        # "toomanyrequests" nor a spaceless "429 Too Many Requests".
        if ($pullOut -match "(?i)toomanyrequests|rate limit|429 too many requests|http 429") {
            Write-Host "  +-------------------------------------------------------------+"
            Write-Host "  |  Docker Hub rate-limited the pull.                          |"
            Write-Host "  |                                                             |"
            Write-Host "  |  Docker Hub limits unauthenticated pulls to 100 per 6hrs.   |"
            Write-Host "  |  Sign in to Docker Hub (free account) to raise the limit:   |"
            Write-Host "  |                                                             |"
            Write-Host "  |    docker login                                             |"
            Write-Host "  |                                                             |"
            Write-Host "  |  Then re-run this installer.                                |"
            Write-Host "  +-------------------------------------------------------------+"
        } elseif ($pullOut -match "(?i)denied|unauthorized") {
            Write-Host "  +-------------------------------------------------------------+"
            Write-Host "  |  Docker was denied access to the Ix backend image.          |"
            Write-Host "  |                                                             |"
            Write-Host "  |  This image is public and needs no login. This error        |"
            Write-Host "  |  usually means Docker is sending stale ghcr.io              |"
            Write-Host "  |  credentials from an earlier login, and GHCR rejects        |"
            Write-Host "  |  them instead of falling back to an anonymous pull.         |"
            Write-Host "  |                                                             |"
            Write-Host "  |    docker logout ghcr.io                                    |"
            Write-Host "  |                                                             |"
            Write-Host "  |  Then re-run this installer.                                |"
            Write-Host "  +-------------------------------------------------------------+"
        } else {
            # Fail safe, the way install.sh already does: if neither pattern
            # matched, show the output rather than swallowing it behind a bare
            # "Docker compose failed". $pullLog is gone by here, so use $pullOut.
            Write-Host "  Image pull failed. Error output:"
            ($pullOut -split "`r?`n" | Select-Object -First 20) | ForEach-Object { Write-Host "  $_" }
            Write-Host ""
            Write-Host "  If Docker just started, it may need a moment - try again."
        }

        Write-Err "Docker compose failed"
    }

    Remove-Item $pullLog -Force -ErrorAction SilentlyContinue

    Write-Ok "Backend started"
}

# -- CLI --
Write-Host "`n-- CLI --"

$Tarball = "ix-$Version-windows-amd64.zip"
$Url = "https://github.com/$GithubOrg/$GithubRepo/releases/download/v$Version/$Tarball"
$tmp = "$IxHome\.cli-staging-$PID.zip"

New-Item -ItemType Directory -Force -Path $IxBin | Out-Null

Write-Host "Downloading CLI..."
Write-Host "URL: $Url"

curl.exe -L --fail --show-error -o "$tmp" "$Url"

if ($LASTEXITCODE -ne 0) {
    Write-Err "CLI download failed"
}

Write-Ok "Downloaded to $tmp"

if (-not (Test-Path -LiteralPath $tmp)) {
    Write-Err "Zip missing"
}

$size = (Get-Item -LiteralPath $tmp).Length
if ($size -lt 100000) {
    Write-Err "Downloaded file too small (likely failed)"
}

# Check the archive against the release's published .sha256 before anything
# extracts it. Fails closed: a missing or malformed checksum stops the install,
# and nothing in cli\ has been touched yet.
$sumFile = "$IxHome\.cli-staging-$PID.zip.sha256"
curl.exe -L --fail --silent --show-error -o "$sumFile" "$Url.sha256"
if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $tmp, $sumFile -Force -ErrorAction SilentlyContinue
    Write-Err "No published checksum at $Url.sha256. Refusing to install an unverified archive."
}
$sumLine = (Get-Content -LiteralPath $sumFile | Where-Object { $_.Trim() } | Select-Object -First 1)
Remove-Item -LiteralPath $sumFile -Force -ErrorAction SilentlyContinue
if (-not ($sumLine -match '^\s*([0-9a-fA-F]{64})(?:\s+\*?(\S+))?\s*$') -or ($Matches[2] -and (Split-Path -Leaf $Matches[2]) -ne $Tarball)) {
    Write-Err "The checksum file at $Url.sha256 is not a sha256 for $Tarball. Refusing to install."
}
$expectedHash = $Matches[1].ToLowerInvariant()
$actualHash = (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualHash -ne $expectedHash) {
    Write-Err "Checksum mismatch for ${Tarball}: expected $expectedHash, got $actualHash. The download was not installed."
}
Write-Ok "Checksum verified"

# Checksums authenticate bytes, not extraction semantics. Fetch the shared
# verifier and extract from the same checksum-bound byte snapshot, rejecting
# traversal, links, special files and path collisions before staging is promoted.
if (Test-IxReparsePoint $ArchiveVerifier) {
    Write-Err "The archive verifier path is redirected through a reparse point. Refusing to download or execute it."
}
curl.exe -L --fail --silent --show-error -o "$ArchiveVerifier" "$ArchiveVerifierUrl"
if ($LASTEXITCODE -ne 0) {
    Write-Err "Could not download the archive safety verifier. Refusing to extract the release."
}
$ArchiveVerifierActualSha256 = (Get-FileHash -LiteralPath $ArchiveVerifier -Algorithm SHA256).Hash.ToLowerInvariant()
if ($ArchiveVerifierActualSha256 -ne $ArchiveVerifierSha256) {
    Write-Err "The archive safety verifier failed its pinned SHA-256 check. Refusing to execute it."
}
Write-Host "Extracting CLI..."

# The zip nests everything under ix-<version>-windows-amd64\, and extracting
# straight into cli\ therefore produced
# cli\ix-<version>-windows-amd64\compass\, while the CLI only ever looks in
# cli\compass (COMPASS_DIR in upgrade.ts, findCompassDist in view.ts). Every
# Windows install shipped a Compass that `ix view` could not see and fell back
# to a network repair that is not guaranteed to work - so `ix view` was broken
# on Windows even when the release bundled Compass correctly.
#
# Collapse that directory here. install.sh has always stripped it via tar, and
# `ix upgrade` already resolves either shape, so this makes a fresh Windows
# install match both.
# `.cli-staging-<pid>`, not a fixed name: sweepUpgradeOrphans in upgrade.ts
# reclaims `.cli-staging-*` and `.cli-backup-*`, so an installer killed
# mid-extract is cleaned up by the next `ix upgrade` instead of leaking a copy
# of the release into IX_HOME forever. The pid also keeps two concurrent runs
# from sharing a staging directory.
$Staging = "$IxHome\.cli-staging-$PID"
if (Test-Path -LiteralPath $Staging) {
    if (Test-IxReparsePoint $Staging) {
        Write-Err "Refusing to replace a reparse-point staging path: $Staging"
    }
    if (-not (Test-Path -LiteralPath $Staging -PathType Container)) {
        Write-Err "Refusing to replace a non-directory staging path: $Staging"
    }
    Remove-IxTree $Staging
}
[System.IO.Directory]::CreateDirectory($Staging) | Out-Null
# -LiteralPath: -Path glob-expands, so a home directory containing [ or ] takes
# these off the real file - measured on 5.1, `Test-Path` returns False for a
# file that exists and `Remove-Item` silently no-ops. The Node archive helper
# uses the literal filesystem path, but these PowerShell operations still need
# `-LiteralPath`. Applied to every path-taking cmdlet from the download onwards,
# not just this block: the zip's own
# Test-Path/Get-Item run first, so hardening only the extraction would still
# have left the installer dying at "Zip missing" on such a home.
& node $ArchiveVerifier extract-zip $tmp $Staging "ix-$Version-windows-amd64" $expectedHash $IxHome
if ($LASTEXITCODE -ne 0) {
    try { Remove-IxTree $Staging } catch { }
    Remove-Item -LiteralPath $ArchiveVerifier -Force -ErrorAction SilentlyContinue
    Write-Err "Release ZIP failed byte-pinned verification/extraction. Left the existing install untouched."
}
Remove-Item -LiteralPath $ArchiveVerifier -Force -ErrorAction SilentlyContinue

# Exactly one directory, not merely the first of several - the same rule
# soleChildDir applies in upgrade.ts. `Select-Object -First 1` would pick one
# of several arbitrarily and could collapse the wrong tree into cli\.
# -Force counts hidden directories, so this stays the same test install.sh
# makes with `find -type d`, which counts them too.
$TopDirs = @(Get-ChildItem -LiteralPath $Staging -Directory -Force)
if ($TopDirs.Count -ne 1 -or -not (Test-Path -LiteralPath (Join-Path $TopDirs[0].FullName "ix.cmd"))) {
    try { Remove-IxTree $Staging } catch { }
    Write-Err "Extracted archive is not an ix release: expected one top-level directory containing ix.cmd, found $($TopDirs.Count). Left the existing install untouched."
}
$Extracted = $TopDirs[0]

# Swap only once the new tree is known good, and move the old one aside instead
# of deleting it so a failed move can be undone. Deleting first is what left
# Windows users with no CLI at all in #337.
$Backup = "$IxHome\.cli-backup-$PID"

if (Test-Path -LiteralPath $Backup) {
    if (Test-IxReparsePoint $Backup) {
        try { Remove-IxTree $Staging } catch { }
        Write-Err "Refusing to replace a reparse-point backup path: $Backup"
    }
    if (-not (Test-Path -LiteralPath $Backup -PathType Container)) {
        try { Remove-IxTree $Staging } catch { }
        Write-Err "Refusing to replace a non-directory backup path: $Backup"
    }
}

# Clear the backup path first, as swapInStagedTree does with rmQuiet(backupDir).
# Directory::Move refuses to move onto an existing destination, so a stale
# .cli-backup-<pid> - left by an earlier run that died mid-swap, on a pid Windows
# has since reused - would abort the swap. Check it actually went: -ErrorAction
# SilentlyContinue hides a removal that *failed* exactly as well as one that had
# nothing to do, and a locked leftover would otherwise send the swap in blind.
if (Test-Path -LiteralPath $Backup) { Remove-IxTree $Backup }
if (Test-Path -LiteralPath $Backup) {
    Remove-Item -Recurse -Force -LiteralPath $Staging -ErrorAction SilentlyContinue
    Write-Err "Could not clear a leftover backup at $Backup. Remove it and re-run. Left the existing install untouched."
}

# [System.IO.Directory]::Move, not Move-Item.
#
# Move-Item on a directory falls back to a recursive copy-then-delete whenever
# the rename cannot be done, and then throws *part way through* - leaving the
# tree split across both paths, ix.cmd in the backup and cli\dist\cli\main.js
# still in cli\. The restore below cannot fire in that state, because it guards
# on `-not (Test-Path $InstallDir)` and $InstallDir still exists. So the branch
# written to protect the user's CLI is skipped in precisely the case that
# destroyed it, and the installer exits reporting only the lock message.
#
# On Windows an open handle under cli\ is routine rather than exotic: a running
# `ix view` serving compass out of cli\compass, `ix watch` holding tree-sitter's
# .node addons mapped for the life of the process, or Defender scanning the
# native modules the extract just wrote.
#
# Directory::Move is a plain rename - it either happens or the source is left
# untouched, and it will not move a directory *inside* an existing destination
# the way Move-Item does. That is the atomicity swapInStagedTree gets for free
# from fs.renameSync, and which this block only claimed to match.
try {
    if ((Test-Path -LiteralPath $InstallDir) -and (Test-IxReparsePoint $InstallDir)) {
        Write-Err "Refusing to move an install directory that became a reparse point: $InstallDir"
    }
    if ((Test-IxReparsePoint $Staging) -or (Test-IxReparsePoint $Extracted.FullName) -or (Test-IxReparsePoint $Backup)) {
        Write-Err "Refusing to swap a reparse-point staging or backup path."
    }
    if (Test-Path -LiteralPath $InstallDir) { [System.IO.Directory]::Move($InstallDir, $Backup) }
    if ((Test-IxReparsePoint $Extracted.FullName) -or (Test-IxReparsePoint $InstallDir)) {
        Write-Err "Refusing to install through a path that became a reparse point."
    }
    [System.IO.Directory]::Move($Extracted.FullName, $InstallDir)
    $CliOwned = $true
    if (Test-Path -LiteralPath $Backup) { Remove-IxTree $Backup }
} catch {
    # Capture before the nested try below rebinds $_, and unwrap the
    # MethodInvocationException so the message is the IO error itself rather
    # than 'Exception calling "Move" with "2" argument(s)'.
    $failure = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
    if ((Test-Path -LiteralPath $Backup -PathType Container) -and -not (Test-IxReparsePoint $Backup) -and -not (Test-Path -LiteralPath $InstallDir)) {
        try {
            [System.IO.Directory]::Move($Backup, $InstallDir)
            Write-Warn "Restored the previous CLI after a failed update."
        } catch {
            # Name the surviving copy, the way upgrade.ts does when its own
            # restore fails. Without this the user cannot tell that the install
            # is gone rather than merely unchanged.
            Write-Warn "Your previous CLI is still at $Backup - rename it to $InstallDir to restore it."
        }
    }
    try { Remove-IxTree $Staging } catch { }
    Write-Err "Could not install to $InstallDir : $failure"
}
try { Remove-IxTree $Staging } catch { }
Write-Ok "Extraction complete"

Remove-Item -LiteralPath $tmp -Force

# Checks its own target before invoking it. `ix upgrade` on any version before
# 0.9.0 refreshed only the bash shim and left this file pointing at a
# `cli\ix.cmd` the upgrade had just replaced with a version-nested directory
# (Ix#385). cmd.exe's own error names this wrapper rather than the cause, and
# the CLI that would explain it is exactly as unreachable as the launcher - so
# the recovery instruction has to live here. `^|` is an escaped pipe.
@"
@echo off
REM Ix installer-managed launcher
if not exist "%~dp0..\cli\ix.cmd" goto :ix_missing
"%~dp0..\cli\ix.cmd" %*
exit /b %errorlevel%

:ix_missing
echo(
echo   The Ix CLI is not at "%~dp0..\cli\ix.cmd".
echo(
echo   An 'ix upgrade' from a version before 0.9.0 moved the CLI and left
echo   this launcher pointing at the old path. Reinstalling repairs it:
echo(
echo     irm https://ix-infra.com/install.ps1 ^| iex
echo(
exit /b 1
"@ | Out-File -LiteralPath $Launcher -Encoding ascii

if ($CliOwned) {
    $ownerTemp = Join-Path $IxHome ".ix-owner-$PID.tmp"
    if (Test-IxReparsePoint $ownerTemp) {
        Write-Err "Refusing to write through a reparse-point CLI ownership marker temporary path: $ownerTemp"
    }
    [IO.File]::WriteAllText($ownerTemp, "$CliOwnerMarker`n", [Text.UTF8Encoding]::new($false))
    if (Test-IxReparsePoint $CliOwnerFile) {
        Remove-Item -LiteralPath $ownerTemp -Force -ErrorAction SilentlyContinue
        Write-Err "Refusing to replace a reparse-point CLI ownership marker: $CliOwnerFile"
    }
    Move-Item -LiteralPath $ownerTemp -Destination $CliOwnerFile -Force
}

$userPath = [Environment]::GetEnvironmentVariable("PATH","User")
if ($userPath -notlike "*$IxBin*") {
    [Environment]::SetEnvironmentVariable("PATH","$IxBin;$userPath","User")
}

$env:Path = "$IxBin;$env:Path"

# Stamp installed versions so upgrade checker doesn't nag
$BackendVer = Get-BackendLatestVersion
if ($BackendVer) {
    if (-not (Write-IxVersionStamp $BackendVersion $BackendVer)) {
        Write-Warn "Refusing to write the backend version stamp through a reparse point or non-file path: $BackendVersion"
    }
}

# Only stamp compass if a compass was actually installed. Stamping unconditionally
# created a cli\compass directory containing nothing but a .version file, which made
# `ix upgrade` believe compass was already current (it compares against this stamp)
# and permanently skip the download that would have repaired it - so `ix view`
# stayed broken forever.
#
# This tests the path the CLI actually reads (COMPASS_DIR in upgrade.ts,
# findCompassDist in view.ts). The extraction above collapses the archive's
# top-level directory, so that is now also where the bundled compass lands and
# this branch stamps a bundle `ix view` can genuinely serve. Keep the Test-Path
# on index.html: stamping a version for a compass that is not on disk is what
# made `ix upgrade` skip the repair download and break `ix view` permanently.
# The warning below is now a real failure signal, not the normal Windows path.
#
# The compass installed here always comes from the release tarball, never from
# ix-compass-dist - so it must be stamped as a *release* bundle. This used to
# write the latest ix-compass-dist release number instead, which mislabelled a
# release bundle as a dist build and clobbered the correct stamp the tarball
# already carried, leaving `ix upgrade` ready to downgrade a newer bundled
# compass to an older dist build (Ix#376). Prefer the tarball's own stamp; only
# write one if the bundle has none (zips up to v0.9.2 predate it).
#
# Unlike install.sh this needs no "did we extract?" guard: there is no
# already-current skip path here, so the compass under cli\ always came from the
# zip this run just unpacked and really is a release bundle.
#
# One line, and semver build metadata rather than key=value - see the note in
# release.yml. Every already-shipped CLI reads this file whole and feeds it to
# splitVersion, so a second line makes the version parse as 0 and hands an old
# CLI a reason to replace this bundle with an older dist build.
$CompassDir = Join-Path $IxHome "cli\compass"
$CompassIndex = Join-Path $CompassDir "index.html"
$CompassStamp = Join-Path $CompassDir ".version"
if (Test-IxReparsePoint $CompassIndex) {
    Write-Warn "Refusing to inspect a Compass bundle beneath a reparse point: $CompassIndex"
} elseif (Test-Path -LiteralPath $CompassIndex -PathType Leaf) {
    if (Test-IxReparsePoint $CompassStamp) {
        Write-Warn "Refusing to read or write a Compass version stamp beneath a reparse point: $CompassStamp"
    } else {
      $HasStamp = (Test-Path -LiteralPath $CompassStamp -PathType Leaf) -and `
        ((Get-Item -LiteralPath $CompassStamp).Length -gt 0)
      if (-not $HasStamp) {
        if (-not (Write-IxVersionStamp $CompassStamp "$Version+release`n")) {
            Write-Warn "Could not safely write the Compass version stamp: $CompassStamp"
        }
      }
    }
} else {
    Write-Warn "System Compass is not installed at $CompassDir - ix view is unavailable until you run ix upgrade, which will fetch it."
}

Write-Ok "CLI installed"

# test CLI
Write-Host "Testing CLI..."

$out = cmd /c "ix --version 2>&1"

if ($LASTEXITCODE -ne 0) {
    Write-Warn "CLI test failed"
    $out | ForEach-Object { Write-Host "  $_" }
} else {
    Write-Ok "CLI working: $out"
}

# -- Done --
Write-Host "`nIx is ready`n"
Pause-On-Failure
