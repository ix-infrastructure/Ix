# Copyright 2026 Ix Infrastructure Inc.

# Item 1 (PR 1190 review): an IX_HOME owned by the current user but with an
# ACL that grants untrusted write access must be tightened (hardened ACL), not
# refused. A foreign owner must still be refused.

$ErrorActionPreference = "Stop"

$Root = Join-Path ([IO.Path]::GetTempPath()) ("ix-home-mode-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Root | Out-Null

function Fail($msg) { Write-Host "FAIL $msg"; exit 1 }
function Pass($msg) { Write-Host "PASS $msg" }

try {
    $ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $Installer = Join-Path $ScriptDir "install.ps1"
    $Uninstaller = Join-Path $ScriptDir "uninstall.ps1"

    # Build a loose ACL: current user + Everyone write.
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $loose = New-Object System.Security.AccessControl.DirectorySecurity
    $loose.SetAccessRuleProtection($true, $false)
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
        [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    foreach ($sid in @($identity.User.Value, 'S-1-1-0')) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            (New-Object System.Security.Principal.SecurityIdentifier($sid)),
            [System.Security.AccessControl.FileSystemRights]::Modify,
            $inheritance,
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Allow)
        $loose.AddAccessRule($rule)
    }

    # 1) install.ps1 tightens a loose-but-owned IX_HOME.
    $ixHome = Join-Path $Root "install-home\.ix"
    New-Item -ItemType Directory -Force -Path $ixHome | Out-Null
    # Make the installer stop right after the ACL check, before any download.
    New-Item -ItemType Directory -Force -Path (Join-Path $ixHome "cli") | Out-Null
    Set-Acl -LiteralPath $ixHome -AclObject $loose
    $out = Join-Path $Root "install.out.txt"
    $env:IX_HOME = $ixHome
    $env:IX_SKIP_BACKEND = "1"
    & powershell -NoProfile -ExecutionPolicy Bypass -File $Installer *> $out
    $text = Get-Content -LiteralPath $out -Raw -ErrorAction SilentlyContinue
    if ($text -match "Refusing to install because IX_HOME is not owned") {
        Fail "install.ps1 refused a loose-but-owned IX_HOME"
    }
    if ($text -match "Tightened IX_HOME ACL") {
        Pass "install.ps1 tightened a loose-but-owned IX_HOME"
    } else {
        # It may have failed later for other reasons (no docker etc.) but must not refuse for ACL.
        # Accept if no refusal and ACL is now tight.
        $acl = Get-Acl -LiteralPath $ixHome
        $writeRights = [int64]([System.Security.AccessControl.FileSystemRights]::Write -bor
            [System.Security.AccessControl.FileSystemRights]::Modify -bor
            [System.Security.AccessControl.FileSystemRights]::FullControl -bor
            [System.Security.AccessControl.FileSystemRights]::TakeOwnership)
        $trusted = @($identity.User.Value, 'S-1-5-18', 'S-1-5-32-544')
        $bad = $false
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
            $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
            if ($trusted -notcontains $sid -and (([int64]$rule.FileSystemRights -band $writeRights) -ne 0)) { $bad = $true }
        }
        if ($bad) { Fail "install.ps1 did not tighten loose ACL (and no tighten message)" }
        Pass "install.ps1 accepted loose-but-owned IX_HOME (ACL tightened, no refusal)"
    }

    # 2) uninstall.ps1 tightens a loose-but-owned IX_HOME.
    $ixHome2 = Join-Path $Root "uninstall-home\.ix"
    $bin = Join-Path $Root "uninstall-home\.local\bin"
    New-Item -ItemType Directory -Force -Path $ixHome2 | Out-Null
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    Set-Acl -LiteralPath $ixHome2 -AclObject $loose
    $out2 = Join-Path $Root "uninstall.out.txt"
    $env:IX_HOME = $ixHome2
    $env:USERPROFILE = (Join-Path $Root "uninstall-home")
    & powershell -NoProfile -ExecutionPolicy Bypass -File $Uninstaller *> $out2
    $text2 = Get-Content -LiteralPath $out2 -Raw -ErrorAction SilentlyContinue
    if ($text2 -match "Refusing to uninstall because IX_HOME is not owned") {
        Fail "uninstall.ps1 refused a loose-but-owned IX_HOME"
    }
    Pass "uninstall.ps1 did not refuse a loose-but-owned IX_HOME"

    Write-Host "IX_HOME_MODE_775_PS_TESTS=PASS"
}
finally {
    Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}
