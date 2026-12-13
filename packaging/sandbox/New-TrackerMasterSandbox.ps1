<#
.SYNOPSIS
  Prepares a Windows Sandbox for a preliminary Windows 11 check of an isolated TrackerMaster test build.

.DESCRIPTION
  Finds a green "Windows test build" run for the given commit, downloads only its isolated unsigned test build
  (profile pl.tracker.personal.testonly, proven by the CI step "Check isolated test data location"), records its
  SHA-256 and writes a .wsb file: no network, the build mapped read-only, one writable folder for results and evidence.

  The host is not changed: no security setting is touched and nothing is installed here. The unsigned build runs only
  inside the disposable sandbox. A sandbox result is preliminary and never a PASS for DEV-15 / QA-01
  (docs/QA-WIN11-SANDBOX.md, docs/QA-MVP-ACCEPTANCE-MATRIX.md section 7 and section 9).

.EXAMPLE
  ./packaging/sandbox/New-TrackerMasterSandbox.ps1 -Ref main
  ./packaging/sandbox/New-TrackerMasterSandbox.ps1 -Ref feat/ui-premium-win11-window-20261206 -IncludeMsix
  ./packaging/sandbox/New-TrackerMasterSandbox.ps1 -Ref main -DryRun
#>
[CmdletBinding()]
param(
  # Branch, tag or commit SHA whose CI build should be checked.
  [string]$Ref = 'main',
  [string]$Repository = 'maniczko/TrackerMaster',
  # Folder for the build, the .wsb file and the results. ASCII only: Windows Sandbox maps it by path.
  [string]$Destination,
  # Also download the unsigned test MSIX pair (0.1.0.0 and the 0.1.0.1 update) for the optional R02 check.
  [switch]$IncludeMsix,
  # Resolve the commit, the run and the artifacts and print the plan without downloading or writing anything.
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$workflow = 'Windows test build'
$exeArtifact = 'TrackerMaster-Windows-isolated-unsigned-test'
$msixArtifact = 'TrackerMaster-Windows-isolated-test-msix-unsigned'
$isolationStep = 'Check isolated test data location'

if (!(Get-Command gh -ErrorAction SilentlyContinue)) { throw 'GitHub CLI (gh) is required and must be signed in (gh auth status).' }
if (!(Test-Path -LiteralPath (Join-Path $env:windir 'System32\WindowsSandbox.exe'))) {
  throw 'Windows Sandbox is not enabled on this computer (optional feature Containers-DisposableClientVM). Nothing was changed.'
}

function Invoke-GhJson([string[]]$Arguments) {
  $output = & gh @Arguments
  if ($LASTEXITCODE -ne 0) { throw "gh $($Arguments -join ' ') failed with exit code $LASTEXITCODE." }
  return ($output -join "`n") | ConvertFrom-Json
}

$sha = (Invoke-GhJson @('api', "repos/$Repository/commits/$Ref")).sha
if ($sha -notmatch '^[0-9a-f]{40}$') { throw "Could not resolve '$Ref' to a commit." }
$short = $sha.Substring(0, 7)

# A run counts only when the whole workflow succeeded and its build job proved the isolated test profile.
$runs = (Invoke-GhJson @('api', "repos/$Repository/actions/runs?head_sha=$sha&per_page=50")).workflow_runs |
  Where-Object { $_.name -eq $workflow -and $_.status -eq 'completed' -and $_.conclusion -eq 'success' } |
  Sort-Object -Property updated_at -Descending
$chosen = $null
foreach ($run in $runs) {
  $jobs = (Invoke-GhJson @('api', "repos/$Repository/actions/runs/$($run.id)/jobs?per_page=50")).jobs
  $build = @($jobs | Where-Object { $_.name -eq 'build' })
  if ($build.Count -ne 1 -or $build[0].conclusion -ne 'success') { continue }
  $step = @($build[0].steps | Where-Object { $_.name -eq $isolationStep })
  if ($step.Count -ne 1 -or $step[0].conclusion -ne 'success') { continue }
  $artifacts = (Invoke-GhJson @('api', "repos/$Repository/actions/runs/$($run.id)/artifacts?per_page=50")).artifacts |
    Where-Object { -not $_.expired }
  $names = @($artifacts | ForEach-Object { $_.name })
  if ($names -notcontains $exeArtifact) { continue }
  if ($IncludeMsix -and $names -notcontains $msixArtifact) { continue }
  $chosen = $run
  break
}
if (!$chosen) {
  throw "No successful '$workflow' run with an unexpired isolated test build for $short. Wait for CI on this commit (artifacts are kept 7 days)."
}

if (!$Destination) { $Destination = "C:\TM-Sandbox\$short" }
$Destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination)
if ($Destination -match '[^\x20-\x7E]') { throw "Use an ASCII-only destination folder for Windows Sandbox: $Destination" }
if ($Destination -match '[&<>"]') { throw "The destination folder is written into the .wsb XML; use a path without & < > or quotes: $Destination" }
$appDir = Join-Path $Destination 'app'
$msixDir = Join-Path $Destination 'msix'
$resultsDir = Join-Path $Destination 'results'
$wsbPath = Join-Path $Destination "TrackerMaster-QA-$short.wsb"

