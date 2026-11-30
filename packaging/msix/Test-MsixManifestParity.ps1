# Store manifest = tested manifest (D11). Builds both manifests with New-TestMsix.ps1 -ManifestOnly (no package)
# and checks that they differ only in identity, publisher display name, display name, description and the one data
# folder excluded from virtualization (Test: pl.tracker.personal.testonly; Store, the production build:
# pl.tracker.personal); that both target Windows 11 (MinVersion 10.0.22000.0); that neither turns off write
# virtualization globally (desktop6); and that the capabilities are exactly those of the package tested in CI.
[CmdletBinding()]
param([version] $Version = '0.1.0.0')

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$temp = Join-Path ([IO.Path]::GetTempPath()) ('trackermaster-manifest-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    $manifests = @{}
    foreach ($variant in 'Test', 'Store') {
        $path = Join-Path $temp "$variant.xml"
        & (Join-Path $PSScriptRoot 'New-TestMsix.ps1') -Variant $variant -Version $Version -Output $path -ManifestOnly
        $manifests[$variant] = [xml] (Get-Content -Raw -Encoding UTF8 -LiteralPath $path)
    }
    $source = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot '../../src-tauri/src/autostart.rs')
    if ($source -notmatch 'pub const STARTUP_TASK_ID: &str = "([A-Za-z0-9]+)";') { throw 'STARTUP_TASK_ID not found in src-tauri/src/autostart.rs.' }
    $startupTaskId = $Matches[1]
    $identities = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'identities.json') | ConvertFrom-Json
    foreach ($variant in 'Test', 'Store') {
        $xml = $manifests[$variant]
        $ns = [Xml.XmlNamespaceManager]::new($xml.NameTable)
        $ns.AddNamespace('m', 'http://schemas.microsoft.com/appx/manifest/foundation/windows10')
        $ns.AddNamespace('uap', 'http://schemas.microsoft.com/appx/manifest/uap/windows10')
        $ns.AddNamespace('rescap', 'http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities')
        $ns.AddNamespace('virtualization', 'http://schemas.microsoft.com/appx/manifest/virtualization/windows10')
        $ns.AddNamespace('desktop', 'http://schemas.microsoft.com/appx/manifest/desktop/windows10')
        $family = $xml.SelectSingleNode('/m:Package/m:Dependencies/m:TargetDeviceFamily', $ns)
        if ($family.GetAttribute('Name') -cne 'Windows.Desktop' -or $family.GetAttribute('MinVersion') -cne '10.0.22000.0') {
            throw "${variant}: the package must target Windows 11 (MinVersion 10.0.22000.0)."
        }
        if ($xml.OuterXml -match 'windows10/6' -or $xml.OuterXml -match 'desktop6') {
            throw "${variant}: desktop6 (global FileSystemWriteVirtualization) is not part of the tested manifest."
        }
        $capabilities = @($xml.SelectNodes('/m:Package/m:Capabilities/*', $ns) | ForEach-Object { "$($_.Prefix):$($_.GetAttribute('Name'))" })
        if (($capabilities -join ',') -cne 'rescap:runFullTrust,rescap:unvirtualizedResources') {
            throw "${variant}: unexpected capabilities $($capabilities -join ', ')."
        }
        $dataFolder = @{ Test = 'pl.tracker.personal.testonly'; Store = 'pl.tracker.personal' }[$variant]
        $excludedNodes = @($xml.SelectNodes('//virtualization:ExcludedDirectory', $ns))
        if ($excludedNodes.Count -ne 1 -or $excludedNodes[0].InnerText -cne ('$(KnownFolder:RoamingAppData)\' + $dataFolder)) {
            throw "${variant}: only the $dataFolder data folder may be excluded from virtualization."
        }
        # Every attribute value and text node (comments excluded): the Store package names no test profile or test data.
        $values = @($xml.SelectNodes('//@* | //text()') | ForEach-Object { $_.Value }) -join ' '
        if ($variant -eq 'Store' -and $values -match '(?i)testonly|test only|wersja testowa|fikcyj') {
            throw 'Store: the production manifest must not refer to the test profile or test data.'
        }
        # DEV-18 (PR #86 B1): logon start in the package is the StartupTask, off by default, for the packaged exe,
        # with the TaskId the app asks Windows for. A HKCU\Run value written from the package would be virtualized.
        $startup = @($xml.SelectNodes('/m:Package/m:Applications/m:Application/m:Extensions/desktop:Extension[@Category="windows.startupTask"]', $ns))
        if ($startup.Count -ne 1) { throw "${variant}: exactly one windows.startupTask extension is required (DEV-18)." }
        $task = $startup[0].SelectSingleNode('desktop:StartupTask', $ns)
        if ($startup[0].GetAttribute('Executable') -cne 'tracker-master.exe' -or $startup[0].GetAttribute('EntryPoint') -cne 'Windows.FullTrustApplication' -or
            !$task -or $task.GetAttribute('TaskId') -cne $startupTaskId -or $task.GetAttribute('Enabled') -cne 'false') {
            throw "${variant}: the StartupTask must start tracker-master.exe, use TaskId $startupTaskId and be off by default (Enabled=false)."
        }
        $identity = $identities.($variant.ToLowerInvariant())
        $node = $xml.SelectSingleNode('/m:Package/m:Identity', $ns)
        if ($node.GetAttribute('Name') -cne $identity.name -or $node.GetAttribute('Publisher') -cne $identity.publisher -or $node.GetAttribute('Version') -cne $Version.ToString()) {
            throw "${variant}: identity does not match identities.json."
        }
        # Blank what is allowed to differ, so the rest can be compared byte for byte.
        foreach ($attribute in 'Name', 'Publisher') { $node.SetAttribute($attribute, '') }
        $xml.SelectSingleNode('/m:Package/m:Properties/m:DisplayName', $ns).InnerText = ''
        $xml.SelectSingleNode('/m:Package/m:Properties/m:PublisherDisplayName', $ns).InnerText = ''
        $visual = $xml.SelectSingleNode('/m:Package/m:Applications/m:Application/uap:VisualElements', $ns)
        foreach ($attribute in 'DisplayName', 'Description') { $visual.SetAttribute($attribute, '') }
        $excludedNodes[0].InnerText = ''
    }
    if ($manifests['Test'].OuterXml -cne $manifests['Store'].OuterXml) {
        throw 'The Store manifest differs from the tested manifest in more than identity and names.'
    }
    Write-Host "PASS: Store manifest = tested manifest except identity, names and the excluded data folder (Test pl.tracker.personal.testonly, Store pl.tracker.personal); Windows 11 only; no desktop6; same capabilities; one StartupTask ($startupTaskId, off by default)."
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
