# Version scheme (D11): the application version lives in three files and must be the same in all of them:
# package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml ([package]). It is MAJOR.MINOR.PATCH.
# The Store package version is that version plus ".0" (the fourth part is reserved for the Store and must be 0),
# so every Store candidate names exactly one reviewed application version. The Test package keeps its own CI
# versions (0.1.0.0 and the 0.1.0.1 update) and is not tied to this scheme.
# Prints the application version; with -StorePackageVersion, also checks that it equals "<app version>.0".
[CmdletBinding()]
param([string] $StorePackageVersion)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Join-Path $PSScriptRoot '../..'
$npm = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
$tauri = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'src-tauri/tauri.conf.json') | ConvertFrom-Json).version
$cargoText = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'src-tauri/Cargo.toml')
if ($cargoText -notmatch '(?ms)^\[package\][^\[]*?^version\s*=\s*"([^"]+)"') { throw 'src-tauri/Cargo.toml has no [package] version.' }
$cargo = $Matches[1]

if ($npm -cne $tauri -or $npm -cne $cargo) {
    throw "Application versions differ: package.json $npm, tauri.conf.json $tauri, Cargo.toml $cargo."
}
if ($npm -notmatch '^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$') {
    throw "Application version $npm is not MAJOR.MINOR.PATCH."
}
if ($PSBoundParameters.ContainsKey('StorePackageVersion') -and $StorePackageVersion -cne "$npm.0") {
    throw "Store package version $StorePackageVersion must be the application version plus .0 ($npm.0). Change the application version in a reviewed PR first."
}
$npm
