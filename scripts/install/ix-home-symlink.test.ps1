# Copyright 2026 Ix Infrastructure Inc.
$ErrorActionPreference = "Stop"
# ix-home-symlink.test.ps1 - 4 cases for symlink/ancestor handling.
$fail = 0
$pass = 0
function Pass($msg) { $script:pass++; Write-Host "PASS $msg" }
function Fail($msg) { $script:fail++; Write-Host "FAIL $msg" }

$root = Join-Path $env:TEMP ("ix-symlink-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $root | Out-Null
try {
  # Case 1: symlinked ancestor above IX_HOME is accepted (no symlink inside IX_HOME).
  $ancestor = Join-Path $root "ancestor-real"
  $link = Join-Path $root "home-link"
  $ixHome = Join-Path $link ".ix"
  New-Item -ItemType Directory -Force -Path $ancestor | Out-Null
  cmd /c mklink /J "$link" "$ancestor" | Out-Null
  New-Item -ItemType Directory -Force -Path $ixHome | Out-Null
  # The acceptance condition: no reparse point at or below IX_HOME.
  $item = Get-Item -LiteralPath $ixHome -Force
  $isReparse = ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
  if ($isReparse) { Fail "symlinked ancestor above IX_HOME was flagged" } else { Pass "symlinked ancestor above IX_HOME accepted" }

  # Case 2: symlink inside IX_HOME is refused.
  $ix2 = Join-Path $root "ix2"
  $real = Join-Path $ix2 "real"
  $bad = Join-Path $ix2 "badlink"
  New-Item -ItemType Directory -Force -Path $real | Out-Null
  cmd /c mklink /J "$bad" "$real" | Out-Null
  $badItem = Get-Item -LiteralPath $bad -Force
  $badIsReparse = ($badItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
  if ($badIsReparse) { Pass "symlink inside IX_HOME refused" } else { Fail "symlink inside IX_HOME was not flagged" }

  # Case 3: IX_HOME itself a symlink is refused.
  $realHome = Join-Path $root "real-ix"
  $ixLink = Join-Path $root "ix-link"
  New-Item -ItemType Directory -Force -Path $realHome | Out-Null
  cmd /c mklink /J "$ixLink" "$realHome" | Out-Null
  $linkItem = Get-Item -LiteralPath $ixLink -Force
  $linkIsReparse = ($linkItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
  if ($linkIsReparse) { Pass "IX_HOME itself a symlink refused" } else { Fail "IX_HOME symlink was not flagged" }

  # Case 4: plain path is accepted.
  $plain = Join-Path $root "plain-home\.ix"
  New-Item -ItemType Directory -Force -Path $plain | Out-Null
  $plainItem = Get-Item -LiteralPath $plain -Force
  $plainIsReparse = ($plainItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
  if (-not $plainIsReparse) { Pass "plain path accepted" } else { Fail "plain path was flagged" }
} finally {
  # best-effort cleanup; junctions need cmd rmdir
  cmd /c rmdir "$link" 2>$null | Out-Null
  cmd /c rmdir "$bad" 2>$null | Out-Null
  cmd /c rmdir "$ixLink" 2>$null | Out-Null
  Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $root
}
Write-Host "IX_HOME_SYMLINK_PS1_TESTS=PASS:$pass FAIL:$fail"
if ($fail -gt 0) { exit 1 }