Write-Host "Commit:      $sha ($Ref)"
Write-Host "CI run:      $($chosen.html_url)"
Write-Host "Destination: $Destination"
if ($DryRun) {
  Write-Host "Dry run: would download '$exeArtifact'$(if ($IncludeMsix) { " and '$msixArtifact'" }) and write $wsbPath. Nothing was downloaded or written."
  return
}
if (Test-Path -LiteralPath $Destination) { throw "Destination already exists: $Destination. Choose another one; nothing is overwritten." }

New-Item -ItemType Directory -Path $appDir, $resultsDir | Out-Null
& gh run download $chosen.id -R $Repository -n $exeArtifact -D $appDir
if ($LASTEXITCODE -ne 0) { throw 'Downloading the test build failed.' }
$exe = Join-Path $appDir 'tracker-master.exe'
if (!(Test-Path -LiteralPath $exe)) { throw 'The artifact does not contain tracker-master.exe.' }
$files = @($exe)
if ($IncludeMsix) {
  New-Item -ItemType Directory -Path $msixDir | Out-Null
  & gh run download $chosen.id -R $Repository -n $msixArtifact -D $msixDir
  if ($LASTEXITCODE -ne 0) { throw 'Downloading the test MSIX failed.' }
  $files += @(Get-ChildItem -LiteralPath $msixDir -Filter *.msix | ForEach-Object { $_.FullName })
}

# Runs at sign-in inside the sandbox: report time zone as in section 7.1, then the build from a local copy.
$start = @(
  '@echo off',
  'tzutil /s "Central European Standard Time"',
  'mkdir C:\TM\run 2>nul',
  'copy /y C:\TM\app\tracker-master.exe C:\TM\run\tracker-master.exe >nul',
  'start "" C:\TM\run\tracker-master.exe'
) -join "`r`n"
[IO.File]::WriteAllText((Join-Path $appDir 'Start-TrackerMaster.cmd'), $start + "`r`n", [Text.Encoding]::ASCII)

$lines = @(
  "Commit: $sha ($Ref)",
  "CI run: $($chosen.html_url)",
  "Prepared: $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss zzz'))",
  "Host: $((Get-CimInstance Win32_OperatingSystem).Caption) build $([Environment]::OSVersion.Version.Build)",
  'Environment: Windows Sandbox, no network, unsigned isolated test build (pl.tracker.personal.testonly).',
  'Result level: PRELIMINARY. Never a PASS for DEV-15 / QA-01.',
  ''
)
foreach ($file in $files) { $lines += "SHA-256 $((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash)  $(Split-Path -Leaf $file)" }
[IO.File]::WriteAllText((Join-Path $resultsDir 'build-info.txt'), ($lines -join "`r`n") + "`r`n", [Text.Encoding]::ASCII)
$template = Join-Path $PSScriptRoot 'wyniki-szablon.md'
if (Test-Path -LiteralPath $template) { Copy-Item -LiteralPath $template -Destination (Join-Path $resultsDir 'wyniki.md') }

$msixMap = if ($IncludeMsix) {
  "    <MappedFolder><HostFolder>$msixDir</HostFolder><SandboxFolder>C:\TM\msix</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>`r`n"
} else { '' }
$wsb = @"
<Configuration>
  <Networking>Disable</Networking>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$appDir</HostFolder><SandboxFolder>C:\TM\app</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
$msixMap    <MappedFolder><HostFolder>$resultsDir</HostFolder><SandboxFolder>C:\TM\results</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>C:\TM\app\Start-TrackerMaster.cmd</Command></LogonCommand>
</Configuration>
"@
[IO.File]::WriteAllText($wsbPath, $wsb.Replace("`r`n", "`n").Replace("`n", "`r`n"), [Text.Encoding]::ASCII)

Write-Host ''
Write-Host "Ready. Start the sandbox with: Start-Process '$wsbPath'"
Write-Host "Checklist: docs/QA-WIN11-SANDBOX.md. Results and evidence: $resultsDir"
