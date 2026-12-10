$ErrorActionPreference = 'Stop'
$launcher = 'D:\spideyy\agent-control-plane\start-device-control.ps1'
if (-not (Test-Path -LiteralPath $launcher)) {
    throw "The WhatsApp Agent control-plane launcher was not found: $launcher"
}
& $launcher
