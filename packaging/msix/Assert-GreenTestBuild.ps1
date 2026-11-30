# Store candidate gate (D11, review #99 N2): a candidate is packed only for a commit whose "Windows test build"
# (.github/workflows/windows-build.yml) jobs build, windows-application and msix-lifecycle are green on that exact
# SHA. Reads GitHub only (gh api; read-only token with actions: read and checks: read). Fail closed: no run, a run
# still in progress, a re-run that failed after an earlier success, a missing job or an API error all refuse.
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Repository,
    [Parameter(Mandatory)] [string] $Sha
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Repository -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw "Invalid repository: $Repository" }
if ($Sha -notmatch '^[0-9a-f]{40}$') { throw "Invalid commit SHA: $Sha" }
$required = @('build', 'windows-application', 'msix-lifecycle')

function Invoke-GitHubApi([string] $Path) {
    $json = gh api -H 'Accept: application/vnd.github+json' $Path
    if ($LASTEXITCODE -ne 0) { throw "GitHub API request failed ($LASTEXITCODE): $Path" }
    ($json -join "`n") | ConvertFrom-Json
}

# Check suites of the "Windows test build" workflow on this SHA (every event: push, pull_request, workflow_dispatch).
$runs = @((Invoke-GitHubApi "repos/$Repository/actions/workflows/windows-build.yml/runs?head_sha=$Sha&per_page=100").workflow_runs |
    Where-Object { $_.head_sha -ceq $Sha })
if ($runs.Count -eq 0) { throw "Refusing: no Windows test build run for $Sha. Wait for CI on this commit." }
$suites = @($runs | ForEach-Object { [string] $_.check_suite_id })

# Latest check run per job name in those suites (a re-run replaces the earlier attempt).
$checks = @((Invoke-GitHubApi "repos/$Repository/commits/$Sha/check-runs?filter=latest&per_page=100").check_runs |
    Where-Object { $suites -contains [string] $_.check_suite.id })
$states = foreach ($name in $required) {
    $latest = @($checks | Where-Object { $_.name -ceq $name } | Sort-Object { [datetime] $_.started_at } -Descending | Select-Object -First 1)
    if ($latest.Count -eq 0) { [pscustomobject] @{ Name = $name; State = 'missing' } }
    elseif ($latest[0].status -cne 'completed') { [pscustomobject] @{ Name = $name; State = [string] $latest[0].status } }
    else { [pscustomobject] @{ Name = $name; State = [string] $latest[0].conclusion } }
}
$summary = ($states | ForEach-Object { "$($_.Name)=$($_.State)" }) -join ', '
if (@($states | Where-Object { $_.State -cne 'success' }).Count -ne 0) {
    throw "Refusing: Windows test build is not green for ${Sha}: $summary."
}
Write-Host "PASS: Windows test build is green for ${Sha}: $summary."
