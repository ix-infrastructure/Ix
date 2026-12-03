# Copyright 2026 Ix Infrastructure Inc.

$ErrorActionPreference = "Stop"
$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$installScript = Join-Path $scriptRoot "install.ps1"
$source = Get-Content -LiteralPath $installScript -Raw
$root = Join-Path $env:SystemDrive ("ix-version-stamp-" + [Guid]::NewGuid().ToString("N"))
$tests = 0

function Assert-True($condition, $message) {
    if (-not $condition) { throw $message }
}

function Get-FunctionBlock($name) {
    $pattern = "(?ms)^function $([regex]::Escape($name))\([^\r\n]*\) \{.*?^\}"
    $match = [regex]::Match($source, $pattern)
    if (-not $match.Success) { throw "Could not recover $name from install.ps1" }
    return $match.Value
}

try {
    New-Item -ItemType Directory -Path $root | Out-Null
    Invoke-Expression (Get-FunctionBlock "Test-IxReparsePoint")
    Invoke-Expression (Get-FunctionBlock "Write-IxVersionStamp")

    $external = Join-Path $root "external"
    New-Item -ItemType Directory -Path $external | Out-Null
    $target = Join-Path $external "keep.txt"
    Set-Content -LiteralPath $target -Value "user-owned data" -NoNewline

    # A parent junction is available without Developer Mode or symlink privilege.
    $junction = Join-Path $root "linked-parent"
    New-Item -ItemType Junction -Path $junction -Target $external | Out-Null
    $redirectedStamp = Join-Path $junction ".version"
    Assert-True (-not (Write-IxVersionStamp $redirectedStamp "9.9.9+release`n")) "accepted a Compass stamp beneath a junction"
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $external ".version"))) "wrote a Compass stamp through a junction"
    Assert-True ((Get-Content -LiteralPath $target -Raw) -eq "user-owned data") "changed external user data through the junction"
    $tests++

    # A leaf symlink must be rejected when the host permits creating one.
    $link = Join-Path $root ".backend-version"
    $linkCreated = $false
    try {
        New-Item -ItemType SymbolicLink -Path $link -Target $target -ErrorAction Stop | Out-Null
        $linkCreated = $true
    } catch {
        Write-Output "SKIP leaf symlink fixture: $($_.Exception.Message)"
    }
    if ($linkCreated) {
        Assert-True (-not (Write-IxVersionStamp $link "9.9.9")) "accepted a backend version stamp symlink"
        Assert-True (Test-IxReparsePoint $link) "backend version stamp symlink was replaced"
        Assert-True ((Get-Content -LiteralPath $target -Raw) -eq "user-owned data") "wrote through the backend version stamp symlink"
        Remove-Item -LiteralPath $link -Force
        $tests++
    }

    # Regular files are atomically replaced, and the stamp remains one line.
    $regular = Join-Path $root ".backend-version"
    Assert-True (Write-IxVersionStamp $regular "1.2.3") "did not write a regular backend version stamp"
    Assert-True ((Get-Content -LiteralPath $regular -Raw) -eq "1.2.3") "backend version stamp content is incorrect"
    Assert-True (Write-IxVersionStamp $regular "1.2.4") "did not replace a regular backend version stamp"
    Assert-True ((Get-Content -LiteralPath $regular -Raw) -eq "1.2.4") "backend version stamp replacement is incorrect"
    $tests++

    Assert-True ($source.Contains('Write-IxVersionStamp $BackendVersion $BackendVer')) "backend version stamp does not use Write-IxVersionStamp"
    Assert-True ($source.Contains('Write-IxVersionStamp $CompassStamp "$Version+release`n"')) "Compass version stamp does not use Write-IxVersionStamp"
    Assert-True (-not $source.Contains('[System.IO.File]::WriteAllText($CompassStamp')) "Compass stamp still uses a direct path-based write"
    $tests++

    Write-Output "VERSION_STAMP_REPARSE_TESTS=$tests/$(if ($linkCreated) { 4 } else { 3 })"
} finally {
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
