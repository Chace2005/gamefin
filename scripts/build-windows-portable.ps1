$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$BuildDir = Join-Path $Root "dist-windows"
$Stage = Join-Path $BuildDir "GameFin-Duo-Windows"
$OutZip = Join-Path $BuildDir "GameFin-Duo-Windows-x64-Portable.zip"

if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path (Join-Path $Stage "runtime"), (Join-Path $Stage "launcher"), (Join-Path $Stage "client") | Out-Null

$NodePath = (Get-Command node).Source
Copy-Item $NodePath (Join-Path $Stage "runtime\node.exe")

Copy-Item (Join-Path $Root "launcher\gamefin-launcher.mjs") (Join-Path $Stage "launcher\")
Copy-Item (Join-Path $Root "client\gamefin-client.mjs") (Join-Path $Stage "client\")
Copy-Item (Join-Path $Root "client\deps-analyzer.mjs") (Join-Path $Stage "client\")
Copy-Item (Join-Path $Root "client\streaming.mjs") (Join-Path $Stage "client\")
Copy-Item (Join-Path $Root "client\package.json") (Join-Path $Stage "client\")
Copy-Item -Recurse (Join-Path $Root "client\node_modules") (Join-Path $Stage "client\node_modules")

Copy-Item (Join-Path $Root "windows\GameFin-Duo.vbs") $Stage
Copy-Item (Join-Path $Root "windows\GameFin-Duo.ps1") $Stage
Copy-Item (Join-Path $Root "windows\display-res.ps1") $Stage

if (Test-Path $OutZip) { Remove-Item -Force $OutZip }
Compress-Archive -Path "$Stage\*" -DestinationPath $OutZip -CompressionLevel Optimal
Write-Host "Built: $OutZip"
