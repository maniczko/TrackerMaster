# Frontend build profile (D11, review #99 N4). The Rust marker and the frontend banner read the same
# VITE_TRACKER_TEST_MODE in one `tauri build`, but a future .env file could turn the banner on without the
# marker. This checks the built frontend (dist/, embedded into the executable) directly:
# -Expect production: no file contains the test banner "Wersja testowa."; -Expect testonly: the banner is present
# (which also proves that the check can see it). Static file check only; nothing is started.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Dist,
    [Parameter(Mandatory)] [ValidateSet('production', 'testonly')] [string] $Expect
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$banner = 'Wersja testowa.'
$root = (Get-Item -LiteralPath $Dist).FullName
if (!(Test-Path -LiteralPath (Join-Path $root 'index.html'))) { throw "No built frontend in ${Dist}: index.html is missing." }
$files = @(Get-ChildItem -LiteralPath $root -Recurse -File | Where-Object { $_.Extension -in '.html', '.js', '.mjs', '.css', '.json', '.txt' })
if (@($files | Where-Object { $_.Extension -eq '.js' }).Count -eq 0) { throw "No JavaScript bundle in $Dist." }
$hits = @($files | Where-Object { [IO.File]::ReadAllText($_.FullName, [Text.Encoding]::UTF8).Contains($banner) } |
    ForEach-Object { $_.FullName.Substring($root.Length).TrimStart('\', '/') })

if ($Expect -eq 'production' -and $hits.Count -ne 0) {
    throw "Refusing: the production frontend contains the test banner '$banner' ($($hits -join ', '))."
}
if ($Expect -eq 'testonly' -and $hits.Count -eq 0) {
    throw "The test frontend does not contain the test banner '$banner'."
}
Write-Host "PASS: $Expect frontend in $(Split-Path -Leaf $root): test banner $(if ($Expect -eq 'production') { 'absent' } else { "present ($($hits -join ', '))" }) in $($files.Count) files."
