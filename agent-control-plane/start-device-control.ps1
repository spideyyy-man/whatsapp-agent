$ErrorActionPreference = 'Stop'

$ollamaUrl = 'http://127.0.0.1:11434/api/tags'
$ollamaReady = $false
$ollamaTags = $null
$ollamaCommand = Get-Command 'ollama.exe' -ErrorAction SilentlyContinue
$ollamaExe = if ($ollamaCommand) { $ollamaCommand.Source } else { $null }
if (-not $ollamaExe) {
    $installedOllama = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
    if (Test-Path -LiteralPath $installedOllama) {
        $ollamaExe = $installedOllama
    }
}

try {
    $ollamaTags = Invoke-RestMethod -Uri $ollamaUrl -TimeoutSec 2
    $ollamaReady = $true
} catch {}

if (-not $ollamaReady -and $ollamaExe) {
    try {
        Start-Process -FilePath $ollamaExe -ArgumentList @('serve') -WindowStyle Hidden
        $ollamaDeadline = (Get-Date).AddSeconds(45)
        while (-not $ollamaReady -and (Get-Date) -lt $ollamaDeadline) {
            Start-Sleep -Seconds 2
            try {
                $ollamaTags = Invoke-RestMethod -Uri $ollamaUrl -TimeoutSec 2
                $ollamaReady = $true
            } catch {}
        }
    } catch {
        Write-Warning 'Could not launch Ollama. Continuing to start WhatsApp and the dashboard.'
    }
}
if ($ollamaReady) {
    $ollamaModelCount = @($ollamaTags.models).Count
    if ($ollamaModelCount -gt 0) {
        Write-Output "Local AI model service is ready ($ollamaModelCount models available)."
    } else {
        Write-Warning 'Ollama is running, but it has no installed models. The dashboard will still start.'
    }
} elseif (-not $ollamaExe) {
    Write-Warning 'Ollama was not found in PATH or its standard install folder. The dashboard will still start.'
} else {
    Write-Warning 'Ollama did not become ready in 45 seconds. The dashboard will still start, but local chat and model selection need Ollama.'
}

$pwsh = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$openwaDir = 'D:\spideyy\openwa-control'
$openwaReady = $false

try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 2
    $openwaReady = [bool]($health.connected -and $health.session.ready)
} catch {}

if (-not $openwaReady) {
    $listener = Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue
    if (-not $listener) {
        Start-Process -FilePath $pwsh -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Join-Path $openwaDir 'start-openwa.ps1')) -WindowStyle Hidden
        Write-Output 'Starting the WhatsApp bridge...'
    } else {
        Write-Output 'Waiting for the WhatsApp bridge to finish starting...'
    }

    $openwaDeadline = (Get-Date).AddSeconds(90)
    while (-not $openwaReady -and (Get-Date) -lt $openwaDeadline) {
        Start-Sleep -Seconds 2
        try {
            $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 2
            $openwaReady = [bool]($health.connected -and $health.session.ready)
        } catch {}
    }
}

if ($openwaReady) {
    Write-Output 'WhatsApp bridge is ready.'
} else {
    Write-Warning 'The WhatsApp bridge did not become ready. Starting the local dashboard for diagnostics.'
}

$controlListener = Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue
if (-not $controlListener) {
    Start-Process -FilePath $pwsh -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',(Join-Path $PSScriptRoot 'start-control-plane.ps1')) -WindowStyle Hidden
}

$controlStatus = $null
$controlDeadline = (Get-Date).AddSeconds(40)
while (-not $controlStatus -and (Get-Date) -lt $controlDeadline) {
    try {
        $controlStatus = Invoke-RestMethod -Uri 'http://127.0.0.1:8790/api/status' -TimeoutSec 10
    } catch {
        Start-Sleep -Seconds 1
    }
}

if (-not $controlStatus) {
    Write-Warning 'The local dashboard did not respond. Check http://127.0.0.1:8790.'
} elseif ($openwaReady -and $controlStatus.whatsappCommandStream -and $controlStatus.whatsappSelfChatReady) {
    Write-Output 'WhatsApp listener and self-chat are ready.'
    Write-Output 'Dashboard: http://127.0.0.1:8790'
} elseif ($openwaReady) {
    Write-Warning 'OpenWA is ready, but the WhatsApp listener or self-chat is still connecting. Check the dashboard shortly.'
    Write-Output 'Dashboard: http://127.0.0.1:8790'
} else {
    Write-Warning 'The dashboard is running, but WhatsApp is not ready yet.'
    Write-Output 'Dashboard: http://127.0.0.1:8790'
}
