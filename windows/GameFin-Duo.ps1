param([switch]$Fullscreen)
$ErrorActionPreference = "SilentlyContinue"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeExe = Join-Path $Root "runtime\node.exe"
$LauncherJs = Join-Path $Root "launcher\gamefin-launcher.mjs"
$Port = if ($env:GAMEFIN_LAUNCHER_PORT) { $env:GAMEFIN_LAUNCHER_PORT } else { "8099" }
$Url = "http://127.0.0.1:$Port"

if (-not (Test-Path $NodeExe)) {
  $NodeExe = "node"
}

$DataDir = Join-Path $env:LOCALAPPDATA "GameFin-Duo"
if (-not (Test-Path $DataDir)) {
  New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
}
$LogOut = Join-Path $DataDir "launcher.log"
$LogErr = Join-Path $DataDir "launcher.err.log"
$ProfileDir = Join-Path $DataDir ($(if ($Fullscreen) { "browser-profile-stream" } else { "browser-profile" }))

function Test-LauncherReady {
  try {
    $resp = Invoke-WebRequest -Uri "$Url/launcher/api/state" -UseBasicParsing -TimeoutSec 1
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

$startedServer = $false
$serverProc = $null

# Reuse already running GameFin Duo backend if present (prevents EADDRINUSE and ERR_CONNECTION_REFUSED)
if (-not (Test-LauncherReady)) {
  $env:GAMEFIN_NO_BROWSER = "1"
  $env:GAMEFIN_LAUNCHER_PORT = $Port

  $serverProc = Start-Process -FilePath $NodeExe `
    -ArgumentList "`"$LauncherJs`"" `
    -WorkingDirectory $Root `
    -RedirectStandardOutput $LogOut `
    -RedirectStandardError $LogErr `
    -WindowStyle Hidden `
    -PassThru
  $startedServer = $true

  # Wait until launcher HTTP server responds (up to ~9 seconds)
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    if (Test-LauncherReady) {
      $ready = $true
      break
    }
    if ($serverProc -and $serverProc.HasExited) {
      break
    }
    Start-Sleep -Milliseconds 150
  }

  if (-not $ready) {
    Add-Type -AssemblyName System.Windows.Forms
    $errPreview = ""
    if (Test-Path $LogErr) {
      $errPreview = (Get-Content $LogErr -Tail 12) -join "`n"
    }
    [System.Windows.Forms.MessageBox]::Show(
      "GameFin Duo no pudo iniciar en $Url.`n`nRevisá el log en:`n$LogErr`n`n$errPreview",
      "GameFin Duo",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 1
  }
}

# Prefer Edge, Chrome, or Brave in dedicated frameless --app window with isolated --user-data-dir
# so an already-open browser does not steal the process and exit immediately (which caused ERR_CONNECTION_REFUSED).
$browsers = @(
  "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
  "$env:LocalAppData\BraveSoftware\Brave-Browser\Application\brave.exe"
)
$chosen = $browsers | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($chosen) {
  $startTime = Get-Date
  $browserArgs = @(
    "--user-data-dir=`"$ProfileDir`"",
    "--app=$Url",
    "--window-size=1280,760",
    "--no-first-run",
    "--no-default-browser-check"
  )
  if ($Fullscreen) {
    $browserArgs += "--start-fullscreen"
  }
  $uiProc = Start-Process -FilePath $chosen -ArgumentList $browserArgs -PassThru
  $uiProc.WaitForExit()
  $elapsed = (Get-Date) - $startTime

  # Only stop the backend if the window stayed open (>= 5s). If the browser handed off
  # to an existing instance and exited immediately, keep the backend alive so the page works.
  if ($startedServer -and $serverProc -and -not $serverProc.HasExited -and $elapsed.TotalSeconds -ge 5) {
    Stop-Process -Id $serverProc.Id -Force
  }
} else {
  Start-Process $Url
}
