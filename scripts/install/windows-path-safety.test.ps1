# Copyright 2026 Ix Infrastructure Inc.

$ErrorActionPreference = "Stop"
$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$installScript = Join-Path $scriptRoot "install.ps1"
$uninstallScript = Join-Path $scriptRoot "uninstall.ps1"
$root = Join-Path $env:SystemDrive ("ix-path-safety-" + [Guid]::NewGuid().ToString("N"))
$tests = 0
$previousPath = $env:PATH
$previousDockerLog = $env:IX_TEST_DOCKER_LOG

function Assert-True($condition, $message) {
    if (-not $condition) { throw $message }
}

function Invoke-IxScript($scriptPath, $ixHome) {
    $previous = $env:IX_HOME
    $previousPreference = $ErrorActionPreference
    try {
        $env:IX_HOME = $ixHome
        $ErrorActionPreference = "Continue"
        $output = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath 2>&1 | Out-String)
        $code = $LASTEXITCODE
        return [PSCustomObject]@{ ExitCode = $code; Output = $output }
    } finally {
        $env:IX_HOME = $previous
        $ErrorActionPreference = $previousPreference
    }
}

function New-TestJunction($path, $target) {
    New-Item -ItemType Junction -Path $path -Target $target | Out-Null
}

try {
    New-Item -ItemType Directory -Path $root | Out-Null
    # This host's profile inherits a separate user's FullControl ACE. Give the
    # fixture root a private, deterministic ACL so ordinary path tests model a
    # user-owned IX_HOME; the dedicated ACL test below deliberately adds an
    # Everyone:Modify ACE and verifies fail-closed behavior.
    $rootAcl = Get-Acl -LiteralPath $root
    $rootAcl.SetAccessRuleProtection($true, $false)
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $adminSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
    $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
    $inheritAll = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    foreach ($sid in @($currentSid, $adminSid, $systemSid)) {
        $rootRule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, $fullControl, $inheritAll, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
        $rootAcl.AddAccessRule($rootRule)
    }
    Set-Acl -LiteralPath $root -AclObject $rootAcl
    $fakeBin = Join-Path $root "fake-bin"
    New-Item -ItemType Directory -Path $fakeBin | Out-Null
    $dockerLog = Join-Path $root "docker.log"
    Set-Content -LiteralPath (Join-Path $fakeBin "docker.cmd") -Value "@echo off`r`necho invoked>>`"%IX_TEST_DOCKER_LOG%`"`r`nexit /b 0"
    $env:PATH = "$fakeBin;$previousPath"
    $env:IX_TEST_DOCKER_LOG = $dockerLog

    # Installer must not create IX_HOME beneath a junctioned ancestor.
    $installExternal = Join-Path $root "install-external"
    $installParent = Join-Path $root "install-home"
    New-Item -ItemType Directory -Path $installExternal, $installParent | Out-Null
    $installLink = Join-Path $installParent "redirect"
    New-TestJunction $installLink $installExternal
    $result = Invoke-IxScript $installScript (Join-Path $installLink ".ix")
    Assert-True ($result.ExitCode -ne 0) "install.ps1 accepted IX_HOME below a junctioned ancestor"
    Assert-True ($result.Output -match "Refusing to install through an IX_HOME reparse point") "install.ps1 did not execute its IX_HOME ancestor guard: $($result.Output)"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $installExternal ".ix"))) "install.ps1 wrote through the junctioned IX_HOME ancestor"
    $tests++

    # Uninstaller must not delete external payload or invoke Docker through a
    # junctioned IX_HOME ancestor.
    $uninstallExternal = Join-Path $root "uninstall-external"
    $uninstallParent = Join-Path $root "uninstall-home"
    $externalIx = Join-Path $uninstallExternal ".ix"
    New-Item -ItemType Directory -Path (Join-Path $externalIx "cli"), (Join-Path $externalIx "backend"), $uninstallParent | Out-Null
    Set-Content -LiteralPath (Join-Path $externalIx "cli\protected.txt") -Value "protected"
    Set-Content -LiteralPath (Join-Path $externalIx "backend\docker-compose.yml") -Value "services: {}"
    $uninstallLink = Join-Path $uninstallParent "redirect"
    New-TestJunction $uninstallLink $uninstallExternal
    $result = Invoke-IxScript $uninstallScript (Join-Path $uninstallLink ".ix")
    Assert-True ($result.ExitCode -ne 0) "uninstall.ps1 accepted IX_HOME below a junctioned ancestor"
    Assert-True ($result.Output -match "Refusing to uninstall through a symlinked or inaccessible IX_HOME path") "uninstall.ps1 did not execute its IX_HOME ancestor guard: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $externalIx "cli\protected.txt")) "uninstall.ps1 removed external CLI data"
    Assert-True (Test-Path -LiteralPath (Join-Path $externalIx "backend\docker-compose.yml")) "uninstall.ps1 removed external Compose data"
    Assert-True (-not (Test-Path -LiteralPath $dockerLog)) "uninstall.ps1 invoked Docker through a junctioned ancestor"
    $tests++

    # A Compose destination that is itself a reparse point must be rejected by
    # both installer and uninstaller before it is read, overwritten or passed
    # to Docker.
    $composeHome = Join-Path $root "compose-home\.ix"
    $composeDir = Join-Path $composeHome "backend"
    $composeTarget = Join-Path $root "compose-target"
    New-Item -ItemType Directory -Path $composeDir, $composeTarget | Out-Null
    Set-Content -LiteralPath (Join-Path $composeTarget "protected.yml") -Value "protected"
    New-TestJunction (Join-Path $composeDir "docker-compose.yml") $composeTarget
    $result = Invoke-IxScript $installScript $composeHome
    Assert-True ($result.ExitCode -ne 0) "install.ps1 accepted a reparse-point Compose destination"
    Assert-True ($result.Output -match "Refusing to use a backend or Compose destination beneath a reparse point") "install.ps1 did not execute its Compose guard: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $composeTarget "protected.yml")) "install.ps1 changed the external Compose target"
    $result = Invoke-IxScript $uninstallScript $composeHome
    Assert-True ($result.ExitCode -ne 0) "uninstall.ps1 accepted a reparse-point Compose destination"
    Assert-True ($result.Output -match "Refusing to pass or remove a reparse-point compose file") "uninstall.ps1 did not execute its Compose guard: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $composeTarget "protected.yml")) "uninstall.ps1 changed the external Compose target"
    $tests++

    # The Compose directory itself can be redirected even when the Compose
    # file does not yet exist. Both installer and uninstaller must reject the
    # junction before creating, reading or removing anything beneath it.
    $composeDirHome = Join-Path $root "compose-dir-home\.ix"
    $composeDir = Join-Path $composeDirHome "backend"
    $composeDirTarget = Join-Path $root "compose-dir-target"
    New-Item -ItemType Directory -Path $composeDirHome, $composeDirTarget | Out-Null
    Set-Content -LiteralPath (Join-Path $composeDirTarget "protected.yml") -Value "services: {}"
    New-TestJunction $composeDir $composeDirTarget
    $result = Invoke-IxScript $installScript $composeDirHome
    Assert-True ($result.ExitCode -ne 0) "install.ps1 accepted a junctioned Compose directory"
    Assert-True ($result.Output -match "Refusing to install through an Ix-owned directory reparse point") "install.ps1 did not execute its Compose-directory guard: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $composeDirTarget "protected.yml")) "install.ps1 changed the external Compose directory"
    $result = Invoke-IxScript $uninstallScript $composeDirHome
    Assert-True ($result.ExitCode -ne 0) "uninstall.ps1 accepted a junctioned Compose directory"
    Assert-True ($result.Output -match "Refusing to uninstall through an Ix-owned directory reparse point") "uninstall.ps1 did not execute its Compose-directory guard: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $composeDirTarget "protected.yml")) "uninstall.ps1 changed the external Compose directory"
    $tests++

    # A regular Compose file without the installer ownership marker may belong
    # to another stack. Uninstall must preserve it and never invoke Docker.
    $unmarkedHome = Join-Path $root "unmarked-compose-home\.ix"
    $unmarkedDir = Join-Path $unmarkedHome "backend"
    New-Item -ItemType Directory -Path $unmarkedDir | Out-Null
    $unmarkedCompose = Join-Path $unmarkedDir "docker-compose.yml"
    Set-Content -LiteralPath $unmarkedCompose -Value "services: {}"
    if (Test-Path -LiteralPath $dockerLog) { Remove-Item -LiteralPath $dockerLog -Force }
    $result = Invoke-IxScript $uninstallScript $unmarkedHome
    Assert-True ($result.ExitCode -ne 0) "uninstall.ps1 accepted an unmarked Compose file as Ix-owned"
    Assert-True (Test-Path -LiteralPath $unmarkedCompose -PathType Leaf) "uninstall.ps1 deleted an unmarked Compose file"
    Assert-True (-not (Test-Path -LiteralPath $dockerLog)) "uninstall.ps1 invoked Docker for an unmarked Compose file"
    Assert-True ($result.Output -match "Kept unmarked Compose file") "uninstall.ps1 did not explain unmarked Compose preservation: $($result.Output)"
    $tests++

    # A same-named CLI directory is not sufficient proof that Ix owns its
    # contents. The installer must preserve it when neither marker nor launcher
    # is present.
    $foreignCliHome = Join-Path $root "foreign-cli-home\.ix"
    $foreignCli = Join-Path $foreignCliHome "cli"
    New-Item -ItemType Directory -Path $foreignCli | Out-Null
    Set-Content -LiteralPath (Join-Path $foreignCli "foreign-user-data.txt") -Value "user-owned"
    $result = Invoke-IxScript $installScript $foreignCliHome
    Assert-True ($result.ExitCode -ne 0) "install.ps1 replaced a foreign CLI directory without ownership proof"
    Assert-True (Test-Path -LiteralPath (Join-Path $foreignCli "foreign-user-data.txt") -PathType Leaf) "install.ps1 changed foreign CLI data"
    Assert-True ($result.Output -match "Refusing to replace an existing CLI payload without an Ix ownership marker") "install.ps1 did not explain foreign CLI preservation: $($result.Output)"
    $tests++

    # An IX_HOME owned by the current user with an untrusted Everyone:Modify ACE
    # is tightened, not refused. The installer then stops at the foreign CLI
    # directory; the uninstaller tightens a fresh broad ACL and removes the CLI
    # boundary.
    $aclHome = Join-Path $root "acl-home\.ix"
    $aclCli = Join-Path $aclHome "cli"
    New-Item -ItemType Directory -Path $aclCli | Out-Null
    Set-Content -LiteralPath (Join-Path $aclCli "protected.txt") -Value "protected"
    $acl = Get-Acl -LiteralPath $aclHome
    $everyone = [System.Security.Principal.SecurityIdentifier]::new("S-1-1-0")
    $rights = [System.Security.AccessControl.FileSystemRights]::Modify
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($everyone, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $aclHome -AclObject $acl
    $result = Invoke-IxScript $installScript $aclHome
    Assert-True ($result.ExitCode -ne 0) "install.ps1 continued to foreign CLI after tightening the ACL"
    Assert-True ($result.Output -match "Tightened IX_HOME ACL") "install.ps1 did not tighten an owned untrusted IX_HOME ACL: $($result.Output)"
    Assert-True (Test-Path -LiteralPath (Join-Path $aclCli "protected.txt")) "install.ps1 changed foreign CLI data after tightening the ACL"
    $acl = Get-Acl -LiteralPath $aclHome
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $aclHome -AclObject $acl
    $result = Invoke-IxScript $uninstallScript $aclHome
    Assert-True ($result.ExitCode -eq 0) "uninstall.ps1 failed after tightening an owned untrusted IX_HOME ACL"
    Assert-True ($result.Output -match "Tightened IX_HOME ACL") "uninstall.ps1 did not tighten an owned untrusted IX_HOME ACL: $($result.Output)"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $aclCli "protected.txt"))) "uninstall.ps1 did not remove CLI payload inside the IX_HOME ownership boundary"
    $tests++

    # File.GetAttributes follows a dangling link and can report FileNotFound.
    # Parent enumeration must still recognize the junction itself as a reparse
    # point before either installer or uninstaller touches IX_HOME.
    $danglingHome = Join-Path $root "dangling-home"
    $missingTarget = Join-Path $root "missing-target"
    & cmd.exe /c mklink /J $danglingHome $missingTarget | Out-Null
    Assert-True ($LASTEXITCODE -eq 0) "could not create the dangling junction fixture"
    $result = Invoke-IxScript $installScript $danglingHome
    Assert-True ($result.ExitCode -ne 0) "install.ps1 accepted a dangling IX_HOME junction"
    Assert-True ($result.Output -match "Refusing to install through an IX_HOME reparse point") "install.ps1 did not explain dangling IX_HOME rejection: $($result.Output)"
    $result = Invoke-IxScript $uninstallScript $danglingHome
    Assert-True ($result.ExitCode -ne 0) "uninstall.ps1 accepted a dangling IX_HOME junction"
    Assert-True ($result.Output -match "symlinked or inaccessible IX_HOME") "uninstall.ps1 did not explain dangling IX_HOME rejection: $($result.Output)"
    $tests++

    Write-Output "WINDOWS_PATH_SAFETY_TESTS=$tests/8"
} finally {
    $env:PATH = $previousPath
    $env:IX_TEST_DOCKER_LOG = $previousDockerLog
    # Remove junctions as leaves before removing the temporary tree.
    foreach ($path in @(
        (Join-Path $root "install-home\redirect"),
        (Join-Path $root "uninstall-home\redirect"),
        (Join-Path $root "compose-home\.ix\backend\docker-compose.yml"),
        (Join-Path $root "compose-dir-home\.ix\backend")
    )) {
        if (Test-Path -LiteralPath $path) { [IO.Directory]::Delete($path, $false) }
    }
    # A dangling junction makes Test-Path return false while Remove-Item would
    # still follow it and throw. Delete it as a leaf unconditionally.
    if ($danglingHome) {
        try { [IO.Directory]::Delete($danglingHome, $false) } catch { }
    }
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}

# pwsh otherwise adopts the last native command's exit code as the process
# exit code. The last native command above is an uninstaller invocation that
# is expected to refuse with a non-zero exit, so a run where every assertion
# passed was still reported as failed (measured: 8/8 then exit code 1 at head
# 3da8d06e14). Every assertion and the cleanup have completed here; a
# cleanup or transport failure would have thrown before this line.
exit 0
