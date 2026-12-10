$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
fnm use 22.23.4 | Out-Null
if (-not (Test-Path -LiteralPath '.env')) { throw 'OpenWA API key is not configured. Contact the workspace owner.' }
npm.cmd start
