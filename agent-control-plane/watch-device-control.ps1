$ErrorActionPreference = 'Continue'
$root = 'D:\spideyy'
$planeDir = Join-Path $root 'agent-control-plane'
$openwaDir = Join-Path $root 'openwa-control'
$logPath = Join-Path $root '.agent-control\watchdog.log'
$pwsh = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$ollamaCommand = Get-Command 'ollama.exe' -ErrorAction SilentlyContinue
$mutex = New-Object System.Threading.Mutex($false, 'Local\SpideyyDeviceWatchdog')
$hasMutex = $false
$lastOllamaStart = [DateTime]::MinValue
$lastPlaneStart = [DateTime]::MinValue
$lastOpenWaRestart = [DateTime]::MinValue
$controlFailures = 0
$openWaFailures = 0
$lastOpenWaState = ''
$waStartingSince = $null

function Write-WatchLog([string]$Message) {
    try {
        $line = [DateTimeOffset]::Now.ToString('o') + ' ' + $Message + [Environment]::NewLine
        [System.IO.File]::AppendAllText($logPath, $line, (New-Object System.Text.UTF8Encoding($false)))
    } catch {}
}

function Start-PowerShellScript([string]$ScriptPath) {
    if (-not (Test-Path -LiteralPath $ScriptPath)) { return $false }
    try {
        Start-Process -FilePath $pwsh -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$ScriptPath) -WindowStyle Hidden
        return $true
    } catch { return $false }
}

function Test-LocalEndpoint([string]$Uri, [int]$TimeoutSec = 3) {
    try {
        $null = Invoke-RestMethod -Uri $Uri -TimeoutSec $TimeoutSec
        return $true
    } catch { return $false }
}

# Bridge processes found by command line: one that is still starting has not bound port 8080 yet.
function Get-OpenWaProcesses {
    @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -like '*openwa-control*wa-automate*' })
}

# Stops the bridge on port 8080 with its whole process tree (its Chrome runs as a child of node and would otherwise
# keep the WhatsApp session folder open) and starts it again. Leaves a port owned by anything but node alone.
function Restart-OpenWa([string]$Reason) {
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 8080 -ErrorAction SilentlyContinue)
    foreach ($listener in $listeners) {
        $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
        if ($owner -and $owner.ProcessName -notin @('node','nodejs')) {
            Write-WatchLog 'WhatsApp bridge needs a restart, but port 8080 belongs to another process; left it untouched.'
            return $false
        }
    }
    $pids = @($listeners | Select-Object -ExpandProperty OwningProcess) + @(Get-OpenWaProcesses | Select-Object -ExpandProperty ProcessId)
    foreach ($pidValue in @($pids | Select-Object -Unique)) {
        if ($pidValue) { & taskkill.exe /PID $pidValue /T /F 2>&1 | Out-Null }
    }
    Start-Sleep -Seconds 3
    if (-not (Start-PowerShellScript (Join-Path $openwaDir 'start-openwa.ps1'))) { return $false }
    Write-WatchLog $Reason
    return $true
}

# A Windows notification, because when WhatsApp itself is down Buddy cannot warn on WhatsApp. One per kind per 30 min.
$lastAlert = @{}
function Show-Alert([string]$Kind, [string]$Title, [string]$Text) {
    if ($lastAlert[$Kind] -and (Get-Date) -lt $lastAlert[$Kind].AddMinutes(30)) { return }
    $lastAlert[$Kind] = Get-Date
    try {
        $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
        $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>" + [Security.SecurityElement]::Escape($Title) +
            "</text><text>" + [Security.SecurityElement]::Escape($Text) + "</text></binding></visual></toast>")
        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
    } catch { Write-WatchLog "Could not show a Windows notification ($Kind)." }
}

