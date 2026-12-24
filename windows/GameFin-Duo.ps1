$ErrorActionPreference = "SilentlyContinue"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$NodeExe = Join-Path $Root "runtime\node.exe"
$LauncherJs = Join-Path $Root "launcher\gamefin-launcher.mjs"
$Port = if ($env:GAMEFIN_LAUNCHER_PORT) { $env:GAMEFIN_LAUNCHER_PORT } else { "8099" }
$Url = "http://127.0.0.1:$Port"

if (-not (Test-Path $NodeExe)) {
  $NodeExe = "node"
}

$env:GAMEFIN_NO_BROWSER = "1"
$env:GAMEFIN_LAUNCHER_PORT = $Port

$serverProc = Start-Process -FilePath $NodeExe -ArgumentList "`"$LauncherJs`"" -WindowStyle Hidden -PassThru

# Wait until launcher HTTP server responds
for ($i = 0; $i -lt 40; $i++) {
  try {
    $resp = Invoke-WebRequest -Uri "$Url/launcher/api/state" -UseBasicParsing -TimeoutSec 1
    if ($resp.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Milliseconds 150
}

# Prefer Edge or Chrome in frameless Switch 2 --app window mode
$browsers = @(
  "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles(x86)\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)
$chosen = $browsers | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($chosen) {
  $uiProc = Start-Process -FilePath $chosen -ArgumentList "--app=$Url", "--window-size=1280,760" -PassThru
  $uiProc.WaitForExit()
  if ($serverProc -and -not $serverProc.HasExited) {
    Stop-Process -Id $serverProc.Id -Force
  }
} else {
  Start-Process $Url
}
