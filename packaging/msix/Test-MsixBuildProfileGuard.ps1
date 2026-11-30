# Build profile guard of New-TestMsix.ps1 on synthetic files (no real build, nothing is started or packed):
# Test accepts only the "testonly" marker (plus the isolated identifier), Store accepts only the "production"
# marker; a "mixed" build, two markers or no marker are refused by both. An accepted file passes the guard and
# then stops at the PE check, so no package is ever written here.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$packer = Join-Path $PSScriptRoot 'New-TestMsix.ps1'
$ids = 'pl.tracker.personal.testonly pl.tracker.personal'
$cases = @(
    @{ Name = 'testonly'; Text = "TRACKERMASTER_BUILD_PROFILE=testonly; $ids"; Test = $true; Store = $false },
    @{ Name = 'production'; Text = "TRACKERMASTER_BUILD_PROFILE=production; $ids"; Test = $false; Store = $true },
    @{ Name = 'mixed'; Text = "TRACKERMASTER_BUILD_PROFILE=mixed; $ids"; Test = $false; Store = $false },
    @{ Name = 'two markers'; Text = "TRACKERMASTER_BUILD_PROFILE=production; TRACKERMASTER_BUILD_PROFILE=testonly; $ids"; Test = $false; Store = $false },
    @{ Name = 'no marker'; Text = $ids; Test = $false; Store = $false },
    @{ Name = 'testonly marker without the isolated identifier'; Text = 'TRACKERMASTER_BUILD_PROFILE=testonly; pl.tracker.personal'; Test = $false; Store = $false }
)
$refusal = @{ Test = 'not the isolated test build'; Store = 'not the production build' }

$temp = Join-Path ([IO.Path]::GetTempPath()) ('trackermaster-guard-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $index = 0
    foreach ($case in $cases) {
        $index++
        $exe = Join-Path $temp "case$index.exe"
        [IO.File]::WriteAllText($exe, "synthetic $($case.Text) synthetic")
        foreach ($variant in 'Test', 'Store') {
            $output = Join-Path $temp "case$index-$variant.msix"
            $message = $null
            try { & $packer -Variant $variant -Executable $exe -Output $output | Out-Null }
            catch { $message = $_.Exception.Message }
            if (Test-Path -LiteralPath $output) { throw "$variant wrote a package for the synthetic '$($case.Name)' file." }
            $accepted = $message -eq 'Expected a Windows PE executable.'
            if ($accepted -ne $case[$variant]) {
                throw "${variant}: '$($case.Name)' should be $(if ($case[$variant]) { 'accepted' } else { 'refused' }), got: $message"
            }
            if (!$accepted -and $message -notmatch $refusal[$variant]) { throw "${variant}: '$($case.Name)' refused for the wrong reason: $message" }
        }
    }
    Write-Host 'PASS: MSIX build profile guard: Test packs only testonly, Store packs only production; mixed, two markers and no marker are refused by both.'
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
