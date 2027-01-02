# Copyright 2026 Ix Infrastructure Inc.

$ErrorActionPreference = "Stop"
$Uninstaller = Join-Path $PSScriptRoot "uninstall.ps1"
# Use the user's LocalAppData, not the machine TEMP root: the latter inherits
# an ACL that grants Users write access, which correctly fails the ownership
# preflight before the fixture can exercise launcher/CLI ownership.
$Root = Join-Path $env:LOCALAPPDATA ("ix-uninstall-ownership-" + [guid]::NewGuid().ToString("N"))
$HomeDir = Join-Path $Root "home"
$IxHome = Join-Path $Root "ix-home"
$Foreign = Join-Path $IxHome "cli\foreign-user-data.txt"
$OwnedIxHome = Join-Path $Root "owned-ix-home"
$MisboundIxHome = Join-Path $Root "misbound-ix-home"
$Log = Join-Path $Root "uninstall.log"
$PreviousUserPath = [Environment]::GetEnvironmentVariable("PATH", "User")
$PreviousProcessPath = $env:PATH

function Assert($condition, $message) {
    if (-not $condition) { throw $message }
}

# Build an IX_HOME with the ownership/ACL shape the real installer requires.
# The machine's inherited TEMP/profile ACL can grant another local account
# write access, which the uninstaller must reject before it reaches the
# launcher-ownership behavior under test.
function New-SecureIxHome($path) {
    New-Item -ItemType Directory -Force -Path $path | Out-Null
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $sid, [System.Security.AccessControl.FileSystemRights]::FullControl,
        $inherit,
        [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $path -AclObject $acl
}

try {
    New-Item -ItemType Directory -Force -Path $HomeDir | Out-Null
    New-SecureIxHome $IxHome
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Foreign) | Out-Null
    Set-Content -LiteralPath $Foreign -Value "user-owned cli payload"
    $env:IX_HOME = $IxHome
    $env:USERPROFILE = $HomeDir

    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller failed for a CLI payload inside the IX_HOME ownership boundary (exit $status)"
    Assert (-not (Test-Path -LiteralPath $Foreign)) "Uninstaller kept a CLI payload inside the IX_HOME ownership boundary"
    Write-Output "PASS removes a CLI payload inside the IX_HOME ownership boundary without launcher proof"

    $MarkerIxHome = Join-Path $Root "marker-ix-home"
    $MarkerCli = Join-Path $MarkerIxHome "cli"
    New-SecureIxHome $MarkerIxHome
    New-Item -ItemType Directory -Force -Path $MarkerCli | Out-Null
    Set-Content -LiteralPath (Join-Path $MarkerCli "owned.txt") -Value "Ix payload"
    Set-Content -LiteralPath (Join-Path $MarkerIxHome ".ix-owner") -Value "Ix-Managed-CLI: https://github.com/ix-infrastructure/Ix" -NoNewline
    $env:IX_HOME = $MarkerIxHome
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller did not accept the canonical CLI ownership marker (exit $status)"
    Assert (-not (Test-Path -LiteralPath $MarkerCli)) "Uninstaller did not remove CLI payload proven by ownership marker"
    Assert (-not (Test-Path -LiteralPath (Join-Path $MarkerIxHome ".ix-owner"))) "Uninstaller did not remove the consumed ownership marker"
    Write-Output "PASS removes CLI payload using the canonical IX_HOME ownership marker"

    $OwnedCli = Join-Path $OwnedIxHome "cli"
    $OwnedLauncher = Join-Path $OwnedIxHome "bin\ix.cmd"
    New-SecureIxHome $OwnedIxHome
    New-Item -ItemType Directory -Force -Path $OwnedCli, (Split-Path -Parent $OwnedLauncher) | Out-Null
    Set-Content -LiteralPath (Join-Path $OwnedCli "ix.cmd") -Value "@echo off"
    @'
@echo off
REM Ix installer-managed launcher
if not exist "%~dp0..\cli\ix.cmd" goto :ix_missing
"%~dp0..\cli\ix.cmd" %*
:ix_missing
'@ | Set-Content -LiteralPath $OwnedLauncher
    $env:IX_HOME = $OwnedIxHome
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller failed for an Ix-managed launcher (exit $status)"
    Assert (-not (Test-Path -LiteralPath $OwnedCli)) "Uninstaller did not remove the CLI payload proven by its Ix-managed launcher"
    Write-Output "PASS removes CLI payload when the Ix-managed launcher proves ownership"

    $MisboundCli = Join-Path $MisboundIxHome "cli"
    $MisboundLauncher = Join-Path $MisboundIxHome "bin\ix.cmd"
    $ForeignTarget = Join-Path $Root "foreign-cli\ix.cmd"
    New-SecureIxHome $MisboundIxHome
    New-Item -ItemType Directory -Force -Path $MisboundCli, (Split-Path -Parent $MisboundLauncher), (Split-Path -Parent $ForeignTarget) | Out-Null
    Set-Content -LiteralPath (Join-Path $MisboundCli "foreign-user-data.txt") -Value "user-owned cli payload"
    Set-Content -LiteralPath $ForeignTarget -Value "@echo off"
    @"
@echo off
REM Ix installer-managed launcher
if not exist "$ForeignTarget" goto :ix_missing
"$ForeignTarget" %*
:ix_missing
"@ | Set-Content -LiteralPath $MisboundLauncher
    $env:IX_HOME = $MisboundIxHome
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller failed after keeping a marked launcher for another tree (exit $status)"
    Assert (-not (Test-Path -LiteralPath (Join-Path $MisboundCli "foreign-user-data.txt"))) "Uninstaller kept CLI data inside the IX_HOME ownership boundary"
    Assert (Test-Path -LiteralPath $MisboundLauncher -PathType Leaf) "Uninstaller removed a marked launcher targeting another tree"
    Assert ((Get-Content -LiteralPath $MisboundLauncher -Raw) -match [regex]::Escape($ForeignTarget)) "Uninstaller changed the marked launcher targeting another tree"
    Assert (Test-Path -LiteralPath $ForeignTarget -PathType Leaf) "Uninstaller removed the target of the marked launcher"
    Write-Output "PASS keeps a marked launcher for another tree and removes the IX_HOME CLI boundary"

    $LegacyIxHome = Join-Path $Root "legacy-ix-home"
    $LegacyCli = Join-Path $LegacyIxHome "cli"
    $LegacyLauncher = Join-Path $LegacyIxHome "bin\ix.cmd"
    New-SecureIxHome $LegacyIxHome
    New-Item -ItemType Directory -Force -Path $LegacyCli, (Split-Path -Parent $LegacyLauncher) | Out-Null
    Set-Content -LiteralPath (Join-Path $LegacyCli "ix.cmd") -Value "@echo off"
    @'
@echo off
if not exist "%~dp0..\cli\ix.cmd" goto :ix_missing
"%~dp0..\cli\ix.cmd" %*
:ix_missing
echo   An 'ix upgrade' from a version before 0.9.0 moved the CLI and left
'@ | Set-Content -LiteralPath $LegacyLauncher
    $env:IX_HOME = $LegacyIxHome
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller failed to accept the legacy generated launcher (exit $status)"
    Assert (-not (Test-Path -LiteralPath $LegacyCli)) "Uninstaller did not remove the legacy Ix-owned CLI payload"
    Write-Output "PASS accepts the legacy generated launcher ownership signature"

    # Missing Docker must not abort the uninstaller before CLI and PATH cleanup.
    # A second run with a working Docker then removes the kept backend and launcher.
    $NoDockerIxHome = Join-Path $Root "no-docker-ix-home"
    $NoDockerCli = Join-Path $NoDockerIxHome "cli"
    $NoDockerLauncher = Join-Path $NoDockerIxHome "bin\ix.cmd"
    $NoDockerCompose = Join-Path $NoDockerIxHome "backend\docker-compose.yml"
    New-SecureIxHome $NoDockerIxHome
    New-Item -ItemType Directory -Force -Path $NoDockerCli, (Split-Path -Parent $NoDockerLauncher), (Split-Path -Parent $NoDockerCompose) | Out-Null
    Set-Content -LiteralPath (Join-Path $NoDockerCli "ix.cmd") -Value "@echo off"
    @'
@echo off
REM Ix installer-managed launcher
if not exist "%~dp0..\cli\ix.cmd" goto :ix_missing
"%~dp0..\cli\ix.cmd" %*
:ix_missing
'@ | Set-Content -LiteralPath $NoDockerLauncher
    Set-Content -LiteralPath $NoDockerCompose -Value "# Ix-Managed-Compose: https://github.com/ix-infrastructure/Ix`nservices: {}"
    $NoDockerBin = Split-Path -Parent $NoDockerLauncher
    if ([string]::IsNullOrEmpty($PreviousUserPath)) { $testUserPath = $NoDockerBin } else { $testUserPath = "$PreviousUserPath;$NoDockerBin" }
    [Environment]::SetEnvironmentVariable("PATH", $testUserPath, "User")
    $psDir = Split-Path -Parent (Get-Command powershell.exe).Source
    $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot;$psDir"
    $env:IX_HOME = $NoDockerIxHome
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -ne 0) "Uninstaller reported success when Docker was missing and the backend was kept"
    Assert (Test-Path -LiteralPath $NoDockerCompose) "Uninstaller removed the Compose file while Docker was missing"
    Assert (-not (Test-Path -LiteralPath $NoDockerCli)) "Uninstaller stopped before removing the CLI payload when Docker was missing ($((Get-Content -LiteralPath $Log -Raw)))"
    $userPathAfter = [Environment]::GetEnvironmentVariable("PATH", "User")
    Assert ($userPathAfter -notlike "*$NoDockerBin*") "Uninstaller stopped before removing the launcher directory from user PATH when Docker was missing"
    Write-Output "PASS continues CLI and PATH cleanup when Docker is missing"

    $fakeDockerDir = Join-Path $Root "fake-docker"
    New-Item -ItemType Directory -Force -Path $fakeDockerDir | Out-Null
    Set-Content -LiteralPath (Join-Path $fakeDockerDir "docker.cmd") -Value "@echo off`r`nexit /b 0"
    $env:PATH = "$fakeDockerDir;$PreviousProcessPath"
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $Log
    $status = $LASTEXITCODE
    Assert ($status -eq 0) "Uninstaller retry with working Docker failed (exit $status): $((Get-Content -LiteralPath $Log -Raw))"
    Assert (-not (Test-Path -LiteralPath $NoDockerCompose)) "Uninstaller retry kept the Compose file after Docker succeeded"
    Assert (-not (Test-Path -LiteralPath $NoDockerLauncher)) "Uninstaller retry kept the launcher after the backend was removed"
    Write-Output "PASS retries after Docker becomes available and removes the kept backend"
    Write-Output "UNINSTALL_OWNERSHIP_TESTS=7/7"
} finally {
    Remove-Item Env:\IX_HOME -ErrorAction SilentlyContinue
    Remove-Item Env:\USERPROFILE -ErrorAction SilentlyContinue
    $env:PATH = $PreviousProcessPath
    [Environment]::SetEnvironmentVariable("PATH", $PreviousUserPath, "User")
    if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
}
