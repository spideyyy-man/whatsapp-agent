$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$listener = Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue
if ($listener) { Write-Output 'Agent control plane is already running on 127.0.0.1:8790'; exit 0 }
$fnm = Get-Command fnm -ErrorAction Stop
& $fnm.Source exec --using=22.23.4 node .\server.mjs