try {
    $hasMutex = $mutex.WaitOne(0)
    if (-not $hasMutex) { exit 0 }

    $bootstrap = Join-Path $planeDir 'start-device-control.ps1'
    if (Test-Path -LiteralPath $bootstrap) {
        try {
            & $bootstrap 2>&1 | Out-Null
            Write-WatchLog 'Startup check completed.'
        } catch {
            Write-WatchLog 'Startup check returned an error; monitoring continues.'
        }
    }

    while ($true) {
        $now = Get-Date

        if (-not (Test-LocalEndpoint 'http://127.0.0.1:11434/api/tags' 10) -and
            $ollamaCommand -and $now -gt $lastOllamaStart.AddMinutes(2)) {
            $lastOllamaStart = $now
            # A slow API is not proof that the service stopped. Avoid repeated launches
            # while Ollama (or another process) still owns its listening port.
            $ollamaListener = @(Get-NetTCPConnection -State Listen -LocalPort 11434 -ErrorAction SilentlyContinue)
            if ($ollamaListener.Count -gt 0) {
                Write-WatchLog 'Ollama health check failed but port 11434 is listening; skipped duplicate launch.'
            } else {
                try {
                    Start-Process -FilePath $ollamaCommand.Source -ArgumentList @('serve') -WindowStyle Hidden
                    Write-WatchLog 'Ollama did not respond; attempted to start the local model service.'
                } catch {
                    Write-WatchLog 'Could not start the local model service.'
                }
            }
        }

        # /api/health answers without waiting on OpenWA or Ollama; /api/status (3 s) failed whenever the bridge was slow
        if (Test-LocalEndpoint 'http://127.0.0.1:8790/api/health' 10) {
            $controlFailures = 0
        } else {
            $controlFailures++
            if ($controlFailures -ge 3 -and $now -gt $lastPlaneStart.AddMinutes(5)) {
                $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 8790 -ErrorAction SilentlyContinue)
                $safeToRestart = $true
                foreach ($listener in $listeners) {
                    $owner = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
                    if ($owner -and $owner.ProcessName -notin @('node','nodejs')) { $safeToRestart = $false }
                }
                if ($safeToRestart) {
                    foreach ($pidValue in @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)) {
                        if ($pidValue) { Stop-Process -Id $pidValue -Force -ErrorAction SilentlyContinue }
                    }
                    Start-Sleep -Seconds 2
                    if (Start-PowerShellScript (Join-Path $planeDir 'start-control-plane.ps1')) {
                        $lastPlaneStart = $now
                        $controlFailures = 0
                        Write-WatchLog 'Dashboard failed repeated health checks; restarted the local service.'
                    }
                } else {
                    $lastPlaneStart = $now
                    Write-WatchLog 'Dashboard failed health checks, but port 8790 belongs to another process; left it untouched.'
                }
            }
        }

        $waHealth = $null
        try { $waHealth = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/health' -TimeoutSec 3 } catch {}
        if ($null -ne $waHealth) {
            $openWaFailures = 0
            $waReady = [bool]($waHealth.connected -and $waHealth.session.ready)
            $waState = if ($waReady) { 'ready' } elseif ($waHealth.qr) { 'needs-pairing' } else { 'starting' }
            if ($waState -ne $lastOpenWaState) {
                if ($waReady) { Write-WatchLog 'WhatsApp bridge and linked session are ready.' }
                elseif ($waState -eq 'needs-pairing') {
                    Write-WatchLog 'WhatsApp bridge is showing a pairing QR code; check the dashboard for pairing status.'
                    Show-Alert 'wa-session' 'Buddy: WhatsApp needs pairing' 'Buddy cannot send or receive WhatsApp messages until the session is linked again. Open http://127.0.0.1:8790 to see the pairing status.'
                }
                else { Write-WatchLog 'WhatsApp bridge responds and is starting its WhatsApp session.' }
                $lastOpenWaState = $waState
            }
            # Starting with no QR code for 15 min means stuck (2026-12-07: 6.5 h in STARTING), not waiting for a scan
            if ($waState -ne 'starting') { $waStartingSince = $null } elseif (-not $waStartingSince) { $waStartingSince = $now }
            if ($waStartingSince -and $now -gt $waStartingSince.AddMinutes(15) -and $now -gt $lastOpenWaRestart.AddMinutes(30)) {
                $lastOpenWaRestart = $now
                $waStartingSince = $null
                if (Restart-OpenWa 'WhatsApp bridge stayed in its starting state for 15 min without a QR code; restarted the bridge.') {
                    $lastOpenWaState = 'restarting'
                    Show-Alert 'wa-stuck' 'Buddy: WhatsApp bridge stuck' 'It did not finish starting in 15 minutes, so Buddy restarted it. WhatsApp commands pause until it is back.'
                }
            }
            # "ready" is not enough: its WhatsApp page can freeze (Buddy then reports since when it stopped answering)
            $stalledSince = $null
            try { $stalledSince = (Invoke-RestMethod -Uri 'http://127.0.0.1:8790/api/health' -TimeoutSec 10).whatsappBridgeStalledSince } catch {}
            if ($waReady -and $stalledSince -and ([DateTimeOffset]::Parse($stalledSince) -lt [DateTimeOffset]::Now.AddMinutes(-10)) -and
                $now -gt $lastOpenWaRestart.AddMinutes(30)) {
                $lastOpenWaRestart = $now
                if (Restart-OpenWa 'WhatsApp bridge said ready but its WhatsApp page stopped answering for 10 min; restarted the bridge.') {
                    $lastOpenWaState = 'restarting'
                    Show-Alert 'wa-frozen' 'Buddy: WhatsApp bridge froze' 'Buddy is restarting it. Commands sent while it was frozen were missed; Buddy will tell you the time window on WhatsApp.'
                }
            }
        } else {
            $openWaFailures++
            # Under memory pressure a bridge took 28 min to listen; a second copy started beside it only fails
            $startingBridge = @(Get-OpenWaProcesses | Where-Object { $_.CreationDate -gt $now.AddMinutes(-30) })
            if ($openWaFailures -ge 3 -and $startingBridge.Count -eq 0 -and $now -gt $lastOpenWaRestart.AddMinutes(5)) {
                $lastOpenWaRestart = $now
                if (Restart-OpenWa 'WhatsApp health endpoint failed repeatedly; restarted the local bridge.') {
                    $openWaFailures = 0
                    $lastOpenWaState = 'restarting'
                    Show-Alert 'wa-down' 'Buddy: WhatsApp bridge stopped' 'Buddy is restarting it. WhatsApp commands and alerts pause until it is back; you will get another notice if it needs pairing.'
                }
            }
        }

        Start-Sleep -Seconds 30
    }
} catch {
    Write-WatchLog 'Watchdog stopped unexpectedly; it will run again at the next Windows sign-in.'
} finally {
    if ($hasMutex) { try { $mutex.ReleaseMutex() } catch {} }
    $mutex.Dispose()
}
